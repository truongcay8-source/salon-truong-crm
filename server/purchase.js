'use strict';
// Phiếu nhập hàng (kiểu KiotViet / Sapo): 1 phiếu = 1 NCC + nhiều dòng hàng; tạo hàng mới ngay trong phiếu;
// chiết khấu dòng + chiết khấu cả phiếu (chia đều vào giá vốn); trả NCC ngay / trả sau (công nợ NCC).
// Dòng tiền: hàng nhập theo phiếu tính TIỀN RA vào ngày trả NCC (không phải ngày nhập).
const { db, audit, nextCode } = require('./db');
const L = require('./logic');
const { HttpError, bad, int, str, today, isDate } = L;

db.exec(`
CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY,
  code TEXT UNIQUE,
  date TEXT NOT NULL,
  supplier TEXT,
  ref_no TEXT,
  subtotal INTEGER NOT NULL DEFAULT 0,
  discount INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS purchase_pays (
  id INTEGER PRIMARY KEY,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id),
  date TEXT NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);`);
// Vinh 28/12: phiếu chưa chắc là hàng của tiệm (vd phiếu ghi bán cho salon khác) → "chờ xác nhận": CHƯA cộng kho, CHƯA nợ NCC.
// Bấm Xác nhận → thành phiếu nhập thật; bấm Hủy nếu không phải hàng của tiệm.
db.exec(`CREATE TABLE IF NOT EXISTS purchase_drafts (
  id INTEGER PRIMARY KEY, date TEXT NOT NULL, supplier TEXT, ref_no TEXT, total INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', purchase_id INTEGER, note TEXT,
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), done_by INTEGER, done_at TEXT)`);
const has = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c);
if (!has('stock_moves', 'purchase_id')) db.exec('ALTER TABLE stock_moves ADD COLUMN purchase_id INTEGER; CREATE INDEX IF NOT EXISTS idx_moves_pur ON stock_moves(purchase_id)');
if (!has('stock_moves', 'list_price')) db.exec('ALTER TABLE stock_moves ADD COLUMN list_price REAL');
if (!has('purchases', 'due_date')) db.exec('ALTER TABLE purchases ADD COLUMN due_date TEXT'); // hẹn trả NCC (vd đơn T12 trả 05/01)
if (!has('materials', 'sku')) db.exec('ALTER TABLE materials ADD COLUMN sku TEXT'); // mã hàng của NCC (vd MB442150)

