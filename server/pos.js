'use strict';
// Thu ngân: ai cũng làm được (xem khách chờ / đang phục vụ / đã thu trong ngày, bấm Thanh toán).
// Kết ca: người đóng ca đếm tiền mặt trong két rồi nhập số – KHÔNG thấy số máy tính, tổng tiền mặt hay tổng tiền ngày (đếm mù, Vinh 31/12 chốt lại);
// nhân viên/quản lý chỉ xem tiền CHUYỂN KHOẢN hôm nay để đối chiếu app ngân hàng. Lãnh đạo thấy đủ + số lệch.
const { db, audit, getSettings } = require('./db');
const L = require('./logic');
const { bad, int } = L;

db.exec(`
CREATE TABLE IF NOT EXISTS cash_closes (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  counted INTEGER NOT NULL,
  expected INTEGER NOT NULL,
  detail TEXT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_cash_closes_date ON cash_closes(date);
-- Đổi tiền (Vinh 20/12): khách chuyển khoản / quẹt thẻ để lấy tiền mặt của tiệm, không kèm hóa đơn. Không phải doanh thu, không phải chi phí
CREATE TABLE IF NOT EXISTS cash_swaps (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,
  note TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
`);

const cashName = () => getSettings().payment_methods.split(',').map((s) => s.trim()).find((m) => /mặt/i.test(m)) || 'Tiền mặt';

// Vinh 26/11 – 1 KÉT: quỹ 1tr nằm sẵn trong két đầu ngày; chi lặt vặt lấy từ két.
// Tiền phải có = quỹ đầu ngày + nạp thêm + tiền mặt hóa đơn + tip chung TM + bán thẻ TM + thu nợ TM − chi TM tại tiệm − hoàn ứng bằng TM tiệm.
// Kết ca: để lại đúng quỹ cho hôm sau, phần vượt nộp chủ.
function expectedCash(date) {
  const cash = cashName();
  let visits = 0, tips = 0, n = 0;
  let lent = 0;
  for (const v of db.prepare("SELECT cash_paid, payment_method, pay2_method, pay2_amount, tip, cash_lent FROM visits WHERE status='done' AND date=?").all(date)) {
    lent += v.cash_lent || 0;
    const p2 = v.pay2_method && v.pay2_amount ? v.pay2_amount : 0;
    let c = 0;
    if (v.payment_method === cash) c += v.cash_paid - p2;
    if (p2 && v.pay2_method === cash) c += p2;
    if (c > 0) n++;
    visits += c;
    if (v.payment_method === cash) tips += v.tip || 0;
  }
  const cards = db.prepare("SELECT COALESCE(SUM(price),0) s FROM cards WHERE sold_at=? AND payment_method=? AND price>0").get(date, cash).s;
  const debts = db.prepare(`SELECT COALESCE(SUM(p.amount),0) s FROM debt_payments p JOIN visits v ON v.id=p.visit_id
    WHERE v.status='done' AND p.kind='pay' AND p.date=? AND p.method=?`).get(date, cash).s;
  // Quỹ đầu ngày = số để lại trong két ở lần kết ca gần nhất trước đó (tối đa mức quỹ); chưa kết ca lần nào theo cách 1 két → mức quỹ
  const st = getSettings(), target = Number(st.petty_target) || 1000000;
  const prev = db.prepare('SELECT counted FROM cash_closes WHERE date<? AND date>=? ORDER BY date DESC, id DESC LIMIT 1').get(date, st.one_box_from || '9999');
  const float = prev ? Math.min(prev.counted, target) : target;
  const spentRows = db.prepare(`SELECT e.id, e.amount, e.note, e.status, u.full_name by_name FROM expenses e LEFT JOIN users u ON u.id=e.created_by
    WHERE e.kind='out' AND e.status<>'rejected' AND COALESCE(e.source,'fund')='fund' AND e.date=? ORDER BY e.id`).all(date);
  const spent = spentRows.reduce((s, x) => s + x.amount, 0);
  const reimb = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM expenses WHERE kind='out' AND status='approved' AND reimburse_method='fund' AND reimbursed_at=?").get(date).s;
  const topup = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM expenses WHERE kind='in' AND date=?").get(date).s;
  // Tiền ship khách trả bằng tiền mặt (phiếu chi ship lấy từ két đã nằm trong "chi TM tại tiệm")
  const ship = require('./ship').shipIn(date).filter((x) => x.method === cash).reduce((a, x) => a + x.amount, 0);
  const income = visits + tips + cards + debts + ship;
  const swapRows = db.prepare('SELECT s.id, s.amount, s.method, s.note, u.full_name by_name FROM cash_swaps s LEFT JOIN users u ON u.id=s.created_by WHERE s.date=? ORDER BY s.id').all(date);
  lent += swapRows.reduce((s, x) => s + x.amount, 0);
  // Ứng lương tiền mặt lấy từ két (sổ ứng lương ở Bảng lương)
  const advRows = require('./advances').boxOnDate(date);
  const advances = advRows.reduce((s, x) => s + x.amount, 0);
  const total = float + topup + income - spent - reimb - lent - advances;
  return { advances, advance_rows: advRows, float, target, topup, visits, tips, ship, cards, debts, income, spent, spent_rows: spentRows, reimb, lent, swap_rows: swapRows, total, keep: Math.min(total, target), handover: Math.max(0, total - target), short: Math.max(0, target - total), invoices: n };
}

