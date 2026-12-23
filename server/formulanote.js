'use strict';
// Trang "Ghi công thức" cho nhân viên (Vinh 23/12/2026): danh sách đầu hóa chất hôm nay / trong tháng chưa ghi công thức,
// nhân viên tự ghi (chọn tuýp trong kho hoặc gõ chữ) + chụp ảnh lưu hồ sơ. Nhân viên KHÔNG thấy giá; giá cốt chỉ Lãnh đạo xem ở Báo cáo tài chính.
const { db, audit } = require('./db');
const L = require('./logic');
const { bad, int, str } = L;

const EDIT_DAYS = 40; // nhân viên chỉ ghi/sửa công thức lượt trong 40 ngày gần nhất (Lãnh đạo không giới hạn)

function todo(user, scope) {
  const t = L.today();
  const from = scope === 'month' ? t.slice(0, 8) + '01' : scope === 'week' ? L.addDays(t, -6) : t;
  const rows = db.prepare(`SELECT v.id, v.code, v.date, v.time, v.formula, v.result, v.customer_id, c.name customer, c.code customer_code, c.formula cformula,
      v.main_staff_id, u.full_name staff, (SELECT full_name FROM users WHERE id=v.assistant_id) assistant,
      (SELECT GROUP_CONCAT(name, ' + ') FROM visit_items WHERE visit_id=v.id AND grp='Hóa chất') services,
      (SELECT COUNT(*) FROM photos WHERE visit_id=v.id) photos,
      EXISTS (SELECT 1 FROM visit_items WHERE visit_id=v.id AND (staff_id=? OR assistant_id=?)) OR v.main_staff_id=? OR v.assistant_id=? mine
    FROM visits v JOIN customers c ON c.id=v.customer_id LEFT JOIN users u ON u.id=v.main_staff_id
    WHERE v.status='done' AND v.date BETWEEN ? AND ? AND EXISTS (SELECT 1 FROM visit_items WHERE visit_id=v.id AND grp='Hóa chất')
    ORDER BY v.date DESC, v.time DESC`).all(user.id, user.id, user.id, user.id, from, t);
  return { from, to: t, rows: rows.map((r) => ({ ...r, mine: !!r.mine, has_formula: !!String(r.formula || '').trim() })) };
}

function save(user, id, b) {
  const v = db.prepare('SELECT v.id, v.date, v.customer_id, v.formula, c.formula_at FROM visits v JOIN customers c ON c.id=v.customer_id WHERE v.id=?').get(id);
  if (!v) throw bad('Không tìm thấy hóa đơn');
  if (user.role !== 'owner' && v.date < L.addDays(L.today(), -EDIT_DAYS)) throw bad(`Chỉ ghi được công thức lượt trong ${EDIT_DAYS} ngày gần đây – nhờ Lãnh đạo sửa`);
  const formula = str(b.formula);
  if (!formula) throw bad('Nhập công thức');
  const result = str(b.result);
  db.transaction(() => {
    db.prepare('UPDATE visits SET formula=?, result=COALESCE(?, result) WHERE id=?').run(formula, result, id);
    // Công thức chuẩn của khách = lần làm gần nhất
    if (!v.formula_at || v.formula_at <= v.date) db.prepare('UPDATE customers SET formula=?, formula_at=?, formula_by=? WHERE id=?').run(formula, v.date, user.id, v.customer_id);
  })();
  try { require('./stock').syncFormulaUse(true); } catch (e) { console.error('syncFormulaUse', e.message); }
  audit(user.id, 'formula_note', 'visit', id, { before: v.formula || null, formula });
  return { ok: true };
}

// Vinh 23/12: chọn tuýp chưa có mã viết tắt → app tự đặt mã ngắn dễ đọc (vd "6sm", "gp9") và lưu vào "mã viết trong công thức"
const fold = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
const squash = (t) => fold(t).replace(/[^a-z0-9.]/g, '');
const STOP = new Set(['milbon', 'ordeve', 'addicthy', 'guytang', 'mydentity', 'davines', 'wella', 'loreal', 'schwarzkopf', 'goldwell', 'joico', 'redken',
  'tuyp', 'tube', 'chai', 'hop', 'goi', 'tui', 'mau', 'nhuom', 'thuoc', 'color', 'colour', 'hair', 'cream', 'creme', 'the', 'and', 'cua', 'loai', 'moi', 'cu']);
function shortKey(m, others) {
  const taken = new Set();
  for (const o of others) { if (o.id === m.id) continue; for (const k of String(o.formula_keys || '').split(',')) { const x = squash(k); if (x) taken.add(x); } }
  const words = fold(m.name).replace(/[()[\],/+]/g, ' ').split(/\s+/).filter(Boolean)
    .filter((w) => !/^\d+([.,]\d+)?(ml|g|gr|gram|l|kg|oz|vol|%)$/.test(w));
  const si = words.findIndex((w) => /\d/.test(w));
  const sw = si >= 0 ? words[si].replace(/[^a-z0-9]/g, '') : '';
  const shade = /[a-z]/.test(sw) ? sw : null; // 9nb, 6sm
  const num = sw && !shade ? sw : null; // 9, 1030 (10-30)
  const plain = words.filter((w) => !/\d/.test(w)).map((w) => w.replace(/[^a-z]/g, '')).filter((w) => w.length >= 2 && !STOP.has(w));
  const series = (si > 0 ? words.slice(0, si) : words).filter((w) => !/\d/.test(w)).map((w) => w.replace(/[^a-z]/g, '')).filter((w) => w.length >= 3).pop() || '';
  // Không dùng chữ viết tắt kiểu "cb7" (dễ lẫn với "7cb" của Ordeve): số tông + tên màu theo cách thợ hay viết ("7cobalt", "9graypearl")
  const cands = [shade, num && plain[0] ? num + plain[0] : null, num && plain.length > 1 ? num + plain.join('') : null, num && series ? series.slice(0, 2) + num : null,
    plain.length >= 2 && !shade && !num ? plain.slice(0, 2).join('') : null, plain[0] && plain[0].length >= 3 ? plain[0] + (num || '') : null,
    series && shade ? series.slice(0, 2) + shade : null, squash(m.code)];
  for (const c of cands) { const k = squash(c || ''); if (k.length >= 2 && /[a-z]/.test(k) && !taken.has(k)) return k; }
  return squash(m.code) || null;
}
function ensureKey(id) {
  const all = db.prepare("SELECT id, code, name, kind, formula_keys FROM materials WHERE kind<>'retail'").all();
  const m = all.find((x) => x.id === id);
  if (!m) throw bad('Không tìm thấy hàng');
  const first = String(m.formula_keys || '').split(',').map((x) => x.trim()).filter(Boolean)[0];
  if (first) return { key: first, formula_keys: m.formula_keys };
  const key = shortKey(m, all);
  if (key) db.prepare('UPDATE materials SET formula_keys=? WHERE id=?').run(key, id);
  return { key, formula_keys: key };
}

function mount(app) {
  app.post('/api/materials/:id/shortkey', (req, res) => res.json(ensureKey(int(req.params.id))));
  app.get('/api/formula-todo', (req, res) => res.json(todo(req.user, ['day', 'week', 'month'].includes(req.query.scope) ? req.query.scope : 'day')));
  app.post('/api/visits/:id/formula', (req, res) => res.json(save(req.user, int(req.params.id), req.body || {})));
}
module.exports = { mount, todo, save, shortKey, ensureKey };
