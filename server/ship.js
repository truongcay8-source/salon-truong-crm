'use strict';
// Vinh 02/01/2027: tiền ship / gửi hàng hộ khách.
// Khách trả thêm tiền ship trên hóa đơn (không tính doanh số, hoa hồng). Cửa hàng ứng trả ship trước
// → app tự ghi 1 phiếu chi "Tiền ship hộ khách" gắn với hóa đơn (sửa / xóa hóa đơn thì phiếu chi đổi theo).
// Thu hộ – chi hộ: phiếu chi này KHÔNG tính vào chi phí lãi/lỗ (tiền ship khách trả cũng không tính doanh thu).
const { db } = require('./db');

const CAT = 'Tiền ship hộ khách';

function syncExpense(visitId, user) {
  const v = db.prepare(`SELECT v.id, v.code, v.date, v.status, v.ship_fee, v.ship_note, v.ship_source, v.ship_method, c.name customer_name
    FROM visits v LEFT JOIN customers c ON c.id=v.customer_id WHERE v.id=?`).get(visitId);
  const ex = db.prepare("SELECT * FROM expenses WHERE ship_visit_id=? AND kind='out'").get(visitId);
  if (!v || v.status !== 'done' || !(v.ship_fee > 0)) { if (ex) db.prepare('DELETE FROM expenses WHERE id=?').run(ex.id); return null; }
  const note = `Ship cho khách ${v.customer_name || ''} – HĐ ${v.code}${v.ship_note ? ' · ' + v.ship_note : ''}`;
  const source = v.ship_source || 'fund';
  // Tiền mặt tại tiệm = lấy từ két; chủ trả / nhân viên ứng: ghi theo hình thức chuyển khoản mặc định
  const payMethod = source === 'fund' ? 'Tiền mặt' : 'Chuyển khoản';
  if (ex) {
    db.prepare('UPDATE expenses SET date=?, amount=?, note=?, source=?, pay_method=?, category=? WHERE id=?').run(v.date, v.ship_fee, note, source, payMethod, CAT, ex.id);
    return ex.id;
  }
  const uid = user && user.id ? user.id : null;
  return db.prepare(`INSERT INTO expenses(date,kind,amount,category,note,status,created_by,decided_by,decided_at,source,pay_method,spread_months,ship_visit_id)
    VALUES (?,?,?,?,?,'approved',?,?,?,?,?,1,?)`).run(v.date, 'out', v.ship_fee, CAT, note, uid, uid, new Date().toISOString(), source, payMethod, visitId).lastInsertRowid;
}
function removeExpense(visitId) { db.prepare('DELETE FROM expenses WHERE ship_visit_id=?').run(visitId); }

// Tiền ship khách trả trong ngày theo hình thức (để két tiền mặt / danh sách chuyển khoản đúng)
function shipIn(date) {
  return db.prepare("SELECT v.id, v.code, v.time, v.ship_fee amount, v.ship_method method, COALESCE(c.name,'') name FROM visits v LEFT JOIN customers c ON c.id=v.customer_id WHERE v.status='done' AND v.date=? AND v.ship_fee>0 ORDER BY v.time, v.id").all(date);
}

module.exports = { syncExpense, removeExpense, shipIn, CAT };
