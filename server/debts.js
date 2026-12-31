'use strict';
// Thu nợ khách (Vinh 17/12): trả 1 phần bao nhiêu cũng được, nhiều lần; hoặc "không phải trả" (bỏ nợ = giảm giá thêm).
// visits.debt = số khách nợ lúc thanh toán (đã trừ phần bỏ nợ). Còn nợ = debt − tổng các lần trả. Trả hết → debt_paid_at.
// Ô hồng trên sổ (chưa thanh toán) khi thu → chuyển thành nợ, tiền tính vào NGÀY TRẢ (giống ghi nợ).
const { db, getSettings, audit } = require('./db');

const PINK = /CHƯA THANH TOÁN/;
const paidStmt = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM debt_payments WHERE visit_id=? AND kind='pay'");
const paidAsOf = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM debt_payments WHERE visit_id=? AND kind='pay' AND date<=?");
// Biểu thức SQL: số còn nợ của lượt v
const LEFT_SQL = "(v.debt - COALESCE((SELECT SUM(p.amount) FROM debt_payments p WHERE p.visit_id=v.id AND p.kind='pay'),0))";

const paid = (id, asOf) => (asOf ? paidAsOf.get(id, asOf).s : paidStmt.get(id).s);
function left(v) { return v.debt > 0 && !v.debt_paid_at ? Math.max(0, v.debt - paid(v.id)) : 0; }
const isPink = (v) => !v.payment_method && PINK.test(v.note || '') && v.cash_paid > 0;

function history(visitId) {
  return db.prepare(`SELECT p.id, p.date, p.amount, p.method, p.kind, p.note, u.full_name by_name FROM debt_payments p
    LEFT JOIN users u ON u.id=p.created_by WHERE p.visit_id=? ORDER BY p.date, p.id`).all(visitId);
}

// Tính lại hoa hồng 1 lượt sau khi đổi tổng tiền (bỏ nợ). Tháng đã chốt lương thì giữ nguyên.
function recalcVisit(v) {
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='payroll_locks'").get()
    && db.prepare('SELECT 1 FROM payroll_locks WHERE month=?').get(v.date.slice(0, 7))) return false;
  const L = require('./logic');
  const its = db.prepare('SELECT * FROM visit_items WHERE visit_id=?').all(v.id).map((i) => ({ ...i }));
  const factor = v.subtotal > 0 ? Math.max(0, v.total - (v.surcharge || 0)) / v.subtotal : 0;
  const r = L.splitCommission(its, v.main_staff_id, v.assistant_id, factor);
  const upI = db.prepare('UPDATE visit_items SET commission=?, asst_commission=? WHERE id=?');
  for (const i of its) upI.run(i.commission, i.asst_commission, i.id);
  db.prepare('UPDATE visits SET main_commission=?, assistant_commission=? WHERE id=?').run(r.mainCommission, r.assistantCommission, v.id);
  return true;
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m) => new HttpError(400, m);

