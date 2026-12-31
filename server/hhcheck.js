'use strict';
// Dò hoa hồng dịch vụ còn thiếu (Vinh 31/12/2026: nhân viên báo massage… chưa được tính HH).
//  - Dịch vụ đang 0% hoa hồng (kể cả dịch vụ sổ lịch tự tạo) + số lượt/doanh số đã làm.
//  - Dòng ghi tay không gắn dịch vụ nào (luôn 0%) gom theo tên.
//  - Dòng hóa đơn còn giữ % cũ khác % hiện tại của dịch vụ (đổi % sau khi đã thu).
// Lãnh đạo đặt % → tự áp cho hóa đơn các tháng CHƯA chốt lương rồi tính lại HH (tháng đã chốt giữ nguyên).
const { db, audit } = require('./db');
const L = require('./logic');
const { bad, int } = L;
const debts = require('./debts');

const GROUPS = ['Cắt', 'Gội & chăm sóc', 'Hóa chất', 'Bán sản phẩm'];
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const lockedMonths = () => new Set(db.prepare('SELECT month FROM payroll_locks').all().map((r) => r.month));
// Tháng đầu tiên chưa chốt lương (mặc định dò từ đó)
function defaultFrom() {
  const locked = lockedMonths();
  const first = db.prepare("SELECT MIN(date) d FROM visits WHERE status='done'").get().d || L.today();
  let m = first.slice(0, 7);
  const now = L.today().slice(0, 7);
  while (m < now && locked.has(m)) {
    const [y, mo] = m.split('-').map(Number);
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  }
  return m + '-01';
}
const SVC_LINE = "i.material_id IS NULL AND COALESCE(i.grp,'') <> 'Bán sản phẩm'";

function check(from) {
  from = isDate(from) ? from : defaultFrom();
  const locked = lockedMonths();
  const open = (d) => !locked.has(String(d).slice(0, 7));
  const lines = db.prepare(`SELECT i.id, i.service_id, i.name, i.grp, i.price, i.commission_rate, v.date FROM visit_items i
    JOIN visits v ON v.id=i.visit_id WHERE v.status='done' AND v.date>=? AND ${SVC_LINE}`).all(from);
  const svcs = db.prepare("SELECT * FROM services WHERE grp <> 'Bán sản phẩm' ORDER BY grp, name").all();
  const byId = new Map(svcs.map((s) => [s.id, s]));
  const stat = new Map();
  const add = (k, l) => { const s = stat.get(k) || { n: 0, sales: 0, open: 0 }; s.n++; s.sales += l.price || 0; if (open(l.date)) s.open++; stat.set(k, s); };
  const loose = new Map(), stale = new Map();
  for (const l of lines) {
    if (!l.service_id || !byId.has(l.service_id)) {
      if (l.commission_rate > 0) continue; // dòng ghi tay đã có % riêng
      const k = (l.name || '').trim().toLowerCase();
      const g = loose.get(k) || { name: (l.name || '').trim(), grp: l.grp, n: 0, sales: 0, open: 0 };
      g.n++; g.sales += l.price || 0; if (open(l.date)) g.open++; loose.set(k, g);
      continue;
    }
    add(l.service_id, l);
    const s = byId.get(l.service_id);
    if (open(l.date) && Math.abs((l.commission_rate || 0) - (s.commission_rate || 0)) > 1e-9) {
      const g = stale.get(s.id) || { service_id: s.id, name: s.name, grp: s.grp, rate: s.commission_rate, n: 0, old: new Set() };
      g.n++; g.old.add(Math.round((l.commission_rate || 0) * 1000) / 10); stale.set(s.id, g);
    }
  }
  const zero = svcs.filter((s) => !(s.commission_rate > 0) && (s.active || stat.has(s.id)))
    .map((s) => ({ id: s.id, name: s.name, grp: s.grp, price: s.price, active: s.active, ...(stat.get(s.id) || { n: 0, sales: 0, open: 0 }) }))
    .sort((a, b) => b.sales - a.sales || a.grp.localeCompare(b.grp) || a.name.localeCompare(b.name));
  return {
    from, locked: [...locked].sort(),
    zero,
    loose: [...loose.values()].filter((g) => g.name).sort((a, b) => b.sales - a.sales),
    stale: [...stale.values()].map((g) => ({ ...g, old: [...g.old] })),
  };
}

