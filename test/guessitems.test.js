'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-gi-'));
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.SEED_PASSWORD = 'tam12345';
require('../server/index');
const { db } = require('../server/db');
const BM = require('../server/bookmoney');
const { cellColor } = require('../server/importer');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const services = () => db.prepare('SELECT id, name, price, active, grp FROM services').all();

test('ô sổ có dịch vụ + tiền → điền sẵn dòng dịch vụ, tổng khớp tiền ghi', () => {
  const S = services();
  const g = BM.guessItems('C Lan 0912345678 uốn 1tr2', 'Stylist', S);
  assert.ok(g.items.length >= 1, 'có dòng dịch vụ');
  assert.ok(g.items.every((i) => i.service_id), 'dòng nào cũng có mã dịch vụ');
  assert.strictEqual(g.items.reduce((a, i) => a + Number(i.price), 0), 1200000);
  const n = BM.guessItems('gội 100', 'Stylist', S);
  assert.ok(n.items.length === 1 && /Gội/.test(n.items[0].name));
});

test('ô chỉ có tên khách → không đoán dịch vụ', () => {
  assert.deepStrictEqual(BM.guessItems('C Hương 0987', 'Stylist', services()).items, []);
  assert.deepStrictEqual(BM.guessItems('', 'Stylist', services()).items, []);
});

test('màu ô sổ: vàng = CK, không màu = tiền mặt (null), tím/hồng = chưa thanh toán, đỏ = hủy', () => {
  const c = (h) => cellColor({ fill: { type: 'pattern', fgColor: { argb: 'FF' + h } } });
  for (const h of ['FFFF00', 'FFE599', 'FFF2CC']) assert.strictEqual(c(h), 'yellow', h);
  for (const h of ['9900FF', 'B4A7D6', 'D9D2E9', '8E7CC3']) assert.strictEqual(c(h), 'purple', h);
  for (const h of ['FF0000', 'EA9999', 'F4CCCC']) assert.strictEqual(c(h), 'red', h);
  assert.strictEqual(c('FFFFFF'), null);
  assert.strictEqual(cellColor({}), null);
});
