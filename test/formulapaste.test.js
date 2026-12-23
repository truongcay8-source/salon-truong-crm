'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-fp-'));
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.SEED_PASSWORD = 'tam12345';
require('../server/index');
const { db } = require('../server/db');
const F = require('../server/formulapaste');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const text = fs.readFileSync(path.join(__dirname, 'fixtures/cong-thuc-23-12.txt'), 'utf8');

test('tách đoạn công thức thợ ghi: 18 lần, đúng ngày/tên/công thức/kết quả', () => {
  const r = F.parse(text);
  assert.equal(r.length, 18);
  const ha = r[0];
  assert.equal(ha.date, '2026-11-07'); assert.equal(ha.phone, '0972178632'); assert.equal(ha.hint, 'hoà bình');
  assert.match(ha.formula, /^B9cb 25ml/); assert.match(ha.wish, /nâu lạnh/); assert.match(ha.result, /^màu vẫn hơi ấm/);
  const kl = r.find((e) => e.name === 'Khánh Linh');
  assert.equal(kl.date, '2026-12-13', '"12/13" = 13/12');
  assert.equal(r.filter((e) => e.date === '2026-11-30').length, 2, '30/11 có 2 khách (C.Linh + C Hiền)');
  assert.equal(r.find((e) => e.name === 'Pop').formula.split('\n')[0], 'chấm chân 6.46 30ml 9.40 10ml oxi 30');
  const thanh = r.find((e) => e.name === 'C Thanh');
  assert.match(thanh.formula, /^8c 70ml/);
});

test('gợi ý khách: SĐT khớp chắc; trùng tên ưu tiên người có hóa đơn hóa chất ngày đó; lưu → hóa đơn + hồ sơ', () => {
  const owner = db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get();
  const cust = db.prepare('INSERT INTO customers(code,name,phone) VALUES (?,?,?)');
  const ha = cust.run('KHT1', 'Chị Hà', '0972178632').lastInsertRowid;
  const kl1 = cust.run('KHT2', 'Khánh Linh', '0911111111').lastInsertRowid;
  const kl2 = cust.run('KHT3', 'Khánh Linh (mẹ Alex)', '0935188866').lastInsertRowid;
  const visit = (cid, date, code) => {
    const v = db.prepare("INSERT INTO visits(code,customer_id,date,status,total,main_staff_id) VALUES (?,?,?,'done',500000,?)").run(code, cid, date, owner.id).lastInsertRowid;
    db.prepare("INSERT INTO visit_items(visit_id,name,grp,price) VALUES (?,'Nhuộm','Hóa chất',500000)").run(v);
    return v;
  };
  const vHa = visit(ha, '2026-11-07', 'LT001');
  const vKl = visit(kl2, '2026-12-13', 'LT002');
  const pv = F.preview(text);
  const eHa = pv.find((e) => e.phone === '0972178632');
  assert.equal(eHa.customer_id, ha); assert.equal(eHa.visit_id, vHa);
  const eKl = pv.find((e) => e.date === '2026-12-13');
  assert.equal(eKl.customer_id, kl2, 'chọn Khánh Linh có hóa đơn hóa chất 13/12');
  assert.ok(eKl.candidates.some((c) => c.id === kl1));
  const r = F.apply([eHa, eKl].map((e) => ({ customer_id: e.customer_id, visit_id: e.visit_id, date: e.date, formula: e.formula, result: e.result, hair_before: e.hair_before, wish: e.wish })), owner);
  assert.equal(r.saved, 2); assert.equal(r.with_visit, 2);
  const v = db.prepare('SELECT formula, result, hair_before FROM visits WHERE id=?').get(vHa);
  assert.match(v.formula, /9graypearl 15ml/); assert.match(v.result, /hơi ấm/); assert.match(v.hair_before, /Tóc tự nhiên 1cm/);
  assert.match(db.prepare('SELECT formula FROM customers WHERE id=?').get(kl2).formula, /4\.14/);
  assert.ok(db.prepare('SELECT formula FROM visits WHERE id=?').get(vKl).formula);
  assert.throws(() => F.apply([{ customer_id: ha, visit_id: vKl, date: '2026-11-07', formula: 'x 10ml' }], owner), /không thuộc khách/);
});
