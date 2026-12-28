'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseFormula } = require('../public/formula.js');

const M = [
  { id: 1, name: 'Màu Milbon Ordeve', kind: 'service', size: 80, size_unit: 'g', formula_keys: 'ordeve', formula_default: 1 },
  { id: 2, name: 'Màu Milbon Addicthy', kind: 'service', size: 80, size_unit: 'g', formula_keys: 'addicthy,graypearl,cobalt,colbalt,blue' },
  { id: 3, name: 'Nước pha thuốc nhuộm Activator 20vol – 900ml', kind: 'service', size: 900, size_unit: 'ml' },
  { id: 4, name: 'Nước pha thuốc nhuộm Activator 10vol – 900ml', kind: 'service', size: 900, size_unit: 'ml' },
  { id: 5, name: 'Màu Jaas', kind: 'service', size: null, formula_keys: 'jaas' },
];

test('công thức chị Hà: màu + oxi 20 tự tính theo lượng màu', () => {
  const r = parseFormula('Thân ngọn lv 9 ánh cam\nB9cb 25ml 9graypearl 15ml\n9colbalt blue 10ml oxi 20\nchấm chân để 15′', M);
  const by = Object.fromEntries(r.lines.map((l) => [l.material_id, l.amt]));
  assert.deepEqual(by, { 1: 25, 2: 25, 3: 50 });
  assert.equal(r.unknown.length, 0);
});

test('công thức chị Khánh Linh: số tông → màu mặc định, oxi 10, bỏ qua 10cm', () => {
  const r = parseFormula('10cm tóc mới nhuộm lv 12\nHạ 10cm phần mới nhuộm:\n9nb 35ml 7glca 25ml 8glvi 20ml oxi 10 chấm chân để 20′', M);
  const by = Object.fromEntries(r.lines.map((l) => [l.material_id, l.amt]));
  assert.deepEqual(by, { 1: 80, 4: 80 });
});

test('tỷ lệ 1:1,5, oxi ghi %, hóa chất chưa khai dung tích thì cảnh báo', () => {
  let r = parseFormula('Ordeve 7-NB 30g + Addicthy silver 10g, oxy 6% 1:1,5', M);
  assert.deepEqual(Object.fromEntries(r.lines.map((l) => [l.material_id, l.amt])), { 1: 30, 2: 10, 3: 60 });
  r = parseFormula('jaas 8.0 40ml', M);
  assert.equal(r.lines.length, 0); assert.match(r.warn[0], /dung tích/);
});

test('nhiều màu: lượng đứng trước màu, gõ sai nhẹ, oxi tính theo từng bước', () => {
  const N = [...M, { id: 6, name: 'Màu số 4.14', kind: 'service', size: 60, size_unit: 'ml', formula_keys: '4.14' },
    { id: 7, name: 'Màu số 44.0', kind: 'service', size: 60, size_unit: 'ml', formula_keys: '44.0' },
    { id: 8, name: 'Activator 30vol', kind: 'service', size: 900, size_unit: 'ml' }];
  const by = (r) => Object.fromEntries(r.lines.map((l) => [l.material_id, l.amt]));
  // "Chấm chân 22ml 44,0+23 ml 4,14+oxi 20": lượng trước, số thập phân dấu phẩy
  let r = parseFormula('Chấm chân 22ml 44,0+23 ml 4,14+oxi 20. Để 40’.', N);
  assert.deepEqual(by(r), { 7: 22, 6: 23, 3: 45 }); assert.equal(r.unknown.length, 0);
  // dính liền "40ml4.14", 2 bước 2 loại oxi
  r = parseFormula('40ml4.14+20ml 44.0+ oxi 20 cách chân. Còn lại màu thêm 10ml 4.14+oxi 30 chấm chân', N);
  assert.deepEqual(by(r), { 6: 50, 7: 20, 3: 60, 8: 10 });
  // gõ sai "cobbalt" vẫn ra Addicthy (mã cobalt), "oxic20" vẫn là oxi 20
  r = parseFormula('9cobbalt 10ml oxic20', N);
  assert.deepEqual(by(r), { 2: 10, 3: 10 });
});

