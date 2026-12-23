'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-fn-'));
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.SEED_PASSWORD = 'tam12345';
require('../server/index');
const { db } = require('../server/db');
const L = require('../server/logic');
const FN = require('../server/formulanote');
const { parseFormula } = require('../public/formula.js');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('Ghi công thức: danh sách đầu chưa ghi, nhân viên ghi → khách + giá cốt; mã hàng kho đọc được; lượt cũ chặn', () => {
  const st = db.prepare("SELECT id, role FROM users WHERE username='duong'").get();
  const mid = db.prepare("INSERT INTO materials(code,name,kind,unit,size,size_unit) VALUES ('VT7701','Màu Không Mã','service','Tuýp',100,'g')").run().lastInsertRowid;
  db.prepare("INSERT INTO stock_moves(material_id,date,kind,qty,unit_cost) VALUES (?,?,'in',3,200000)").run(mid, L.addDays(L.today(), -20));
  const cid = db.prepare("INSERT INTO customers(code,name) VALUES ('KFN1','Chị Test FN')").run().lastInsertRowid;
  const mk = (date) => { const v = db.prepare("INSERT INTO visits(code,customer_id,date,time,main_staff_id,status,total) VALUES (?,?,?,?,?,'done',800000)").run('LFN' + date, cid, date, '10:00', st.id).lastInsertRowid;
    db.prepare("INSERT INTO visit_items(visit_id,name,grp,price) VALUES (?,?,?,800000)").run(v, 'Nhuộm', 'Hóa chất'); return v; };
  const v = mk(L.today()), old = mk(L.addDays(L.today(), -60));
  const t = FN.todo(st, 'day');
  const row = t.rows.find((x) => x.id === v);
  assert.ok(row && !row.has_formula && row.mine);
  assert.ok(!('total' in row) && !('cost' in row), 'không lộ tiền');
  const mats = db.prepare('SELECT id, code, name, kind, size, size_unit, formula_keys, formula_default, active FROM materials').all();
  assert.equal(parseFormula('VT7701 50g', mats).lines[0].material_id, mid);
  FN.save(st, v, { formula: 'VT7701 50g', result: 'đẹp' });
  assert.equal(db.prepare('SELECT formula FROM customers WHERE id=?').get(cid).formula, 'VT7701 50g');
  assert.equal(db.prepare('SELECT cost FROM visits WHERE id=?').get(v).cost, 100000);
  assert.ok(FN.todo(st, 'day').rows.find((x) => x.id === v).has_formula);
  assert.throws(() => FN.save(st, old, { formula: 'VT7701 10g' }), /40 ngày/);
});

test('mã viết tắt tự đặt: ngắn, không trùng, lưu vào hàng kho', () => {
  const all = [{ id: 1, name: 'Guytang Mydentity 6SM', code: 'VT1' }, { id: 2, name: 'Guytang Mydentity 6SM 57g', code: 'VT2', formula_keys: '6sm' },
    { id: 3, name: 'Milbon Addicthy Gray Pearl 9', code: 'VT3' }, { id: 4, name: 'Bột tẩy thanh lý 500g', code: 'VT4' }, { id: 5, name: 'Milbon Ordeve 10-30', code: 'VT5' }];
  assert.equal(FN.shortKey(all[0], all), 'my6sm');
  assert.equal(FN.shortKey(all[2], all), '9gray');
  assert.equal(FN.shortKey(all[3], all), 'bottay');
  assert.equal(FN.shortKey(all[4], all), 'or1030');
  const id = db.prepare("INSERT INTO materials(code,name,kind,unit,size,size_unit) VALUES ('VT7702','Milbon Addicthy Cobalt Blue 7','service','Tuýp',80,'g')").run().lastInsertRowid;
  assert.equal(FN.ensureKey(id).key, '7cobalt');
  assert.equal(db.prepare('SELECT formula_keys FROM materials WHERE id=?').get(id).formula_keys, '7cobalt');
  const mats = db.prepare('SELECT id, code, name, kind, size, size_unit, formula_keys, formula_default, active FROM materials').all();
  assert.equal(parseFormula('7cobalt 20g', mats).lines[0].material_id, id);
});
