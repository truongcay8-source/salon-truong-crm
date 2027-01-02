'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-cut-'));
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.SEED_PASSWORD = 'tam12345';
require('../server/index');
const { db } = require('../server/db');
const L = require('../server/logic');
const P = require('../server/payroll');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('HH cắt bậc thang riêng: % bậc × toàn bộ DS cắt, MAX với % theo cấp, trích phần người phụ', () => {
  const owner = db.prepare("SELECT * FROM users WHERE role='owner'").get();
  const tr = db.prepare("SELECT id FROM users WHERE username='duong'").get().id;
  const thu = db.prepare("SELECT id FROM users WHERE username='thu'").get().id;
  db.prepare('UPDATE users SET commission_enabled=1 WHERE id IN (?,?)').run(tr, thu);
  const cut = db.prepare("SELECT id FROM services WHERE grp='Cắt' AND active=1 ORDER BY id LIMIT 1").get().id;
  db.prepare('UPDATE services SET commission_rate=0.1 WHERE id=?').run(cut);
  const cid = L.createCustomer ? null : null;
  const c1 = db.prepare("INSERT INTO customers(code,name,phone) VALUES ('KTEST1','Khách bậc 1','0911000001')").run().lastInsertRowid;
  const c2 = db.prepare("INSERT INTO customers(code,name,phone) VALUES ('KTEST2','Khách bậc 2','0911000002')").run().lastInsertRowid;
  // 1 lượt có phụ (Thu), 1 lượt tự cắt; mỗi lượt 20tr cho dễ tính → DS cắt 40tr
  L.saveVisit({ customer_id: c1, date: '2026-08-05', time: '10:00', main_staff_id: tr, assistant_id: thu, payment_method: 'Tiền mặt', items: [{ service_id: cut, price: 20000000 }] }, owner);
  L.saveVisit({ customer_id: c2, date: '2026-08-06', time: '10:00', main_staff_id: tr, payment_method: 'Tiền mặt', items: [{ service_id: cut, price: 20000000 }] }, owner);
  let row = P.compute('2026-08').rows.find((x) => x.user_id === tr);
  assert.equal(row.cut_tier, null, 'chưa cài bậc → theo % dịch vụ');
  assert.equal(row.commission_detail.service, 2000000 - 600000 + 2000000, 'lượt có phụ: % dòng − 3% phụ; tự cắt: đủ % dòng');
  const tiers = JSON.stringify([[0, 0.15], [25e6, 0.18], [35e6, 0.22], [50e6, 0.25], [70e6, 0.27], [90e6, 0.32]]);
  db.prepare('INSERT INTO payroll_params(user_id, cut_tiers, cut_min_pct, cut_asst_deduct) VALUES (?,?,0,1) ON CONFLICT(user_id) DO UPDATE SET cut_tiers=excluded.cut_tiers, cut_min_pct=0, cut_asst_deduct=1').run(tr, tiers);
  row = P.compute('2026-08').rows.find((x) => x.user_id === tr);
  assert.equal(row.cut_tier.pct, 0.22, '40tr rơi bậc 35–50tr');
  assert.equal(row.cut_tier.gross, 8800000, '22% × toàn bộ 40tr, không lũy tiến');
  assert.equal(row.cut_tier.asst, 600000, 'phần phụ 3% trích ra');
  assert.equal(row.commission_detail.service, 8200000);
  const thuRow = P.compute('2026-08').rows.find((x) => x.user_id === thu);
  assert.equal(thuRow.commission_detail.assist, 600000, 'người phụ vẫn nhận 3%');
  db.prepare('UPDATE payroll_params SET cut_min_pct=0.27, cut_asst_deduct=0 WHERE user_id=?').run(tr);
  row = P.compute('2026-08').rows.find((x) => x.user_id === tr);
  assert.equal(row.cut_tier.pct, 0.27, '% theo cấp cao hơn bậc → lấy % cấp');
  assert.equal(row.commission_detail.service, 10800000, 'tiệm trả thêm phụ: không trích');
});

test('bán sản phẩm: không chia người phụ; cắt 13%: chính 10% + phụ 3%', () => {
  const ids = db.prepare("SELECT id FROM users WHERE username IN ('duong','thu') ORDER BY username").all().map((x) => x.id);
  const [duong, thu] = ids;
  db.prepare('UPDATE users SET commission_enabled=1 WHERE id IN (?,?)').run(duong, thu);
  const its = [{ price: 500000, grp: 'Bán sản phẩm', commission_rate: 0.1, staff_id: null, assistant_id: thu }, { price: 200000, grp: 'Cắt', commission_rate: 0.13, staff_id: null, assistant_id: thu }];
  L.splitCommission(its, duong, null, 1);
  assert.equal(its[0].commission, 50000); assert.equal(its[0].asst_commission, 0);
  assert.equal(its[1].commission, 20000); assert.equal(its[1].asst_commission, 6000);
});