// Từng phiếu trong ngày để đối chiếu khi chốt ca: hóa đơn (tách TM / CK / thẻ / tip), thu nợ, bán thẻ
function slips(date) {
  const cash = cashName();
  const inv = db.prepare(`SELECT v.id, v.code, v.time, v.total, v.cash_paid, v.card_paid, v.payment_method, v.pay2_method, v.pay2_amount, v.tip, v.debt, v.note, v.group_pay,
      COALESCE(c.name,'') name FROM visits v LEFT JOIN customers c ON c.id=v.customer_id WHERE v.status='done' AND v.date=? ORDER BY v.time, v.id`).all(date).map((v) => {
    const p2 = v.pay2_method && v.pay2_amount ? v.pay2_amount : 0;
    const parts = {};
    const add = (m, a) => { if (m && a > 0) parts[m] = (parts[m] || 0) + a; };
    add(v.payment_method, (v.cash_paid || 0) - p2);
    add(v.pay2_method, p2);
    const unpaid = !v.payment_method && (v.cash_paid || 0) > 0 ? v.cash_paid : 0; // ô sổ chưa thanh toán
    return { id: v.id, code: v.code, time: v.time, name: v.name, total: v.total, parts, card_paid: v.card_paid || 0, tip: v.tip || 0, tip_method: v.payment_method || '',
      debt: v.debt || 0, unpaid, group_pay: v.group_pay ? 1 : 0 };
  });
  const debts = db.prepare(`SELECT p.amount, p.method, v.code, COALESCE(c.name,'') name FROM debt_payments p JOIN visits v ON v.id=p.visit_id LEFT JOIN customers c ON c.id=v.customer_id
    WHERE v.status='done' AND p.kind='pay' AND p.date=? ORDER BY p.id`).all(date);
  const cards = db.prepare(`SELECT k.code, k.price, k.payment_method method, COALESCE(c.name,'') name FROM cards k LEFT JOIN customers c ON c.id=k.customer_id
    WHERE k.sold_at=? AND k.price>0 ORDER BY k.id`).all(date);
  return { invoices: inv, debts, cards, cash };
}

// Tiền không phải tiền mặt trong ngày (CK, quẹt thẻ…): từng dòng + tổng theo hình thức, gồm tip, thu nợ, bán thẻ, đổi tiền
function transfers(date) {
  const sl = slips(date), cash = sl.cash, rows = [];
  for (const v of sl.invoices) {
    if (v.unpaid || v.group_pay) continue;
    for (const [m, a] of Object.entries(v.parts)) if (m !== cash) rows.push({ kind: 'invoice', id: v.id, code: v.code, time: v.time, name: v.name, method: m, amount: a });
    if (v.tip && v.tip_method && v.tip_method !== cash) rows.push({ kind: 'tip', id: v.id, code: v.code, time: v.time, name: v.name, method: v.tip_method, amount: v.tip });
  }
  for (const d of sl.debts) if (d.method && d.method !== cash) rows.push({ kind: 'debt', code: d.code, name: d.name, method: d.method, amount: d.amount });
  for (const c of sl.cards) if (c.method && c.method !== cash) rows.push({ kind: 'card', code: c.code, name: c.name, method: c.method, amount: c.price });
  for (const x of require('./ship').shipIn(date)) if (x.method && x.method !== cash) rows.push({ kind: 'ship', id: x.id, code: x.code, time: x.time, name: x.name, method: x.method, amount: x.amount });
  for (const s of db.prepare('SELECT amount, method, note FROM cash_swaps WHERE date=? ORDER BY id').all(date)) rows.push({ kind: 'swap', name: s.note || '', method: s.method, amount: s.amount });
  const by_method = {};
  for (const r of rows) by_method[r.method] = (by_method[r.method] || 0) + r.amount;
  return { rows, by_method, total: rows.reduce((s, r) => s + r.amount, 0) };
}

