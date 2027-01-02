'use strict';
// Chia tip chung: tip cả tháng gom lại, mỗi ngày chia đều cho các thợ trong nhóm có đi làm hôm đó.
// Ai nghỉ (đơn off cả ngày đã duyệt) thì không được chia tip của ngày đó. Trả vào ngày 5 tháng kế tiếp.
// Vinh 26/11: nghỉ vài giờ / nửa ngày → tip của khách đến TRONG giờ nghỉ không chia cho người đó, chỉ chia người có mặt.
const { db, getSettings, audit } = require('./db');
const L = require('./logic');
const { bad, int } = L;

db.exec(`
CREATE TABLE IF NOT EXISTS tip_paid (
  month TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount INTEGER NOT NULL,
  paid_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  paid_by INTEGER REFERENCES users(id),
  PRIMARY KEY (month, user_id)
);
`);
db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('tip_pay_day','5')").run();

const DEFAULT_POOL = ['Chị Thu', 'Thu', 'Trường', 'Thoại', 'Dương'];
function poolIds() {
  const s = getSettings().tip_pool;
  if (s != null) return s.split(',').map(Number).filter(Boolean);
  return db.prepare('SELECT id, full_name FROM users WHERE active=1').all().filter((u) => DEFAULT_POOL.includes(u.full_name)).map((u) => u.id);
}
const isMonth = (m) => /^\d{4}-\d{2}$/.test(String(m || ''));
const monthEnd = (m) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10); };
const nextMonth = (m) => { const [y, mo] = m.split('-').map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; };

