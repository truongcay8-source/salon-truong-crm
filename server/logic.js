'use strict';
const { db, getSettings, num, audit, nextCode, diffObj } = require('./db');

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m) => new HttpError(400, m);

const int = (v) => { const n = Math.round(Number(v || 0)); return Number.isFinite(n) ? n : 0; };
const str = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim());
const today = () => localDate(new Date());
function localDate(d) {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return z.toISOString().slice(0, 10);
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return localDate(d);
}
function addMonths(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setMonth(d.getMonth() + n);
  return localDate(d);
}
function isDate(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s); }
function normPhone(p) {
  if (p == null) return null;
  let s = String(p).replace(/[^\d+]/g, '');
  if (s.startsWith('+84')) s = '0' + s.slice(3);
  if (s.startsWith('84') && s.length === 11) s = '0' + s.slice(2);
  if (/^[1-9]\d{8}$/.test(s)) s = '0' + s; // Excel làm mất số 0 đầu
  return s || null;
}

// ---------- Thẻ trả trước ----------
function cardBalance(cardId) {
  const c = db.prepare('SELECT value FROM cards WHERE id=?').get(cardId);
  if (!c) return 0;
  const used = db.prepare('SELECT COALESCE(SUM(amount),0) s FROM card_txns WHERE card_id=?').get(cardId).s;
  return c.value + used;
}
// Thẻ tri ân 1tr: chỉ dùng 1 lần. Dùng chưa hết cũng coi như xong → bỏ phần dư (gắn với lượt, xóa lượt thì thẻ mở lại)
const GIFT_WRITE_OFF = 'Thẻ tri ân chỉ dùng 1 lần – phần dư không giữ lại';
function closeGiftAfterUse(cardId, visitId, userId) {
  const c = db.prepare('SELECT sale_type FROM cards WHERE id=?').get(cardId);
  if (!c || c.sale_type !== 'gift') return;
  const rest = cardBalance(cardId);
  if (rest > 0) db.prepare('INSERT INTO card_txns(card_id,visit_id,amount,note,created_by) VALUES (?,?,?,?,?)').run(cardId, visitId, -rest, GIFT_WRITE_OFF, userId);
  db.prepare("UPDATE cards SET status='closed' WHERE id=?").run(cardId);
}
function reopenGift(cardId) {
  const c = db.prepare('SELECT sale_type, status FROM cards WHERE id=?').get(cardId);
  if (c && c.sale_type === 'gift' && c.status === 'closed' && cardBalance(cardId) > 0) db.prepare("UPDATE cards SET status='active' WHERE id=?").run(cardId);
}
function cardRow(c) {
  return { ...c, balance: cardBalance(c.id) };
}

// Hoa hồng bán thẻ: tổng = giá bán × tỷ lệ (mới / nạp lại); 2 người bán thì chia theo % người chốt
function cardCommission(price, saleType, sellerId, consultantId, share) {
  const rate = saleType === 'new' ? num('card_new_rate') : saleType === 'renewal' ? num('card_renewal_rate') : 0;
  const total = Math.round(price * rate);
  const sh = consultantId ? share : 100;
  const on = (id) => { const u = id && db.prepare('SELECT commission_enabled FROM users WHERE id=?').get(id); return !!(u && u.commission_enabled); };
  const sellerPart = Math.round((total * sh) / 100);
  return { commission: on(sellerId) ? sellerPart : 0, consultant_commission: consultantId && on(consultantId) ? total - sellerPart : 0 };
}
function cardSplit(input, sellerId) {
  let consultantId = int(input.consultant_id) || null;
  if (consultantId === sellerId) consultantId = null;
  if (consultantId && !db.prepare('SELECT 1 FROM users WHERE id=?').get(consultantId)) throw bad('Người tư vấn không tồn tại');
  const raw = input.seller_share != null && input.seller_share !== '' ? int(input.seller_share) : 50;
  if (consultantId && (raw < 0 || raw > 100)) throw bad('Tỷ lệ chia phải từ 0 đến 100%');
  return { consultantId, share: consultantId ? raw : 100 };
}