function board(date, user) {
  // Vinh 31/12: ở Thu ngân ai cũng thấy tiền từng phiếu của HÔM NAY để chốt ca (ngày khác chỉ Lãnh đạo)
  const seeMoney = user.role === 'owner' || date === L.today();
  const appts = db.prepare(`SELECT a.id, a.time, a.status, a.service, a.visit_id, a.staff_id, a.assistant_id, a.customer_id, a.pay_note,
      COALESCE(c.name, a.guest_name) name, COALESCE(c.phone, a.guest_phone) phone, c.code customer_code, u.full_name staff_name, v.id v_live, v.cash_paid v_cash, v.card_paid v_card, v.total visit_total, v.code visit_code, v.payment_method, v.group_pay v_group, v.main_staff_id v_main, v.assistant_id v_asst
    FROM appointments a LEFT JOIN customers c ON c.id=a.customer_id LEFT JOIN users u ON u.id=a.staff_id LEFT JOIN visits v ON v.id=a.visit_id AND v.status='done'
    WHERE a.date=? AND a.status IN ('booked','arrived','done') ORDER BY a.time, a.id`).all(date);
  const walk = db.prepare(`SELECT v.id visit_id, v.code visit_code, v.time, v.total visit_total, v.payment_method, v.group_pay, v.main_staff_id v_main, v.assistant_id v_asst, c.name, c.phone, u.full_name staff_name,
      (SELECT GROUP_CONCAT(name, ' + ') FROM visit_items WHERE visit_id=v.id) service
    FROM visits v JOIN customers c ON c.id=v.customer_id LEFT JOIN users u ON u.id=v.main_staff_id
    WHERE v.status='done' AND v.date=? AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.visit_id=v.id) ORDER BY v.time, v.id`).all(date);
  const mask = (r) => { const own = r.v_main === user.id || r.v_asst === user.id; const { v_main, v_asst, v_live, v_cash, v_card, ...x } = r; void v_main; void v_asst; void v_live; void v_cash; void v_card; return seeMoney || own ? x : { ...x, visit_total: null }; };
  // Sổ ghi ô hồng nhưng hóa đơn đã trừ thẻ hết (không còn tiền phải thu) → coi như đã thu
  const paid = (r) => !!r.visit_id && !r.group_pay && !(r.pay_note === 'Chưa thanh toán' && !r.payment_method && !(r.v_card > 0 && !(r.v_cash > 0)));
  const out = { date, waiting: [], serving: [], unpaid: [], paid: [] };
  for (const a of appts) {
    // Hóa đơn của lịch đã bị xóa → lịch quay về "Đang phục vụ" để thu tiền lại
    a.group_pay = a.v_group ? 1 : 0; delete a.v_group;
    if (a.visit_id && !a.v_live) { a.visit_id = null; a.visit_total = null; a.visit_code = null; a.payment_method = null; a.status = 'arrived'; }
    if (!a.visit_id) { if (a.status !== 'done') (a.status === 'arrived' ? out.serving : out.waiting).push(mask(a)); }
    else (paid(a) ? out.paid : out.unpaid).push(mask(a));
  }
  for (const v of walk) (v.group_pay ? out.unpaid : out.paid).push(mask({ ...v, walk_in: true }));
  out.paid.sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
  // Khách còn nợ (mọi ngày) → thu ngân thu nợ
  out.debts = db.prepare(`SELECT v.id visit_id, v.code visit_code, v.date, v.time, v.debt debt_total, ${require('./debts').LEFT_SQL} debt, c.id customer_id, c.name, c.phone, u.full_name staff_name
    FROM visits v JOIN customers c ON c.id=v.customer_id LEFT JOIN users u ON u.id=v.main_staff_id
    WHERE v.status='done' AND v.debt>0 AND v.debt_paid_at IS NULL AND NOT (v.group_pay=1 AND v.date=?) ORDER BY v.date, v.time`).all(L.today()).filter((d) => d.debt > 0);
  out.group_pending = require('./grouppay').candidates(user).filter((x) => x.group_pay).length;
  // Khách còn thẻ tri ân chưa dùng → nhắc thu ngân trừ thẻ
  const giftLeft = db.prepare(`SELECT COALESCE(SUM(c.value + COALESCE((SELECT SUM(amount) FROM card_txns t WHERE t.card_id=c.id),0)),0) s
    FROM cards c WHERE c.customer_id=? AND c.sale_type='gift' AND c.status='active'`);
  for (const k of ['waiting', 'serving', 'unpaid']) for (const a of out[k]) if (a.customer_id) a.gift_left = giftLeft.get(a.customer_id).s || 0;
  out.closes = db.prepare('SELECT k.id, k.created_at, u.full_name user_name FROM cash_closes k LEFT JOIN users u ON u.id=k.user_id WHERE k.date=? ORDER BY k.id').all(date);
  if (user.role === 'owner') {
    out.cash = expectedCash(date);
    // Tổng tiền cả ngày (chỉ Lãnh đạo): doanh số, theo hình thức trả, trừ thẻ, chưa trả, bán thẻ, tip
    const sm = L.salesReport(date, date, { role: 'owner' }).summary;
    out.totals = { visits: sm.visits, sales: sm.service_sales, by_method: sm.by_method, paid_by_card: sm.paid_by_card, paid_by_gift: sm.paid_by_gift,
      unpaid: sm.unpaid, card_sales: sm.card_sales, tips: sm.tips, money_in: sm.money_in, cash_lent: sm.cash_lent || 0 };
    out.slips = slips(date);
  } else if (date === L.today()) {
    // Vinh 31/12: nhân viên/quản lý chỉ xem tiền CHUYỂN KHOẢN (và hình thức khác tiền mặt) hôm nay – không có tổng tiền mặt/tổng ngày
    out.transfer = transfers(date);
  }
  if (user.role === 'owner') {
    out.closes = db.prepare('SELECT k.*, u.full_name user_name FROM cash_closes k LEFT JOIN users u ON u.id=k.user_id WHERE k.date=? ORDER BY k.id').all(date)
      .map((k) => ({ ...k, detail: k.detail ? JSON.parse(k.detail) : null, diff: k.counted - k.expected }));
  }
  const s = getSettings();
  out.qr = s.qr_bank && s.qr_account ? { bank: s.qr_bank, account: s.qr_account, name: s.qr_name || '' } : null;
  return out;
}