const PAY_METHODS = ['Tiền mặt', 'Chuyển khoản'];
const paidOf = (pid) => db.prepare('SELECT COALESCE(SUM(amount),0) s FROM purchase_pays WHERE purchase_id=?').get(pid).s;
function head(p) {
  const paid = paidOf(p.id);
  const lines = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(qty),0) q FROM stock_moves WHERE purchase_id=?').get(p.id);
  return { ...p, paid, owe: Math.max(0, p.total - paid), status: paid >= p.total ? 'paid' : paid > 0 ? 'partial' : 'unpaid', line_count: lines.n, qty: lines.q };
}
function detail(id) {
  const p = db.prepare('SELECT p.*, u.full_name by_name FROM purchases p LEFT JOIN users u ON u.id=p.created_by WHERE p.id=?').get(id);
  if (!p) throw new HttpError(404, 'Không tìm thấy phiếu nhập');
  return { ...head(p),
    lines: db.prepare(`SELECT s.id, s.material_id, s.qty, s.unit_cost, s.list_price, m.name, m.unit, m.kind, m.grp, m.sell_price, m.sku FROM stock_moves s JOIN materials m ON m.id=s.material_id
      WHERE s.purchase_id=? ORDER BY s.id`).all(id),
    pays: db.prepare('SELECT * FROM purchase_pays WHERE purchase_id=? ORDER BY date, id').all(id) };
}
const markup = () => { const v = Number((db.prepare("SELECT value FROM settings WHERE key='retail_markup'").get() || {}).value); return Number.isFinite(v) && v >= 0 ? v : 30; };
const sellFrom = (unitCost, mk = markup()) => Math.ceil(unitCost * (1 + mk / 100) / 1000) * 1000; // làm tròn LÊN nghìn
// Phiếu còn nợ NCC sắp đến / quá hẹn trả (Nhắc nhở – chỉ Lãnh đạo)
function dueSoon(days) {
  const lim = L.addDays ? L.addDays(today(), days) : today();
  return db.prepare("SELECT * FROM purchases WHERE deleted=0 AND due_date IS NOT NULL AND due_date<=? ORDER BY due_date, id").all(lim).map(head).filter((p) => p.owe > 0)
    .map((p) => ({ id: p.id, code: p.code, date: p.date, supplier: p.supplier, ref_no: p.ref_no, due_date: p.due_date, owe: p.owe, late: p.due_date < today() }));
}
function holdDraft(b, user) {
  const date = isDate(b.date) ? b.date : today();
  const total = Math.max(0, Math.round(b.lines.reduce((a, l) => a + (Number(l.qty) || 0) * ((Number(l.price) || 0) - (Number(l.discount) || 0)), 0)) - Math.max(0, Math.round(Number(b.discount) || 0)));
  const { hold, ...body } = b; void hold;
  const id = db.prepare('INSERT INTO purchase_drafts(date,supplier,ref_no,total,body,note,created_by) VALUES (?,?,?,?,?,?,?)')
    .run(date, str(b.supplier), str(b.ref_no), total, JSON.stringify({ ...body, date }), str(b.note), user.id).lastInsertRowid;
  audit(user.id, 'purchase_hold', 'purchase_drafts', id, { supplier: b.supplier, total });
  return { draft: true, id, total, code: 'Chờ xác nhận', line_count: b.lines.length, created: 0, owe: 0 };
}
function drafts() {
  return db.prepare("SELECT d.*, u.full_name by_name FROM purchase_drafts d LEFT JOIN users u ON u.id=d.created_by WHERE d.status='pending' ORDER BY d.date, d.id").all()
    .map((d) => { const b = JSON.parse(d.body); const { body, ...rest } = d; void body;
      return { ...rest, lines: b.lines.map((l) => ({ name: l.new ? l.new.name : (db.prepare('SELECT name FROM materials WHERE id=?').get(l.material_id) || {}).name, qty: l.qty, price: l.price, discount: l.discount || 0 })) }; });
}
// Tiền trả NCC trong kỳ (cho dòng tiền) – phiếu đã xóa không tính
function paidBetween(from, to) {
  return db.prepare(`SELECT COALESCE(SUM(x.amount),0) s FROM purchase_pays x JOIN purchases p ON p.id=x.purchase_id WHERE p.deleted=0 AND x.date BETWEEN ? AND ?`).get(from, to).s;
}