// Áp % hiện tại của dịch vụ cho các dòng hóa đơn tháng chưa chốt (từ ngày from), tính lại HH các hóa đơn đó
function applyRate(serviceId, from) {
  const s = db.prepare('SELECT * FROM services WHERE id=?').get(serviceId);
  if (!s) throw bad('Không tìm thấy dịch vụ');
  from = isDate(from) ? from : defaultFrom();
  const locked = lockedMonths();
  const rows = db.prepare(`SELECT i.id, i.visit_id, v.date FROM visit_items i JOIN visits v ON v.id=i.visit_id
    WHERE i.service_id=? AND v.status='done' AND v.date>=? AND ${SVC_LINE}`).all(s.id, from).filter((r) => !locked.has(r.date.slice(0, 7)));
  return rewrite(rows, s.commission_rate || 0, null);
}

// Gắn các dòng ghi tay (không có dịch vụ) có tên này vào dịch vụ (có sẵn hoặc tạo mới), rồi áp %
function linkLoose(name, target, from) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) throw bad('Thiếu tên dòng');
  from = isDate(from) ? from : defaultFrom();
  let s;
  if (int(target.service_id)) {
    s = db.prepare('SELECT * FROM services WHERE id=?').get(int(target.service_id));
    if (!s) throw bad('Không tìm thấy dịch vụ');
  } else {
    const nm = String(target.name || name).trim();
    const grp = GROUPS.includes(target.grp) ? target.grp : 'Gội & chăm sóc';
    const rate = Number(target.commission_rate || 0);
    if (!(rate >= 0 && rate <= 1)) throw bad('Tỷ lệ hoa hồng 0–100%');
    s = db.prepare('SELECT * FROM services WHERE name=?').get(nm);
    if (s) db.prepare('UPDATE services SET commission_rate=?, active=1 WHERE id=?').run(rate, s.id);
    else {
      const id = db.prepare('INSERT INTO services(name,price,grp,commission_rate,active) VALUES (?,?,?,?,1)').run(nm, Math.max(0, int(target.price)), grp, rate).lastInsertRowid;
      s = { id };
    }
    s = db.prepare('SELECT * FROM services WHERE id=?').get(s.id);
  }
  const locked = lockedMonths();
  const rows = db.prepare(`SELECT i.id, i.visit_id, i.service_id, v.date, LOWER(TRIM(i.name)) k FROM visit_items i JOIN visits v ON v.id=i.visit_id
    WHERE v.status='done' AND v.date>=? AND ${SVC_LINE}`).all(from)
    .filter((r) => r.k === key && (!r.service_id || !db.prepare('SELECT 1 FROM services WHERE id=?').get(r.service_id)) && !locked.has(r.date.slice(0, 7)));
  const r = rewrite(rows, s.commission_rate || 0, s);
  return { ...r, service_id: s.id };
}

function rewrite(rows, rate, svc) {
  const upRate = db.prepare('UPDATE visit_items SET commission_rate=? WHERE id=?');
  const upSvc = db.prepare('UPDATE visit_items SET service_id=?, grp=? WHERE id=?');
  const visits = new Set();
  db.transaction(() => {
    for (const r of rows) {
      upRate.run(rate, r.id);
      if (svc) upSvc.run(svc.id, svc.grp, r.id);
      visits.add(r.visit_id);
    }
    for (const id of visits) debts.recalcVisit(db.prepare('SELECT * FROM visits WHERE id=?').get(id));
  })();
  return { lines: rows.length, visits: visits.size };
}


// Hoa hồng từng người (trước khi trừ phần thẻ tri ân) của các hóa đơn từ ngày from – để so trước/sau khi đổi %
function staffCommission(from) {
  const out = {};
  const add = (id, n) => { if (id && n) out[id] = (out[id] || 0) + n; };
  const vs = db.prepare("SELECT id, main_staff_id, assistant_id, assistant_commission FROM visits WHERE status='done' AND date>=?").all(from);
  const its = db.prepare('SELECT staff_id, assistant_id, commission, asst_commission FROM visit_items WHERE visit_id=?');
  for (const v of vs) {
    add(v.assistant_id, v.assistant_commission || 0);
    for (const i of its.all(v.id)) { add(i.staff_id || v.main_staff_id, i.commission || 0); add(i.assistant_id > 0 ? i.assistant_id : null, i.asst_commission || 0); }
  }
  return out;
}