test('số màu dính liền lượng: 6.4640ml = 6.46 + 40ml; nhiều cách đọc thì không đoán', () => {
  const N = [...M, { id: 6, name: 'Mask 6.46', kind: 'service', size: 100, size_unit: 'ml', formula_keys: '6.46' },
    { id: 7, name: 'Mask 6.11', kind: 'service', size: 100, size_unit: 'ml', formula_keys: '6.11' },
    { id: 8, name: 'Mask 4.14', kind: 'service', size: 100, size_unit: 'ml', formula_keys: '4.14' }];
  const by = (r) => Object.fromEntries(r.lines.map((l) => [l.material_id, l.amt]));
  let r = parseFormula('chấm chân 6,4630 + 4.1415g + oxi 20', N);
  assert.deepEqual(by(r), { 6: 30, 8: 15, 3: 45 });
  assert.ok(r.lines.find((l) => l.material_id === 6).guessed);
  // 6.1150: 6.1 150ml hay 6.11 50ml → chỉ 6.11 có trong kho → 6.11 50ml
  r = parseFormula('6.1150 + oxi 20', N);
  assert.deepEqual(by(r), { 7: 50, 3: 50 });
  // 6.4150: 6.4 150ml hay 6.41 50ml, cả hai đều chưa có trong kho → không trừ kho, báo để ghi lại
  r = parseFormula('6.4150 oxi 20', N);
  assert.equal(r.lines.length, 0);
  assert.equal(r.ambiguous.length, 1);
  assert.match(r.unknown[0], /6\.4 150ml hay 6\.41 50ml/);
  // số thập phân bình thường không bị tách
  r = parseFormula('2.5ml 6.46 + 9nb 30g', N);
  assert.deepEqual(by(r), { 6: 2.5, 1: 30 });
});

test('số màu trùng tuýp Conscious trong kho → trừ Conscious, còn lại vẫn Ordeve', () => {
  const N = [...M, { id: 11, name: 'Thuốc nhuộm tóc Conscious 8NB – 80gr', kind: 'service', size: 80, size_unit: 'g' },
    { id: 12, name: 'Thuốc nhuộm tóc Conscious TA – 80gr', kind: 'service', size: 80, size_unit: 'g' },
    { id: 13, name: 'Thuốc nhuộm tóc Conscious 10P – 80gr', kind: 'service', size: 80, size_unit: 'g' }];
  const r = parseFormula('Chấm chân: 10p 30ml 8nb 5ml ta 3ml 7cb 20ml oxi 20', N);
  const by = Object.fromEntries(r.lines.map((l) => [l.material_id, l.amt]));
  assert.deepEqual(by, { 13: 30, 11: 5, 12: 3, 1: 20, 3: 58 });
  // "tam" không bị hiểu là TA
  assert.ok(!parseFormula('tam 10ml', N).lines.some((l) => l.material_id === 12));
});

test('tuýp Conscious nhập SAU ngày làm thì không trừ Conscious (lúc đó dùng hãng khác)', () => {
  const N = [...M, { id: 13, name: 'Thuốc nhuộm tóc Conscious 10P – 80gr', kind: 'service', size: 80, size_unit: 'g', first_in: '2026-12-25' },
    { id: 12, name: 'Thuốc nhuộm tóc Conscious TA – 80gr', kind: 'service', size: 80, size_unit: 'g', first_in: '2026-11-13' }];
  const ids = (d) => parseFormula('10p 30ml ta 3ml', N, { date: d }).lines.map((l) => l.material_id).sort();
  assert.deepEqual(ids('2026-11-30'), [1, 12]);
  assert.deepEqual(ids('2026-12-26'), [12, 13]);
});
