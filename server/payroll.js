'use strict';
// Bảng lương tháng – CHỈ Lãnh đạo (tài khoản Vinh) xem/sửa.
// Lương = Lương cứng (theo công) + Phụ cấp (trừ lỗi) + Hoa hồng (DV tự làm, phụ, thẻ, phụ thu) + Thưởng DS theo bậc
//       + Thưởng KPI + Bù sàn (nếu có) + Tip (chung + riêng) + Cộng khác − Trừ khác − Ứng lương
// Số hoa hồng/tip lấy thẳng từ hóa đơn (cùng cách tính với trang Doanh số / Chia tip). Chốt tháng → lưu lại, không đổi nữa.
const { db, audit } = require('./db');
const L = require('./logic');
const { bad, int } = L;
const { tipReport } = require('./tips');

db.exec(`
CREATE TABLE IF NOT EXISTS payroll_params (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  base_salary INTEGER NOT NULL DEFAULT 0,
  std_days INTEGER NOT NULL DEFAULT 26,
  allowance INTEGER NOT NULL DEFAULT 0,
  allowance_label TEXT,
  error_penalty INTEGER NOT NULL DEFAULT 0,
  kpi_max INTEGER NOT NULL DEFAULT 0,
  bonus_tiers TEXT,
  floor_amount INTEGER NOT NULL DEFAULT 0,
  floor_until TEXT,
  floor_kpi_min REAL NOT NULL DEFAULT 0.7,
  note TEXT
);
CREATE TABLE IF NOT EXISTS payroll_inputs (
  month TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  days REAL,
  kpi_pct REAL,
  errors INTEGER NOT NULL DEFAULT 0,
  advance INTEGER NOT NULL DEFAULT 0,
  plus INTEGER NOT NULL DEFAULT 0,
  minus INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  PRIMARY KEY (month, user_id)
);
CREATE TABLE IF NOT EXISTS payroll_locks (
  month TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  locked_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  locked_by INTEGER REFERENCES users(id)
);
`);

// Bậc thang HH cắt riêng từng người (Vinh 02/01/2027 – anh Trường, file Quy chế V2 "chính thức áp dụng"):
// đạt bậc nào lấy % bậc đó × TOÀN BỘ DS cắt tự làm (không lũy tiến), HH = % lớn hơn giữa % theo cấp (cut_min_pct) và % bậc.
// cut_asst_deduct=1: phần người phụ cắt (3%) trích từ HH này (tiệm không trả thêm).
for (const [c, t] of [['cut_tiers', 'TEXT'], ['cut_min_pct', 'REAL NOT NULL DEFAULT 0'], ['cut_asst_deduct', 'INTEGER NOT NULL DEFAULT 1']]) {
  if (!db.prepare('PRAGMA table_info(payroll_params)').all().some((x) => x.name === c)) db.exec(`ALTER TABLE payroll_params ADD COLUMN ${c} ${t}`);
}
function cutTier(p, s) {
  const tiers = parseTiers(p.cut_tiers, true);
  if (!tiers.length) return null;
  const base = s.cut_base || 0;
  const tierPct = tiers.reduce((a, t) => (base >= t.from ? t.pct : a), 0);
  const pct = Math.max(tierPct, Number(p.cut_min_pct) || 0);
  const gross = Math.round(base * pct);
  const asst = p.cut_asst_deduct ? s.cut_asst || 0 : 0;
  const amount = Math.max(0, gross - asst);
  return { tiers, base, tier_pct: tierPct, min_pct: Number(p.cut_min_pct) || 0, pct, gross, asst, amount, line_comm: s.cut_comm || 0, adjust: amount - (s.cut_comm || 0) };
}
const isMonth = (m) => /^\d{4}-\d{2}$/.test(String(m || ''));
const monthEnd = (m) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10); };
// Bậc thưởng: "40000000:2, 60000000:4" hoặc [[40000000,0.02],…] → [{from, pct}] tăng dần
function parseTiers(v, allowZero) {
  let arr = [];
  try { arr = Array.isArray(v) ? v : v ? JSON.parse(v) : []; } catch { arr = []; }
  return arr.map((t) => ({ from: Math.max(0, Number(t.from ?? t[0]) || 0), pct: Math.max(0, Number(t.pct ?? t[1]) || 0) }))
    .filter((t) => (allowZero ? t.from >= 0 : t.from > 0) && t.pct > 0 && t.pct < 1).sort((a, b) => a.from - b.from);
}
function tierFor(tiers, sales) { let pct = 0; for (const t of tiers) if (sales >= t.from) pct = t.pct; return pct; }
// Vinh 30/11/2026: thưởng DS LŨY TIẾN TỪNG PHẦN (như thuế TNCN) – phần DS nằm trong bậc nào hưởng % bậc đó,
// không nhân % bậc cao nhất cho toàn bộ DS. VD bậc 40/60/80/100tr = 2/4/6/8%, DS 69tr → 20tr×2% + 9tr×4% = 760k.
function progressive(tiers, sales) {
  const parts = [];
  tiers.forEach((t, i) => {
    const hi = i + 1 < tiers.length ? tiers[i + 1].from : Infinity;
    const amt = Math.max(0, Math.min(sales, hi) - t.from);
    if (amt > 0) parts.push({ from: t.from, amount: amt, pct: t.pct, bonus: Math.round(amt * t.pct) });
  });
  return { bonus: parts.reduce((a, p) => a + p.bonus, 0), parts };
}

