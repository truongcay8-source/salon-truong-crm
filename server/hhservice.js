'use strict';
// Bảng hoa hồng từng bạn theo TỪNG DỊCH VỤ (Vinh 31/12/2026): mỗi dịch vụ 1 dòng, mỗi người 1 cột, bấm ô xem từng khách.
// Số lấy thẳng từ salesReport (qua tap) → tổng từng người luôn khớp cột "Tổng HH" trang Doanh số / Bảng lương.
const { db, num } = require('./db');
const L = require('./logic');

const GROUPS = ['Cắt', 'Gội & chăm sóc', 'Hóa chất', 'Bán sản phẩm'];
const SC_KEY = 'x:phu-thu', CARD_KEY = 'x:ban-the', OTHER_KEY = 'x:khac';

function report(from, to, user) {
  const itemsOf = new Map();
  const loadItems = (vid) => {
    if (!itemsOf.has(vid)) itemsOf.set(vid, db.prepare('SELECT * FROM visit_items WHERE visit_id=? ORDER BY id').all(vid));
    return itemsOf.get(vid);
  };
  const svcName = new Map(db.prepare('SELECT id, name, grp FROM services').all().map((s) => [s.id, s]));
  const fold = (t) => String(t || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const keyOf = (i) => (i.service_id && svcName.has(i.service_id) ? 's:' + i.service_id : 'n:' + fold(i.name));
  const rows = new Map(); // key → { key, name, grp, cells: Map(uid → { amount, lines[] }) }
  const rowOf = (key, name, grp) => {
    if (!rows.has(key)) rows.set(key, { key, name, grp, cells: new Map() });
    return rows.get(key);
  };
  const add = (key, name, grp, uid, amount, line) => {
    if (!uid || !amount) return;
    const r = rowOf(key, name, grp);
    const c = r.cells.get(uid) || { amount: 0, lines: [] };
    c.amount += amount;
    if (line) c.lines.push({ ...line, hh: amount });
    r.cells.set(uid, c);
  };
  const cust = db.prepare('SELECT name FROM customers WHERE id=?');
  const custName = new Map();
  const cn = (id) => { if (!custName.has(id)) custName.set(id, (cust.get(id) || {}).name || ''); return custName.get(id); };
  const lineInfo = (v, i, role) => ({ visit_id: v.id, code: v.code, date: v.date, customer: cn(v.customer_id), service: i ? i.name : null, price: i ? i.price : null,
    rate: i ? i.commission_rate : null, role, late: v.date < from });
  const itemRow = (i) => {
    const s = i.service_id && svcName.get(i.service_id);
    const g = GROUPS.includes(i.grp) ? i.grp : 'Khác';
    return [keyOf(i), s ? s.name : String(i.name || '').trim() || 'Không tên', g];
  };
  const rateOf = (grp) => (grp === 'Hóa chất' ? num('assistant_rate_chem') : num('assistant_rate'));
  // Chia số tiền của cả hóa đơn cho từng dòng theo trọng số; không có dòng nào → dòng "Khác"
  const spread = (v, uid, amount, list, weight, role) => {
    const w = list.map(weight), sum = w.reduce((a, x) => a + x, 0);
    if (!(sum > 0)) { add(OTHER_KEY, 'Khác / chưa rõ dịch vụ', 'Khác', uid, amount, lineInfo(v, null, role)); return; }
    list.forEach((i, k) => { if (w[k] > 0) { const [key, name, g] = itemRow(i); add(key, name, g, uid, amount * w[k] / sum, lineInfo(v, i, role)); } });
  };
  const tap = (kind, uid, amount, { v, i, c }) => {
    if (!amount) return;
    if (kind === 'card') {
      const ct = db.prepare('SELECT name FROM cards WHERE id=?').get(c.id) || {};
      add(CARD_KEY, 'Bán thẻ trả trước', 'Thẻ & phụ thu', uid, amount, { card_id: c.id, code: c.code, date: c.sold_at, customer: cn(c.customer_id), service: ct.name || 'Thẻ', price: c.price, role: uid === c.seller_id ? 'Bán thẻ' : 'Tư vấn thẻ' });
      return;
    }
    if (kind === 'sc') { add(SC_KEY, 'Phụ thu (phần chia thợ)', 'Thẻ & phụ thu', uid, amount, lineInfo(v, i || null, 'Phụ thu')); return; }
    if (kind === 'line') { const [key, name, g] = itemRow(i); add(key, name, g, uid, amount, lineInfo(v, i, 'Làm chính')); return; }
    if (kind === 'lasst') { const [key, name, g] = itemRow(i); add(key, name, g, uid, amount, lineInfo(v, i, 'Phụ')); return; }
    const its = loadItems(v.id);
    if (kind === 'main') { spread(v, uid, amount, its.filter((x) => !x.staff_id), (x) => Math.max(0, x.commission || 0), 'Làm chính'); return; }
    if (kind === 'asst') {
      // Người phụ chung của phiếu: phần trích từ từng dòng không có phụ riêng (cách tính như splitCommission)
      const f = v.subtotal > 0 ? Math.max(0, v.total - (v.surcharge || 0)) / v.subtotal : 0;
      const list = its.filter((x) => x.assistant_id == null && (x.staff_id || v.main_staff_id) !== v.assistant_id);
      spread(v, uid, amount, list, (x) => Math.min(Math.round(x.price * f * rateOf(x.grp)), Math.round(x.price * f * (x.commission_rate || 0))), 'Phụ');
    }
  };
  const rep = L.salesReport(from, to, { role: 'owner' }, tap);
  let staff = rep.rows.map((r) => ({ user_id: r.user_id, name: r.name, total: r.total_commission }));
  if (user.role !== 'owner') staff = staff.filter((s) => s.user_id === user.id);
  const ids = new Set(staff.map((s) => s.user_id));
  const order = [...GROUPS, 'Khác', 'Thẻ & phụ thu'];
  const out = [...rows.values()].map((r) => {
    const cells = {}; let total = 0;
    for (const [uid, c] of r.cells) {
      if (!ids.has(uid)) continue;
      const a = Math.round(c.amount);
      if (!a && !c.lines.length) continue;
      const lines = c.lines.map((l) => ({ ...l, hh: Math.round(l.hh) })).sort((x, y) => String(x.date).localeCompare(String(y.date)));
      cells[uid] = { amount: a, n: new Set(lines.map((l) => l.visit_id || 'c' + l.card_id)).size, lines };
      total += a;
    }
    return { key: r.key, name: r.name, grp: r.grp, cells, total };
  }).filter((r) => Object.keys(r.cells).length)
    .sort((a, b) => order.indexOf(a.grp) - order.indexOf(b.grp) || b.total - a.total || a.name.localeCompare(b.name, 'vi'));
  // Tổng cột lấy đúng số trang Doanh số; lệch làm tròn (vài đồng) ghi lại để biết
  for (const s of staff) s.sum_cells = out.reduce((a, r) => a + ((r.cells[s.user_id] || {}).amount || 0), 0);
  return { from, to, staff, rows: out, groups: order };
}

module.exports = { report };