function sellCard(input, user) {
  const customer = db.prepare('SELECT id FROM customers WHERE id=? AND deleted=0').get(input.customer_id);
  if (!customer) throw bad('Không tìm thấy khách hàng');
  let type = null;
  if (input.card_type_id) {
    type = db.prepare('SELECT * FROM card_types WHERE id=?').get(input.card_type_id);
    if (!type) throw bad('Gói thẻ không tồn tại');
  }
  const price = input.price != null && input.price !== '' ? int(input.price) : type ? type.price : 0;
  const value = input.value != null && input.value !== '' ? int(input.value) : type ? type.value : price;
  if (value <= 0) throw bad('Giá trị thẻ phải lớn hơn 0');
  const soldAt = isDate(input.sold_at) ? input.sold_at : today();
  const months = type ? type.months : int(input.months) || 12;
  const expires = isDate(input.expires_at) ? input.expires_at : type && type.fixed_expiry ? type.fixed_expiry : addMonths(soldAt, months);
  // Gói giá 0đ (thẻ tặng) luôn là "Tặng": không hoa hồng, không tính tiền vào
  const saleType = price === 0 ? 'gift' : ['new', 'renewal', 'gift'].includes(input.sale_type) ? input.sale_type : 'new';
  const sellerId = user.role === 'staff' ? user.id : int(input.seller_id) || user.id;
  const { consultantId, share } = cardSplit(input, sellerId);
  const cm = cardCommission(price, saleType, sellerId, consultantId, share);
  const code = nextCode('cards', 'THE', 4);
  const r = db.prepare(`INSERT INTO cards(code,customer_id,card_type_id,name,price,value,sold_at,expires_at,seller_id,sale_type,commission,payment_method,note,created_by,consultant_id,seller_share,consultant_commission)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(code, customer.id, type ? type.id : null, str(input.name) || (type ? type.name : 'Thẻ trả trước'),
    price, value, soldAt, expires, sellerId, saleType, cm.commission, str(input.payment_method), str(input.note), user.id, consultantId, share, cm.consultant_commission);
  audit(user.id, 'sell_card', 'card', r.lastInsertRowid, { code, price, value, customer_id: customer.id, consultant_id: consultantId, seller_share: share });
  return cardRow(db.prepare('SELECT * FROM cards WHERE id=?').get(r.lastInsertRowid));
}

// ---------- Lượt làm (visit) ----------
function canEditVisit(user, v) {
  if (user.role !== 'staff') return true;
  return (v.created_by === user.id || v.main_staff_id === user.id) && v.date === today();
}

// Nhân viên sửa hóa đơn đã hoàn thành: chỉ phần ghi chú (tình trạng tóc, mong muốn, công thức, kết quả, hẹn lại, ghi chú)
const NOTE_FIELDS = ['hair_before', 'wish', 'formula', 'result', 'note', 'next_visit_date'];
function updateVisitNotes(input, user, existing) {
  if (!canEditVisit(user, existing)) throw new HttpError(403, 'Nhân viên chỉ sửa được ghi chú lượt của mình trong ngày. Nhờ quản lý sửa.');
  const row = {};
  for (const k of NOTE_FIELDS) row[k] = k === 'next_visit_date' ? (isDate(input[k]) ? input[k] : null) : str(input[k]);
  db.prepare(`UPDATE visits SET ${NOTE_FIELDS.map((k) => k + '=?').join(',')}, updated_at=? WHERE id=?`).run(...NOTE_FIELDS.map((k) => row[k]), new Date().toISOString(), existing.id);
  if (row.formula && row.formula !== existing.formula) db.prepare('UPDATE customers SET formula=?, formula_at=?, formula_by=? WHERE id=? AND (formula_at IS NULL OR formula_at<=?)').run(row.formula, existing.date, existing.main_staff_id, existing.customer_id, existing.date);
  audit(user.id, 'update_visit_notes', 'visit', existing.id, { code: existing.code, changes: require('./db').diffObj(existing, row, NOTE_FIELDS) });
}

// Hoa hồng từng dòng (Vinh chốt 26/11/2026): phần người phụ TRÍCH TỪ hoa hồng của dòng, cửa hàng không trả thêm.
//  - Hóa chất: phụ 5% (assistant_rate_chem) → vd nhuộm 15%: có phụ = chính 10% + phụ 5%; tự làm tự phụ = chính 15%.
//  - Dòng khác (gội…): phụ 3% (assistant_rate) trích từ HH dòng.
//  - Dòng CẮT (02/01/2027): 13%, có phụ → chính 10% + phụ 3%.
// items: { price, grp, commission_rate, staff_id (null = thợ chính), assistant_id (null = theo phụ chung, 0 = không phụ, >0 = phụ riêng) }
// Vinh 02/01/2027 (chốt cuối): dòng CẮT 13% – tự làm 13%, có phụ thì chính 10% + phụ 3% (trích từ dòng).
// Mọi nhóm: phần người phụ trích từ HH dòng. Để trống = không nhóm nào "phụ cộng thêm".
const ASST_EXTRA_GRPS = new Set();
const asstRateOf = (grp) => (grp === 'Hóa chất' ? num('assistant_rate_chem') : num('assistant_rate'));
function asstShare(grp, price, factor, base) {
  if (grp === 'Bán sản phẩm') return 0; // Vinh: HH bán sản phẩm 10% không chia người phụ
  const s = Math.round(price * factor * asstRateOf(grp));
  return ASST_EXTRA_GRPS.has(grp) ? s : Math.min(s, base);
}
function splitCommission(items, mainStaff, assistant, factor) {
  const on = (id) => { const u = id && db.prepare('SELECT commission_enabled FROM users WHERE id=?').get(id); return !!(u && u.commission_enabled); };
  let mainCommission = 0, assistantCommission = 0;
  for (const i of items) {
    const doer = i.staff_id || mainStaff;
    const base = Math.round(i.price * factor * (i.commission_rate || 0));
    const helper = i.assistant_id > 0 ? i.assistant_id : i.assistant_id === 0 ? null : assistant;
    let share = 0;
    if (helper && helper !== doer) share = asstShare(i.grp, i.price, factor, base);
    i.commission = on(doer) ? (ASST_EXTRA_GRPS.has(i.grp) ? base : base - share) : 0;
    i.asst_commission = 0;
    if (helper && helper !== doer && on(helper)) {
      if (i.assistant_id > 0) i.asst_commission = share; else assistantCommission += share;
    }
    if (!i.staff_id) mainCommission += i.commission;
  }
  return { mainCommission, assistantCommission };
}
// Tính lại hoa hồng các hóa đơn đã lưu (tháng chưa chốt lương) theo cách chia mới – không đổi tiền, dịch vụ, người làm
function recalcCommissions(from) {
  const locked = new Set(db.prepare('SELECT month FROM payroll_locks').all().map((r) => r.month));
  const vs = db.prepare("SELECT * FROM visits WHERE status='done' AND date>=?").all(from).filter((v) => !locked.has(v.date.slice(0, 7)));
  const items = db.prepare('SELECT * FROM visit_items WHERE visit_id=?');
  const upI = db.prepare('UPDATE visit_items SET commission=?, asst_commission=? WHERE id=?');
  const upV = db.prepare('UPDATE visits SET main_commission=?, assistant_commission=? WHERE id=?');
  let n = 0;
  db.transaction(() => {
    for (const v of vs) {
      const its = items.all(v.id).map((i) => ({ ...i }));
      const factor = v.subtotal > 0 ? Math.max(0, v.total - (v.surcharge || 0)) / v.subtotal : 0;
      const r = splitCommission(its, v.main_staff_id, v.assistant_id, factor);
      for (const i of its) upI.run(i.commission, i.asst_commission, i.id);
      upV.run(r.mainCommission, r.assistantCommission, v.id);
      n++;
    }
  })();
  return n;
}
function saveVisit(input, user, existing, opts = {}) {
  const isNew = !existing;
  // Phiếu lưu tạm hôm nay, chưa thu đồng nào: thu ngân nào cũng mở lại sửa + thanh toán được
  const pendingOpen = !isNew && existing.group_pay && existing.date === today() && !db.prepare('SELECT 1 FROM debt_payments WHERE visit_id=?').get(existing.id);
  if (!isNew && !pendingOpen && !canEditVisit(user, existing)) throw new HttpError(403, 'Nhân viên chỉ sửa được lượt của mình trong ngày. Nhờ quản lý sửa.');
  // Hóa đơn đã hoàn thành: chỉ quản lý trở lên sửa tiền (dịch vụ, giá, giảm giá, tip, thẻ, hình thức TT)
  if (!isNew && !pendingOpen && user.role === 'staff') throw new HttpError(403, 'Hóa đơn đã hoàn thành, chỉ quản lý sửa được tiền. Nhân viên chỉ sửa ghi chú.');
  const date = isDate(input.date) ? input.date : today();
  if (user.role === 'staff' && date !== today()) throw new HttpError(403, 'Nhân viên chỉ ghi lượt làm của ngày hôm nay');
  let customerId = int(input.customer_id) || null;
  if (customerId && !db.prepare('SELECT 1 FROM customers WHERE id=? AND deleted=0').get(customerId)) throw bad('Không tìm thấy khách hàng');
  if (!customerId) throw bad('Chọn khách hàng (hoặc tạo khách mới trước)');
  const mainStaff = int(input.main_staff_id) || null;
  if (!mainStaff) throw bad('Chọn thợ chính');
  const assistant = int(input.assistant_id) || null;
  const items = Array.isArray(input.items) ? input.items : [];
  if (!items.length) throw bad('Chọn ít nhất 1 dịch vụ');
  const lineAsst = (it) => (it.assistant_id === undefined || it.assistant_id === null || it.assistant_id === '' ? null : Math.max(0, int(it.assistant_id)));
  const svcStmt = db.prepare('SELECT * FROM services WHERE id=?');
  // Giảm riêng dòng: giá lưu = giá sau giảm → doanh số, hoa hồng, thưởng của dòng đó tự tính trên tiền thực thu, dòng khác giữ nguyên
  const lineDisc = (it, o) => { const d = Math.min(o.price, Math.max(0, int(it.disc) || 0)); return { ...o, price: o.price - d, list_price: d ? o.price : null, disc: d }; };
  const cleanItems = items.map((it) => {
    // Sản phẩm bán lẻ lấy từ kho: tên thật + số lượng, tính vào nhóm "Bán sản phẩm"
    if (it.material_id) {
      const m = db.prepare("SELECT * FROM materials WHERE id=? AND kind='retail'").get(int(it.material_id));
      if (!m) throw bad('Không tìm thấy sản phẩm trong kho');
      const qty = Math.max(1, int(it.qty) || 1);
      const ps = db.prepare("SELECT * FROM services WHERE grp='Bán sản phẩm' AND active=1 ORDER BY id LIMIT 1").get();
      const price = it.price != null && it.price !== '' ? int(it.price) : (m.sell_price || 0) * qty;
      if (price < 0) throw bad('Giá sản phẩm không hợp lệ');
      return lineDisc(it, { service_id: ps ? ps.id : null, name: m.name + (qty > 1 ? ' ×' + qty : ''), grp: 'Bán sản phẩm', price, commission_rate: ps ? ps.commission_rate : 0, material_id: m.id, qty, staff_id: int(it.staff_id) || null, assistant_id: lineAsst(it) });
    }
    const svc = it.service_id ? svcStmt.get(it.service_id) : null;
    const name = str(it.name) || (svc && svc.name);
    if (!name) throw bad('Dịch vụ thiếu tên');
    const price = it.price != null && it.price !== '' ? int(it.price) : svc ? svc.price : 0;
    if (price < 0) throw bad('Giá dịch vụ không hợp lệ');
    return lineDisc(it, { service_id: svc ? svc.id : null, name, grp: svc ? svc.grp : str(it.grp) || 'Khác', price, commission_rate: svc ? svc.commission_rate : (str(it.grp) === 'Gội & chăm sóc' ? 0.3 : 0), staff_id: int(it.staff_id) || null, assistant_id: lineAsst(it) });
  });
  const lineDiscTotal = cleanItems.reduce((s, i) => s + i.disc, 0);
  const subtotal = cleanItems.reduce((s, i) => s + i.price, 0);
  // Phụ thu có hạng mục: [{cat, amount}] → tổng = phụ thu. Không gửi hạng mục (sổ, bản cũ) → giữ số tổng, sửa không đổi số thì giữ hạng mục cũ
  let surchargeItems = null;
  let surcharge = Math.max(0, int(input.surcharge));
  if (Array.isArray(input.surcharge_items)) {
    const its = input.surcharge_items.map((x) => ({ cat: str(x && x.cat) || 'Khác', amount: Math.max(0, int(x && x.amount) || 0), note: str(x && x.note) || undefined })).filter((x) => x.amount > 0);
    surcharge = its.reduce((a, x) => a + x.amount, 0);
    surchargeItems = its.length ? JSON.stringify(its) : null;
  } else if (!isNew && existing.surcharge_items && (existing.surcharge || 0) === surcharge) surchargeItems = existing.surcharge_items;
  // Tiền ship / gửi hàng hộ khách: khách trả thêm (như tip), tiệm ứng trả ship → tự ghi phiếu chi; KHÔNG tính doanh số, hoa hồng
  const shipGiven = input.ship_fee !== undefined;
  const shipFee = shipGiven ? Math.max(0, int(input.ship_fee) || 0) : (!isNew ? existing.ship_fee || 0 : 0);
  const shipNote = shipFee ? (shipGiven ? str(input.ship_note) : existing.ship_note) : null;
  const SHIP_SRC = ['fund', 'owner', 'staff'];
  let shipSource = shipFee ? (SHIP_SRC.includes(input.ship_source) ? input.ship_source : (!isNew && existing.ship_source) || 'fund') : null;
  if (shipSource === 'owner' && !['owner', 'manager'].includes(user.role) && !(!isNew && existing.ship_source === 'owner')) shipSource = 'fund';
  let discount = Math.max(0, int(input.discount));
  // Người nhà chủ: tự giảm 50% khi ghi lượt mới chưa nhập giảm giá (lượt nhập từ sổ chỉ khi sổ không ghi tiền, giá theo bảng giá)
  const fam = db.prepare('SELECT owner_family FROM customers WHERE id=?').get(customerId);
  if (fam && fam.owner_family && isNew && !discount && (!opts.imported || /giá theo bảng giá/.test(str(input.note) || ''))) {
    discount = Math.round(cleanItems.reduce((s, i) => s + i.price, 0) * 0.5 / 1000) * 1000;
    input.discount_reason = 'Ưu đãi đặc biệt – giảm 50%';
  }
  if (discount > subtotal + surcharge) throw bad('Giảm giá lớn hơn tổng tiền');
  if ((discount > 0 || lineDiscTotal > 0) && !str(input.discount_reason) && !opts.imported) throw bad('Ghi lý do giảm giá');
  const total = subtotal + surcharge - discount;

  let cardId = int(input.card_id) || null;
  let cardPaid = Math.max(0, int(input.card_paid));
  if (!cardId) cardPaid = 0;
  if (cardId) {
    const card = db.prepare('SELECT * FROM cards WHERE id=?').get(cardId);
    // Thẻ tặng được phép cho người khác dùng (khách tặng lại bạn bè/người nhà); thẻ mua thì chỉ chủ thẻ dùng
    if (!card || (card.customer_id !== customerId && card.sale_type !== 'gift')) throw bad('Thẻ không thuộc khách này');
    const sameCard = !isNew && existing.card_id === cardId;
    if (card.status !== 'active' && !sameCard) throw bad('Thẻ đã đóng/hoàn');
    if (card.expires_at && card.expires_at < date && (isNew || existing.card_id !== cardId)) throw bad('Thẻ đã hết hạn ' + card.expires_at + ' — nhờ quản lý gia hạn');
    let bal = cardBalance(cardId);
    // Sửa lại lượt đã trừ thẻ: hoàn lại mọi khoản của lượt này (tiền trừ + phần dư thẻ tri ân đã bỏ) rồi tính lại
    if (sameCard) bal -= db.prepare('SELECT COALESCE(SUM(amount),0) s FROM card_txns WHERE visit_id=? AND card_id=?').get(existing.id, cardId).s;
    if (cardPaid === 0) cardPaid = Math.min(bal, total);
    if (cardPaid > bal) throw bad('Số dư thẻ chỉ còn ' + bal.toLocaleString('vi-VN') + 'đ');
    if (cardPaid > total) throw bad('Tiền trừ thẻ lớn hơn tổng tiền');
  }
  // Khách trả thiếu, hẹn trả sau: phần nợ không tính là tiền đã thu. Nợ đã trả rồi thì giữ nguyên.
  let debt = Math.max(0, int(input.debt) || 0);
  // Đã trả xong hoặc đã trả 1 phần → giữ nguyên số nợ (sửa qua Thu nợ)
  if (!isNew && (existing.debt_paid_at || db.prepare('SELECT 1 FROM debt_payments WHERE visit_id=?').get(existing.id))) debt = existing.debt || 0;
  // Người nhà trả chung: cả phần phải trả treo lại, thu 1 lần cho cả nhóm ở Thu ngân (pos group-pay)
  const groupPay = input.group_pay && (isNew || !(existing.debt_paid_at || db.prepare('SELECT 1 FROM debt_payments WHERE visit_id=?').get(existing.id))) ? 1 : 0;
  if (groupPay) debt = total - cardPaid;
  if (debt > total - cardPaid) throw bad('Số nợ lớn hơn số khách phải trả');
  const cashPaid = total - cardPaid - debt;
  const methods = getSettings().payment_methods.split(',').map((s) => s.trim());
  const pm = str(input.payment_method);
  const shipMethod = shipFee ? (pm || str(input.ship_method) || (!isNew && existing.ship_method) || methods.find((m) => /mặt/i.test(m)) || 'Tiền mặt') : null;
  if (shipFee && !opts.imported && !pm && cashPaid <= 0 && !str(input.ship_method)) throw bad('Chọn hình thức khách trả tiền ship');
  if (!opts.imported) {
    // Lượt nhập từ Excel cũ không ghi hình thức TT → cho sửa (tip, giá…) mà không bắt chọn lại
    if (cashPaid > 0 && !pm && (isNew || existing.payment_method || !existing.import_ref)) throw bad('Chọn hình thức thanh toán');
    if (pm && !methods.includes(pm)) throw bad('Hình thức thanh toán không hợp lệ');
  }
  // Trả 2 cách: phần thứ 2 (VD chuyển khoản) nằm trong số khách trả, phần còn lại theo hình thức chính
  let pay2Method = str(input.pay2_method), pay2Amount = Math.max(0, int(input.pay2_amount) || 0);
  if (!pay2Method || !pay2Amount || cashPaid <= 0) { pay2Method = null; pay2Amount = 0; }
  else {
    if (!methods.includes(pay2Method)) throw bad('Hình thức trả thứ 2 không hợp lệ');
    if (pay2Method === pm) throw bad('Hình thức thứ 2 phải khác hình thức chính');
    if (pay2Amount >= cashPaid) throw bad('Số trả cách thứ 2 phải nhỏ hơn số khách trả ' + cashPaid.toLocaleString('vi-VN') + 'đ');
  }

  // Khách mượn tiền mặt của tiệm, chuyển khoản trả gộp (đổi tiền): không phải doanh thu, chỉ trừ két tiền mặt
  const cashLent = Math.max(0, int(input.cash_lent) || 0);
  if (cashLent && !opts.imported) {
    const cashM = methods.find((m) => /mặt/i.test(m));
    const nonCash = (cashPaid > 0 && pm && pm !== cashM) || (pay2Method && pay2Method !== cashM) || input.group_pay;
    if (!nonCash) throw bad('Khách mượn tiền mặt thì phải trả bằng chuyển khoản / quẹt thẻ');
  }

  // Hoa hồng tính trên tiền dịch vụ sau giảm giá, không gồm phụ thu (phụ thu chia riêng bên dưới)
  const serviceNet = Math.max(0, total - surcharge);
  const factor = subtotal > 0 ? serviceNet / subtotal : 0;
  const staffStmt = db.prepare('SELECT commission_enabled FROM users WHERE id=?');
  const ms = staffStmt.get(mainStaff);
  if (!ms) throw bad('Thợ chính không tồn tại');
  // Từng dòng dịch vụ có thể do người khác làm (vd thợ chính cắt, Thu gội): hoa hồng dòng đó tính cho người làm
  for (const i of cleanItems) {
    if (i.staff_id === mainStaff) i.staff_id = null;
    if (i.staff_id && !staffStmt.get(i.staff_id)) throw bad('Người làm dịch vụ không tồn tại');
    if (i.assistant_id && i.assistant_id === assistant) i.assistant_id = null;
    if (i.assistant_id && i.assistant_id === (i.staff_id || mainStaff)) i.assistant_id = 0;
    if (i.assistant_id > 0 && !staffStmt.get(i.assistant_id)) throw bad('Người phụ của dòng không tồn tại');
  }
  const as = assistant ? staffStmt.get(assistant) : null;
  if (assistant && !as) throw bad('Người phụ không tồn tại');
  const { mainCommission, assistantCommission } = splitCommission(cleanItems, mainStaff, assistant, factor);
  const sc = surchargeSplit(surcharge, !!assistant);

  const row = {
    customer_id: customerId, date, time: str(input.time), main_staff_id: mainStaff, assistant_id: assistant,
    subtotal, surcharge, discount, discount_reason: str(input.discount_reason), total, line_disc: lineDiscTotal,
    card_id: cardId, card_paid: cardPaid, cash_paid: cashPaid, payment_method: cashPaid > 0 ? pm : null, pay2_method: pay2Method, pay2_amount: pay2Amount, debt, group_pay: groupPay, cash_lent: cashLent,
    tip: Math.max(0, int(input.tip)), tip_private: Math.max(0, int(input.tip_private)),
    tip_private_to: int(input.tip_private) > 0 ? int(input.tip_private_to) || mainStaff : null, main_commission: mainCommission, assistant_commission: assistantCommission,
    surcharge_main: sc.main, surcharge_assist: sc.assist,
    surcharge_items: surchargeItems, ship_fee: shipFee, ship_note: shipNote, ship_source: shipSource, ship_method: shipMethod,
    hair_before: str(input.hair_before), wish: str(input.wish), formula: str(input.formula), result: str(input.result),
    note: str(input.note), next_visit_date: isDate(input.next_visit_date) ? input.next_visit_date : null,
  };

  const oldServices = isNew ? null : db.prepare('SELECT name FROM visit_items WHERE visit_id=? ORDER BY id').all(existing.id).map((x) => x.name).join(' + ');
  const tx = db.transaction(() => {
    let id;
    if (isNew) {
      row.code = nextCode('visits', 'L', 5);
      row.created_by = user.id;
      row.import_ref = input.import_ref || null;
      const cols = Object.keys(row);
      id = db.prepare(`INSERT INTO visits(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c])).lastInsertRowid;
    } else {
      id = existing.id;
      row.updated_at = new Date().toISOString();
      const cols = Object.keys(row);
      db.prepare(`UPDATE visits SET ${cols.map((c) => c + '=?').join(',')} WHERE id=?`).run(...cols.map((c) => row[c]), id);
      db.prepare('DELETE FROM visit_items WHERE visit_id=?').run(id);
      db.prepare('DELETE FROM card_txns WHERE visit_id=?').run(id);
    }
    const ins = db.prepare('INSERT INTO visit_items(visit_id,service_id,name,grp,price,commission_rate,material_id,qty,staff_id,commission,assistant_id,asst_commission,list_price,disc) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const i of cleanItems) ins.run(id, i.service_id, i.name, i.grp, i.price, i.commission_rate, i.material_id || null, i.qty || null, i.staff_id || null, i.commission, i.assistant_id, i.asst_commission, i.list_price || null, i.disc || 0);
    // Hóa chất đã dùng + sản phẩm bán → trừ kho, tính giá cốt lượt
    if (!opts.imported) require('./stock').applyVisit(id, date, cleanItems, Array.isArray(input.materials) ? input.materials : null, user);
    if (cardId && cardPaid > 0) {
      const owner = db.prepare('SELECT customer_id FROM cards WHERE id=?').get(cardId).customer_id;
      const forName = owner !== customerId ? db.prepare('SELECT name FROM customers WHERE id=?').get(customerId).name : null;
      db.prepare('INSERT INTO card_txns(card_id,visit_id,amount,note,created_by) VALUES (?,?,?,?,?)').run(cardId, id, -cardPaid, forName ? 'Dùng cho ' + forName + ' (được tặng lại)' : 'Dùng cho lượt làm', user.id);
      closeGiftAfterUse(cardId, id, user.id);
    }
    if (!isNew && existing.card_id && existing.card_id !== cardId) reopenGift(existing.card_id);
    // Thu tiền ở trang nào cũng tự gắn vào lịch hẹn cùng ngày của khách (chưa có hóa đơn) → lịch không còn treo "chờ" để thu lần 2
    if (isNew && !input.appointment_id && !opts.imported && customerId) {
      const ap = db.prepare(`SELECT a.id FROM appointments a LEFT JOIN visits v ON v.id=a.visit_id AND v.status='done'
        WHERE a.customer_id=? AND a.date=? AND a.status IN ('booked','arrived','done') AND v.id IS NULL ORDER BY a.time, a.id LIMIT 1`).get(customerId, date);
      if (ap) input.appointment_id = ap.id;
    }
    require('./ship').syncExpense(id, user);
    if (input.appointment_id) {
      db.prepare("UPDATE appointments SET status='done', visit_id=?, customer_id=?, guest_name=NULL, guest_phone=NULL WHERE id=?").run(id, customerId, int(input.appointment_id));
    }
    // Hồ sơ khách: chưa có thợ phụ trách → gán thợ chính; công thức mới nhất → thành công thức của khách
    db.prepare('UPDATE customers SET staff_id=? WHERE id=? AND staff_id IS NULL').run(mainStaff, customerId);
    if (row.formula) db.prepare("UPDATE customers SET formula=?, formula_at=?, formula_by=? WHERE id=? AND (formula_at IS NULL OR formula_at<=?)")
      .run(row.formula, date, mainStaff, customerId, date);
    audit(user.id, isNew ? 'create_visit' : 'update_visit', 'visit', id,
      isNew ? { total, cash_paid: cashPaid, card_paid: cardPaid } : { code: existing.code, changes: {
        ...diffObj(existing, row, ['date', 'time', 'customer_id', 'main_staff_id', 'assistant_id', 'surcharge', 'discount', 'discount_reason', 'total', 'card_paid', 'cash_paid', 'payment_method', 'tip', 'tip_private', 'tip_private_to', 'ship_fee', 'ship_note', 'formula', 'result', 'note']),
        ...diffObj({ services: oldServices }, { services: cleanItems.map((i) => i.name + (i.staff_id ? ' (' + i.staff_id + ')' : '')).join(' + ') }) } });
    return id;
  });
  return tx();
}

