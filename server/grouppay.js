'use strict';
// Người nhà / người đi cùng trả chung (Vinh 17/12): mỗi người vẫn 1 hóa đơn (công thức, lịch sử, hoa hồng đúng người),
// phiếu thu bấm "👨‍👩‍👧 Trả chung" → hóa đơn chờ (tạm treo cả phần phải trả). Thu ngân tick cả nhóm, khách trả 1 lần.
// Hóa đơn hôm nay → thành hóa đơn đã thu bình thường (hình thức trả, tiền tính hôm nay). Hóa đơn ngày trước → thu nợ.
const { db, audit, getSettings } = require('./db');
const L = require('./logic');
const D = require('./debts');

// Hóa đơn chờ trả chung hôm nay (đánh dấu sẵn) + hóa đơn còn nợ của khách cùng nhà / cùng ngày để tick thêm
function candidates(user) {
  const today = L.today();
  const rows = db.prepare(`SELECT v.id, v.code, v.date, v.time, v.total, v.card_paid, v.debt, v.group_pay, v.customer_id, ${D.LEFT_SQL} left_amt,
      c.name, c.family_id, c.relation, u.full_name staff_name,
      (SELECT GROUP_CONCAT(name, ' + ') FROM visit_items WHERE visit_id=v.id) services
    FROM visits v JOIN customers c ON c.id=v.customer_id LEFT JOIN users u ON u.id=v.main_staff_id
    WHERE v.status='done' AND v.debt>0 AND v.debt_paid_at IS NULL AND (v.date=? OR v.group_pay=1)
    ORDER BY v.group_pay DESC, v.time, v.id`).all(today).filter((r) => r.left_amt > 0);
  void user;
  return rows.map((r) => ({ ...r, left: r.left_amt, left_amt: undefined, today: r.date === today }));
}