function mount(app, { OWNER }) {
  app.get('/api/pos', (req, res) => {
    // Thu ngân: nhân viên + quản lý chỉ xem hôm nay; Lãnh đạo xem ngày khác
    const date = req.user.role === 'owner' && L.isDate(req.query.date) ? req.query.date : L.today();
    res.json(board(date, req.user));
  });
  // Khách đến: chuyển lịch sang "Đang phục vụ"
  app.post('/api/pos/checkin/:id', (req, res) => {
    const a = db.prepare("SELECT a.id, a.status, v.id visit_id FROM appointments a LEFT JOIN visits v ON v.id=a.visit_id AND v.status='done' WHERE a.id=?").get(int(req.params.id));
    if (!a) throw bad('Không tìm thấy lịch hẹn');
    if (a.visit_id) throw bad('Lịch này đã thu tiền');
    const st = req.body && req.body.undo ? 'booked' : 'arrived';
    db.prepare('UPDATE appointments SET status=? WHERE id=?').run(st, a.id);
    audit(req.user.id, 'pos_checkin', 'appointment', a.id, { status: st });
    res.json({ ok: true });
  });
  // Thu nợ: ai cũng thu được (trả hết hoặc 1 phần); tiền tính vào ngày trả. "Không phải trả" (bỏ nợ) chỉ Lãnh đạo.
  app.post('/api/pos/debt/:id', (req, res) => {
    const v = db.prepare("SELECT id, debt, debt_paid_at, payment_method, note, cash_paid FROM visits WHERE id=? AND status='done'").get(int(req.params.id));
    if (!v || !(v.debt > 0)) throw bad('Lượt này không có nợ');
    const b = req.body || {};
    res.json(require('./debts').settle(v.id, { amount: b.amount, method: b.method, waive: !!b.waive, note: b.note, date: b.date }, req.user));
  });
  // Khách nợ nhiều hóa đơn: thu 1 lần, tự trừ hóa đơn cũ nhất trước
  app.post('/api/pos/debt-customer/:cid', (req, res) => {
    const b = req.body || {};
    res.json(require('./debts').settleCustomer(int(req.params.cid), { amount: b.amount, method: b.method, waive: !!b.waive, note: b.note, date: b.date }, req.user));
  });
  // Lãnh đạo sửa (ngày/hình thức/số tiền) hoặc xóa 1 lần trả nợ đã ghi
  app.put('/api/debt-payments/:id', (req, res) => {
    const b = req.body || {};
    res.json(require('./debts').editPayment(int(req.params.id), { date: b.date, amount: b.amount, method: b.method }, req.user));
  });
  app.delete('/api/debt-payments/:id', (req, res) => {
    res.json(require('./debts').deletePayment(int(req.params.id), req.user));
  });
  // Kết ca: nhập số tiền mặt đếm được (đếm mù). Ai cũng gửi được, mỗi người nhiều lần (lần sau là đếm lại)
  // Người nhà trả chung: danh sách hóa đơn chờ + thu 1 lần
  app.get('/api/pos/group-pay', (req, res) => res.json(require('./grouppay').candidates(req.user)));
  app.get('/api/pos/group-pay/today', (req, res) => { const G = require('./grouppay'); res.json({ invoices: G.candidates(req.user), people: G.todayPeople() }); });
  app.get('/api/pos/group-pay/customer/:id', (req, res) => res.json(require('./grouppay').openFor(int(req.params.id))));
  app.post('/api/pos/group-pay', (req, res) => res.json(require('./grouppay').pay(req.body || {}, req.user)));
  app.get('/api/pos/group-pay/gifts', (req, res) => res.json(require('./giftspread').giftsFor(String(req.query.customers || '').split(','))));
  // Đổi tiền: khách CK/thẻ lấy tiền mặt (ai cũng ghi được); xóa ghi nhầm: Lãnh đạo hoặc người ghi trong ngày
  app.post('/api/pos/swap', (req, res) => {
    const b = req.body || {};
    const amount = Math.round(Number(String(b.amount ?? '').replace(/[^\d]/g, '')));
    if (!(amount > 0) || amount > 1e8) throw bad('Nhập số tiền mặt đưa khách');
    const method = L.str(b.method);
    const ms = getSettings().payment_methods.split(',').map((s) => s.trim());
    if (!ms.includes(method) || /mặt/i.test(method)) throw bad('Chọn khách chuyển khoản hay quẹt thẻ');
    const id = db.prepare('INSERT INTO cash_swaps(date,amount,method,note,created_by) VALUES (?,?,?,?,?)').run(L.today(), amount, method, L.str(b.note), req.user.id).lastInsertRowid;
    audit(req.user.id, 'cash_swap', 'cash_swaps', id, { amount, method });
    res.json({ ok: true, id });
  });
  app.delete('/api/pos/swap/:id', (req, res) => {
    const s = db.prepare('SELECT * FROM cash_swaps WHERE id=?').get(int(req.params.id));
    if (!s) throw bad('Không tìm thấy');
    if (req.user.role !== 'owner' && !(s.created_by === req.user.id && s.date === L.today())) throw bad('Chỉ Lãnh đạo xóa được');
    db.prepare('DELETE FROM cash_swaps WHERE id=?').run(s.id);
    audit(req.user.id, 'cash_swap_delete', 'cash_swaps', s.id, s);
    res.json({ ok: true });
  });
  app.post('/api/pos/close', (req, res) => {
    const b = req.body || {};
    const counted = Math.round(Number(String(b.counted ?? '').replace(/[^\d]/g, '')));
    if (!(counted >= 0) || String(b.counted ?? '').trim() === '' || counted > 1e9) throw bad('Nhập số tiền mặt đếm được');
    const date = L.today();
    const e = expectedCash(date);
    const id = db.prepare('INSERT INTO cash_closes(date,user_id,counted,expected,detail,note) VALUES (?,?,?,?,?,?)')
      .run(date, req.user.id, counted, e.total, JSON.stringify(e), L.str(b.note)).lastInsertRowid;
    audit(req.user.id, 'cash_close', 'cash_closes', id, { date, counted });
    // Để lại quỹ trong két cho hôm sau, phần còn lại nộp chủ (tính từ số NGƯỜI ĐẾM nhập, không lộ số máy tính)
    const keep = Math.min(counted, Number(getSettings().petty_target) || 1000000), handover = counted - keep;
    // Chỉ Lãnh đạo thấy số máy tính và lệch
    if (req.user.role === 'owner') return res.json({ id, counted, keep, handover, expected: e.total, diff: counted - e.total, detail: e });
    res.json({ id, counted, keep, handover });
  });
  app.get('/api/pos/closes', OWNER, (req, res) => {
    const to = L.isDate(req.query.to) ? req.query.to : L.today();
    const from = L.isDate(req.query.from) ? req.query.from : L.addDays(to, -30);
    res.json(db.prepare('SELECT k.*, u.full_name user_name FROM cash_closes k LEFT JOIN users u ON u.id=k.user_id WHERE k.date BETWEEN ? AND ? ORDER BY k.date DESC, k.id DESC').all(from, to)
      .map((k) => ({ ...k, detail: k.detail ? JSON.parse(k.detail) : null, diff: k.counted - k.expected })));
  });
}

module.exports = { mount, expectedCash, board };
