'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nep-pf-'));
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
process.env.SEED_PASSWORD = 'tam12345';
require('../server/index');
const { db } = require('../server/db');
const D = require('../server/debts');
const L = require('../server/logic');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('ô sổ "c Lan b Khánh Linh tt cắt" → gợi ý thu nợ hóa đơn Khánh Linh, không lập hóa đơn mới; thu xong hết chờ thanh toán', () => {
  const today = L.today();
  const owner = db.prepare("SELECT * FROM users WHERE role='owner'").get();
  const kl = db.prepare("INSERT INTO customers(code,name) VALUES ('KPF1','Duy Anh')").run().lastInsertRowid;
  const lan = db.prepare("INSERT INTO customers(code,name) VALUES ('KPF2','c Lan b Duy Anh tt cắt')").run().lastInsertRowid;
  const v = db.prepare("INSERT INTO visits(code,customer_id,date,main_staff_id,total,debt,group_pay,status) VALUES ('LPF1',?,?,?,180000,180000,1,'done')").run(kl, today, owner.id).lastInsertRowid;
  const a = db.prepare("INSERT INTO appointments(customer_id,date,time,note,status) VALUES (?,?,?,?,?)").run(lan, today, '09:00', 'c Lan b Duy Anh tt cắt', 'booked').lastInsertRowid;
  const h = D.payForHints(a);
  assert.ok(h.flag);
  assert.deepStrictEqual(h.debts.map((d) => [d.code, d.left, d.pending]), [['LPF1', 180000, true]]);
  // ô bình thường không bị coi là trả tiền
  const b = db.prepare("INSERT INTO appointments(customer_id,date,time,note,status) VALUES (?,?,?,?,?)").run(lan, today, '10:00', 'c Lan cắt 180', 'booked').lastInsertRowid;
  assert.ok(!D.payForHints(b).flag);
  D.settle(v, { method: 'Chuyển khoản' }, owner);
  const after = db.prepare('SELECT group_pay, debt_paid_at FROM visits WHERE id=?').get(v);
  assert.strictEqual(after.group_pay, 0);
  assert.ok(after.debt_paid_at);
  assert.strictEqual(D.payForHints(a).debts.length, 0);
});