// Vinh 03/12: phụ thu tính theo TỪNG DÒNG dịch vụ (chia theo giá dòng, không tính dòng bán sản phẩm),
// phần thợ của dòng nào thì thợ chính + phụ CỦA DÒNG ĐÓ chia (có phụ thì chia đôi) – không dồn cho người nhận khách.
function lineSurcharge(v, items) {
  const out = new Map();
  if (!(v.surcharge > 0) || !items.length) return out;
  const svc = items.filter((i) => i.grp !== 'Bán sản phẩm');
  const base = svc.length ? svc : items;
  const sumP = base.reduce((a, i) => a + (Number(i.price) || 0), 0);
  const staffAll = surchargeSplit(v.surcharge, false).main;
  let leftFull = v.surcharge, leftStaff = staffAll;
  base.forEach((i, k) => {
    const last = k === base.length - 1;
    const w = sumP > 0 ? (Number(i.price) || 0) / sumP : 1 / base.length;
    const full = last ? leftFull : Math.round(v.surcharge * w);
    const staff = last ? leftStaff : Math.round(staffAll * w);
    leftFull -= full; leftStaff -= staff;
    const doer = i.staff_id || v.main_staff_id;
    const helper = i.assistant_id > 0 ? i.assistant_id : i.assistant_id === 0 ? null : v.assistant_id;
    const assist = helper && helper !== doer ? Math.floor(staff / 2) : 0;
    out.set(i.id, { full, staff, doer, doer_sc: staff - assist, helper: assist ? helper : null, asst_sc: assist });
  });
  return out;
}
// Vinh 02/01/2027: từ tháng surcharge_tip_from, phần phụ thu của nhân viên trả MÙNG 5 cùng tip (trang Chia tip), không cộng vào hoa hồng / Bảng lương
function surchargeWithTip(from) {
  const m = String(getSettings().surcharge_tip_from || '').slice(0, 7);
  return /^\d{4}-\d{2}$/.test(m) && String(from || '').slice(0, 7) >= m;
}
// Phụ thu: cửa hàng giữ surcharge_salon_rate (mặc định 33%), phần còn lại cho thợ làm lượt: có người phụ thì chia đôi
function surchargeSplit(surcharge, hasAssistant) {
  if (!(surcharge > 0)) return { salon: 0, main: 0, assist: 0 };
  const raw = getSettings().surcharge_salon_rate;
  const rate = raw === undefined || raw === '' ? 0.33 : Math.min(1, Math.max(0, Number(raw) || 0));
  const staff = surcharge - Math.round(surcharge * rate);
  const assist = hasAssistant ? Math.floor(staff / 2) : 0;
  return { salon: surcharge - staff, main: staff - assist, assist };
}

