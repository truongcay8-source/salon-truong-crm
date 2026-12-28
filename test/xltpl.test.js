'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-xl-'));
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.SEED_PASSWORD = 'tam12345';
require('../server/index');
const { db } = require('../server/db');
const X = require('../server/xltpl');
const ExcelJS = require('exceljs');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const owner = () => db.prepare("SELECT id, role FROM users WHERE role='owner' LIMIT 1").get();
async function fill(buf, rows, sheetIdx = 0) {
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf);
  const ws = wb.worksheets[sheetIdx];
  rows.forEach((r, i) => r.forEach((v, j) => { if (v !== undefined) ws.getCell(i + 2, j + 1).value = v; }));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const stock = (mid) => db.prepare('SELECT COALESCE(SUM(qty),0) q FROM stock_moves WHERE material_id=?').get(mid).q;

test('mẫu Nhập hàng: kiểm tra không lưu, nhập tạo phiếu + hàng mới + nợ NCC, nhập lại không trùng', async () => {
  const u = owner();
  const mid = db.prepare("INSERT INTO materials(code,name,kind,unit) VALUES ('VT8001','Thuốc nhuộm Test 7.1','service','Tuýp')").run().lastInsertRowid;
  const tpl = await X.template('purchase');
  const buf = await fill(tpl, [
    // Ngày, Số phiếu, NCC, Tên hàng, Loại, ĐV, SL, Giá, CK, Giá bán, Đã trả, Trả bằng, Ghi chú
    ['20/12/2026', 'HD01', 'NCC A', 'Thuốc nhuộm Test 7.1', null, null, 10, '100.000', 5000, null, 500000, 'Tiền mặt', null],
    ['20/12/2026', 'HD01', 'NCC A', 'Sáp mới XYZ 80g', 'Bán lẻ', 'Hộp', 2, 200000, null, 350000, null, null, null],
    ['20/12/2026', 'HD02', 'NCC B', 'Thuốc nhuộm Test 7.1', null, null, 0, 100000],
  ]);
  let r = await X.run('purchase', buf, u, { apply: false });
  assert.equal(r.summary.ok, 2); assert.equal(r.summary.error, 1);
  assert.match(r.rows[2].errs[0], /Số lượng/);
  assert.equal(stock(mid), 0, 'kiểm tra không lưu');
  assert.ok(!db.prepare("SELECT 1 FROM materials WHERE name='Sáp mới XYZ 80g'").get());
  r = await X.run('purchase', buf, u, { apply: true });
  assert.equal(r.summary.purchases, 1);
  assert.equal(stock(mid), 10);
  const p = db.prepare("SELECT * FROM purchases WHERE ref_no='HD01'").get();
  assert.equal(p.total, 10 * 95000 + 2 * 200000);
  assert.equal(db.prepare('SELECT SUM(amount) s FROM purchase_pays WHERE purchase_id=?').get(p.id).s, 500000);
  const m = db.prepare("SELECT * FROM materials WHERE name='Sáp mới XYZ 80g'").get();
  assert.equal(m.kind, 'retail'); assert.equal(m.sell_price, 350000);
  r = await X.run('purchase', buf, u, { apply: true });
  assert.equal(r.summary.ok, 0); assert.equal(r.summary.skip, 2);
  assert.equal(stock(mid), 10, 'nhập lại không cộng kho 2 lần');
});

test('mẫu Xuất kho: trừ kho theo giá vốn, tên không có báo lỗi, nhập lại không trùng', async () => {
  const u = owner();
  const mid = db.prepare("SELECT id FROM materials WHERE name='Thuốc nhuộm Test 7.1'").get().id;
  const buf = await fill(await X.template('stockout'), [
    ['21/12/2026', 'Thuốc nhuộm Test 7.1', 3, 'Hỏng / hết hạn', 'rơi vỡ'],
    ['21/12/2026', 'Không có hàng này', 1, 'Khác'],
    ['21/12/2026', 'Thuốc nhuộm Test 7.1', 1, null],
  ]);
  let r = await X.run('stockout', buf, u, { apply: true });
  assert.equal(r.summary.ok, 1); assert.equal(r.summary.error, 2);
  assert.equal(stock(mid), 7);
  assert.equal(r.summary.cost, 3 * 95000);
  r = await X.run('stockout', buf, u, { apply: true });
  assert.equal(r.summary.ok, 0);
  assert.equal(stock(mid), 7);
  const staff = { id: 999, role: 'staff' };
  await assert.rejects(X.run('stockout', buf, staff, {}), /quyền/);
});

