'use strict';
// Vinh 02/01/2027: tiền ship hộ khách (tự ghi phiếu chi, không tính doanh số/HH) + phụ thu có hạng mục trả mùng 5 cùng tip
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-ship-'));
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.SEED_PASSWORD = 'tam12345';
require('../server/index');
const { db } = require('../server/db');
const L = require('../server/logic');
const pos = require('../server/pos');
const tips = require('../server/tips');
const payroll = require('../server/payroll');
const fin = require('../server/finance');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('ship + phụ thu hạng mục', () => {
  const owner = db.prepare("SELECT * FROM users WHERE role='owner' LIMIT 1").get();
  const uid = (n) => db.prepare('SELECT id FROM users WHERE full_name=?').get(n).id;
  const cust = db.prepare("INSERT INTO customers(code,name,phone) VALUES ('KTEST','Khách ship','0900000001')").run().lastInsertRowid;
  const svc = db.prepare("SELECT * FROM services WHERE grp='Cắt' AND active=1 ORDER BY id LIMIT 1").get();
  const day = L.today();
  const month = day.slice(0, 7);
  db.prepare("UPDATE settings SET value=? WHERE key='surcharge_tip_from'").run(month);

  const v = L.saveVisit({ customer_id: cust, main_staff_id: uid('Dương'), date: day, time: '19:30', items: [{ service_id: svc.id }],
    surcharge_items: [{ cat: 'Ngoài giờ (sau 19h)', amount: 30000 }, { cat: 'Tóc dài / dày', amount: 60000 }],
    ship_fee: 25000, ship_note: 'Grab', ship_source: 'fund', payment_method: 'Tiền mặt' }, owner);
  const row = db.prepare('SELECT * FROM visits WHERE id=?').get(v);
  assert.equal(row.surcharge, 90000);
  assert.equal(JSON.parse(row.surcharge_items).length, 2);
  assert.equal(row.total, svc.price + 90000, 'ship không vào doanh số');
  assert.equal(row.cash_paid, svc.price + 90000);
  assert.equal(row.ship_fee, 25000);

  // Phiếu chi ship tự tạo, gắn hóa đơn
  const ex = db.prepare('SELECT * FROM expenses WHERE ship_visit_id=?').get(v);
  assert.ok(ex); assert.equal(ex.amount, 25000); assert.equal(ex.source, 'fund'); assert.equal(ex.status, 'approved');

  // Két: + ship TM, − phiếu chi ship → không lệch
  const c = pos.expectedCash(day);
  assert.equal(c.ship, 25000);
  assert.equal(c.total, c.float + c.topup + c.visits + c.tips + c.cards + c.debts - c.reimb - c.lent - c.advances);

  // Lãi lỗ không tính phiếu chi ship
  assert.ok(!require('../server/expenses').monthExpenses(month).some((e) => e.ship_visit_id === v));

  // Phụ thu sang trang Chia tip, không vào hoa hồng
  const t = tips.tipReport(month);
  assert.ok(t.surcharge.on);
  const inv = t.surcharge.invoices.find((x) => x.id === v);
  assert.ok(inv); assert.equal(inv.cats.length, 2);
  const staffPart = 90000 - Math.round(90000 * 0.33);
  assert.equal(inv.staff_part, staffPart); assert.equal(inv.salon_part, 90000 - staffPart);
  const duong = t.shares.find((x) => x.user_id === uid('Dương'));
  assert.equal(duong.surcharge, staffPart);
  const sales = L.salesReport(month + '-01', day, owner);
  const sr = sales.rows.find((x) => x.user_id === uid('Dương'));
  assert.equal(sr.total_commission, sr.main_commission + sr.assistant_commission + sr.card_commission, 'HH không gồm phụ thu');
  const p = payroll.compute(month).rows.find((x) => x.user_id === uid('Dương'));
  assert.equal(p.commission_detail.surcharge, 0);
  assert.equal(p.surcharge5, staffPart);
  assert.equal(p.due10, p.net - p.tip5);
  assert.ok(p.tip5 >= staffPart);

  // Sửa bỏ ship → phiếu chi tự xóa; xóa hóa đơn → không còn phiếu chi
  L.saveVisit({ customer_id: cust, main_staff_id: uid('Dương'), date: day, time: '19:30', items: [{ service_id: svc.id }], surcharge: 90000, ship_fee: 0, payment_method: 'Tiền mặt' }, owner, row);
  const row2 = db.prepare('SELECT * FROM visits WHERE id=?').get(v);
  assert.equal(row2.surcharge_items, row.surcharge_items, 'gửi số tổng không đổi → giữ hạng mục');
  assert.ok(!db.prepare('SELECT 1 FROM expenses WHERE ship_visit_id=?').get(v));
  L.saveVisit({ customer_id: cust, main_staff_id: uid('Dương'), date: day, items: [{ service_id: svc.id }], ship_fee: 40000, ship_source: 'owner', payment_method: 'Chuyển khoản' }, owner, row2);
  assert.equal(db.prepare('SELECT source FROM expenses WHERE ship_visit_id=?').get(v).source, 'owner');
  L.deleteVisit(v, 'test', owner);
  assert.ok(!db.prepare('SELECT 1 FROM expenses WHERE ship_visit_id=?').get(v));

  // Tháng trước mốc: phụ thu vẫn nằm trong hoa hồng như cũ
  db.prepare("UPDATE settings SET value='2099-01' WHERE key='surcharge_tip_from'").run();
  assert.equal(tips.tipReport(month).surcharge.on, false);
  assert.ok(fin);
});