function deleteVisit(id, reason, user) {
  const v = db.prepare("SELECT * FROM visits WHERE id=? AND status='done'").get(id);
  if (!v) throw new HttpError(404, 'Không tìm thấy lượt làm');
  if (!str(reason)) throw bad('Ghi lý do xóa');
  db.transaction(() => {
    db.prepare("UPDATE visits SET status='deleted', delete_reason=?, updated_at=? WHERE id=?").run(str(reason), new Date().toISOString(), id);
    db.prepare('DELETE FROM card_txns WHERE visit_id=?').run(id);
    if (v.card_id) reopenGift(v.card_id);
    require('./stock').clearVisit(id);
    require('./ship').removeExpense(id);
    audit(user.id, 'delete_visit', 'visit', id, { reason, total: v.total, cash_paid: v.cash_paid, date: v.date });
  })();
}

// 1 khách 1 ngày: dịch vụ hóa chất (uốn, nhuộm…) đã có trong hóa đơn khác cùng ngày → nghi ghi 2 lần
function sameDayDupService(customerId, date, items, exceptId) {
  if (!customerId || !date) return null;
  const ids = (items || []).map((i) => Number(i.service_id)).filter(Boolean);
  if (!ids.length) return null;
  const chem = new Set(db.prepare(`SELECT id FROM services WHERE grp='Hóa chất' AND id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => r.id));
  if (!chem.size) return null;
  return db.prepare(`SELECT v.id, v.code, v.time, vi.name, u.full_name staff_name FROM visits v JOIN visit_items vi ON vi.visit_id=v.id LEFT JOIN users u ON u.id=COALESCE(vi.staff_id, v.main_staff_id)
    WHERE v.status='done' AND v.customer_id=? AND v.date=? AND v.id<>? AND vi.service_id IN (${[...chem].map(() => '?').join(',')}) LIMIT 1`).get(customerId, date, exceptId || 0, ...chem) || null;
}
function getVisit(id) {
  const v = db.prepare(`SELECT v.*, c.name customer_name, c.code customer_code, c.phone customer_phone,
      m.full_name main_staff_name, a.full_name assistant_name, cd.code card_code, cd.sale_type card_sale_type
    FROM visits v LEFT JOIN customers c ON c.id=v.customer_id LEFT JOIN users m ON m.id=v.main_staff_id
    LEFT JOIN users a ON a.id=v.assistant_id LEFT JOIN cards cd ON cd.id=v.card_id WHERE v.id=?`).get(id);
  if (!v) return null;
  v.items = db.prepare('SELECT vi.*, u.full_name staff_name, a.full_name assistant_name FROM visit_items vi LEFT JOIN users u ON u.id=vi.staff_id LEFT JOIN users a ON a.id=vi.assistant_id WHERE vi.visit_id=? ORDER BY vi.id').all(id);
  v.photos = db.prepare('SELECT id,kind,created_at FROM photos WHERE visit_id=? ORDER BY id').all(id);
  v.materials = require('./stock').visitMaterials(id);
  v.warranties = require('./warranty').forVisit(v);
  if (v.debt > 0 || v.debt_paid_at) { v.debt_history = require('./debts').history(id); v.debt_left = require('./debts').left(v); }
  return v;
}

// Vinh 26/11: chỉ Lãnh đạo xem tiền lượt của người khác + giá cốt; quản lý / nhân viên chỉ thấy lượt của mình.
function maskVisitMoney(v, user) {
  if (user.role === 'owner') return v;
  // Nhân viên không bao giờ thấy giá cốt / giá nhập hóa chất
  v = { ...v, cost: null, materials: v.materials ? v.materials.map((m) => ({ ...m, unit_cost: null })) : v.materials };
  if (v.main_staff_id === user.id || v.assistant_id === user.id || (v.items || []).some((i) => i.staff_id === user.id || i.assistant_id === user.id)) return v;
  const out = { ...v };
  for (const k of ['subtotal', 'surcharge', 'discount', 'total', 'card_paid', 'cash_paid', 'pay2_amount', 'debt', 'tip', 'tip_private', 'main_commission', 'assistant_commission', 'surcharge_main', 'surcharge_assist', 'debt_left']) out[k] = null;
  delete out.debt_history;
  if (out.items) out.items = out.items.map((i) => ({ ...i, price: null }));
  out.masked = true;
  return out;
}

// ---------- Báo cáo doanh số ----------
// Vinh 26/11: khách còn nợ / chưa trả → phần chưa trả TREO, chưa tính doanh số + hoa hồng cho thợ.
// Khách trả trong kỳ → tính; trả sang kỳ sau → cộng vào kỳ trả (dòng "thu nợ kỳ trước").
const PINK = /CHƯA THANH TOÁN/;
function heldAmount(v, asOf) {
  if (!(v.total > 0)) return 0;
  const pink = !v.payment_method && PINK.test(v.note || '') ? v.cash_paid || 0 : 0;
  // Nợ: trả từng phần → phần đã trả đến ngày asOf thôi treo; trả hết trước asOf → không treo
  const debt = v.debt > 0 && (!v.debt_paid_at || v.debt_paid_at > asOf) ? Math.max(0, v.debt - require('./debts').paid(v.id, asOf)) : 0;
  return Math.min(v.total, pink + debt);
}
function salesReport(from, to, user, tap) {
  // tap(kind, userId, amount, ctx): báo từng khoản hoa hồng cộng cho ai (bảng HH theo dịch vụ dùng – số luôn khớp trang Doanh số)
  const T = typeof tap === 'function' ? tap : null;
  const visits = db.prepare("SELECT * FROM visits WHERE status='done' AND date BETWEEN ? AND ?").all(from, to);
  // Lượt kỳ trước, khách trả nợ trong kỳ này → cộng phần nợ đó vào kỳ này
  // (trả từng phần: chỉ cộng số đã trả trong kỳ)
  const PAID_IN = "(SELECT SUM(p.amount) FROM debt_payments p WHERE p.visit_id=v.id AND p.kind='pay' AND p.date BETWEEN ? AND ?)";
  const late = db.prepare(`SELECT v.*, ${PAID_IN} paid_in, (SELECT MAX(p.date) FROM debt_payments p WHERE p.visit_id=v.id AND p.kind='pay' AND p.date BETWEEN ? AND ?) paid_last
    FROM visits v WHERE v.status='done' AND v.date<? AND v.debt>0 AND ${PAID_IN} > 0`).all(from, to, from, to, from, from, to);
  const items = db.prepare(`SELECT vi.*, v.main_staff_id FROM visit_items vi JOIN visits v ON v.id=vi.visit_id
    WHERE v.status='done' AND (v.date BETWEEN ? AND ? OR (v.date<? AND v.debt>0 AND ${PAID_IN} > 0))`).all(from, to, from, from, to);
  const itemVisits = new Set(items.map((i) => i.visit_id));
  const scOf = new Map(); // phụ thu từng dòng
  { const byV = new Map(); for (const i of items) { if (!byV.has(i.visit_id)) byV.set(i.visit_id, []); byV.get(i.visit_id).push(i); }
    for (const v of visits.concat(late)) if (v.surcharge > 0 && byV.has(v.id)) for (const [k, x] of lineSurcharge(v, byV.get(v.id))) scOf.set(k, x); }
  const fOf = new Map();
  for (const v of visits) fOf.set(v.id, v.total > 0 ? 1 - heldAmount(v, to) / v.total : 1);
  for (const v of late) fOf.set(v.id, v.total > 0 ? Math.min(1, (v.paid_in || 0) / v.total) : 0);
  const inRange = new Set(visits.map((v) => v.id));
  const cnameH = db.prepare('SELECT name, phone FROM customers WHERE id=?');
  const users = db.prepare('SELECT id, full_name, role, active, level FROM users ORDER BY id').all();
  const per = new Map(users.map((u) => [u.id, {
    user_id: u.id, name: u.full_name, level: u.level, active: u.active, main_count: 0, assist_count: 0, surcharge_share: 0,
    by_group: { 'Cắt': 0, 'Gội & chăm sóc': 0, 'Hóa chất': 0, 'Bán sản phẩm': 0, 'Khác': 0 },
    sales: 0, gift_sales: 0, family_sales: 0, prod_net: 0, prod_excl: 0, product_commission: 0, assist_sales: 0, main_commission: 0, assistant_commission: 0, tip: 0,
    cards_count: 0, cards_amount: 0, card_commission: 0, total_commission: 0, hold_sales: 0, hold_list: [], late_sales: 0, late_list: [],
    cut_base: 0, cut_comm: 0, cut_asst: 0, // HH cắt bậc thang (Bảng lương): DS cắt tự làm tính HH, HH cắt đang tính theo dòng, phần trích cho người phụ
  }]));
  const vById = new Map(visits.concat(late).map((v) => [v.id, v]));
  // Thẻ tri ân 1tr (chi phí cửa hàng): từ 17/12 KHÔNG tính hoa hồng phần trả bằng thẻ tri ân, và KHÔNG tính vào doanh số tổng để xét thưởng/hệ số
  const giftIds = new Set(db.prepare("SELECT id FROM cards WHERE sale_type='gift'").all().map((c) => c.id));
  const worksIds = new Set(db.prepare('SELECT id FROM users WHERE works<>0').all().map((u) => u.id));
  const famIds = new Set(db.prepare('SELECT id FROM customers WHERE owner_family=1').all().map((c) => c.id));
  // Lượt của người nhà chủ: không tính doanh số tổng xét thưởng (để riêng cột "người nhà"), thẻ tri ân thì tách theo tỷ lệ
  const giftRate = (v) => (famIds.has(v.customer_id) ? 0 : v.card_id && giftIds.has(v.card_id) && v.total > 0 ? Math.min(1, v.card_paid / v.total) : 0);
  const famRate = (v) => (famIds.has(v.customer_id) ? 1 : 0);
  const giftByGroup = {};
  let productTotal = 0; // tiền bán sản phẩm (dòng nhóm "Bán sản phẩm") – tách khỏi DS dịch vụ tại tiệm
  // Thợ chính trên phiếu có thể chỉ là người nhận khách: chỉ tính 1 lượt cho họ nếu có làm ít nhất 1 dòng
  const mainDid = new Set(items.filter((i) => !i.staff_id || i.staff_id === i.main_staff_id).map((i) => i.visit_id));
  for (const v of visits.concat(late)) {
    const f = fOf.get(v.id), cur = inRange.has(v.id);
    // Vinh 17/12: hoa hồng CHỈ tính trên tiền thực thu → bỏ phần trả bằng thẻ tri ân (phần khách nợ đã treo qua f)
    const fc = f * (1 - giftRate(v));
    const m = per.get(v.main_staff_id);
    if (m) {
      if (cur && mainDid.has(v.id)) m.main_count++;
      m.sales += v.total * f; m.gift_sales += v.total * giftRate(v) * f; m.family_sales += v.total * famRate(v) * f; m.main_commission += (v.main_commission || 0) * fc; if (!itemVisits.has(v.id)) m.surcharge_share += (v.surcharge_main || 0) * fc;
      if (T) { T('main', v.main_staff_id, (v.main_commission || 0) * fc, { v }); if (!itemVisits.has(v.id)) T('sc', v.main_staff_id, (v.surcharge_main || 0) * fc, { v }); }
      if (cur) m.tip += v.tip;
      const c = (cur && f < 1) || !cur ? cnameH.get(v.customer_id) || {} : null;
      if (cur && f < 1) { const amt = Math.round(v.total * (1 - f)); m.hold_sales += amt; m.hold_list.push({ id: v.id, code: v.code, date: v.date, customer_id: v.customer_id, name: c.name, phone: c.phone, amount: amt }); }
      if (!cur) { const amt = Math.round(v.total * f); m.late_sales += amt; m.late_list.push({ id: v.id, code: v.code, date: v.date, paid_at: v.paid_last || v.debt_paid_at, customer_id: v.customer_id, name: c.name, amount: amt }); }
    }
    const tp = cur && v.tip_private ? per.get(v.tip_private_to) : null;
    if (tp) tp.tip += v.tip_private;
    const a = per.get(v.assistant_id);
    if (a) { if (cur) a.assist_count++; a.assist_sales += v.total * f; a.assistant_commission += (v.assistant_commission || 0) * fc; if (!itemVisits.has(v.id)) a.surcharge_share += (v.surcharge_assist || 0) * fc;
      if (T) { T('asst', v.assistant_id, (v.assistant_commission || 0) * fc, { v }); if (!itemVisits.has(v.id)) T('sc', v.assistant_id, (v.surcharge_assist || 0) * fc, { v }); } }
  }
  const helped = new Set();
  for (const i of items) {
    const v = vById.get(i.visit_id);
    const m = per.get(i.staff_id || i.main_staff_id);
    if (!m || !v) continue;
    const kf = fOf.get(v.id) ?? 1;
    const kc = kf * (1 - giftRate(v)); // hệ số hoa hồng: đã trừ phần thẻ tri ân
    const f = v.subtotal > 0 ? Math.max(0, v.total - v.surcharge) / v.subtotal : 0;
    const net = Math.round(i.price * f * kf);
    // Bậc thang HH cắt (Vinh 02/01/2027, anh Trường): gom DS cắt của người làm dòng (đã bỏ phần thẻ tri ân, phần treo), HH cắt dòng đang tính và phần người phụ được trích
    if (i.grp === 'Cắt') {
      m.cut_base += net * (1 - giftRate(v)); m.cut_comm += (i.commission || 0) * kc;
      const doer = i.staff_id || i.main_staff_id;
      const helper = i.assistant_id > 0 ? i.assistant_id : i.assistant_id === 0 ? null : v.assistant_id;
      if (helper && helper !== doer) m.cut_asst += (i.assistant_id > 0 ? i.asst_commission || 0 : Math.min(Math.round(i.price * f * num('assistant_rate')), Math.round(i.price * f * (i.commission_rate || 0)))) * kc;
    }
    const sc = scOf.get(i.id);
    if (sc) {
      const d = per.get(sc.doer); if (d) { d.surcharge_share += sc.doer_sc * kc; if (T) T('sc', sc.doer, sc.doer_sc * kc, { v, i }); }
      const hp = sc.helper && per.get(sc.helper); if (hp) { hp.surcharge_share += sc.asst_sc * kc; if (T) T('sc', sc.helper, sc.asst_sc * kc, { v, i }); }
    }
    const scFull = sc ? Math.round(sc.full * kf) : 0; // doanh số phần phụ thu của dòng → theo người làm dòng
    const g = m.by_group[i.grp] != null ? i.grp : 'Khác';
    m.by_group[g] += net;
    // Bán sản phẩm: doanh số riêng, KHÔNG tính vào DS dịch vụ / DS tính thưởng (chỉ hưởng % HH sản phẩm)
    if (g === 'Bán sản phẩm') productTotal += net;
    if (g === 'Bán sản phẩm') { m.prod_net += net; m.prod_excl += net * (giftRate(v) + famRate(v)); m.product_commission += (i.commission || 0) * kc; }
    const gr = giftRate(v);
    if (gr) giftByGroup[g] = (giftByGroup[g] || 0) + Math.round(net * gr);
    // Dòng do người khác (không phải thợ chính) làm: doanh số + hoa hồng dòng đó chuyển sang người làm
    if (i.staff_id && i.staff_id !== i.main_staff_id) {
      const main = per.get(i.main_staff_id);
      const fr = famRate(v);
      if (main) { main.sales -= net + scFull; main.gift_sales -= net * gr; main.family_sales -= net * fr; }
      // Phần treo (khách chưa trả) của dòng này cũng chuyển sang người làm dòng → họ thấy để đòi
      const heldLine = inRange.has(v.id) && kf < 1 ? Math.round(i.price * f * (1 - kf)) : 0;
      if (heldLine > 0) {
        const c = cnameH.get(v.customer_id) || {};
        if (main) { main.hold_sales -= heldLine; const e = main.hold_list.find((h) => h.id === v.id); if (e) { e.amount -= heldLine; if (e.amount <= 0) main.hold_list.splice(main.hold_list.indexOf(e), 1); } }
        m.hold_sales += heldLine;
        const e2 = m.hold_list.find((h) => h.id === v.id);
        if (e2) e2.amount += heldLine; else m.hold_list.push({ id: v.id, code: v.code, date: v.date, customer_id: v.customer_id, name: c.name, phone: c.phone, amount: heldLine });
      }
      m.sales += net + scFull; m.gift_sales += net * gr; m.family_sales += net * fr; m.main_commission += (i.commission || 0) * kc; if (T) T('line', i.staff_id, (i.commission || 0) * kc, { v, i });
      if (!helped.has(v.id + ':' + i.staff_id)) { helped.add(v.id + ':' + i.staff_id); if (inRange.has(v.id)) m.main_count++; }
    }
    // Người phụ riêng của dòng
    const la = i.assistant_id > 0 && per.get(i.assistant_id);
    if (la) {
      la.assist_sales += net; la.assistant_commission += (i.asst_commission || 0) * kc; if (T) T('lasst', i.assistant_id, (i.asst_commission || 0) * kc, { v, i });
      if (!helped.has(v.id + ':a' + i.assistant_id)) { helped.add(v.id + ':a' + i.assistant_id); if (i.assistant_id !== v.assistant_id && inRange.has(v.id)) la.assist_count++; }
    }
  }
  const cards = db.prepare("SELECT * FROM cards WHERE status!='refunded' AND sold_at BETWEEN ? AND ?").all(from, to);
  for (const c of cards) {
    const sh = c.consultant_id ? c.seller_share : 100;
    const s = per.get(c.seller_id);
    if (s) { if (c.price > 0) s.cards_count++; s.cards_amount += Math.round((c.price * sh) / 100); s.card_commission += c.commission; if (T) T('card', c.seller_id, c.commission, { c }); }
    const k = c.consultant_id && per.get(c.consultant_id);
    if (k) { if (c.price > 0) k.cards_count++; k.cards_amount += c.price - Math.round((c.price * sh) / 100); k.card_commission += c.consultant_commission; if (T) T('card', c.consultant_id, c.consultant_commission, { c }); }
  }
  const scTip = surchargeWithTip(from);
  let rows = [...per.values()].map((r) => ({ ...r, sales: Math.round(r.sales), assist_sales: Math.round(r.assist_sales), main_commission: Math.round(r.main_commission), assistant_commission: Math.round(r.assistant_commission),
      surcharge_share: Math.round(r.surcharge_share), product_commission: Math.round(r.product_commission), cut_base: Math.round(r.cut_base), cut_comm: Math.round(r.cut_comm), cut_asst: Math.round(r.cut_asst),
      gift_sales: Math.round(r.gift_sales), family_sales: Math.round(r.family_sales), product_sales: r.prod_net, service_sales: Math.round(r.sales) - r.prod_net,
      // DS tính thưởng (nhân hệ số) = chỉ DS DỊCH VỤ tự làm − thẻ tri ân − người nhà. Không gồm: bán sản phẩm, bán thẻ, DS làm phụ
      bonus_sales: Math.round(r.sales) - r.prod_net - Math.round(r.gift_sales) - Math.round(r.family_sales) + Math.round(r.prod_excl),
      total_commission: Math.round(r.main_commission) + Math.round(r.assistant_commission) + r.card_commission + (scTip ? 0 : Math.round(r.surcharge_share)) }))
    .filter((r) => (r.active && worksIds.has(r.user_id)) || r.main_count || r.assist_count || r.cards_count)
    // Vinh 26/11: Trường (Director) luôn đứng đầu, còn lại ai doanh số cao đứng trước
    .sort((a, b) => (b.level === 'Director') - (a.level === 'Director') || (b.sales + b.assist_sales + b.cards_amount) - (a.sales + a.assist_sales + a.cards_amount) || a.user_id - b.user_id);
  const giftCards = new Set(db.prepare("SELECT id FROM cards WHERE sale_type='gift'").all().map((c) => c.id));
  const summary = {
    visits: visits.length,
    service_sales: visits.reduce((s, v) => s + v.total, 0),
    paid_by_card: visits.reduce((s, v) => s + v.card_paid, 0),
    family_sales: visits.reduce((s, v) => s + (famIds.has(v.customer_id) ? v.total : 0), 0),
    paid_by_gift: visits.reduce((s, v) => s + (v.card_id && giftCards.has(v.card_id) ? v.card_paid : 0), 0),
    // Ô hồng trên sổ (khách chưa trả) → vẫn là doanh số đã làm, nhưng CHƯA phải tiền vào; trả rồi (chọn hình thức TT) thì tính
    unpaid: visits.reduce((s, v) => s + (!v.payment_method && /CHƯA THANH TOÁN/.test(v.note || '') ? v.cash_paid : 0), 0),
    service_cash: visits.reduce((s, v) => s + (!v.payment_method && /CHƯA THANH TOÁN/.test(v.note || '') ? 0 : v.cash_paid), 0),
    card_sales: cards.reduce((s, c) => s + c.price, 0),
    tips: visits.reduce((s, v) => s + v.tip, 0),
    discounts: visits.reduce((s, v) => s + v.discount + (v.line_disc || 0), 0),
    by_method: {},
    by_day: {},
    gift_by_group: giftByGroup,
  };
  for (const v of visits) {
    if (v.cash_paid > 0) {
      const k = v.payment_method || 'Chưa ghi', p2 = v.pay2_method && v.pay2_amount ? v.pay2_amount : 0;
      summary.by_method[k] = (summary.by_method[k] || 0) + v.cash_paid - p2;
      if (p2) summary.by_method[v.pay2_method] = (summary.by_method[v.pay2_method] || 0) + p2;
    }
    summary.by_day[v.date] = (summary.by_day[v.date] || 0) + v.total;
  }
  for (const c of cards) { const k = c.payment_method || 'Chưa ghi'; summary.by_method[k] = (summary.by_method[k] || 0) + c.price; }
  // Nợ: lượt trong kỳ còn nợ → chưa thu; nợ trả trong kỳ (của lượt bất kỳ ngày nào) → tiền vào ngày trả
  const D = require('./debts');
  const leftOf = new Map(visits.filter((v) => v.debt > 0 && !v.debt_paid_at).map((v) => [v.id, D.left(v)]));
  summary.debt_open = [...leftOf.values()].reduce((s, x) => s + x, 0);
  summary.unpaid += summary.debt_open;
  // Nguồn số "chưa thu": từng lượt (ô hồng trên sổ = cả lượt chưa trả; ghi nợ = phần còn nợ)
  const cname = db.prepare('SELECT name, phone FROM customers WHERE id=?');
  summary.unpaid_list = visits.filter((v) => (!v.payment_method && /CHƯA THANH TOÁN/.test(v.note || '') && v.cash_paid) || leftOf.get(v.id) > 0)
    .map((v) => { const c = cname.get(v.customer_id) || {}; const pink = !v.payment_method && /CHƯA THANH TOÁN/.test(v.note || '') && v.cash_paid > 0;
      return { id: v.id, code: v.code, date: v.date, time: v.time, customer_id: v.customer_id, name: c.name, phone: c.phone, total: v.total,
        amount: (pink ? v.cash_paid : 0) + (leftOf.get(v.id) || 0), paid_part: v.debt > 0 && !v.debt_paid_at ? v.debt - (leftOf.get(v.id) || 0) : 0, kind: pink ? 'Sổ ghi chưa thanh toán (ô hồng)' : 'Ghi nợ trên app', staff: (per.get(v.main_staff_id) || {}).name }; })
    .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
  const repaid = db.prepare(`SELECT p.amount, p.method m FROM debt_payments p JOIN visits v ON v.id=p.visit_id
    WHERE v.status='done' AND p.kind='pay' AND p.date BETWEEN ? AND ?`).all(from, to);
  summary.debt_in = repaid.reduce((s, r) => s + r.amount, 0);
  summary.service_cash += summary.debt_in;
  // Đổi tiền: khách CK / quẹt thẻ thêm để lấy tiền mặt của tiệm (không phải doanh thu)
  summary.cash_lent = db.prepare("SELECT COALESCE(SUM(cash_lent),0) s FROM visits WHERE status='done' AND date BETWEEN ? AND ?").get(from, to).s;
  try { summary.cash_lent += db.prepare('SELECT COALESCE(SUM(amount),0) s FROM cash_swaps WHERE date BETWEEN ? AND ?').get(from, to).s; } catch { /* chưa có bảng */ }
  for (const r of repaid) { const k = r.m || 'Chưa ghi'; summary.by_method[k] = (summary.by_method[k] || 0) + r.amount; }
  summary.money_in = summary.service_cash + summary.card_sales;
  // Tách 3 loại doanh số (chỉ Lãnh đạo xem): dịch vụ làm tại tiệm / bán sản phẩm / bán thẻ
  summary.product_sales = productTotal;
  summary.shop_service_sales = summary.service_sales - productTotal;
  const wp = require('./warranty').penalties(from, to);
  rows = rows.map((r) => { const w = wp.get(r.user_id); return w ? { ...r, warranty_penalty: w.amount, warranty_list: w.list } : r; });
  if (user.role !== 'owner') return { from, to, rows: rows.filter((r) => r.user_id === user.id), summary: null, surcharge_with_tip: scTip };
  return { from, to, rows, summary, surcharge_with_tip: scTip };
}

// ---------- Nhắc nhở ----------
function nextBirthday(bday, fromDate) {
  if (!bday) return null;
  const m = String(bday).match(/(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(fromDate.slice(0, 4));
  let d = `${y}-${m[1]}-${m[2]}`;
  if (d < fromDate) d = `${y + 1}-${m[1]}-${m[2]}`;
  return d;
}
function reminders() {
  const s = getSettings();
  const t = today();
  const done = new Set(db.prepare('SELECT customer_id||\'|\'||type||\'|\'||ref k FROM reminder_log').all().map((r) => r.k));
  const isDone = (cid, type, ref) => done.has(`${cid}|${type}|${ref}`);
  const out = { cycles: [], birthdays: [], cards: [], returns: [], appointments: [], cancels: [] };

  const bdEnd = addDays(t, Number(s.birthday_days || 7));
  for (const c of db.prepare('SELECT id,code,name,phone,birthday,staff_id FROM customers WHERE deleted=0 AND birthday IS NOT NULL').all()) {
    const nb = nextBirthday(c.birthday, t);
    if (nb && nb <= bdEnd) out.birthdays.push({ ...c, date: nb, ref: nb.slice(0, 4), done: isDone(c.id, 'birthday', nb.slice(0, 4)) });
  }
  out.birthdays.sort((a, b) => a.date.localeCompare(b.date));

  const expEnd = addDays(t, Number(s.card_expiry_days || 30));
  const low = Number(s.card_low_balance || 0);
  for (const c of db.prepare(`SELECT cd.*, c.name customer_name, c.phone, c.code customer_code, c.staff_id cust_staff_id FROM cards cd JOIN customers c ON c.id=cd.customer_id
      WHERE cd.status='active' AND c.deleted=0`).all()) {
    const bal = cardBalance(c.id);
    const reasons = [];
    if (c.expires_at && c.expires_at < t) reasons.push('Đã hết hạn ' + c.expires_at);
    else if (c.expires_at && c.expires_at <= expEnd) reasons.push('Sắp hết hạn ' + c.expires_at);
    if (bal <= low) reasons.push(bal <= 0 ? 'Hết số dư' : 'Số dư thấp');
    if (reasons.length) {
      const ref = `${c.id}:${reasons.join('/')}`;
      out.cards.push({ id: c.customer_id, card_id: c.id, card_code: c.code, card_name: c.name, name: c.customer_name, phone: c.phone,
        code: c.customer_code, staff_id: c.cust_staff_id, balance: bal, expires_at: c.expires_at, reason: reasons.join(' · '), ref, done: isDone(c.customer_id, 'card', ref) });
    }
  }

  const rd = Number(s.return_days || 30);
  const dueBefore = addDays(t, -rd);
  const oldest = addDays(t, -(rd + 120));
  const rows = db.prepare(`SELECT c.id,c.code,c.name,c.phone,c.staff_id, MAX(v.date) last_date, COUNT(v.id) n
      FROM customers c JOIN visits v ON v.customer_id=c.id AND v.status='done'
      WHERE c.deleted=0 GROUP BY c.id HAVING last_date <= ? AND last_date >= ?`).all(dueBefore, oldest);
  const futureAppt = db.prepare("SELECT 1 FROM appointments WHERE customer_id=? AND date>=? AND status IN ('booked','arrived')");
  // Khách định kỳ: đến hạn (trước 2 ngày) → gọi/nhắn hỏi giờ; không lặp lại ở "đến hạn quay lại"
  for (const c of db.prepare(`SELECT c.id,c.code,c.name,c.phone,c.staff_id,c.cycle_days,c.cycle_call,c.cycle_note,
      (SELECT MAX(date) FROM visits v WHERE v.customer_id=c.id AND v.status='done') last_date
      FROM customers c WHERE c.deleted=0 AND c.cycle_days>0`).all()) {
    if (!c.last_date || futureAppt.get(c.id, t)) continue;
    const due = addDays(c.last_date, c.cycle_days);
    if (addDays(due, -2) > t) continue;
    out.cycles.push({ ...c, due, days: Math.round((new Date(t) - new Date(c.last_date)) / 86400000), ref: c.last_date, done: isDone(c.id, 'cycle', c.last_date) });
  }
  out.cycles.sort((a, b) => a.due.localeCompare(b.due));
  const cyc = new Set(out.cycles.map((c) => c.id).concat(db.prepare('SELECT id FROM customers WHERE cycle_days>0').all().map((x) => x.id)));
  for (const r of rows) {
    if (cyc.has(r.id) || futureAppt.get(r.id, t)) continue;
    out.returns.push({ ...r, days: Math.round((new Date(t) - new Date(r.last_date)) / 86400000), ref: r.last_date, done: isDone(r.id, 'return', r.last_date) });
  }
  out.returns.sort((a, b) => b.days - a.days);

  const tomorrow = addDays(t, 1);
  for (const a of db.prepare(`SELECT a.*, COALESCE(c.name,a.guest_name) name, COALESCE(c.phone,a.guest_phone) phone, u.full_name staff_name, c.staff_id cust_staff_id
      FROM appointments a LEFT JOIN customers c ON c.id=a.customer_id LEFT JOIN users u ON u.id=a.staff_id
      WHERE a.date=? AND a.status='booked' ORDER BY a.time`).all(tomorrow)) {
    out.appointments.push({ ...a, ref: String(a.id), done: a.customer_id ? isDone(a.customer_id, 'appointment', String(a.id)) : false });
  }
  // Khách hủy / không đến trong 14 ngày qua, chưa có lịch mới → mời đặt lại
  const hasNew = db.prepare("SELECT 1 FROM appointments WHERE customer_id=? AND id<>? AND date>=? AND status IN ('booked','arrived')");
  for (const a of db.prepare(`SELECT a.*, COALESCE(c.name,a.guest_name) name, COALESCE(c.phone,a.guest_phone) phone, u.full_name staff_name, cb.full_name cancelled_by_name, c.staff_id cust_staff_id
      FROM appointments a LEFT JOIN customers c ON c.id=a.customer_id LEFT JOIN users u ON u.id=a.staff_id LEFT JOIN users cb ON cb.id=a.cancelled_by
      WHERE a.status IN ('cancelled','noshow') AND a.date>=? ORDER BY a.date DESC, a.time DESC`).all(addDays(t, -14))) {
    if (a.customer_id && hasNew.get(a.customer_id, a.id, t)) continue;
    out.cancels.push({ ...a, ref: String(a.id), done: !!a.followup_at });
  }
  out.counts = {
    cycles: out.cycles.filter((x) => !x.done).length,
    birthdays: out.birthdays.filter((x) => !x.done).length,
    cards: out.cards.filter((x) => !x.done).length,
    returns: out.returns.filter((x) => !x.done).length,
    appointments: out.appointments.filter((x) => !x.done).length,
    cancels: out.cancels.filter((x) => !x.done).length,
  };
  return out;
}

// Báo cáo khách phụ trách theo thợ (KPI giữ khách)
function staffCustomerReport(from, to) {
  const rd = Number(getSettings().return_days || 30);
  const t = today();
  const users = db.prepare("SELECT id, full_name, active FROM users WHERE role<>'owner' OR id IN (SELECT DISTINCT staff_id FROM customers WHERE staff_id IS NOT NULL) ORDER BY id").all();
  // Mỗi khách: số lượt, lần đầu, lần cuối (tính đến 'to'); lượt + chi tiêu trong kỳ
  const rows = db.prepare(`SELECT c.id, c.staff_id,
      COUNT(v.id) n, MIN(v.date) first_date, MAX(v.date) last_date,
      SUM(CASE WHEN v.date BETWEEN ? AND ? THEN 1 ELSE 0 END) n_period,
      SUM(CASE WHEN v.date BETWEEN ? AND ? THEN v.total ELSE 0 END) spend_period,
      SUM(CASE WHEN v.date BETWEEN ? AND ? AND v.main_staff_id=c.staff_id THEN 1 ELSE 0 END) own_period
    FROM customers c LEFT JOIN visits v ON v.customer_id=c.id AND v.status='done' AND v.date<=?
    WHERE c.deleted=0 GROUP BY c.id`).all(from, to, from, to, from, to, to);
  const per = new Map();
  const blank = (id, name, active) => ({ staff_id: id, name, active, customers: 0, visited: 0, returned: 0, active_period: 0, new_period: 0,
    visits_period: 0, own_visits_period: 0, spend_period: 0, overdue: 0 });
  for (const u of users) per.set(u.id, blank(u.id, u.full_name, u.active));
  const none = blank(null, 'Chưa giao thợ', 1);
  const due = addDays(t, -rd);
  for (const r of rows) {
    const p = (r.staff_id && per.get(r.staff_id)) || none;
    p.customers++;
    if (r.n >= 1) p.visited++;
    if (r.n >= 2) p.returned++;
    if (r.n_period > 0) { p.active_period++; p.visits_period += r.n_period; p.own_visits_period += r.own_period; p.spend_period += r.spend_period || 0; }
    if (r.first_date && r.first_date >= from && r.first_date <= to) p.new_period++;
    if (r.last_date && r.last_date <= due) p.overdue++;
  }
  const out = [...per.values(), none].filter((p) => p.customers > 0 || (p.active && p.staff_id));
  for (const p of out) {
    p.return_rate = p.visited ? p.returned / p.visited : null;
    p.avg_spend = p.active_period ? Math.round(p.spend_period / p.active_period) : 0;
  }
  return { from, to, return_days: rd, rows: out };
}

// Tiền 1 ngày cho Lãnh đạo (ô đầu trang Lịch hẹn): tổng hóa đơn → trừ thẻ tri ân / thẻ trả trước / chưa thu → thực thu;
// tách tiền mặt / chuyển khoản; tip từng khách; chi trong ngày
function dayMoney(date) {
  const s = salesReport(date, date, { role: 'owner' }).summary;
  const tipRows = db.prepare(`SELECT v.id, v.time, v.tip, v.payment_method, c.name FROM visits v JOIN customers c ON c.id=v.customer_id
    WHERE v.status='done' AND v.date=? AND v.tip>0 ORDER BY v.time, v.id`).all(date)
    .map((r) => ({ id: r.id, time: r.time, name: r.name, tip: r.tip, method: r.payment_method || 'Chưa ghi' }));
  const tipBy = {};
  for (const t of tipRows) tipBy[t.method] = (tipBy[t.method] || 0) + t.tip;
  const exp = db.prepare(`SELECT e.id, e.amount, e.category, e.note, e.status, COALESCE(e.source,'fund') source, e.pay_method, e.spread_months, u.full_name by_name FROM expenses e LEFT JOIN users u ON u.id=e.created_by
    WHERE e.date=? AND e.kind='out' AND e.status<>'rejected' ORDER BY e.id`).all(date);
  // Hoàn ứng cho nhân viên bằng TM tại tiệm trong ngày → cũng là tiền mặt ra khỏi tiệm
  const reimb = db.prepare(`SELECT e.id, e.amount, e.note, u.full_name by_name FROM expenses e LEFT JOIN users u ON u.id=e.created_by
    WHERE e.reimbursed_at=? AND e.reimburse_method='fund'`).all(date);
  const by = { ...s.by_method };
  // "Chưa ghi" trong by_method gồm cả lượt ô hồng (chưa trả) → tách riêng, phần còn lại là đã trả nhưng chưa ghi hình thức
  const pink = s.unpaid - s.debt_open;
  if (by['Chưa ghi'] != null) { by['Chưa ghi'] -= pink; if (by['Chưa ghi'] <= 0) delete by['Chưa ghi']; }
  const prepaid = s.paid_by_card - s.paid_by_gift;
  return {
    invoices: s.visits, total: s.service_sales, discounts: s.discounts,
    gift: s.paid_by_gift, prepaid, unpaid: s.unpaid,
    real: s.service_sales - s.paid_by_gift - prepaid - s.unpaid, // thực thu tiền của lượt trong ngày (sau trừ thẻ, chưa thu)
    debt_in: s.debt_in, card_sales: s.card_sales, by_method: by,
    tips: s.tips, tip_list: tipRows, tip_by_method: tipBy,
    expenses: exp, expense_total: exp.reduce((t, e) => t + e.amount, 0),
    expense_shop_cash: exp.filter((e) => e.source === 'fund').reduce((t, e) => t + e.amount, 0) + reimb.reduce((t, e) => t + e.amount, 0),
    reimbursed: reimb,
    other_income: (() => { try { return db.prepare('SELECT id, amount, kind, method, note FROM other_income WHERE date=? ORDER BY id').all(date); } catch { return []; } })(),
  };
}

module.exports = { asstShare, ASST_EXTRA_GRPS, heldAmount, lineSurcharge, splitCommission, recalcCommissions, sameDayDupService,
  dayMoney,
  cardCommission, cardSplit,
  staffCustomerReport,
  HttpError, bad, int, str, today, addDays, addMonths, isDate, normPhone, localDate,
  cardBalance, cardRow, closeGiftAfterUse, GIFT_WRITE_OFF, sellCard, saveVisit, surchargeSplit, surchargeWithTip, updateVisitNotes, deleteVisit, getVisit, maskVisitMoney, canEditVisit,
  salesReport, reminders, nextBirthday,
};