const HALF_OFF_MIN = 180; // nghỉ từ 3 tiếng trở lên trong ngày = nghỉ nửa ngày (giả định)
const hmMin = (t) => { const m = String(t || '').match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : 0; };
function compute(month) {
  const from = month + '-01', to = monthEnd(month);
  const sales = L.salesReport(from, to, { role: 'owner' });
  const tips = tipReport(month);
  const params = new Map(db.prepare('SELECT * FROM payroll_params').all().map((p) => [p.user_id, p]));
  const inputs = new Map(db.prepare('SELECT * FROM payroll_inputs WHERE month=?').all(month).map((p) => [p.user_id, p]));
  const adv = require('./advances').byUser(month);
  const offs = new Map();
  const offRows = db.prepare("SELECT user_id, date, from_time, to_time FROM staff_off WHERE status='approved' AND date BETWEEN ? AND ?").all(from, to);
  for (const o of offRows) offs.set(o.user_id, (offs.get(o.user_id) || 0) + (o.from_time && o.to_time ? 0.5 : 1));
  // Vinh 02/01/2027: ngày nghỉ nửa ngày chỉ tính 0,5 công rồi mới cộng. Nghỉ ngắn hơn HALF_OFF_MIN phút (vài giờ) vẫn tính đủ 1 công (giả định, chờ Vinh chốt).
  const offMin = new Map();
  for (const o of offRows) if (o.from_time && o.to_time) { const k = o.user_id + '|' + o.date; offMin.set(k, (offMin.get(k) || 0) + Math.max(0, hmMin(o.to_time) - hmMin(o.from_time))); }
  const att = new Map(), halfDays = new Map(), shortOff = new Map();
  for (const r of db.prepare("SELECT DISTINCT user_id, date FROM attendance WHERE kind='in' AND date BETWEEN ? AND ?").all(from, to)) {
    const m = offMin.get(r.user_id + '|' + r.date) || 0;
    const half = m >= HALF_OFF_MIN;
    att.set(r.user_id, (att.get(r.user_id) || 0) + (half ? 0.5 : 1));
    if (half) halfDays.set(r.user_id, [...(halfDays.get(r.user_id) || []), r.date]);
    else if (m > 0) shortOff.set(r.user_id, [...(shortOff.get(r.user_id) || []), r.date]);
  }
  const users = db.prepare("SELECT id, full_name, level FROM users WHERE active=1 AND works<>0 ORDER BY CASE level WHEN 'Director' THEN 0 WHEN 'Senior' THEN 1 WHEN 'Stylist' THEN 2 WHEN 'Junior' THEN 3 ELSE 4 END, id").all();
  const ids = new Set(users.map((u) => u.id));
  for (const r of sales.rows) if (!ids.has(r.user_id) && (r.total_commission || r.sales)) { users.push({ id: r.user_id, full_name: r.name, level: r.level }); ids.add(r.user_id); }
  for (const [uid] of adv) if (!ids.has(uid)) { const u = db.prepare('SELECT id, full_name, level FROM users WHERE id=?').get(uid); if (u) { users.push(u); ids.add(uid); } }
  for (const t of tips.shares) if (!ids.has(t.user_id) && t.amount) { users.push({ id: t.user_id, full_name: t.name }); ids.add(t.user_id); }
  const rows = users.map((u) => {
    const p = params.get(u.id) || { cut_tiers: null, cut_min_pct: 0, cut_asst_deduct: 1, base_salary: 0, std_days: 26, allowance: 0, error_penalty: 0, kpi_max: 0, bonus_tiers: null, floor_amount: 0, floor_until: null, floor_kpi_min: 0.7 };
    const inp = inputs.get(u.id) || {};
    const s = sales.rows.find((r) => r.user_id === u.id) || {};
    const t = tips.shares.find((r) => r.user_id === u.id) || {};
    const std = p.std_days > 0 ? p.std_days : 26;
    // Ngày công: số bạn nhập > số ngày chấm công vào ca > (công chuẩn − ngày off đã duyệt)
    const daysAuto = att.has(u.id) ? att.get(u.id) : Math.max(0, std - (offs.get(u.id) || 0));
    const days = inp.days != null ? inp.days : daysAuto;
    const kpiPct = inp.kpi_pct != null ? inp.kpi_pct : 1;
    // Vinh 02/01/2027: công vượt chuẩn TRẢ THÊM, mỗi công = (lương cứng + phụ cấp ăn trưa) ÷ công chuẩn (như lương T11: 6tr/26)
    const baseStd = Math.round(p.base_salary * Math.min(1, days / std));
    const extraDays = Math.max(0, days - std);
    const dayRate = (p.base_salary + (/ăn/i.test(p.allowance_label || '') ? p.allowance : 0)) / std;
    const overtime = Math.round(extraDays * dayRate);
    const base = baseStd + overtime;
    const allowance = Math.max(0, p.allowance - (inp.errors || 0) * p.error_penalty);
    const ct = cutTier(p, s);
    const c = { service: (s.main_commission || 0) + (ct ? ct.adjust : 0), assist: s.assistant_commission || 0, card: s.card_commission || 0, surcharge: sales.surcharge_with_tip ? 0 : s.surcharge_share || 0 };
    // Từ tháng surcharge_tip_from: phụ thu trả mùng 5 cùng tip (trang Chia tip) – cộng vào thực nhận, trừ khỏi khoản mùng 10
    const sc5 = sales.surcharge_with_tip ? t.surcharge || 0 : 0;
    const commission = c.service + c.assist + c.card + c.surcharge;
    const tiers = parseTiers(p.bonus_tiers);
    const bonusSales = s.bonus_sales || 0;
    const bonusPct = tierFor(tiers, bonusSales);
    const prog = progressive(tiers, bonusSales);
    const bonus = prog.bonus;
    const kpi = Math.round(p.kpi_max * Math.max(0, Math.min(1, kpiPct)));
    const subtotal = base + allowance + commission + bonus + kpi;
    const floorOn = p.floor_amount > 0 && (!p.floor_until || from <= p.floor_until) && kpiPct >= (p.floor_kpi_min || 0);
    const topup = floorOn && subtotal < p.floor_amount ? p.floor_amount - subtotal : 0;
    const tipShared = t.shared || 0, tipPrivate = t.private || 0;
    // Ứng lương = các lần ứng ghi trong tháng (sổ ứng) + số nhập tay ở phiếu (ứng cũ / khác)
    const A = adv.get(u.id) || { total: 0, rows: [] };
    const advManual = inp.advance || 0;
    const plus = inp.plus || 0, minus = inp.minus || 0, advance = advManual + A.total;
    const warranty = s.warranty_penalty || 0; // Vinh 26/11: làm lại bảo hành lỗi kỹ thuật – thợ chịu giá cốt (phương án C)
    const net = subtotal + topup + tipShared + tipPrivate + sc5 + plus - minus - advance - warranty;
    // Tip trả riêng mùng 5 → khoản mùng 10 = thực nhận − tip. Riêng tháng nhập từ Excel cũ (ứng = tip đã trả) thì tip đã trừ trong ứng rồi.
    const tipInAdvance = /ứng = tip đã trả/.test(inp.note || '');
    const tip5 = tipInAdvance ? 0 : (t.paid_amount != null ? t.paid_amount : tipShared + tipPrivate + sc5);
    const due10 = net - tip5;
    return {
      user_id: u.id, name: u.full_name, level: u.level || null, has_params: params.has(u.id),
      params: { ...p, bonus_tiers: tiers, cut_tiers: parseTiers(p.cut_tiers, true) }, input: { days: inp.days ?? null, kpi_pct: inp.kpi_pct ?? null, errors: inp.errors || 0, advance: advManual, plus, minus, note: inp.note || '' },
      days, days_auto: daysAuto, half_days: halfDays.get(u.id) || [], short_off_days: shortOff.get(u.id) || [], days_source: inp.days != null ? 'nhập tay' : att.has(u.id) ? 'chấm công' : 'công chuẩn − ngày off', std_days: std, kpi_pct: kpiPct,
      sales: s.sales || 0, bonus_sales: bonusSales, gift_sales: s.gift_sales || 0, family_sales: s.family_sales || 0, by_group: s.by_group || {}, main_count: s.main_count || 0, assist_count: s.assist_count || 0,
      base, base_std: baseStd, extra_days: extraDays, overtime, day_rate: Math.round(dayRate), allowance, commission_detail: c, cut_tier: ct, commission, bonus_pct: bonusPct, bonus, bonus_parts: prog.parts, kpi, subtotal, floor_topup: topup,
      tip_shared: tipShared, tip_private: tipPrivate, surcharge5: sc5, plus, minus, advance, advance_manual: advManual, advance_list: A.rows, advance_logged: A.total, tip5, tip_paid: t.paid_amount != null, due10, warranty, warranty_list: s.warranty_list || [], net,
    };
  });
  const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
  return { month, from, to, rows, totals: { base: sum('base'), allowance: sum('allowance'), commission: sum('commission'), bonus: sum('bonus'), kpi: sum('kpi'),
    floor_topup: sum('floor_topup'), tips: sum('tip_shared') + sum('tip_private'), surcharge5: sum('surcharge5'), advance: sum('advance'), net: sum('net'), tip5: sum('tip5'), due10: sum('due10') },
    service_sales: sales.summary ? sales.summary.service_sales : 0, money_in: sales.summary ? sales.summary.money_in : 0 };
}