// opts: { amount (0/rỗng = trả hết phần còn), method, waive (true = không phải trả), note, date }
function payDate(opts, user, minDate) {
  const L = require('./logic');
  const today = L.today();
  if (!opts.date || opts.date === today) return today;
  // Lãnh đạo ghi lại khoản khách đã trả từ ngày trước (vd trả trên sổ mà app chưa ghi) → tiền tính đúng ngày đó
  if (user.role !== 'owner') throw new HttpError(403, 'Chỉ Lãnh đạo ghi ngày trả khác hôm nay');
  if (!L.isDate(opts.date) || opts.date > today) throw bad('Ngày trả không hợp lệ');
  if (minDate && opts.date < minDate) throw bad('Ngày trả phải từ ngày làm ' + minDate + ' trở đi');
  return opts.date;
}
function settle(visitId, opts, user) {
  return db.transaction(() => {
    let v = db.prepare("SELECT * FROM visits WHERE id=? AND status='done'").get(visitId);
    if (!v) throw new HttpError(404, 'Không tìm thấy hóa đơn');
    const today = payDate(opts, user, v.date);
    let pinkNow = false;
    if (isPink(v) && !(v.debt > 0 && !v.debt_paid_at)) {
      // Ô hồng → thành khoản nợ để trả từng phần / bỏ
      db.prepare('UPDATE visits SET debt=debt+cash_paid, cash_paid=0, pay2_method=NULL, pay2_amount=0, debt_paid_at=NULL, debt_paid_method=NULL, debt_paid_by=NULL WHERE id=?').run(v.id);
      v = db.prepare('SELECT * FROM visits WHERE id=?').get(v.id);
      pinkNow = true;
    }
    const rem = left(v);
    if (!(rem > 0)) throw bad(v.debt_paid_at ? 'Khách đã trả hết nợ ngày ' + v.debt_paid_at : 'Hóa đơn này không còn nợ');
    const want = Math.round(Number(opts.amount) || 0);
    if (want < 0) throw bad('Số tiền không hợp lệ');
    const amt = want > 0 ? want : rem;
    if (amt > rem) throw bad('Khách chỉ còn nợ ' + rem.toLocaleString('vi-VN') + 'đ');
    const note = opts.note ? String(opts.note).trim().slice(0, 200) : null;
    let method = null;
    if (opts.waive) {
      if (user.role !== 'owner') throw new HttpError(403, 'Chỉ Lãnh đạo được cho khách không phải trả nợ');
      const reason = 'Bỏ nợ ' + amt.toLocaleString('vi-VN') + 'đ' + (note ? ' – ' + note : '');
      db.prepare('UPDATE visits SET discount=discount+?, total=total-?, debt=debt-?, discount_reason=?, updated_at=? WHERE id=?')
        .run(amt, amt, amt, v.discount_reason ? v.discount_reason + '; ' + reason : reason, new Date().toISOString(), v.id);
      db.prepare("INSERT INTO debt_payments(visit_id,date,amount,method,kind,note,created_by) VALUES (?,?,?,NULL,'waive',?,?)").run(v.id, today, amt, note, user.id);
      recalcVisit(db.prepare('SELECT * FROM visits WHERE id=?').get(v.id));
    } else {
      method = opts.method ? String(opts.method).trim() : '';
      if (!getSettings().payment_methods.split(',').map((s) => s.trim()).includes(method)) throw bad('Chọn hình thức khách trả (TM / CK / Thẻ)');
      db.prepare("INSERT INTO debt_payments(visit_id,date,amount,method,kind,note,created_by) VALUES (?,?,?,?,'pay',?,?)").run(v.id, today, amt, method, note, user.id);
    }
    if (!opts.waive) db.prepare('UPDATE visits SET group_pay=0 WHERE id=?').run(v.id);
    const after = left(db.prepare('SELECT * FROM visits WHERE id=?').get(v.id));
    if (after <= 0) {
      const lastPay = db.prepare("SELECT method FROM debt_payments WHERE visit_id=? AND kind='pay' ORDER BY id DESC LIMIT 1").get(v.id);
      const lastDate = db.prepare('SELECT MAX(date) d FROM debt_payments WHERE visit_id=?').get(v.id).d || today;
      db.prepare('UPDATE visits SET debt_paid_at=?, debt_paid_method=?, debt_paid_by=? WHERE id=?').run(lastDate, lastPay ? lastPay.method : null, user.id, v.id);
      db.prepare("UPDATE appointments SET pay_note=? WHERE visit_id=? AND pay_note='Chưa thanh toán'").run(lastPay ? lastPay.method : 'Bỏ nợ', v.id);
    }
    audit(user.id, opts.waive ? 'debt_waive' : 'debt_paid', 'visit', v.id, { amount: amt, method, left: after, from_pink: pinkNow || undefined, note });
    return { ok: true, amount: amt, left: after, waived: !!opts.waive };
  })();
}