function create(b, user) {
  const lines = Array.isArray(b.lines) ? b.lines : [];
  if (!lines.length) throw bad('Phiếu chưa có hàng');
  if (b.hold) return holdDraft(b, user);
  const date = isDate(b.date) ? b.date : today();
  const supplier = str(b.supplier), refNo = str(b.ref_no);
  if (refNo && !b.force) {
    const dup = db.prepare('SELECT code FROM purchases WHERE deleted=0 AND ref_no=? AND IFNULL(supplier,\'\')=?').get(refNo, supplier || '');
    if (dup) throw new HttpError(409, `Số phiếu ${refNo} của NCC này đã nhập (${dup.code}). Nhập lại sẽ cộng kho 2 lần.`);
  }
  const due = isDate(b.due_date) ? b.due_date : null;
  const clean = lines.map((l, i) => {
    const qty = Number(l.qty), price = Math.max(0, Math.round(Number(l.price) || 0)), disc = Math.max(0, Math.round(Number(l.discount) || 0));
    if (!(qty > 0)) throw bad(`Dòng ${i + 1}: nhập số lượng`);
    if (disc > price) throw bad(`Dòng ${i + 1}: chiết khấu lớn hơn đơn giá`);
    const mid = int(l.material_id);
    if (!mid && !(l.new && str(l.new.name))) throw bad(`Dòng ${i + 1}: chọn hàng hoặc nhập tên hàng mới`);
    if (mid && !db.prepare('SELECT 1 FROM materials WHERE id=?').get(mid)) throw bad(`Dòng ${i + 1}: không tìm thấy hàng`);
    return { mid, qty, price, net: price - disc, nw: l.new, sell: l.sell_price === '' || l.sell_price == null ? null : Math.max(0, int(l.sell_price)), sku: str(l.sku) };
  });
  const subtotal = Math.round(clean.reduce((a, l) => a + l.qty * l.net, 0));
  const discount = Math.min(subtotal, Math.max(0, Math.round(Number(b.discount) || 0)));
  const total = subtotal - discount;
  const f = subtotal > 0 ? total / subtotal : 1; // CK cả phiếu chia đều vào giá vốn từng dòng
  const payNow = Math.min(total, Math.max(0, Math.round(Number(b.paid) || 0)));
  const method = PAY_METHODS.includes(b.pay_method) ? b.pay_method : 'Chuyển khoản';
  const { parseSize } = require('./stock');
  let created = 0, created_auto = [];
  const id = db.transaction(() => {
    const code = nextCode('purchases', 'PN', 4);
    const pid = db.prepare('INSERT INTO purchases(code,date,supplier,ref_no,subtotal,discount,total,note,created_by,due_date) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(code, date, supplier, refNo, subtotal, discount, total, str(b.note), user.id, payNow >= total ? null : due).lastInsertRowid;
    const autoSell = [];
    for (const l of clean) {
      let mid = l.mid;
      if (!mid) {
        const n = l.nw; const name = str(n.name);
        const ex = db.prepare('SELECT id FROM materials WHERE lower(name)=lower(?)').get(name);
        if (ex) mid = ex.id;
        else {
          const sz = Number(n.size) > 0 ? { size: Number(n.size), size_unit: n.size_unit === 'g' ? 'g' : 'ml' } : parseSize(name, n.unit);
          mid = db.prepare('INSERT INTO materials(code,name,kind,grp,unit,size,size_unit,sell_price,sku,barcode) VALUES (?,?,?,?,?,?,?,?,?,?)')
            .run(nextCode('materials', 'VT', 4), name, n.kind === 'retail' ? 'retail' : 'service', str(n.grp), str(n.unit), sz.size || null, sz.size ? sz.size_unit : null,
              l.sell, l.sku || null, str(n.barcode)).lastInsertRowid;
          created++;
        }
      }
      if (l.sell != null) db.prepare('UPDATE materials SET sell_price=? WHERE id=?').run(l.sell, mid);
      l.mid2 = mid;
      if (l.sku) db.prepare("UPDATE materials SET sku=? WHERE id=? AND IFNULL(sku,'')=''").run(l.sku, mid);
      db.prepare("INSERT INTO stock_moves(material_id,date,kind,qty,unit_cost,list_price,supplier,note,created_by,purchase_id) VALUES (?,?,'in',?,?,?,?,?,?,?)")
        .run(mid, date, l.qty, l.net * f, l.price, supplier, `Phiếu nhập ${code}${refNo ? ' · ' + refNo : ''}`, user.id, pid);
    }
    // Hàng bán lẻ chưa có giá bán → tự đặt = giá nhập thực bình quân của phiếu này (sau mọi chiết khấu, kể cả hàng tặng) + retail_markup %
    const mk = markup();
    for (const mid of [...new Set(clean.map((l) => l.mid2))]) {
      const m = db.prepare('SELECT kind, sell_price, name FROM materials WHERE id=?').get(mid);
      if (m.kind !== 'retail' || m.sell_price > 0 || clean.some((l) => l.mid2 === mid && l.sell != null)) continue;
      const ls = clean.filter((l) => l.mid2 === mid), q = ls.reduce((a, l) => a + l.qty, 0);
      const unit = q ? ls.reduce((a, l) => a + l.qty * l.net * f, 0) / q : 0;
      if (!(unit > 0)) continue;
      const sell = sellFrom(unit, mk);
      db.prepare('UPDATE materials SET sell_price=? WHERE id=?').run(sell, mid);
      autoSell.push({ name: m.name, cost: Math.round(unit), sell });
    }
    created_auto = autoSell;
    if (payNow > 0) db.prepare('INSERT INTO purchase_pays(purchase_id,date,amount,method,created_by) VALUES (?,?,?,?,?)').run(pid, date, payNow, method, user.id);
    return pid;
  })();
  audit(user.id, 'purchase_create', 'purchases', id, { supplier, ref_no: refNo, total, lines: clean.length, created });
  return { ...detail(id), created, auto_sell: created_auto };
}

function mount(app, { OWNER }) {
  app.get('/api/purchases/meta', OWNER, (req, res) => {
    const sup = db.prepare(`SELECT supplier s, MAX(date) d FROM (SELECT supplier, date FROM purchases WHERE deleted=0 UNION ALL SELECT supplier, date FROM stock_moves WHERE kind='in')
      WHERE IFNULL(supplier,'')<>'' GROUP BY supplier ORDER BY d DESC LIMIT 80`).all().map((r) => r.s);
    const grp = db.prepare("SELECT kind, grp, COUNT(*) n FROM materials WHERE IFNULL(grp,'')<>'' GROUP BY kind, grp ORDER BY n DESC").all();
    const units = db.prepare("SELECT unit, COUNT(*) n FROM materials WHERE IFNULL(unit,'')<>'' GROUP BY unit ORDER BY n DESC LIMIT 30").all().map((r) => r.unit);
    res.json({ suppliers: sup, groups: grp, units, pay_methods: PAY_METHODS, markup: markup() });
  });
  app.get('/api/purchases', OWNER, (req, res) => {
    const t = today(); const from = isDate(req.query.from) ? req.query.from : t.slice(0, 8) + '01'; const to = isDate(req.query.to) ? req.query.to : t;
    const rows = db.prepare('SELECT * FROM purchases WHERE deleted=0 AND date BETWEEN ? AND ? ORDER BY date DESC, id DESC').all(from, to).map(head);
    const owing = db.prepare('SELECT * FROM purchases WHERE deleted=0 ORDER BY date').all().map(head).filter((p) => p.owe > 0);
    res.json({ from, to, rows, total: rows.reduce((a, p) => a + p.total, 0), owing, owe_total: owing.reduce((a, p) => a + p.owe, 0) });
  });
  app.get('/api/purchases/:id', OWNER, (req, res) => res.json(detail(int(req.params.id))));
  app.post('/api/purchases', OWNER, (req, res) => res.json(create(req.body || {}, req.user)));
  app.post('/api/purchases/:id/pay', OWNER, (req, res) => {
    const p = detail(int(req.params.id)); if (p.deleted) throw bad('Phiếu đã xóa');
    const amt = Math.min(p.owe, Math.max(0, Math.round(Number(req.body.amount) || 0)));
    if (!amt) throw bad(p.owe ? 'Nhập số tiền trả' : 'Phiếu đã trả đủ');
    db.prepare('INSERT INTO purchase_pays(purchase_id,date,amount,method,created_by) VALUES (?,?,?,?,?)')
      .run(p.id, isDate(req.body.date) ? req.body.date : today(), amt, PAY_METHODS.includes(req.body.method) ? req.body.method : 'Chuyển khoản', req.user.id);
    audit(req.user.id, 'purchase_pay', 'purchases', p.id, { amount: amt });
    if (detail(p.id).owe <= 0) db.prepare('UPDATE purchases SET due_date=NULL WHERE id=?').run(p.id);
    res.json(detail(p.id));
  });
  // Gỡ 1 lần "Trả NCC" bấm nhầm (Vinh 28/12): phiếu treo nợ lại, hẹn trả về mùng 5 tháng sau ngày phiếu nếu đang trống
  app.delete('/api/purchase-pays/:id', OWNER, (req, res) => {
    const x = db.prepare('SELECT * FROM purchase_pays WHERE id=?').get(int(req.params.id));
    if (!x) throw new HttpError(404, 'Không tìm thấy lần trả');
    const p = detail(x.purchase_id); if (p.deleted) throw bad('Phiếu đã xóa');
    db.transaction(() => {
      db.prepare('DELETE FROM purchase_pays WHERE id=?').run(x.id);
      if (!p.due_date) { const [y, m] = p.date.split('-').map(Number); const d = new Date(Date.UTC(y, m, 5)).toISOString().slice(0, 10);
        db.prepare('UPDATE purchases SET due_date=? WHERE id=?').run(d, p.id); }
    })();
    audit(req.user.id, 'purchase_pay_delete', 'purchases', p.id, { pay_id: x.id, amount: x.amount, date: x.date, method: x.method });
    res.json(detail(p.id));
  });
  app.post('/api/purchases/:id/due', OWNER, (req, res) => {
    db.prepare('UPDATE purchases SET due_date=? WHERE id=? AND deleted=0').run(isDate(req.body.due_date) ? req.body.due_date : null, int(req.params.id));
    res.json(detail(int(req.params.id)));
  });
  // Sửa đầu phiếu (Vinh 28/12: nhập tay quên NCC / số phiếu / chiết khấu cả phiếu). Đổi CK → chia lại giá vốn các dòng,
  // tính lại giá vốn bình quân + giá cốt các lượt đã dùng hàng đó.
  app.post('/api/purchases/:id/edit', OWNER, (req, res) => {
    const p = detail(int(req.params.id)); if (p.deleted) throw bad('Phiếu đã xóa');
    const b = req.body || {};
    const supplier = b.supplier == null ? p.supplier : str(b.supplier);
    const refNo = b.ref_no == null ? p.ref_no : str(b.ref_no);
    if (refNo && supplier && db.prepare('SELECT 1 FROM purchases WHERE deleted=0 AND id<>? AND lower(ref_no)=lower(?) AND lower(IFNULL(supplier,\'\'))=lower(?)').get(p.id, refNo, supplier))
      throw bad(`Số phiếu ${refNo} của ${supplier} đã có ở phiếu khác`);
    const subtotal = p.subtotal || (p.total + (p.discount || 0));
    const discount = b.discount == null || b.discount === '' ? p.discount : Math.min(subtotal, Math.max(0, Math.round(Number(String(b.discount).replace(/[^\d]/g, '')) || 0)));
    const total = subtotal - discount;
    if (total < p.paid) throw bad(`Đã trả NCC ${p.paid.toLocaleString('vi-VN')}đ, lớn hơn tổng mới`);
    const { avgCost } = require('./stock');
    const mids = [];
    db.transaction(() => {
      if (discount !== p.discount && p.total > 0) {
        const k = total / p.total;
        for (const mv of db.prepare("SELECT id, material_id FROM stock_moves WHERE purchase_id=? AND kind='in'").all(p.id)) {
          db.prepare('UPDATE stock_moves SET unit_cost=unit_cost*? WHERE id=?').run(k, mv.id); mids.push(mv.material_id);
        }
      }
      db.prepare('UPDATE purchases SET supplier=?, ref_no=?, discount=?, subtotal=?, total=? WHERE id=?').run(supplier, refNo, discount, subtotal, total, p.id);
      db.prepare("UPDATE stock_moves SET supplier=?, note=? WHERE purchase_id=?").run(supplier, `Phiếu nhập ${p.code}${refNo ? ' · ' + refNo : ''}`, p.id);
      const setCost = db.prepare("UPDATE visits SET cost=(SELECT COALESCE(ROUND(SUM(-qty*unit_cost)),0) FROM stock_moves WHERE visit_id=? AND kind IN ('use','sale')) WHERE id=?");
      for (const mid of [...new Set(mids)]) {
        const avg = avgCost(mid);
        const vids = db.prepare("SELECT DISTINCT visit_id v FROM stock_moves WHERE material_id=? AND kind IN ('use','sale') AND visit_id IS NOT NULL").all(mid).map((r) => r.v);
        db.prepare("UPDATE stock_moves SET unit_cost=? WHERE material_id=? AND kind IN ('use','sale','adjust')").run(avg, mid);
        for (const v of vids) setCost.run(v, v);
      }
      if (total <= p.paid) db.prepare('UPDATE purchases SET due_date=NULL WHERE id=?').run(p.id);
    })();
    audit(req.user.id, 'purchase_edit', 'purchases', p.id, { before: { supplier: p.supplier, ref_no: p.ref_no, discount: p.discount }, after: { supplier, ref_no: refNo, discount } });
    res.json(detail(p.id));
  });
  app.get('/api/purchase-drafts', OWNER, (req, res) => res.json(drafts()));
  app.post('/api/purchase-drafts/:id/:act', OWNER, (req, res) => {
    const d = db.prepare("SELECT * FROM purchase_drafts WHERE id=? AND status='pending'").get(int(req.params.id));
    if (!d) throw new HttpError(404, 'Phiếu chờ đã xử lý hoặc không có');
    if (req.params.act === 'cancel') {
      db.prepare("UPDATE purchase_drafts SET status='cancelled', done_by=?, done_at=datetime('now','localtime') WHERE id=?").run(req.user.id, d.id);
      audit(req.user.id, 'purchase_draft_cancel', 'purchase_drafts', d.id, { total: d.total });
      return res.json({ ok: true });
    }
    if (req.params.act !== 'confirm') throw bad('Thao tác không hợp lệ');
    const r = create({ ...JSON.parse(d.body), force: req.body && req.body.force }, req.user);
    db.prepare("UPDATE purchase_drafts SET status='confirmed', purchase_id=?, done_by=?, done_at=datetime('now','localtime') WHERE id=?").run(r.id, req.user.id, d.id);
    res.json(r);
  });
  app.delete('/api/purchases/:id', OWNER, (req, res) => {
    const p = detail(int(req.params.id)); if (p.deleted) throw bad('Phiếu đã xóa');
    db.transaction(() => {
      db.prepare('DELETE FROM stock_moves WHERE purchase_id=?').run(p.id);
      db.prepare('UPDATE purchases SET deleted=1 WHERE id=?').run(p.id);
    })();
    audit(req.user.id, 'purchase_delete', 'purchases', p.id, { code: p.code, total: p.total });
    res.json({ ok: true });
  });
}

module.exports = { drafts, mount, create, detail, paidBetween, dueSoon, sellFrom, markup };
