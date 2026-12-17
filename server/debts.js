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
function settle(visitId, opts, user) {
  const today = require('./logic').today();
  return db.transaction(() => {
    let v = db.prepare("SELECT * FROM visits WHERE id=? AND status='done'").get(visitId);
    if (!v) throw new HttpError(404, 'Không tìm thấy hóa đơn');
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
    const after = left(db.prepare('SELECT * FROM visits WHERE id=?').get(v.id));
    if (after <= 0) {
      const lastPay = db.prepare("SELECT method FROM debt_payments WHERE visit_id=? AND kind='pay' ORDER BY id DESC LIMIT 1").get(v.id);
      db.prepare('UPDATE visits SET debt_paid_at=?, debt_paid_method=?, debt_paid_by=? WHERE id=?').run(today, lastPay ? lastPay.method : null, user.id, v.id);
      db.prepare("UPDATE appointments SET pay_note=? WHERE visit_id=? AND pay_note='Chưa thanh toán'").run(lastPay ? lastPay.method : 'Bỏ nợ', v.id);
    }
    audit(user.id, opts.waive ? 'debt_waive' : 'debt_paid', 'visit', v.id, { amount: amt, method, left: after, from_pink: pinkNow || undefined, note });
    return { ok: true, amount: amt, left: after, waived: !!opts.waive };
  })();
}

module.exports = { settle, left, paid, history, isPink, LEFT_SQL, HttpError };