// Vinh 26/12: ô sổ ghi "tt cắt", "tt hoá đơn", "trả nợ"… = khách TRẢ TIỀN cho hóa đơn đã có, không phải làm dịch vụ mới.
// Thu ngân bấm Thanh toán ở ô đó mà lập hóa đơn mới → thu 2 lần, khách vẫn còn nợ hóa đơn cũ. Tìm hóa đơn cần thu thay vào đó.
const PAYFOR = /(^|[^a-z0-9])(tt|t\.t|thanh toan|tra no|tra tien|tra ho|tt no|thu no)([^a-z0-9]|$)/;
const HONOR = /^(c|chi|a|anh|e|em|b|ba|ban|o|co|chu|bac|me|bo|con|chau|vo|vk|ck|chong|tt|cua|cho)$/;
function payForHints(apptId) {
  const { fold } = require('./bookmoney');
  const a = db.prepare('SELECT id, note, customer_id, date FROM appointments WHERE id=?').get(apptId);
  if (!a) return { flag: false, debts: [] };
  const note = fold(a.note || '');
  const flag = PAYFOR.test(note);
  if (!flag) return { flag: false, debts: [] };
  const rows = db.prepare(`SELECT v.id, v.code, v.date, v.customer_id, v.group_pay, v.debt debt_total, ${LEFT_SQL} debt_left, c.name, c.family_id
    FROM visits v JOIN customers c ON c.id=v.customer_id WHERE v.status='done' AND v.debt>0 AND v.debt_paid_at IS NULL`).all().filter((v) => v.debt_left > 0);
  const me = a.customer_id ? db.prepare('SELECT id, family_id, name FROM customers WHERE id=?').get(a.customer_id) : null;
  const words = (s) => { const w = fold(s).replace(/\(.*?\)/g, ' ').split(/[^a-z0-9]+/).filter(Boolean); while (w.length > 2 && HONOR.test(w[0])) w.shift(); return w; }; // bỏ chữ xưng hô ĐẦU tên (c, a, chị…), giữ "Duy Anh"
  const noteW = ' ' + note.split(/[^a-z0-9]+/).filter(Boolean).join(' ') + ' ';
  const out = rows.filter((v) => {
    if (me && (v.customer_id === me.id || (me.family_id && v.family_id === me.family_id))) return true;
    const w = words(v.name);
    return w.length >= 2 && noteW.includes(' ' + w.join(' ') + ' '); // tên người kia có trong ô sổ (vd "c Lan b Khánh Linh tt cắt")
  }).map((v) => ({ id: v.id, code: v.code, date: v.date, name: v.name, left: v.debt_left, paid: v.debt_total - v.debt_left, pending: !!(v.group_pay && v.date === a.date) }));
  return { flag, debts: out.slice(0, 6) };
}

// Khách nợ nhiều hóa đơn: trả 1 lần, app tự trừ hóa đơn CŨ NHẤT trước
function openDebts(customerId) {
  return db.prepare(`SELECT v.*, ${LEFT_SQL} debt_left FROM visits v WHERE v.customer_id=? AND v.status='done' AND v.debt>0 AND v.debt_paid_at IS NULL
    ORDER BY v.date, v.time, v.id`).all(customerId).filter((v) => v.debt_left > 0);
}
function settleCustomer(customerId, opts, user) {
  return db.transaction(() => {
    const list = openDebts(customerId);
    if (!list.length) throw bad('Khách này không còn nợ');
    const total = list.reduce((s, v) => s + v.debt_left, 0);
    const want = Math.round(Number(opts.amount) || 0);
    if (want < 0) throw bad('Số tiền không hợp lệ');
    let rest = want > 0 ? want : total;
    if (rest > total) throw bad('Khách chỉ còn nợ ' + total.toLocaleString('vi-VN') + 'đ');
    const done = [];
    for (const v of list) {
      if (rest <= 0) break;
      const a = Math.min(rest, v.debt_left);
      settle(v.id, { ...opts, amount: a }, user);
      done.push({ code: v.code, amount: a });
      rest -= a;
    }
    const paidNow = done.reduce((s, x) => s + x.amount, 0);
    return { ok: true, amount: paidNow, left: total - paidNow, waived: !!opts.waive, visits: done };
  })();
}