function payroll(month) {
  const lock = db.prepare('SELECT p.*, u.full_name locked_by_name FROM payroll_locks p LEFT JOIN users u ON u.id=p.locked_by WHERE month=?').get(month);
  if (lock) return { ...JSON.parse(lock.data), locked: { at: lock.locked_at, by: lock.locked_by_name } };
  return { ...compute(month), locked: null };
}
const notLocked = (month) => { if (db.prepare('SELECT 1 FROM payroll_locks WHERE month=?').get(month)) throw bad('Tháng này đã chốt lương. Bấm "Mở chốt" trước khi sửa.'); };
const money = (v, max = 1e9) => { const n = Math.round(Number(v) || 0); if (n < 0 || n > max) throw bad('Số tiền không hợp lệ'); return n; };

function mount(app, { OWNER }) {
  app.get('/api/payroll', OWNER, (req, res) => {
    const month = isMonth(req.query.month) ? req.query.month : L.today().slice(0, 7);
    res.json(payroll(month));
  });
  // Tham số cố định của từng người (lương cứng, phụ cấp, KPI, bậc thưởng, sàn thu nhập)
  app.put('/api/payroll/params/:uid', OWNER, (req, res) => {
    const uid = int(req.params.uid);
    if (!uid || !db.prepare('SELECT 1 FROM users WHERE id=?').get(uid)) throw bad('Không tìm thấy nhân viên');
    const b = req.body || {};
    const std = int(b.std_days) || 26;
    if (std < 1 || std > 31) throw bad('Công chuẩn 1–31 ngày');
    const kmin = b.floor_kpi_min == null || b.floor_kpi_min === '' ? 0.7 : Number(b.floor_kpi_min);
    if (!(kmin >= 0 && kmin <= 1)) throw bad('KPI tối thiểu 0–100%');
    const v = {
      base_salary: money(b.base_salary), std_days: std, allowance: money(b.allowance), allowance_label: L.str(b.allowance_label),
      error_penalty: money(b.error_penalty), kpi_max: money(b.kpi_max), bonus_tiers: JSON.stringify(parseTiers(b.bonus_tiers).map((t) => [t.from, t.pct])),
      floor_amount: money(b.floor_amount), floor_until: L.isDate(b.floor_until) ? b.floor_until : null, floor_kpi_min: kmin, note: L.str(b.note),
    };
    if (b.cut_tiers !== undefined) {
      const ct = parseTiers(b.cut_tiers, true);
      const mp = Number(b.cut_min_pct) || 0;
      if (!(mp >= 0 && mp < 1)) throw bad('% cắt theo cấp 0–100%');
      Object.assign(v, { cut_tiers: ct.length ? JSON.stringify(ct.map((t) => [t.from, t.pct])) : null, cut_min_pct: ct.length ? mp : 0, cut_asst_deduct: b.cut_asst_deduct === false || b.cut_asst_deduct === 0 ? 0 : 1 });
    }
    const before = db.prepare('SELECT * FROM payroll_params WHERE user_id=?').get(uid);
    const ks = Object.keys(v);
    db.prepare(`INSERT INTO payroll_params(user_id,${ks.join(',')}) VALUES (?,${ks.map(() => '?').join(',')})
      ON CONFLICT(user_id) DO UPDATE SET ${ks.map((k) => `${k}=excluded.${k}`).join(',')}`).run(uid, ...ks.map((k) => v[k]));
    audit(req.user.id, 'payroll_params', 'user', uid, { before: before || null, after: v });
    res.json({ ok: true });
  });
  // Số nhập cuối tháng: công thực tế, % KPI, số lỗi, ứng lương, cộng/trừ khác
  app.put('/api/payroll/inputs', OWNER, (req, res) => {
    const b = req.body || {};
    const uid = int(b.user_id);
    if (!isMonth(b.month) || !uid) throw bad('Thiếu tháng hoặc nhân viên');
    notLocked(b.month);
    const days = b.days === '' || b.days == null ? null : Number(b.days);
    if (days != null && !(days >= 0 && days <= 31)) throw bad('Ngày công 0–31');
    const kpi = b.kpi_pct === '' || b.kpi_pct == null ? null : Number(b.kpi_pct);
    if (kpi != null && !(kpi >= 0 && kpi <= 1)) throw bad('KPI 0–100%');
    const v = [days, kpi, Math.max(0, int(b.errors) || 0), money(b.advance), money(b.plus), money(b.minus), L.str(b.note)];
    db.prepare(`INSERT INTO payroll_inputs(month,user_id,days,kpi_pct,errors,advance,plus,minus,note) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(month,user_id) DO UPDATE SET days=excluded.days,kpi_pct=excluded.kpi_pct,errors=excluded.errors,advance=excluded.advance,plus=excluded.plus,minus=excluded.minus,note=excluded.note`)
      .run(b.month, uid, ...v);
    audit(req.user.id, 'payroll_inputs', 'user', uid, { month: b.month, days, kpi, errors: v[2], advance: v[3], plus: v[4], minus: v[5], note: v[6] });
    res.json({ ok: true });
  });
  // Chốt lương: lưu nguyên bảng tính lúc chốt (sửa hóa đơn sau đó không làm đổi phiếu). lock=false → mở chốt
  app.post('/api/payroll/lock', OWNER, (req, res) => {
    const { month } = req.body || {};
    if (!isMonth(month)) throw bad('Thiếu tháng');
    if (req.body.lock === false) db.prepare('DELETE FROM payroll_locks WHERE month=?').run(month);
    else {
      notLocked(month);
      const data = compute(month);
      db.prepare('INSERT INTO payroll_locks(month,data,locked_by) VALUES (?,?,?)').run(month, JSON.stringify(data), req.user.id);
    }
    audit(req.user.id, req.body.lock === false ? 'payroll_unlock' : 'payroll_lock', 'payroll', null, { month });
    res.json({ ok: true });
  });
  app.get('/api/payroll/export', OWNER, async (req, res) => {
    const month = isMonth(req.query.month) ? req.query.month : L.today().slice(0, 7);
    const r = payroll(month);
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Bảng lương ' + month, { views: [{ state: 'frozen', ySplit: 1, xSplit: 1 }] });
    const cols = [['Nhân viên', 'name', 18], ['Ngày công', 'days', 10], ['Lương cứng', 'base'], ['Phụ cấp', 'allowance'], ['HH dịch vụ', 'c_service'], ['HH phụ', 'c_assist'],
      ['HH bán thẻ', 'c_card'], ['Phụ thu', 'c_surcharge'], ['DS tính thưởng', 'bonus_sales'], ['% thưởng', 'bonus_pct', 9], ['Thưởng DS', 'bonus'], ['Thưởng KPI', 'kpi'],
      ['Bù sàn', 'floor_topup'], ['Tip chung', 'tip_shared'], ['Tip riêng', 'tip_private'], ['Phụ thu (mùng 5)', 'surcharge5'], ['Cộng khác', 'plus'], ['Trừ khác', 'minus'], ['Ứng lương', 'advance'], ['THỰC NHẬN', 'net'], ['Tip trả mùng 5', 'tip5'], ['CÒN TRẢ MÙNG 10', 'due10'], ['Ghi chú', 'note', 30]];
    ws.columns = cols.map(([header, key, width]) => ({ header, key, width: width || 14, style: ['name', 'note', 'days', 'bonus_pct'].includes(key) ? {} : { numFmt: '#,##0' } }));
    ws.getRow(1).font = { bold: true };
    for (const x of r.rows) ws.addRow({ ...x, c_service: x.commission_detail.service, c_assist: x.commission_detail.assist, c_card: x.commission_detail.card, c_surcharge: x.commission_detail.surcharge,
      bonus_pct: x.bonus_pct ? Math.round(x.bonus_pct * 1000) / 10 + '%' : '', note: x.input.note });
    const tot = ws.addRow({ name: 'TỔNG', net: r.totals.net, base: r.totals.base, allowance: r.totals.allowance, bonus: r.totals.bonus, kpi: r.totals.kpi, floor_topup: r.totals.floor_topup, advance: r.totals.advance, tip5: r.totals.tip5, due10: r.totals.due10 });
    tot.font = { bold: true };
    const advs = r.rows.flatMap((x) => (x.advance_list || []).map((a) => ({ ...a, name: x.name })));
    if (advs.length) {
      const wa = wb.addWorksheet('Ứng lương ' + month);
      wa.columns = [{ header: 'Ngày', key: 'date', width: 12 }, { header: 'Nhân viên', key: 'name', width: 18 }, { header: 'Số tiền', key: 'amount', width: 14, style: { numFmt: '#,##0' } }, { header: 'Đưa bằng', key: 'method_label', width: 16 }, { header: 'Ghi chú', key: 'note', width: 30 }];
      wa.getRow(1).font = { bold: true };
      advs.forEach((a) => wa.addRow(a));
    }
    if (r.locked) ws.addRow({ name: `Đã chốt ${r.locked.at}${r.locked.by ? ' · ' + r.locked.by : ''}` });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="bang-luong-${month}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  });
}

// Nhập bảng lương từ Excel (Vinh 17/12: "chốt theo Excel") – tab "Nhập Bảng lương": cột A = khoản, hàng tiêu đề "Khoản | <tên NV>…".
// App đặt lương cứng/công/phụ cấp như file, tắt KPI/bù sàn/bậc thưởng, rồi ghi Cộng/Trừ khác để TỔNG THU NHẬP = file, Ứng lương = tip đã trả → thực nhận = "Còn phải trả".
const fold = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/\s+/g, ' ').trim();
const numOf = (v) => { if (v && typeof v === 'object') v = v.result ?? v.text ?? (v.richText ? v.richText.map((t) => t.text).join('') : null); if (typeof v === 'number') return v; const n = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : null; };
const txtOf = (v) => (v && typeof v === 'object' ? v.result ?? v.text ?? (v.richText ? v.richText.map((t) => t.text).join('') : '') : v ?? '').toString().trim();
async function readPayrollExcel(buffer) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  for (const ws of wb.worksheets) {
    let hdr = null;
    ws.eachRow((row, rn) => { if (!hdr && fold(txtOf(row.getCell(1).value)) === 'khoan') hdr = rn; });
    if (!hdr) continue;
    const people = [];
    const hr = ws.getRow(hdr);
    for (let c = 2; c <= Math.max(hr.cellCount, 2); c++) { const n = txtOf(hr.getCell(c).value); if (n && !/ghi chu/i.test(fold(n))) people.push({ col: c, name: n }); else if (people.length) break; }
    const rows = {};
    for (let r = hdr + 1; r <= ws.rowCount; r++) {
      const k = fold(txtOf(ws.getRow(r).getCell(1).value));
      if (!k) continue;
      rows[k] = people.map((p) => ws.getRow(r).getCell(p.col).value);
    }
    const pick = (re, asText) => { const k = Object.keys(rows).find((x) => re.test(x)); return k ? rows[k].map(asText ? txtOf : numOf) : people.map(() => null); };
    const out = people.map((p, i) => ({ name: p.name }));
    const set = (key, arr) => arr.forEach((v, i) => { out[i][key] = v; });
    set('base_salary', pick(/^luong cung/)); set('std_days', pick(/^cong chuan/)); set('days', pick(/^(cong \(|cong$|ngay cong)/));
    set('allowance', pick(/^phu cap$/)); set('allowance_label', pick(/^ten phu cap/, true)); set('plus_excel', pick(/^cong khac/));
    set('commission', pick(/^hoa hong/)); set('tips', pick(/^tip/)); set('total', pick(/^tong thu nhap/)); set('tip_paid', pick(/^da tra tip/)); set('due', pick(/^con phai tra/));
    if (out.some((x) => x.total != null)) return { sheet: ws.name, people: out };
  }
  throw bad('Không thấy bảng lương trong file (cần tab có dòng tiêu đề "Khoản | tên nhân viên" và dòng "TỔNG THU NHẬP")');
}
function matchUser(name) {
  const users = db.prepare("SELECT id, full_name FROM users WHERE active=1 AND merged_into IS NULL").all();
  const core = (x) => fold(x).replace(/^(chi|anh|em|c|a|e|ban|co)\s+/, '');
  return users.find((u) => fold(u.full_name) === fold(name)) || users.find((u) => core(u.full_name) === core(name)) || null;
}
async function importPayroll(buffer, month, user, { apply = false, lock = false } = {}) {
  if (!isMonth(month)) throw bad('Thiếu tháng');
  notLocked(month);
  const x = await readPayrollExcel(buffer);
  const rows = [];
  db.exec('SAVEPOINT pr_import');
  try {
    for (const p of x.people) {
      const u = matchUser(p.name);
      if (!u) { rows.push({ name: p.name, error: 'Không tìm thấy nhân viên tên này trên app' }); continue; }
      if (p.total == null) { rows.push({ name: p.name, user_id: u.id, error: 'Thiếu TỔNG THU NHẬP' }); continue; }
      const before = db.prepare('SELECT * FROM payroll_params WHERE user_id=?').get(u.id) || {};
      db.prepare(`INSERT INTO payroll_params(user_id,base_salary,std_days,allowance,allowance_label,error_penalty,kpi_max,bonus_tiers,floor_amount,floor_until,floor_kpi_min,note)
        VALUES (?,?,?,?,?,0,0,'[]',0,NULL,0.7,?) ON CONFLICT(user_id) DO UPDATE SET base_salary=excluded.base_salary,std_days=excluded.std_days,allowance=excluded.allowance,
        allowance_label=COALESCE(excluded.allowance_label,allowance_label),kpi_max=0,bonus_tiers='[]',floor_amount=0`)
        .run(u.id, Math.round(p.base_salary ?? before.base_salary ?? 0), Math.round(p.std_days || before.std_days || 26), Math.round(p.allowance ?? before.allowance ?? 0), p.allowance_label || null, before.note || null);
      db.prepare(`INSERT INTO payroll_inputs(month,user_id,days,kpi_pct,errors,advance,plus,minus,note) VALUES (?,?,?,NULL,0,0,0,0,NULL)
        ON CONFLICT(month,user_id) DO UPDATE SET days=excluded.days,kpi_pct=NULL,errors=0,advance=0,plus=0,minus=0`).run(month, u.id, p.days != null ? p.days : null);
      rows.push({ name: p.name, user_id: u.id, user_name: u.full_name, x: p });
    }
    const c = compute(month);
    for (const r of rows) {
      if (r.error) continue;
      const a = c.rows.find((y) => y.user_id === r.user_id) || { net: 0, commission: 0, tip_shared: 0, tip_private: 0 };
      const p = r.x;
      const adj = Math.round(p.total) - (a.net + (a.advance_logged || 0)); // net + ứng sổ = tổng thu nhập theo app (chưa cộng/trừ/ứng)
      const advance = Math.round(p.tip_paid || 0);
      const parts = [];
      if (p.plus_excel) parts.push('cộng khác ' + Math.round(p.plus_excel).toLocaleString('vi-VN'));
      const dc = p.commission != null ? Math.round(p.commission) - a.commission : null;
      if (dc) parts.push('chỉnh HH ' + (dc > 0 ? '+' : '') + dc.toLocaleString('vi-VN'));
      const dt = p.tips != null ? Math.round(p.tips) - (a.tip_shared + a.tip_private) : null;
      if (dt) parts.push('chỉnh tip ' + (dt > 0 ? '+' : '') + dt.toLocaleString('vi-VN'));
      const note = 'Theo Excel ' + month + (parts.length ? ': ' + parts.join('; ') : '') + (advance ? ' · ứng = tip đã trả' : '');
      db.prepare('UPDATE payroll_inputs SET plus=?, minus=?, advance=?, note=? WHERE month=? AND user_id=?').run(Math.max(0, adj), Math.max(0, -adj), advance, note, month, r.user_id);
      Object.assign(r, { app_commission: a.commission, app_tips: a.tip_shared + a.tip_private, app_total: a.net, excel_commission: p.commission, excel_tips: p.tips,
        excel_total: Math.round(p.total), plus: Math.max(0, adj), minus: Math.max(0, -adj), advance, net: Math.round(p.total) - advance - (a.advance_logged || 0), advance_logged: a.advance_logged || 0, excel_due: p.due != null ? Math.round(p.due) : null, note });
      delete r.x;
    }
    if (apply) {
      db.exec('RELEASE pr_import');
      if (lock && !rows.some((r) => r.error)) db.prepare('INSERT INTO payroll_locks(month,data,locked_by) VALUES (?,?,?)').run(month, JSON.stringify(compute(month)), user.id);
      audit(user.id, 'payroll_import', 'payroll', null, { month, sheet: x.sheet, rows: rows.map((r) => ({ name: r.name, total: r.excel_total, plus: r.plus, minus: r.minus, advance: r.advance, error: r.error })), lock });
    } else { db.exec('ROLLBACK TO pr_import'); db.exec('RELEASE pr_import'); }
  } catch (e) { db.exec('ROLLBACK TO pr_import'); db.exec('RELEASE pr_import'); throw e; }
  return { month, sheet: x.sheet, rows, applied: apply, locked: apply && lock && !rows.some((r) => r.error) };
}

module.exports = { mount, compute, payroll, notLocked, parseTiers, progressive, importPayroll, cutTier };