// Vinh 31/12/2026: các dịch vụ chăm sóc đang 0% (massage, rửa mặt, đắp mặt nạ, tẩy da chết, ủ lạnh, combo…) = 30% như Gội.
// Chạy 1 lần: đặt 30% cho dịch vụ nhóm "Gội & chăm sóc" đang 0%, dòng ghi tay kiểu chăm sóc đang 0% cũng 30%,
// rồi tính lại HH hóa đơn các tháng chưa chốt lương. Ghi kết quả (HH tăng thêm từng người) vào settings.
const CARE_RATE = 0.3;
const CARE_RE = /massage|mát ?xa|mat ?xa|gội|goi dau|mặt nạ|rửa mặt|tẩy da chết|tẩy tế bào|ủ lạnh|ủ nóng|ủ tóc|hấp dầu|hấp tóc|dưỡng sinh|chăm sóc da/i;
const MIG = 'mig_hh_care30_1231';
function careTo30() {
  if (db.prepare('SELECT 1 FROM settings WHERE key=?').get(MIG)) return null;
  const from = defaultFrom();
  const before = staffCommission(from);
  const res = { from, services: [], loose_set: [], loose_left: [], visits: 0 };
  db.transaction(() => {
    const svcs = db.prepare("SELECT id, name FROM services WHERE grp='Gội & chăm sóc' AND NOT (commission_rate > 0)").all();
    for (const s of svcs) {
      db.prepare('UPDATE services SET commission_rate=? WHERE id=?').run(CARE_RATE, s.id);
      const r = applyRate(s.id, from);
      res.services.push({ name: s.name, lines: r.lines }); res.visits += r.visits;
    }
    const locked = lockedMonths();
    const loose = db.prepare(`SELECT i.id, i.visit_id, i.name, i.grp, i.price, v.date FROM visit_items i JOIN visits v ON v.id=i.visit_id
      LEFT JOIN services s ON s.id=i.service_id WHERE v.status='done' AND v.date>=? AND s.id IS NULL AND NOT (COALESCE(i.commission_rate,0) > 0) AND ${SVC_LINE}`).all(from)
      .filter((r) => !locked.has(r.date.slice(0, 7)));
    const care = loose.filter((r) => r.grp === 'Gội & chăm sóc' || CARE_RE.test(r.name || ''));
    const rr = rewrite(care, CARE_RATE, null);
    res.visits += rr.visits;
    res.loose_set = care.map((r) => ({ name: r.name, date: r.date, price: r.price }));
    res.loose_left = loose.filter((r) => !care.includes(r)).map((r) => ({ name: r.name, grp: r.grp, date: r.date, price: r.price }));
  })();
  const after = staffCommission(from);
  const names = Object.fromEntries(db.prepare('SELECT id, full_name FROM users').all().map((u) => [u.id, u.full_name]));
  res.delta = Object.keys({ ...before, ...after }).map((id) => ({ staff: names[id] || id, before: before[id] || 0, after: after[id] || 0, added: (after[id] || 0) - (before[id] || 0) }))
    .filter((x) => x.added).sort((a, b) => b.added - a.added);
  res.total_added = res.delta.reduce((t, x) => t + x.added, 0);
  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)').run(MIG, JSON.stringify(res));
  const owner = db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY id LIMIT 1").get();
  if (owner) audit(owner.id, 'care_commission_30', 'settings', null, { from, services: res.services.length, loose: res.loose_set.length, total_added: res.total_added });
  return res;
}

function mount(app, { OWNER }) {
  app.get('/api/commission-check', OWNER, (req, res) => res.json(check(req.query.from)));
  app.post('/api/commission-check/apply', OWNER, (req, res) => {
    const b = req.body || {};
    const id = int(b.service_id);
    if (b.commission_rate != null) {
      const rate = Number(b.commission_rate);
      if (!(rate >= 0 && rate <= 1)) throw bad('Tỷ lệ hoa hồng 0–100%');
      db.prepare('UPDATE services SET commission_rate=? WHERE id=?').run(rate, id);
    }
    const r = applyRate(id, b.from);
    audit(req.user.id, 'apply_commission_rate', 'service', id, { rate: b.commission_rate, from: b.from, ...r });
    res.json(r);
  });
  app.post('/api/commission-check/link', OWNER, (req, res) => {
    const b = req.body || {};
    const r = linkLoose(b.name, b, b.from);
    audit(req.user.id, 'link_loose_lines', 'service', r.service_id, { name: b.name, rate: b.commission_rate, ...r });
    res.json(r);
  });
}

module.exports = { mount, check, applyRate, linkLoose, defaultFrom, careTo30, staffCommission, CARE_RATE };