// Lãnh đạo sửa / xóa 1 lần trả nợ đã ghi (vd khách trả ngày 15 mà bấm thu ngày 17) → tính lại trạng thái hết nợ
function refreshPaid(visitId, user) {
  const v = db.prepare('SELECT * FROM visits WHERE id=?').get(visitId);
  const rem = v.debt > 0 ? Math.max(0, v.debt - paid(v.id)) : 0;
  const any = db.prepare('SELECT COUNT(*) n FROM debt_payments WHERE visit_id=?').get(v.id).n;
  if (rem <= 0 && any) {
    const lastPay = db.prepare("SELECT method FROM debt_payments WHERE visit_id=? AND kind='pay' ORDER BY date DESC, id DESC LIMIT 1").get(v.id);
    const lastDate = db.prepare('SELECT MAX(date) d FROM debt_payments WHERE visit_id=?').get(v.id).d;
    db.prepare('UPDATE visits SET debt_paid_at=?, debt_paid_method=?, debt_paid_by=COALESCE(debt_paid_by,?) WHERE id=?').run(lastDate, lastPay ? lastPay.method : null, user.id, v.id);
  } else if (rem > 0) {
    db.prepare('UPDATE visits SET debt_paid_at=NULL, debt_paid_method=NULL, debt_paid_by=NULL WHERE id=?').run(v.id);
  }
  return rem;
}
function getPay(id) {
  const p = db.prepare('SELECT * FROM debt_payments WHERE id=?').get(id);
  if (!p) throw new HttpError(404, 'Không tìm thấy lần trả nợ');
  return p;
}
function editPayment(id, opts, user) {
  if (user.role !== 'owner') throw new HttpError(403, 'Chỉ Lãnh đạo sửa lần trả nợ');
  return db.transaction(() => {
    const p = getPay(id);
    const v = db.prepare('SELECT * FROM visits WHERE id=?').get(p.visit_id);
    const L = require('./logic');
    const date = opts.date ? String(opts.date) : p.date;
    if (!L.isDate(date) || date > L.today()) throw bad('Ngày trả không hợp lệ');
    if (date < v.date) throw bad('Ngày trả phải từ ngày làm ' + v.date + ' trở đi');
    if (p.kind === 'waive') {
      if (opts.amount != null && Math.round(Number(opts.amount)) !== p.amount) throw bad('Muốn đổi số tiền bỏ nợ: xóa lần này rồi ghi lại');
      db.prepare('UPDATE debt_payments SET date=? WHERE id=?').run(date, id);
    } else {
      const amt = opts.amount == null || opts.amount === '' ? p.amount : Math.round(Number(opts.amount));
      const others = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM debt_payments WHERE visit_id=? AND kind='pay' AND id<>?").get(v.id, id).s;
      if (!(amt > 0)) throw bad('Số tiền phải lớn hơn 0 (muốn bỏ thì bấm Xóa)');
      if (amt > v.debt - others) throw bad('Tối đa ' + (v.debt - others).toLocaleString('vi-VN') + 'đ (số nợ của hóa đơn)');
      const method = opts.method ? String(opts.method).trim() : p.method;
      if (!getSettings().payment_methods.split(',').map((s) => s.trim()).includes(method)) throw bad('Chọn hình thức khách trả (TM / CK / Thẻ)');
      db.prepare('UPDATE debt_payments SET date=?, amount=?, method=? WHERE id=?').run(date, amt, method, id);
    }
    const rem = refreshPaid(v.id, user);
    audit(user.id, 'debt_pay_edit', 'visit', v.id, { pay_id: id, before: { date: p.date, amount: p.amount, method: p.method }, date, amount: opts.amount, method: opts.method, left: rem });
    return { ok: true, left: rem };
  })();
}
function deletePayment(id, user) {
  if (user.role !== 'owner') throw new HttpError(403, 'Chỉ Lãnh đạo xóa lần trả nợ');
  return db.transaction(() => {
    const p = getPay(id);
    const v = db.prepare('SELECT * FROM visits WHERE id=?').get(p.visit_id);
    if (p.kind === 'waive') {
      // Hoàn lại phần "không phải trả": khách lại nợ số này
      const tag = 'Bỏ nợ ' + p.amount.toLocaleString('vi-VN') + 'đ';
      const reason = (v.discount_reason || '').split('; ').filter((x) => !x.startsWith(tag)).join('; ') || null;
      db.prepare('UPDATE visits SET discount=MAX(0,discount-?), total=total+?, debt=debt+?, discount_reason=?, updated_at=? WHERE id=?')
        .run(p.amount, p.amount, p.amount, reason, new Date().toISOString(), v.id);
    }
    db.prepare('DELETE FROM debt_payments WHERE id=?').run(id);
    if (p.kind === 'waive') recalcVisit(db.prepare('SELECT * FROM visits WHERE id=?').get(v.id));
    const rem = refreshPaid(v.id, user);
    audit(user.id, 'debt_pay_delete', 'visit', v.id, { pay_id: id, date: p.date, amount: p.amount, method: p.method, kind: p.kind, left: rem });
    return { ok: true, left: rem };
  })();
}

module.exports = { recalcVisit, payForHints, editPayment, deletePayment, settle, settleCustomer, openDebts, left, paid, history, isPink, LEFT_SQL, HttpError };