function tipReport(month) {
  const from = month + '-01', to = monthEnd(month);
  const ids = poolIds();
  const users = ids.length ? db.prepare(`SELECT id, full_name name, active FROM users WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];
  const members = ids.map((id) => users.find((u) => u.id === id)).filter(Boolean);
  const tipDays = db.prepare(`SELECT date, SUM(tip) tip, COUNT(*) n FROM visits WHERE status='done' AND tip>0 AND date BETWEEN ? AND ? GROUP BY date ORDER BY date`).all(from, to);
  const offs = db.prepare("SELECT user_id, date, from_time, to_time FROM staff_off WHERE status='approved' AND date BETWEEN ? AND ?").all(from, to);
  const fullOff = new Set(offs.filter((o) => !o.from_time || !o.to_time).map((o) => `${o.user_id}|${o.date}`));
  const partOff = new Map();
  for (const o of offs.filter((x) => x.from_time && x.to_time)) { const k = `${o.user_id}|${o.date}`; if (!partOff.has(k)) partOff.set(k, []); partOff.get(k).push([o.from_time.slice(0, 5), o.to_time.slice(0, 5)]); }
  const awayAt = (uid, date, time) => !!time && (partOff.get(`${uid}|${date}`) || []).some(([a, b]) => time.slice(0, 5) >= a && time.slice(0, 5) < b);
  const checked = new Set(db.prepare("SELECT DISTINCT user_id||'|'||date k FROM attendance WHERE kind='in' AND date BETWEEN ? AND ?").all(from, to).map((r) => r.k));
  const usesAttendance = checked.size > 0;
  const per = new Map(members.map((m) => [m.id, { user_id: m.id, name: m.name, exact: 0, days_shared: 0, days_off: 0 }]));
  let unallocated = 0;
  // Từng lượt có tip trong ngày: để soát tip ở đâu ra (khách đưa / tiền dư sổ tự chuyển / ghi trên app)
  const tipRows = db.prepare(`SELECT v.id, v.code, v.date, v.time, v.tip, v.import_ref, v.note, c.name customer_name, u.full_name staff_name
    FROM visits v LEFT JOIN customers c ON c.id=v.customer_id LEFT JOIN users u ON u.id=v.main_staff_id
    WHERE v.status='done' AND v.tip>0 AND v.date BETWEEN ? AND ? ORDER BY v.date, v.time, v.id`).all(from, to);
  const tipBy = new Map();
  for (const t of tipRows) {
    const m = /trả dư ([\d.]+) → tip chung/.exec(t.note || '');
    const auto = m ? Number(m[1].replace(/\./g, '')) : 0;
    if (!tipBy.has(t.date)) tipBy.set(t.date, []);
    const inDay = members.filter((mb) => !fullOff.has(`${mb.id}|${t.date}`));
    const away = inDay.filter((mb) => awayAt(mb.id, t.date, t.time)).map((mb) => mb.id);
    tipBy.get(t.date).push({ id: t.id, code: t.code, time: t.time, tip: t.tip, customer: t.customer_name, staff: t.staff_name,
      source: t.import_ref ? 'sổ' : 'app', auto_extra: Math.min(auto, t.tip), shared_by: inDay.map((mb) => mb.id).filter((id) => !away.includes(id)), away });
  }
  const days = tipDays.map((d) => {
    const absent = members.filter((m) => fullOff.has(`${m.id}|${d.date}`)).map((m) => m.id);
    // Chia theo từng lượt: chỉ người có mặt lúc khách đó đến
    const by = new Map();
    for (const t of tipBy.get(d.date) || []) {
      if (!t.shared_by.length) { unallocated += t.tip; continue; }
      for (const id of t.shared_by) by.set(id, (by.get(id) || 0) + t.tip / t.shared_by.length);
    }
    const present = members.map((m) => m.id).filter((id) => by.has(id));
    for (const [id, amt] of by) { const p = per.get(id); p.exact += amt; p.days_shared++; }
    for (const id of absent) per.get(id).days_off++;
    const amts = [...by.values()].map(Math.round);
    const even = amts.every((a) => Math.abs(a - amts[0]) <= 1);
    return { date: d.date, tip: d.tip, visits: d.n, present, absent, share: even && amts.length ? amts[0] : null, by: Object.fromEntries([...by].map(([k, v]) => [k, Math.round(v)])), list: tipBy.get(d.date) || [],
      partial: members.filter((m) => partOff.has(`${m.id}|${d.date}`)).map((m) => m.id),
      partial_times: Object.fromEntries(members.filter((m) => partOff.has(`${m.id}|${d.date}`)).map((m) => [m.id, partOff.get(`${m.id}|${d.date}`).map(([a, b]) => a + '–' + b).join(', ')])),
      no_checkin: usesAttendance ? present.filter((id) => !checked.has(`${id}|${d.date}`)) : [] };
  });
  // Tip riêng: khách tặng riêng 1 người → người đó nhận nguyên, không chia
  const priv = db.prepare(`SELECT v.tip_private_to uid, u.full_name name, SUM(v.tip_private) amt, COUNT(*) n FROM visits v LEFT JOIN users u ON u.id=v.tip_private_to
    WHERE v.status='done' AND v.tip_private>0 AND v.date BETWEEN ? AND ? GROUP BY v.tip_private_to`).all(from, to);
  for (const p of priv) if (!per.has(p.uid)) per.set(p.uid, { user_id: p.uid, name: p.name, exact: 0, days_shared: 0, days_off: 0, outside: true });
  const privBy = new Map(priv.map((p) => [p.uid, p]));
  const privList = db.prepare(`SELECT v.id, v.code, v.date, v.tip_private amount, v.tip_private_to user_id, c.name customer_name FROM visits v LEFT JOIN customers c ON c.id=v.customer_id
    WHERE v.status='done' AND v.tip_private>0 AND v.date BETWEEN ? AND ? ORDER BY v.date, v.id`).all(from, to);
  // Vinh 02/01/2027: phụ thu khi làm việc → phần nhân viên trả mùng 5 cùng tip (từ tháng surcharge_tip_from)
  const SC = surchargeReport(month);
  for (const p of SC.shares) if (!per.has(p.user_id)) per.set(p.user_id, { user_id: p.user_id, name: p.name, exact: 0, days_shared: 0, days_off: 0, outside: true });
  const scBy = new Map(SC.shares.map((p) => [p.user_id, p.amount]));
  const paid = new Map(db.prepare(`SELECT p.*, u.full_name paid_by_name FROM tip_paid p LEFT JOIN users u ON u.id=p.paid_by WHERE month=?`).all(month).map((p) => [p.user_id, p]));
  const shares = [...per.values()].map((p) => {
    const pd = paid.get(p.user_id);
    const pv = privBy.get(p.user_id);
    const shared = Math.round(p.exact), own = pv ? pv.amt : 0, sc = scBy.get(p.user_id) || 0;
    return { user_id: p.user_id, name: p.name, shared, private: own, private_count: pv ? pv.n : 0, surcharge: sc, amount: shared + own + sc, outside: !!p.outside, days_shared: p.days_shared, days_off: p.days_off,
      paid_amount: pd ? pd.amount : null, paid_at: pd ? pd.paid_at : null, paid_by_name: pd ? pd.paid_by_name : null };
  });
  const payDay = String(Math.min(28, Math.max(1, Number(getSettings().tip_pay_day || 5)))).padStart(2, '0');
  return { month, from, to, pay_date: `${nextMonth(month)}-${payDay}`, members, days, shares,
    surcharge: SC,
    total_tip: tipDays.reduce((s, d) => s + d.tip, 0), total_private: privList.reduce((s, x) => s + x.amount, 0), private_list: privList, unallocated, uses_attendance: usesAttendance };
}

// Phụ thu khi làm việc trong tháng: từng hóa đơn (hạng mục, cửa hàng giữ, mỗi người nhận) – số khớp cách chia ở trang Doanh số
// (theo từng dòng dịch vụ cho chính/phụ của dòng; bỏ phần khách trả bằng thẻ tri ân; khách nợ thì tính tháng khách trả)
function surchargeReport(month) {
  const from = month + '-01', to = monthEnd(month);
  const on = L.surchargeWithTip(from);
  const out = { on, from_month: String(getSettings().surcharge_tip_from || '').slice(0, 7) || null, salon_rate: null, shares: [], invoices: [], total: 0, staff_total: 0 };
  const raw = getSettings().surcharge_salon_rate;
  out.salon_rate = raw === undefined || raw === '' ? 0.33 : Math.min(1, Math.max(0, Number(raw) || 0));
  if (!on) return out;
  const byV = new Map(), byU = new Map();
  L.salesReport(from, to, { role: 'owner' }, (kind, uid, amt, ctx) => {
    if (kind !== 'sc' || !uid || !(amt > 0)) return;
    const v = ctx.v;
    if (!byV.has(v.id)) byV.set(v.id, { v, people: new Map(), lines: [] });
    const e = byV.get(v.id);
    e.people.set(uid, (e.people.get(uid) || 0) + amt);
    if (ctx.i) e.lines.push({ uid, item: ctx.i.name, amount: amt });
    byU.set(uid, (byU.get(uid) || 0) + amt);
  });
  const names = new Map(db.prepare('SELECT id, full_name FROM users').all().map((u) => [u.id, u.full_name]));
  const cust = db.prepare('SELECT name FROM customers WHERE id=?');
  for (const { v, people, lines } of byV.values()) {
    let cats = [];
    try { cats = v.surcharge_items ? JSON.parse(v.surcharge_items) : []; } catch { cats = []; }
    if (!cats.length) cats = [{ cat: 'Phụ thu (chưa ghi hạng mục)', amount: v.surcharge }];
    const staff = [...people.values()].reduce((a, x) => a + x, 0);
    out.invoices.push({ id: v.id, code: v.code, date: v.date, time: v.time, customer: (cust.get(v.customer_id) || {}).name || '', surcharge: v.surcharge, cats,
      staff_part: Math.round(staff), salon_part: v.surcharge - Math.round(staff),
      people: [...people].map(([uid, a]) => ({ user_id: uid, name: names.get(uid) || '', amount: Math.round(a) })),
      lines: lines.map((l) => ({ ...l, name: names.get(l.uid) || '', amount: Math.round(l.amount) })) });
  }
  out.invoices.sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
  out.shares = [...byU].map(([uid, a]) => ({ user_id: uid, name: names.get(uid) || '', amount: Math.round(a) }));
  out.total = out.invoices.reduce((a, x) => a + x.surcharge, 0);
  out.staff_total = out.shares.reduce((a, x) => a + x.amount, 0);
  return out;
}

function mount(app, { MGR }) {
  app.get('/api/tips', (req, res) => {
    const month = isMonth(req.query.month) ? req.query.month : L.today().slice(0, 7);
    res.json(tipReport(month));
  });
  // Nhóm chia tip (mặc định Chị Thu, Trường, Thoại, Dương)
  app.put('/api/tips/pool', MGR, (req, res) => {
    const ids = (Array.isArray(req.body.user_ids) ? req.body.user_ids : []).map(int).filter(Boolean);
    if (!ids.length) throw bad('Chọn ít nhất 1 người trong nhóm chia tip');
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('tip_pool',?)").run(ids.join(','));
    audit(req.user.id, 'set_tip_pool', 'settings', null, { ids });
    res.json({ ok: true });
  });
  // Đánh dấu đã trả tip tháng cho 1 người (paid=false để hủy)
  app.post('/api/tips/paid', MGR, (req, res) => {
    const { month } = req.body;
    const uid = int(req.body.user_id);
    if (!isMonth(month) || !uid) throw bad('Thiếu tháng hoặc nhân viên');
    if (req.body.paid === false) db.prepare('DELETE FROM tip_paid WHERE month=? AND user_id=?').run(month, uid);
    else {
      const row = tipReport(month).shares.find((s) => s.user_id === uid);
      if (!row) throw bad('Người này không có trong nhóm chia tip');
      db.prepare('INSERT OR REPLACE INTO tip_paid(month,user_id,amount,paid_by) VALUES (?,?,?,?)').run(month, uid, row.amount, req.user.id);
    }
    audit(req.user.id, 'tip_paid', 'user', uid, { month, paid: req.body.paid !== false });
    res.json({ ok: true });
  });
}

module.exports = { mount, tipReport, poolIds, surchargeReport };
