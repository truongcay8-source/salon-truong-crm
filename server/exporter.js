'use strict';
const ExcelJS = require('exceljs');
const { db } = require('./db');
const { cardBalance } = require('./logic');

function sheet(wb, name, columns, rows) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columns.map(([header, key, width, fmt]) => ({ header, key, width: width || 16, style: fmt ? { numFmt: fmt } : {} }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3E6D8' } };
  for (const r of rows) ws.addRow(r);
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return ws;
}
const M = '#,##0';

async function exportWorkbook({ from, to, full }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'CRM Salon Nếp';
  wb.created = new Date();

  const customers = db.prepare(`SELECT c.*,
      (SELECT COUNT(*) FROM visits v WHERE v.customer_id=c.id AND v.status='done') visits,
      (SELECT MAX(date) FROM visits v WHERE v.customer_id=c.id AND v.status='done') last_visit,
      (SELECT COALESCE(SUM(total),0) FROM visits v WHERE v.customer_id=c.id AND v.status='done') spend
    FROM customers c WHERE c.deleted=0 ORDER BY c.code`).all();
  sheet(wb, 'Khách hàng', [
    ['Mã khách', 'code', 10], ['Tên khách', 'name', 28], ['Số điện thoại', 'phone', 14], ['Giới tính', 'gender', 9],
    ['Sinh nhật', 'birthday', 12], ['Nguồn khách', 'source', 14], ['Lưu ý tóc / da đầu', 'hair_notes', 40], ['Ghi chú', 'notes', 40],
    ['Số lượt', 'visits', 8], ['Lần gần nhất', 'last_visit', 12], ['Tổng chi tiêu', 'spend', 14, M],
  ], customers);

  const visits = db.prepare(`SELECT v.*, c.code customer_code, c.name customer_name, c.phone, m.full_name main_name, a.full_name assist_name, cd.code card_code,
      (SELECT GROUP_CONCAT(name, ' + ') FROM visit_items i WHERE i.visit_id=v.id) services
    FROM visits v LEFT JOIN customers c ON c.id=v.customer_id LEFT JOIN users m ON m.id=v.main_staff_id LEFT JOIN users a ON a.id=v.assistant_id
    LEFT JOIN cards cd ON cd.id=v.card_id
    WHERE v.status='done' AND v.date BETWEEN ? AND ? ORDER BY v.date, v.time, v.id`).all(from, to);
  // Vinh 03/12: "Lượt làm" = MỖI DÒNG DỊCH VỤ 1 DÒNG, ít cột: ai làm chính, ai phụ, tiền, hoa hồng → lọc theo thợ là ra
  const L = require('./logic');
  const st = require('./db').getSettings();
  const rateA = (g) => Number(g === 'Hóa chất' ? st.assistant_rate_chem : st.assistant_rate) || 0;
  const users = new Map(db.prepare('SELECT id, full_name, commission_enabled FROM users').all().map((u) => [u.id, u]));
  const lines = [];
  for (const v of visits) {
    const its = db.prepare('SELECT * FROM visit_items WHERE visit_id=? ORDER BY id').all(v.id);
    const f = v.subtotal > 0 ? Math.max(0, v.total - (v.surcharge || 0)) / v.subtotal : 0;
    const scm = L.lineSurcharge(v, its);
    for (const i of its) {
      const doer = i.staff_id || v.main_staff_id;
      const hpId = i.assistant_id > 0 ? i.assistant_id : i.assistant_id === 0 ? null : v.assistant_id;
      const hp = hpId && hpId !== doer ? hpId : null;
      const base = Math.round(i.price * f * (i.commission_rate || 0));
      const hhA = !hp ? 0 : i.assistant_id > 0 ? i.asst_commission || 0 : (users.get(hp) || {}).commission_enabled ? Math.min(Math.round(i.price * f * rateA(i.grp)), base) : 0;
      lines.push({ visit_id: v.id, date: v.date, code: v.code, customer_name: v.customer_name, service: i.name, grp: i.grp, main: (users.get(doer) || {}).full_name || '', asst: hp ? (users.get(hp) || {}).full_name || '' : '',
        amount: Math.round(i.price * f) + ((scm.get(i.id) || {}).full || 0), hh_main: i.commission || 0, hh_asst: hhA });
    }
  }
  // Vinh 03/12: "Lượt làm" MỖI DỊCH VỤ 1 DÒNG (khách 3 dịch vụ = 3 dòng, lặp mã HĐ/ngày/khách) → lọc/tìm "Dương" là ra đúng dòng của Dương.
  // Tiền cả hóa đơn (doanh số HĐ, thực thu, tip…) chỉ ghi ở DÒNG ĐẦU của HĐ để cộng cột không bị trùng.
  const byV = new Map(); for (const x of lines) { if (!byV.has(x.visit_id)) byV.set(x.visit_id, []); byV.get(x.visit_id).push(x); }
  const out = [];
  for (const v of visits) {
    const ls = byV.get(v.id) || [{}];
    ls.forEach((x, k) => out.push({ code: v.code, date: v.date, time: v.time, customer_name: v.customer_name, phone: v.phone,
      service: x.service || v.services || '', grp: x.grp || '', main: x.main || v.main_name || '', asst: x.asst || '', amount: x.amount ?? null, hh_main: x.hh_main ?? null, hh_asst: x.hh_asst ?? null,
      ...(k === 0 ? { total: v.total, surcharge: v.surcharge, ship_fee: v.ship_fee || 0, discount: v.discount, card_paid: v.card_paid, cash_paid: v.cash_paid, payment_method: v.payment_method, tip: v.tip,
        main_name: v.main_name, formula: v.formula, note: v.note } : {}) }));
  }
  const lw = sheet(wb, 'Lượt làm', [
    ['Mã HĐ', 'code', 9], ['Ngày', 'date', 11], ['Giờ', 'time', 7], ['Khách', 'customer_name', 22], ['SĐT', 'phone', 13],
    ['Dịch vụ', 'service', 30], ['Nhóm', 'grp', 13], ['Thợ chính', 'main', 12], ['Thợ phụ', 'asst', 12], ['Tiền DV', 'amount', 12, M], ['HH thợ chính', 'hh_main', 12, M], ['HH thợ phụ', 'hh_asst', 11, M],
    ['Doanh số HĐ', 'total', 12, M], ['Phụ thu', 'surcharge', 10, M], ['Tiền ship (thu hộ)', 'ship_fee', 11, M], ['Giảm giá', 'discount', 10, M], ['Trừ thẻ', 'card_paid', 11, M], ['Thực thu', 'cash_paid', 12, M],
    ['Hình thức TT', 'payment_method', 13], ['Tip', 'tip', 9, M], ['Người nhận khách', 'main_name', 13], ['Công thức', 'formula', 34], ['Ghi chú', 'note', 28],
  ], out);
  for (const c of ['H', 'I']) lw.getCell(c + '1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
  // kẻ đậm dòng đầu mỗi hóa đơn cho dễ thấy ranh giới
  let prev = null;
  lw.eachRow((row, n) => { if (n === 1) return; const c = row.getCell(1).value; if (c !== prev && prev !== null) row.border = { top: { style: 'thin', color: { argb: 'FF999999' } } }; prev = c; });
  lw.addRow({ code: 'TỔNG', customer_name: visits.length + ' hóa đơn · ' + lines.length + ' dịch vụ', amount: lines.reduce((a, x) => a + x.amount, 0), hh_main: lines.reduce((a, x) => a + x.hh_main, 0), hh_asst: lines.reduce((a, x) => a + x.hh_asst, 0),
    total: visits.reduce((a, v) => a + (v.total || 0), 0), cash_paid: visits.reduce((a, v) => a + (v.cash_paid || 0), 0), tip: visits.reduce((a, v) => a + (v.tip || 0), 0) }).font = { bold: true };

  const appts = db.prepare(`SELECT a.*, COALESCE(c.name,a.guest_name) name, COALESCE(c.phone,a.guest_phone) phone, c.code customer_code, u.full_name staff_name
    FROM appointments a LEFT JOIN customers c ON c.id=a.customer_id LEFT JOIN users u ON u.id=a.staff_id
    WHERE a.date BETWEEN ? AND ? ORDER BY a.date, a.time`).all(from, '9999-12-31');
  const ST = { booked: 'Đã đặt', arrived: 'Đã đến', done: 'Hoàn thành', cancelled: 'Đã hủy', noshow: 'Không đến' };
  sheet(wb, 'Lịch hẹn', [
    ['Ngày', 'date', 11], ['Giờ', 'time', 7], ['Mã khách', 'customer_code', 9], ['Tên khách', 'name', 24], ['SĐT', 'phone', 13],
    ['Dịch vụ', 'service', 24], ['Thợ', 'staff_name', 12], ['Trạng thái', 'status_vi', 12], ['Ghi chú', 'note', 30],
  ], appts.map((a) => ({ ...a, status_vi: ST[a.status] })));

  const cards = db.prepare(`SELECT cd.*, c.code customer_code, c.name customer_name, c.phone, u.full_name seller_name, k.full_name consultant_name FROM cards cd
    JOIN customers c ON c.id=cd.customer_id LEFT JOIN users u ON u.id=cd.seller_id LEFT JOIN users k ON k.id=cd.consultant_id ORDER BY cd.id`).all();
  const CS = { active: 'Đang dùng', closed: 'Đã đóng', refunded: 'Đã hoàn' };
  const SALE = { new: 'Mới', renewal: 'Mua lại', gift: 'Tặng' };
  sheet(wb, 'Thẻ trả trước', [
    ['Mã thẻ', 'code', 9], ['Gói', 'name', 16], ['Mã khách', 'customer_code', 9], ['Tên khách', 'customer_name', 24], ['SĐT', 'phone', 13],
    ['Ngày bán', 'sold_at', 11], ['Hạn dùng', 'expires_at', 11], ['Giá bán', 'price', 12, M], ['Giá trị', 'value', 12, M], ['Số dư', 'balance', 12, M],
    ['Loại', 'sale_vi', 9], ['NV chốt bán', 'seller_name', 12], ['HH người chốt', 'commission', 11, M], ['Người tư vấn', 'consultant_name', 12], ['HH người tư vấn', 'consultant_commission', 11, M], ['Trạng thái', 'status_vi', 11],
  ], cards.map((c) => ({ ...c, balance: cardBalance(c.id), status_vi: CS[c.status], sale_vi: SALE[c.sale_type] })));

  sheet(wb, 'Dịch vụ', [['Dịch vụ', 'name', 28], ['Giá niêm yết', 'price', 13, M], ['Nhóm doanh số', 'grp', 16], ['% hoa hồng', 'rate', 11], ['Đang dùng', 'active_vi', 10]],
    db.prepare('SELECT * FROM services ORDER BY grp, name').all().map((s) => ({ ...s, rate: s.commission_rate, active_vi: s.active ? 'Có' : 'Không' })));

  // Bản sao lưu đầy đủ (về máy cá nhân hàng tuần): thêm lịch sử thẻ, chi & quỹ, tồn kho, nhập/xuất kho, nhân viên
  if (full) {
    const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    sheet(wb, 'Lịch sử thẻ', [['Mã thẻ', 'card_code', 9], ['Khách', 'customer_name', 24], ['Ngày', 'created_at', 17], ['Số tiền (+nạp / −trừ)', 'amount', 14, M],
      ['Lượt làm', 'visit_code', 10], ['Ghi chú', 'note', 36], ['Người ghi', 'by_name', 14]],
      db.prepare(`SELECT t.*, cd.code card_code, c.name customer_name, v.code visit_code, u.full_name by_name FROM card_txns t JOIN cards cd ON cd.id=t.card_id
        JOIN customers c ON c.id=cd.customer_id LEFT JOIN visits v ON v.id=t.visit_id LEFT JOIN users u ON u.id=t.created_by ORDER BY t.id`).all());
    if (has('expenses')) {
      const ST = { pending: 'Chờ duyệt', approved: 'Đã duyệt', rejected: 'Không duyệt' };
      sheet(wb, 'Chi & quỹ', [['Ngày', 'date', 11], ['Loại', 'kind_vi', 9], ['Số tiền', 'amount', 12, M], ['Nhóm', 'category', 22], ['Nội dung', 'note', 34],
        ['Trạng thái', 'status_vi', 12], ['Lý do', 'reason', 24], ['Người ghi', 'by_name', 14], ['Người duyệt', 'decided_name', 14], ['Đã hoàn quỹ', 'refunded_vi', 10]],
        db.prepare(`SELECT e.*, u.full_name by_name, d.full_name decided_name FROM expenses e LEFT JOIN users u ON u.id=e.created_by LEFT JOIN users d ON d.id=e.decided_by ORDER BY e.date, e.id`).all()
          .map((e) => ({ ...e, kind_vi: e.kind === 'in' ? 'Nạp quỹ' : 'Chi', status_vi: e.kind === 'in' ? '' : ST[e.status], refunded_vi: e.refunded ? 'Có' : '' })));
    }
    if (has('materials')) {
      sheet(wb, 'Tồn kho', [['Mã', 'code', 10], ['Tên', 'name', 34], ['Loại', 'kind_vi', 10], ['Nhóm', 'grp', 14], ['Đơn vị', 'unit', 8], ['Tồn', 'stock', 9], ['Mức báo', 'min_qty', 9],
        ['Giá vốn BQ', 'avg_cost', 12, M], ['Giá trị tồn', 'stock_value', 13, M], ['Giá bán', 'sell_price', 12, M]],
        db.prepare(`SELECT m.*, (SELECT COALESCE(SUM(qty),0) FROM stock_moves s WHERE s.material_id=m.id) stock,
            (SELECT CASE WHEN SUM(qty)>0 THEN SUM(qty*unit_cost)/SUM(qty) ELSE 0 END FROM stock_moves s WHERE s.material_id=m.id AND s.kind='in') avg_cost
          FROM materials m WHERE m.active=1 ORDER BY m.kind, m.grp, m.name`).all()
          .map((m) => ({ ...m, kind_vi: m.kind === 'retail' ? 'Bán lẻ' : 'Hóa chất', stock: Math.round(m.stock * 100) / 100, avg_cost: Math.round(m.avg_cost), stock_value: Math.round(Math.max(0, m.stock) * m.avg_cost) })));
      const MK = { in: 'Nhập', use: 'Dùng', sale: 'Bán', adjust: 'Điều chỉnh' };
      sheet(wb, 'Nhập xuất kho', [['Ngày', 'date', 11], ['Hàng', 'name', 34], ['Loại', 'kind_vi', 11], ['SL', 'qty', 8], ['Đơn giá vốn', 'unit_cost', 12, M], ['NCC', 'supplier', 16], ['Lượt làm', 'visit_code', 10], ['Ghi chú', 'note', 30], ['Người ghi', 'by_name', 14]],
        db.prepare(`SELECT s.*, m.name, v.code visit_code, u.full_name by_name FROM stock_moves s JOIN materials m ON m.id=s.material_id LEFT JOIN visits v ON v.id=s.visit_id
          LEFT JOIN users u ON u.id=s.created_by ORDER BY s.date, s.id`).all().map((s) => ({ ...s, kind_vi: MK[s.kind] || s.kind, unit_cost: Math.round(s.unit_cost) })));
    }
    const RL = { owner: 'Lãnh đạo', manager: 'Quản lý', staff: 'Nhân viên' };
    sheet(wb, 'Nhân viên', [['Tên', 'full_name', 18], ['Tài khoản', 'username', 14], ['Quyền', 'role_vi', 11], ['Đang làm', 'active_vi', 9], ['Tính hoa hồng', 'cm_vi', 12]],
      db.prepare('SELECT * FROM users ORDER BY id').all().map((u) => ({ ...u, role_vi: RL[u.role] || u.role, active_vi: u.active ? 'Có' : 'Không', cm_vi: u.commission_enabled ? 'Có' : 'Không' })));
  }

  return wb.xlsx.writeBuffer();
}

module.exports = { exportWorkbook };
