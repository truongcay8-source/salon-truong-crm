'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os'), fs = require('fs'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-cd-'));
process.env.NODE_ENV = 'test';
const { parseBooking } = require('../server/chat');

const ctx = { today: '2026-12-28', staff: [{ id: 2, username: 'truong', full_name: 'Trường', aliases: '', level: 'Director', role: 'manager' }], services: [{ name: 'Cắt tóc nam', active: 1 }], usage: {}, staffUsage: {} };

test('ngày vừa qua (gõ nhầm tháng) không tự đẩy sang năm sau', () => {
  const d = parseBooking('ngay 29/11 10h30 long gà cắt tóc trường', { ...ctx });
  assert.ok(d);
  assert.equal(d.date, '2026-11-29');
  assert.equal(d.date_past, true);
});
test('ngày qua lâu (tháng 1 khi đang tháng 12) → năm sau', () => {
  const d = parseBooking('chị Lan 5/1 9h cắt với trường', { ...ctx });
  assert.equal(d.date, '2027-01-05');
  assert.ok(!d.date_past);
});
test('ngày sắp tới giữ nguyên', () => {
  const d = parseBooking('anh Long 29/12 10h30 cắt trường', { ...ctx });
  assert.equal(d.date, '2026-12-29');
});
test('"mai 29/11" khi hôm nay 28/12 → lấy theo chữ mai (29/12), báo lệch', () => {
  const d = parseBooking('mai 29/11 10h30 long gà cắt tóc trường', { ...ctx });
  assert.equal(d.date, '2026-12-29');
  assert.equal(d.date_conflict, '29/11');
  assert.ok(!d.date_past);
});
