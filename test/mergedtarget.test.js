'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-mt-'));
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.SEED_PASSWORD = 'tam12345';
const { db } = require('../server/db');
const I = require('../server/importer');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const add = (code, name, deleted, notes, phone) => db.prepare('INSERT INTO customers(code,name,phone,deleted,notes) VALUES (?,?,?,?,?)').run(code, name, phone || null, deleted, notes || null).lastInsertRowid;

test('tên đã gộp trước đó → nhận về khách đích, không tạo mới', () => {
  const beo = add('KH0112', 'E Beo', 0);
  add('KH9001', 'Beo', 1, ' · Đã gộp vào KH0112 E Beo');
  add('KH9002', 'Beo', 1, ' · Đã gộp vào KH0112 E Beo');
  const idx = I.mergedIndex();
  assert.strictEqual(I.mergedTarget(idx, 'beo', null), beo);
});

test('gộp về 2 nơi khác nhau → không đoán', () => {
  add('KH0200', 'Nhi A', 0); add('KH0201', 'Nhi B', 0);
  add('KH9003', 'Nhi', 1, ' · Đã gộp vào KH0200 Nhi A');
  add('KH9004', 'Nhi', 1, ' · Đã gộp vào KH0201 Nhi B');
  assert.strictEqual(I.mergedTarget(I.mergedIndex(), 'nhi', null), null);
});

test('đích lại bị gộp tiếp → lần tới hồ sơ còn dùng; khác SĐT → bỏ', () => {
  const live = add('KH0300', 'Khoa Điền', 0, null, '0901234567');
  add('KH0299', 'e khoa', 1, ' · Đã gộp vào KH0300 Khoa Điền');
  add('KH9005', 'Khoa', 1, ' · Đã gộp vào KH0299 e khoa');
  const idx = I.mergedIndex();
  assert.strictEqual(I.mergedTarget(idx, 'khoa', null), live);
  assert.strictEqual(I.mergedTarget(idx, 'khoa', '0909999999'), null);
});