const bad = (m) => new D.HttpError(400, m);
// body: { visit_ids:[], method, given (khách đưa, trống = đủ), tip }
function pay(body, user) {
  const ids = [...new Set((body.visit_ids || []).map(Number).filter(Boolean))];
  if (!ids.length) throw bad('Chọn ít nhất 1 hóa đơn');
  const method = String(body.method || '').trim();
  if (!getSettings().payment_methods.split(',').map((s) => s.trim()).includes(method)) throw bad('Chọn hình thức khách trả (TM / CK / Thẻ)');
  const today = L.today();
  return db.transaction(() => {
    const vs = ids.map((id) => db.prepare("SELECT * FROM visits WHERE id=? AND status='done'").get(id));
    if (vs.some((v) => !v)) throw bad('Có hóa đơn không còn – tải lại trang');
    const leftOf = (v) => (v.debt > 0 && !v.debt_paid_at ? Math.max(0, v.debt - D.paid(v.id)) : 0);
    if (vs.map(leftOf).some((x) => !(x > 0))) throw bad('Có hóa đơn đã thu rồi – tải lại trang');
    // Thẻ tri ân dùng chung (Vinh 29/12): chia theo tỷ lệ giá cho mọi hóa đơn hôm nay trong nhóm, không dồn 1 thợ
    let gift = null;
    if (Number(body.gift_card_id)) {
      const fresh = vs.filter((v) => v.date === today && !db.prepare('SELECT 1 FROM debt_payments WHERE visit_id=?').get(v.id) && !(v.card_id && v.card_paid > 0));
      if (!fresh.length) throw bad('Thẻ tri ân chỉ chia cho hóa đơn hôm nay chưa trừ thẻ');
      gift = require('./giftspread').apply(Number(body.gift_card_id), fresh.map((v) => v.id), user, { inTx: true });
      vs.forEach((v, i) => { vs[i] = db.prepare('SELECT * FROM visits WHERE id=?').get(v.id); });
    }
    const left = vs.map(leftOf);
    const total = left.reduce((s, x) => s + x, 0);
    const given = body.given === '' || body.given == null ? null : Math.round(Number(body.given));
    // Tip riêng cho 1 người (vd khách CK dư "gửi anh Trường") – không chia chung
    const tipPriv = Math.max(0, Math.round(Number(body.tip_private) || 0));
    const tipPrivTo = tipPriv ? Number(body.tip_private_to) || null : null;
    if (tipPriv && !tipPrivTo) throw bad('Chọn người nhận tip riêng');
    const due = total + tipPriv;
    if (given != null && !(given >= total)) throw bad('Khách đưa thiếu ' + (total - (given || 0)).toLocaleString('vi-VN') + 'đ. Bỏ tick người chưa trả, hoặc ghi nợ ở từng phiếu');
    if (given != null && given < due) throw bad(`Khách đưa ${given.toLocaleString('vi-VN')}đ không đủ ${total.toLocaleString('vi-VN')}đ + tip riêng ${tipPriv.toLocaleString('vi-VN')}đ`);
    const tip = Math.max(0, Math.round(Number(body.tip) || 0)) + (given == null ? 0 : given - due); // trả dư → tip chung
    let tipTo = null;
    const out = [];
    vs.forEach((v, i) => {
      const amt = left[i];
      const fresh = v.date === today && !db.prepare('SELECT 1 FROM debt_payments WHERE visit_id=?').get(v.id);
      if (fresh) {
        // Hóa đơn hôm nay: thành đã thu bình thường
        db.prepare('UPDATE visits SET cash_paid=cash_paid+?, debt=debt-?, payment_method=?, pay2_method=NULL, pay2_amount=0, group_pay=0, updated_at=? WHERE id=?')
          .run(amt, amt, amt > 0 || v.cash_paid > 0 ? method : null, new Date().toISOString(), v.id);
        db.prepare("UPDATE appointments SET pay_note=? WHERE visit_id=? AND (pay_note IS NULL OR pay_note='Chưa thanh toán')").run(method, v.id);
        if (tipTo == null) tipTo = v.id;
      } else if (amt > 0) {
        D.settle(v.id, { amount: amt, method }, user);
        db.prepare('UPDATE visits SET group_pay=0 WHERE id=?').run(v.id);
      }
      out.push({ id: v.id, code: v.code, amount: amt });
    });
    const lent = Math.max(0, Math.round(Number(body.lent) || 0));
    if (lent) {
      if (/mặt/i.test(method)) throw bad('Khách mượn tiền mặt thì phải trả bằng chuyển khoản / quẹt thẻ');
      if (tipTo == null) throw bad('Ghi khách mượn tiền mặt ở phiếu thu hôm nay');
      db.prepare('UPDATE visits SET cash_lent=cash_lent+? WHERE id=?').run(lent, tipTo);
    }
    if (tip > 0) {
      if (tipTo == null) throw bad('Tip chỉ ghi được khi có hóa đơn hôm nay – ghi tip ở phiếu thu');
      db.prepare('UPDATE visits SET tip=tip+? WHERE id=?').run(tip, tipTo);
    }
    if (tipPriv > 0) {
      // Ghi vào hóa đơn hôm nay có người nhận làm (không có thì hóa đơn đầu)
      const own = vs.find((v) => v.date === today && (v.main_staff_id === tipPrivTo || db.prepare('SELECT 1 FROM visit_items WHERE visit_id=? AND (staff_id=? OR assistant_id=?)').get(v.id, tipPrivTo, tipPrivTo)));
      const tv = own || vs.find((v) => v.date === today);
      if (!tv) throw bad('Tip chỉ ghi được khi có hóa đơn hôm nay – ghi tip ở phiếu thu');
      const cur = db.prepare('SELECT tip_private, tip_private_to FROM visits WHERE id=?').get(tv.id);
      if (cur.tip_private > 0 && cur.tip_private_to !== tipPrivTo) throw bad(`Hóa đơn ${tv.code} đã có tip riêng cho người khác – ghi ở phiếu thu`);
      db.prepare('UPDATE visits SET tip_private=tip_private+?, tip_private_to=? WHERE id=?').run(tipPriv, tipPrivTo, tv.id);
    }
    audit(user.id, 'group_pay', 'visit', vs[0].id, { visits: out, method, total, tip, tip_private: tipPriv, tip_private_to: tipPrivTo, lent, gift: gift && gift.gift });
    return { ok: true, total, tip, tip_private: tipPriv, lent, gift: gift ? { code: gift.card.code, amount: gift.gift, rows: gift.rows.map((r) => ({ code: r.code, name: r.name, share: r.share, rest: r.rest })) } : null, visits: out };
  })();
}

// Khách có lịch hôm nay mà chưa lập phiếu (để biết ai còn phải ghi phiếu trước khi thu chung)
function todayPeople() {
  return db.prepare(`SELECT a.id, a.date, a.time, a.service, a.customer_id, a.staff_id, a.assistant_id, c.code customer_code, COALESCE(c.name, a.guest_name) name, c.relation, u.full_name staff_name
    FROM appointments a LEFT JOIN customers c ON c.id=a.customer_id LEFT JOIN users u ON u.id=a.staff_id
    LEFT JOIN visits v ON v.id=a.visit_id AND v.status='done'
    WHERE a.date=? AND a.status IN ('booked','arrived') AND v.id IS NULL ORDER BY a.time, a.id`).all(L.today());
}
// Hóa đơn chưa trả của 1 khách (thanh toán hộ)
function openFor(customerId) {
  return db.prepare(`SELECT v.id, v.code, v.date, v.time, v.total, v.card_paid, v.group_pay, v.customer_id, ${D.LEFT_SQL} left_amt, c.name, c.relation, u.full_name staff_name,
      (SELECT GROUP_CONCAT(name, ' + ') FROM visit_items WHERE visit_id=v.id) services
    FROM visits v JOIN customers c ON c.id=v.customer_id LEFT JOIN users u ON u.id=v.main_staff_id
    WHERE v.customer_id=? AND v.status='done' AND v.debt>0 AND v.debt_paid_at IS NULL ORDER BY v.date, v.time`).all(customerId)
    .filter((r) => r.left_amt > 0).map((r) => ({ ...r, left: r.left_amt, left_amt: undefined, today: r.date === L.today() }));
}

module.exports = { candidates, pay, todayPeople, openFor };