test('mẫu Bảng lương: mẫu điền sẵn tên, nhập số gốc → app tự tính thực nhận, tháng chốt thì chặn', async () => {
  const u = owner();
  const month = '2026-12';
  const tpl = await X.template('payroll', { month });
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(tpl);
  const ws = wb.worksheets[0];
  assert.equal(ws.name, 'Bảng lương 2026-12');
  const names = []; ws.eachRow((row, rn) => { if (rn > 1) names.push(row.getCell(1).value); });
  assert.ok(names.length >= 2, 'có sẵn tên nhân viên');
  ws.getCell(2, 2).value = 24; ws.getCell(2, 5).value = '1.000.000'; ws.getCell(2, 6).value = 200000;
  ws.getCell(3, 3).value = 150; // KPI sai
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  await assert.rejects(X.run('payroll', buf, u, { month: '2026-11' }), /tháng 2026-12/);
  let r = await X.run('payroll', buf, u, { apply: false, month });
  assert.equal(r.summary.error, 1);
  assert.ok(!db.prepare('SELECT 1 FROM payroll_inputs WHERE month=?').get(month), 'kiểm tra không lưu');
  r = await X.run('payroll', buf, u, { apply: true, month });
  const uid = db.prepare('SELECT id FROM users WHERE full_name=?').get(names[0]).id;
  const inp = db.prepare('SELECT * FROM payroll_inputs WHERE month=? AND user_id=?').get(month, uid);
  assert.equal(inp.days, 24); assert.equal(inp.advance, 1000000); assert.equal(inp.plus, 200000);
  assert.match(r.rows[0].after, /thực nhận/);
  db.prepare("INSERT INTO payroll_locks(month,data) VALUES (?, '{}')").run(month);
  await assert.rejects(X.run('payroll', buf, u, { apply: true, month }), /đã chốt/);
});

test('file sai mẫu báo rõ thiếu cột', async () => {
  const wb = new ExcelJS.Workbook(); wb.addWorksheet('x').addRow(['abc']);
  await assert.rejects(X.run('purchase', Buffer.from(await wb.xlsx.writeBuffer()), owner(), {}), /không đúng mẫu/);
});

test('Nhập hàng: hẹn trả NCC → nhắc trả; hàng bán lẻ chưa có giá tự đặt = giá nhập thực + 30% (kể cả mua 5 tặng 1)', async () => {
  const u = owner();
  const P = require('../server/purchase');
  const L = require('../server/logic');
  const tpl = await X.template('purchase');
  // Ngày, Số phiếu, NCC, Tên hàng, Loại, ĐV, SL, Giá, CK, Giá bán, Đã trả, Trả bằng, Chờ xác nhận, Hẹn trả, Ghi chú
  const due = L.addDays(L.today(), 2).split('-').reverse().join('/');
  const buf = await fill(tpl, [
    [L.today().split('-').reverse().join('/'), 'BH007686', 'Davines', 'Kem giữ nếp Test Paste 125ml', 'Bán lẻ', 'Hộp', 5, 435000, null, null, null, null, null, due],
    [L.today().split('-').reverse().join('/'), 'BH007686', 'Davines', 'Kem giữ nếp Test Paste 125ml', 'Bán lẻ', 'Hộp', 1, 435000, 435000],
  ]);
  let r = await X.run('purchase', buf, u, { apply: false });
  assert.ok(r.rows[0].warns.some((w) => /tự đặt 472\.000/.test(w)), JSON.stringify(r.rows[0].warns));
  r = await X.run('purchase', buf, u, { apply: true });
  const m = db.prepare("SELECT * FROM materials WHERE name='Kem giữ nếp Test Paste 125ml'").get();
  assert.equal(m.sell_price, 472000); // 2.175.000 / 6 = 362.500 × 1,3 = 471.250 → làm tròn lên 472.000
  const p = db.prepare("SELECT * FROM purchases WHERE ref_no='BH007686'").get();
  assert.equal(p.total, 2175000); assert.ok(p.due_date);
  assert.ok(P.dueSoon(3).some((x) => x.id === p.id && x.owe === 2175000));
  // Chưa trả NCC vẫn có hàng trong kho để bán
  assert.equal(stock(m.id), 6);
});

test('Phiếu chờ xác nhận (Hằng Hair): chưa cộng kho, chưa nợ NCC; Xác nhận → nhập thật; Hủy → bỏ', async () => {
  const u = owner();
  const P = require('../server/purchase');
  const L = require('../server/logic');
  const d = L.today().split('-').reverse().join('/');
  const tpl = await X.template('purchase');
  // ..., Trả bằng, Chờ xác nhận, Hẹn trả, Ghi chú
  const buf = await fill(tpl, [
    [d, 'K18-HANG', 'K18', 'Dầu gội Test K18 250ml', 'Bán lẻ', 'Chai', 1, 562000, null, null, null, null, 'x'],
    [d, 'K18-HANG', 'K18', 'Dầu xả Test K18 250ml', 'Bán lẻ', 'Chai', 1, 562000],
  ]);
  let r = await X.run('purchase', buf, u, { apply: true });
  assert.ok(!db.prepare("SELECT 1 FROM materials WHERE name='Dầu gội Test K18 250ml'").get(), 'chưa tạo hàng');
  assert.ok(!db.prepare("SELECT 1 FROM purchases WHERE ref_no='K18-HANG'").get(), 'chưa có phiếu nhập / nợ NCC');
  const ds = P.drafts(); assert.equal(ds.length, 1); assert.equal(ds[0].total, 1124000);
  r = await X.run('purchase', buf, u, { apply: true });
  assert.equal(P.drafts().length, 1, 'nhập lại file không tạo phiếu chờ thứ 2');
  const cf = P.create({ ...JSON.parse(db.prepare('SELECT body FROM purchase_drafts WHERE id=?').get(ds[0].id).body) }, u);
  assert.equal(cf.total, 1124000);
  const m = db.prepare("SELECT * FROM materials WHERE name='Dầu gội Test K18 250ml'").get();
  assert.equal(stock(m.id), 1); assert.equal(m.sell_price, 731000);
});
