'use strict';
// Ứng lương trong tháng (Vinh 25/12/2026): ghi TỪNG LẦN ứng (ngày, người, số tiền, đưa bằng gì).
// Cộng theo tháng lương → Bảng lương tự trừ → còn lại trả mùng 10 tháng sau.
// Ứng tiền mặt lấy từ két thu ngân → trừ vào "Máy tính phải có" của két hôm đó (không phải chi phí tiệm,
// vì đã nằm trong lương). Ứng CK / chủ đưa tiền riêng → không đụng két.
const { db, audit } = require('./db');
const L = require('./logic');
const { bad, int } = L;

db.exec(`
CREATE TABLE IF NOT EXISTS salary_advances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  month TEXT NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'box',
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_adv_month ON salary_advances(month, user_id);
CREATE INDEX IF NOT EXISTS idx_adv_date ON salary_advances(date);
`);

// box = tiền mặt lấy từ két thu ngân · owner = chủ đưa tiền mặt riêng · ck = chuyển khoản
const METHODS = { box: 'TM từ két', owner: 'TM chủ đưa', ck: 'Chuyển khoản' };
const isMonth = (m) => /^\d{4}-\d{2}$/.test(String(m || ''));

function list(month) {
  return db.prepare(`SELECT a.*, u.full_name name, c.full_name by_name FROM salary_advances a JOIN users u ON u.id=a.user_id LEFT JOIN users c ON c.id=a.created_by
    WHERE a.deleted=0 AND a.month=? ORDER BY a.date, a.id`).all(month).map((a) => ({ ...a, method_label: METHODS[a.method] || a.method }));
}
// Tổng ứng từng người của tháng lương → Map(user_id → {total, rows})
function byUser(month) {
  const m = new Map();
  for (const a of list(month)) {
    const x = m.get(a.user_id) || { total: 0, rows: [] };
    x.total += a.amount; x.rows.push({ id: a.id, date: a.date, amount: a.amount, method: a.method, method_label: a.method_label, note: a.note });
    m.set(a.user_id, x);
  }
  return m;
}
// Ứng tiền mặt từ két trong ngày (cho kết ca)
function boxOnDate(date) {
  return db.prepare(`SELECT a.id, a.amount, a.note, u.full_name name FROM salary_advances a JOIN users u ON u.id=a.user_id
    WHERE a.deleted=0 AND a.method='box' AND a.date=? ORDER BY a.id`).all(date);
}

function mount(app, { OWNER }) {
  const payroll = () => require('./payroll');
  // Nhân viên (kể cả quản lý) xem các lần ứng của CHÍNH MÌNH – chỉ xem, không thấy người khác/bảng lương
  app.get('/api/advances/mine', (req, res) => {
    const month = isMonth(req.query.month) ? req.query.month : L.today().slice(0, 7);
    const rows = db.prepare(`SELECT id, date, amount, method, note FROM salary_advances WHERE deleted=0 AND month=? AND user_id=? ORDER BY date, id`).all(month, req.user.id)
      .map((a) => ({ ...a, method_label: a.method === 'ck' ? 'Chuyển khoản' : 'Tiền mặt' }));
    const manual = (db.prepare('SELECT advance FROM payroll_inputs WHERE month=? AND user_id=?').get(month, req.user.id) || {}).advance || 0;
    const tipNote = /ứng = tip đã trả/.test((db.prepare('SELECT note FROM payroll_inputs WHERE month=? AND user_id=?').get(month, req.user.id) || {}).note || '');
    const other = tipNote ? 0 : manual; // tháng nhập Excel cũ: "ứng" là tip đã trả, không phải ứng lương
    res.json({ month, rows, other, total: rows.reduce((t, a) => t + a.amount, 0) + other });
  });
  app.get('/api/advances', OWNER, (req, res) => {
    const month = isMonth(req.query.month) ? req.query.month : L.today().slice(0, 7);
    res.json(list(month));
  });
  app.post('/api/advances', OWNER, (req, res) => {
    const b = req.body || {};
    const uid = int(b.user_id);
    if (!uid || !db.prepare('SELECT 1 FROM users WHERE id=?').get(uid)) throw bad('Chọn nhân viên');
    const date = L.isDate(b.date) ? b.date : L.today();
    const month = isMonth(b.month) ? b.month : date.slice(0, 7);
    const amount = Math.round(Number(String(b.amount ?? '').replace(/[^\d]/g, '')) || 0);
    if (amount < 1000 || amount > 200000000) throw bad('Số tiền ứng không hợp lệ');
    const method = METHODS[b.method] ? b.method : 'box';
    payroll().notLocked(month);
    const id = db.prepare('INSERT INTO salary_advances(user_id,date,month,amount,method,note,created_by) VALUES (?,?,?,?,?,?,?)')
      .run(uid, date, month, amount, method, L.str(b.note), req.user.id).lastInsertRowid;
    audit(req.user.id, 'advance_add', 'user', uid, { id, date, month, amount, method, note: L.str(b.note) });
    res.json({ ok: true, id });
  });
  app.delete('/api/advances/:id', OWNER, (req, res) => {
    const a = db.prepare('SELECT * FROM salary_advances WHERE id=? AND deleted=0').get(int(req.params.id));
    if (!a) throw bad('Không tìm thấy lần ứng');
    payroll().notLocked(a.month);
    db.prepare('UPDATE salary_advances SET deleted=1 WHERE id=?').run(a.id);
    audit(req.user.id, 'advance_delete', 'user', a.user_id, a);
    res.json({ ok: true });
  });
}

module.exports = { mount, list, byUser, boxOnDate, METHODS };
