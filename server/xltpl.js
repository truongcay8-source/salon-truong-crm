'use strict';
// Nhập Excel THEO MẪU (Vinh 23/12/2026): mọi loại cùng 1 quy trình
//   ① Tải mẫu (cột cố định, ô bắt buộc tô vàng, tên chọn từ danh sách, tab Hướng dẫn)
//   ② Điền  ③ Tải lên → Kiểm tra (chưa lưu, dòng xanh/đỏ)  ④ Nhập (dòng lỗi bỏ qua, nhập lại không trùng)
// Nguyên tắc: chỉ nhập SỐ GỐC, app tự tính phần còn lại (tồn kho, giá vốn, nợ NCC, lương…).
const ExcelJS = require('exceljs');
const { db, audit } = require('./db');
const L = require('./logic');
const { bad, today, isDate } = L;
const { asDate } = require('./importer');

const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().replace(/\s+/g, ' ').trim();
const isMonth = (m) => /^\d{4}-\d{2}$/.test(String(m || ''));
function val(v) {
  if (v == null) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if ('result' in v) return val(v.result);
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if ('text' in v) return v.text;
    return null;
  }
  return v;
}
const text = (v) => { v = val(v); if (v == null) return ''; if (v instanceof Date) return asDate(v) || ''; return String(v).trim(); };
// Số: bỏ dấu chấm/phẩy nghìn kiểu VN ("1.250.000"); trống → null; chữ → NaN
function num(v) {
  v = val(v);
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim().replace(/\s|đ|vnđ|vnd/gi, '');
  if (!s) return null;
  const n = /^-?\d{1,3}([.,]\d{3})+$/.test(s) ? Number(s.replace(/[.,]/g, '')) : Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
}
const dateOf = (v) => { const d = asDate(val(v)); return d && isDate(d) ? d : null; };

// ---------- Định nghĩa mẫu ----------
const OUT_REASONS = ['Dùng cho dịch vụ', 'Hỏng / hết hạn', 'Tặng / dùng thử', 'Trả nhà cung cấp', 'Khác'];
const TYPES = {
  purchase: {
    title: 'Nhập hàng', owner: true, sheet: 'Nhập hàng',
    cols: [
      ['date', 'Ngày nhập', 12, true, 'Ngày nhận hàng. VD 23/12/2026'],
      ['ref', 'Số phiếu / hóa đơn NCC', 16, false, 'Có thì nên ghi: nhập lại cùng số phiếu không bị cộng kho 2 lần. Các dòng cùng ngày + số phiếu + NCC = 1 phiếu nhập'],
      ['supplier', 'Nhà cung cấp', 20, false, 'Chọn trong danh sách hoặc gõ tên mới'],
      ['name', 'Tên hàng', 36, true, 'Chọn trong danh sách. Gõ tên mới → app tạo hàng mới'],
      ['kind', 'Loại (hàng mới)', 16, false, '"Dùng cho dịch vụ" hoặc "Bán lẻ". Chỉ cần với hàng mới; trống = Dùng cho dịch vụ'],
      ['unit', 'Đơn vị', 9, false, 'Chai, tuýp, hộp… (hàng mới)'],
      ['qty', 'Số lượng', 9, true, ''],
      ['price', 'Giá nhập / 1 đơn vị', 14, true, 'Giá trên hóa đơn, chưa trừ chiết khấu'],
      ['disc', 'Chiết khấu / 1 đơn vị', 14, false, 'Tiền giảm mỗi đơn vị (không phải %)'],
      ['sell', 'Giá bán cho khách', 14, false, 'Hàng bán lẻ. Trống: hàng chưa có giá → app tự đặt = giá nhập sau chiết khấu + 30% (đổi % ở Cài đặt › Tham số); hàng đã có giá → giữ nguyên'],
      ['paid', 'Đã trả NCC', 14, false, 'Tiền đã trả cho CẢ phiếu – ghi 1 lần ở 1 dòng. Trống = chưa trả (thành nợ NCC)'],
      ['method', 'Trả bằng', 12, false, '"Tiền mặt" hoặc "Chuyển khoản"'],
      ['hold', 'Chờ xác nhận', 12, false, 'Ghi "x" nếu chưa chắc là hàng của tiệm: phiếu nằm chờ, CHƯA cộng kho, CHƯA nợ NCC. Bấm Xác nhận / Hủy ở Kho › Nhập hàng. Ghi 1 lần ở 1 dòng'],
      ['due', 'Hẹn trả NCC', 12, false, 'Chưa trả hết: ngày hẹn trả (vd 05/01/2027). Đến hạn app nhắc ở Nhắc nhở. Ghi 1 lần ở 1 dòng'],
      ['note', 'Ghi chú', 24, false, ''],
    ],
  },
  stockout: {
    title: 'Xuất kho', owner: false, sheet: 'Xuất kho',
    cols: [
      ['date', 'Ngày xuất', 12, true, 'VD 23/12/2026'],
      ['name', 'Tên hàng', 36, true, 'Chọn trong danh sách (phải là hàng đã có trong kho)'],
      ['qty', 'Số lượng', 9, true, 'Số đơn vị xuất ra (chai, tuýp…)'],
      ['reason', 'Lý do', 18, true, OUT_REASONS.join(' / ')],
      ['note', 'Ghi chú', 30, false, ''],
    ],
  },
  payroll: {
    title: 'Bảng lương', owner: true, sheet: 'Bảng lương',
    cols: [
      ['name', 'Nhân viên', 18, true, 'Đã điền sẵn, không sửa tên'],
      ['days', 'Ngày công', 10, false, 'Trống = lấy theo Chấm công'],
      ['kpi', 'KPI %', 8, false, 'VD 90. Trống = 100%'],
      ['errors', 'Số lỗi', 8, false, 'Trừ phụ cấp theo mức phạt đã cài'],
      ['advance', 'Ứng lương', 13, false, 'Tiền đã ứng trong tháng'],
      ['plus', 'Cộng khác', 13, false, 'Thưởng thêm, hoàn ứng…'],
      ['minus', 'Trừ khác', 13, false, 'Phạt, trừ khác…'],
      ['note', 'Ghi chú', 30, false, ''],
    ],
  },
};
const allowed = (type, user) => !!TYPES[type] && ['owner', 'manager'].includes(user.role) && (!TYPES[type].owner || user.role === 'owner');

function materials() { return db.prepare('SELECT id, name, kind, unit, size, size_unit, sell_price FROM materials ORDER BY active DESC, name').all(); }
function staffRows(month) { return require('./payroll').payroll(month).rows; }

// ---------- ① Tải mẫu ----------
async function template(type, { month } = {}) {
  const T = TYPES[type]; if (!T) throw bad('Không có mẫu này');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(type === 'payroll' ? `${T.sheet} ${month}` : T.sheet, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = T.cols.map(([key, header, width]) => ({ key, header, width }));
  const hr = ws.getRow(1); hr.height = 30;
  T.cols.forEach(([, , , req], i) => {
    const c = hr.getCell(i + 1);
    c.font = { bold: true }; c.alignment = { wrapText: true, vertical: 'middle' };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: req ? 'FFFFE699' : 'FFE7E6E6' } };
    c.border = { bottom: { style: 'thin' } };
  });
  const ds = wb.addWorksheet('Danh sách');
  const lists = {};
  const putList = (key, arr, col) => {
    ds.getCell(1, col).value = key; ds.getCell(1, col).font = { bold: true };
    arr.forEach((v, i) => { ds.getCell(i + 2, col).value = v; });
    ds.getColumn(col).width = 34;
    lists[key] = `'Danh sách'!$${String.fromCharCode(64 + col)}$2:$${String.fromCharCode(64 + col)}$${Math.max(2, arr.length + 1)}`;
  };
  const N = 500;
  const listOn = (key, list, strict) => {
    const ci = T.cols.findIndex((c) => c[0] === key) + 1; if (!ci || !lists[list]) return;
    for (let r = 2; r <= N; r++) {
      ws.getCell(r, ci).dataValidation = { type: 'list', allowBlank: true, formulae: [lists[list]], showErrorMessage: !!strict,
        errorStyle: strict ? 'stop' : 'warning', errorTitle: 'Không có trong danh sách', error: 'Chọn trong danh sách' };
    }
  };
  const fmt = (key, numFmt) => { const ci = T.cols.findIndex((c) => c[0] === key) + 1; if (ci) for (let r = 2; r <= N; r++) ws.getCell(r, ci).numFmt = numFmt; };
  if (type === 'purchase' || type === 'stockout') {
    putList('Tên hàng', materials().map((m) => m.name), 1);
    fmt('date', 'dd/mm/yyyy');
    if (type === 'purchase') {
      const sup = db.prepare(`SELECT supplier s, MAX(date) d FROM (SELECT supplier, date FROM purchases WHERE deleted=0 UNION ALL SELECT supplier, date FROM stock_moves WHERE kind='in')
        WHERE IFNULL(supplier,'')<>'' GROUP BY supplier ORDER BY d DESC LIMIT 150`).all().map((r) => r.s);
      putList('Nhà cung cấp', sup, 2); putList('Loại', ['Dùng cho dịch vụ', 'Bán lẻ'], 3); putList('Trả bằng', ['Chuyển khoản', 'Tiền mặt'], 4);
      listOn('name', 'Tên hàng'); listOn('supplier', 'Nhà cung cấp'); listOn('kind', 'Loại', true); listOn('method', 'Trả bằng', true);
      for (const k of ['price', 'disc', 'sell', 'paid']) fmt(k, '#,##0');
    } else {
      putList('Lý do', OUT_REASONS, 2);
      listOn('name', 'Tên hàng', true); listOn('reason', 'Lý do', true);
    }
  } else if (type === 'payroll') {
    if (!isMonth(month)) throw bad('Chọn tháng');
    for (const r of staffRows(month)) {
      const i = r.input;
      ws.addRow({ name: r.name, days: i.days, kpi: i.kpi_pct == null ? null : Math.round(i.kpi_pct * 1000) / 10, errors: i.errors || null,
        advance: i.advance || null, plus: i.plus || null, minus: i.minus || null, note: i.note || null });
    }
    for (const k of ['advance', 'plus', 'minus']) fmt(k, '#,##0');
    ds.getCell(1, 1).value = 'Tháng'; ds.getCell(2, 1).value = month;
  }
  ds.state = 'hidden';
  const hd = wb.addWorksheet('Hướng dẫn');
  hd.columns = [{ header: 'Cột', key: 'c', width: 24 }, { header: 'Bắt buộc', key: 'r', width: 10 }, { header: 'Cách ghi', key: 'h', width: 90 }];
  hd.getRow(1).font = { bold: true };
  T.cols.forEach(([, header, , req, help]) => hd.addRow({ c: header, r: req ? 'Có' : '', h: help }));
  hd.addRow({});
  const steps = [
    'Ô tiêu đề VÀNG = bắt buộc, XÁM = có thì ghi. Không đổi tên/thứ tự cột, không xóa dòng tiêu đề.',
    'Mỗi dòng 1 món. Tiền ghi số (250000 hoặc 250.000).',
    'Xong: app › Nhập / Xuất Excel › ' + T.title + ' › Tải lên → Kiểm tra (chưa lưu) → Nhập.',
    'Dòng lỗi được bỏ qua, sửa trong file rồi tải lên lại; dòng đã nhập trước đó không bị nhập 2 lần.',
  ];
  if (type === 'payroll') steps.splice(1, 1, `File của tháng ${month}. Doanh số, hoa hồng, tip, lương cứng, thực nhận: app tự tính – KHÔNG cần ghi.`);
  if (type === 'stockout') steps.push('Hóa chất đã ghi công thức trong hóa đơn → app đã tự trừ kho, không xuất tay lại.');
  steps.forEach((s) => { const r = hd.addRow({ h: s }); r.getCell(3).alignment = { wrapText: true }; });
  return wb.xlsx.writeBuffer();
}

// ---------- ③ Đọc file ----------
async function readRows(buffer, type) {
  const T = TYPES[type];
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buffer); } catch { throw bad('Không đọc được file. Lưu file dạng .xlsx rồi tải lại.'); }
  const want = T.cols.map((c) => fold(c[1]));
  let ws = null, map = null;
  for (const s of wb.worksheets) {
    if (s.name === 'Danh sách' || s.name === 'Hướng dẫn') continue;
    const head = []; s.getRow(1).eachCell({ includeEmpty: true }, (c, i) => { head[i] = fold(text(c.value)); });
    const m = {}; T.cols.forEach(([key], k) => { const i = head.indexOf(want[k]); if (i > 0) m[key] = i; });
    const reqOk = T.cols.filter((c) => c[3]).every((c) => m[c[0]]);
    if (reqOk) { ws = s; map = m; break; }
  }
  if (!ws) throw bad(`File không đúng mẫu "${T.title}": thiếu cột ${T.cols.filter((c) => c[3]).map((c) => '"' + c[1] + '"').join(', ')}. Bấm Tải mẫu để lấy file đúng.`);
  const rows = [];
  ws.eachRow((row, rn) => {
    if (rn === 1) return;
    const o = { row: rn };
    for (const [key] of T.cols) o[key] = map[key] ? val(row.getCell(map[key]).value) : null;
    if (T.cols.some(([key]) => text(o[key]) !== '')) rows.push(o);
  });
  return { rows, sheet: ws.name };
}

// ---------- Kiểm tra từng loại ----------
function findMat(mats, name) {
  const f = fold(name); if (!f) return null;
  const exact = mats.find((m) => fold(m.name) === f);
  if (exact) return { m: exact };
  const hit = mats.filter((m) => fold(m.name).includes(f) || f.includes(fold(m.name)));
  return hit.length === 1 && Math.min(f.length, fold(hit[0].name).length) >= 8 ? { m: hit[0], fuzzy: true } : null;
}
const positive = (v) => { const n = num(v); return n != null && Number.isFinite(n) && n > 0 ? n : null; };
const moneyOrZero = (v) => { const n = num(v); return n == null ? 0 : Number.isFinite(n) && n >= 0 ? Math.round(n) : NaN; };

function checkPurchase(rows) {
  const mats = materials();
  const out = rows.map((r) => {
    const errs = [], warns = [];
    const date = dateOf(r.date); if (!date) errs.push('Ngày nhập trống/sai');
    else if (date > today()) errs.push('Ngày nhập sau hôm nay');
    const name = text(r.name); if (!name) errs.push('Thiếu tên hàng');
    const qty = positive(r.qty); if (!qty) errs.push('Số lượng phải > 0');
    const price = num(r.price); if (price == null || !Number.isFinite(price) || price < 0) errs.push('Giá nhập trống/sai');
    const disc = moneyOrZero(r.disc); if (Number.isNaN(disc)) errs.push('Chiết khấu sai'); else if (price != null && disc > price) errs.push('Chiết khấu lớn hơn giá nhập');
    const sellN = num(r.sell); if (sellN != null && !(sellN >= 0)) errs.push('Giá bán sai');
    const paid = moneyOrZero(r.paid); if (Number.isNaN(paid)) errs.push('Đã trả NCC sai');
    const kindT = fold(r.kind); const kind = /ban/.test(kindT) ? 'retail' : 'service';
    let mat = null;
    if (name) {
      const f = findMat(mats, name);
      if (f) { mat = f.m; if (f.fuzzy) warns.push(`Khớp gần đúng: "${f.m.name}"`); }
      else warns.push('Hàng mới → app tạo mới' + (text(r.kind) ? '' : ' (loại: Dùng cho dịch vụ)'));
    }
    return { row: r.row, errs, warns, date, ref: text(r.ref), supplier: text(r.supplier), name, mat, kind, unit: text(r.unit), qty, price: Math.round(price || 0), disc: disc || 0,
      sell: sellN == null || !(sellN >= 0) ? null : Math.round(sellN), paid: paid || 0, hold: !!text(r.hold), due: dateOf(r.due), method: /mat|tm/.test(fold(r.method)) ? 'Tiền mặt' : 'Chuyển khoản', note: text(r.note) };
  });
  // Gom phiếu: cùng ngày + số phiếu + NCC
  const groups = new Map();
  for (const l of out) {
    if (!l.date) continue;
    const k = [l.date, fold(l.ref), fold(l.supplier)].join('|');
    if (!groups.has(k)) groups.set(k, { date: l.date, ref: l.ref, supplier: l.supplier, lines: [] });
    groups.get(k).lines.push(l);
  }
  for (const g of groups.values()) {
    g.total = g.lines.reduce((a, l) => a + l.qty * (l.price - l.disc), 0);
    g.paid = Math.min(g.total, g.lines.reduce((a, l) => a + l.paid, 0));
    g.due = (g.lines.find((l) => l.due) || {}).due || null;
    g.hold = g.lines.some((l) => l.hold);
    if (g.ref) { const dd = db.prepare("SELECT id FROM purchase_drafts WHERE status='pending' AND ref_no=? AND IFNULL(supplier,'')=?").get(g.ref, g.supplier || ''); if (dd) g.dupDraft = true; }
    if (g.hold) g.lines[0].warns.push('Chờ xác nhận: chưa cộng kho, chưa nợ NCC – bấm Xác nhận / Hủy ở Kho › Nhập hàng');
    // Gợi ý giá bán lẻ tự đặt (+%) và cảnh báo có thể đã nhập (cùng hàng, cùng ngày, cùng số lượng)
    const P = require('./purchase'), mk = P.markup();
    for (const l of g.lines) {
      if (l.mat && l.date) {
        const d = db.prepare("SELECT 1 FROM stock_moves WHERE material_id=? AND date=? AND kind='in' AND ABS(qty-?)<1e-9").get(l.mat.id, l.date, l.qty);
        if (d) l.warns.push('Có thể đã nhập rồi: kho có lần nhập cùng hàng, cùng ngày, cùng số lượng – kiểm tra lại');
      }
      const retail = l.mat ? l.mat.kind === 'retail' : l.kind === 'retail';
      if (!retail || l.sell != null || (l.mat && l.mat.sell_price > 0)) {
        if (retail && l.sell == null && l.mat && l.mat.sell_price > 0) {
          const same = g.lines.filter((x) => x.mat && x.mat.id === l.mat.id), q = same.reduce((a, x) => a + x.qty, 0), c = q ? same.reduce((a, x) => a + x.qty * (x.price - x.disc), 0) / q : 0;
          if (c > 0 && Math.abs(P.sellFrom(c, mk) - l.mat.sell_price) >= 1000) l.warns.push(`Đang bán ${l.mat.sell_price.toLocaleString('vi-VN')}đ (giữ nguyên); nếu theo +${mk}% thì ${P.sellFrom(c, mk).toLocaleString('vi-VN')}đ`);
        }
        continue;
      }
      const same = g.lines.filter((x) => (l.mat ? x.mat && x.mat.id === l.mat.id : fold(x.name) === fold(l.name)));
      const q = same.reduce((a, x) => a + x.qty, 0), c = q ? same.reduce((a, x) => a + x.qty * (x.price - x.disc), 0) / q : 0;
      if (c > 0 && same[0] === l) l.warns.push(`Giá bán lẻ tự đặt ${P.sellFrom(c, mk).toLocaleString('vi-VN')}đ (giá nhập ${Math.round(c).toLocaleString('vi-VN')}đ + ${mk}%)`);
    }
    let dup = null;
    if (g.ref) dup = db.prepare("SELECT code FROM purchases WHERE deleted=0 AND ref_no=? AND IFNULL(supplier,'')=?").get(g.ref, g.supplier || '');
    else dup = db.prepare("SELECT code FROM purchases WHERE deleted=0 AND IFNULL(ref_no,'')='' AND date=? AND IFNULL(supplier,'')=? AND total=?").get(g.date, g.supplier || '', Math.round(g.total));
    g.dup = dup ? dup.code : null;
    g.bad = g.lines.some((l) => l.errs.length);
    for (const l of g.lines) {
      if (g.dup) l.skip = `Đã nhập (${g.dup}) – bỏ qua`;
      else if (g.dupDraft) l.skip = 'Đã có phiếu chờ xác nhận cùng số – bỏ qua';
      else if (g.bad && !l.errs.length) l.skip = 'Phiếu có dòng lỗi – bỏ cả phiếu';
    }
  }
  return { lines: out, groups: [...groups.values()] };
}

function checkStockout(rows) {
  const { avgCost } = require('./stock');
  const mats = materials();
  const stock = new Map(db.prepare('SELECT material_id, SUM(qty) q FROM stock_moves GROUP BY material_id').all().map((r) => [r.material_id, r.q]));
  const used = new Map();
  return rows.map((r) => {
    const errs = [], warns = [];
    const date = dateOf(r.date); if (!date) errs.push('Ngày xuất trống/sai'); else if (date > today()) errs.push('Ngày xuất sau hôm nay');
    const name = text(r.name); let mat = null;
    if (!name) errs.push('Thiếu tên hàng');
    else { const f = findMat(mats, name); if (!f) errs.push('Không có hàng này trong kho'); else { mat = f.m; if (f.fuzzy) warns.push(`Khớp gần đúng: "${f.m.name}"`); } }
    const qty = positive(r.qty); if (!qty) errs.push('Số lượng phải > 0');
    const rf = fold(r.reason); const reason = OUT_REASONS.find((x) => fold(x) === rf) || (rf ? OUT_REASONS.find((x) => fold(x).startsWith(rf.slice(0, 4))) : null);
    if (!reason) errs.push('Lý do trống – chọn trong danh sách');
    const note = 'Xuất kho: ' + (reason || '') + (text(r.note) ? ' · ' + text(r.note) : '');
    let skip = null, left = null;
    if (mat && qty && date && !errs.length) {
      const d = db.prepare("SELECT 1 FROM stock_moves WHERE material_id=? AND date=? AND kind='adjust' AND ABS(qty+?)<1e-9 AND note=?").get(mat.id, date, qty, note);
      if (d) skip = 'Đã nhập – bỏ qua';
      else {
        const before = (stock.get(mat.id) || 0) - (used.get(mat.id) || 0);
        used.set(mat.id, (used.get(mat.id) || 0) + qty);
        left = Math.round((before - qty) * 100) / 100;
        if (left < 0) warns.push(`Kho chỉ còn ${Math.round(before * 100) / 100} → âm sau khi xuất`);
        if (mat.kind === 'service' && reason === 'Dùng cho dịch vụ') warns.push('Nếu đã ghi công thức trong hóa đơn thì app đã tự trừ – xuất thêm sẽ trừ 2 lần');
      }
    }
    return { row: r.row, errs, warns, skip, date, name, mat, qty, reason, note, left, unit_cost: mat ? avgCost(mat.id) : 0 };
  });
}

function checkPayroll(rows, month) {
  const P = require('./payroll');
  if (!isMonth(month)) throw bad('Chọn tháng');
  if (db.prepare('SELECT 1 FROM payroll_locks WHERE month=?').get(month)) throw bad(`Tháng ${month} đã chốt lương. Mở chốt ở trang Bảng lương trước khi nhập.`);
  const staff = P.payroll(month).rows;
  const users = db.prepare('SELECT id, full_name FROM users WHERE active=1').all();
  const seen = new Set();
  return rows.map((r) => {
    const errs = [], warns = [];
    const name = text(r.name);
    const u = staff.find((s) => fold(s.name) === fold(name)) || users.find((s) => fold(s.full_name) === fold(name));
    if (!u) errs.push('Không có nhân viên tên này');
    const uid = u ? (u.user_id || u.id) : null;
    if (uid && seen.has(uid)) errs.push('Trùng tên ở dòng khác'); if (uid) seen.add(uid);
    const days = num(r.days); if (days != null && !(days >= 0 && days <= 31)) errs.push('Ngày công 0–31');
    let kpi = num(r.kpi); if (kpi != null) { if (!(kpi >= 0 && kpi <= 100)) errs.push('KPI 0–100'); else kpi = kpi > 1 ? kpi / 100 : kpi; }
    const errors = num(r.errors); if (errors != null && !(errors >= 0)) errs.push('Số lỗi sai');
    const m = {}; for (const k of ['advance', 'plus', 'minus']) { m[k] = moneyOrZero(r[k]); if (Number.isNaN(m[k])) errs.push('Số tiền sai ở cột ' + TYPES.payroll.cols.find((c) => c[0] === k)[1]); }
    return { row: r.row, errs, warns, name, user_id: uid, days: days == null || Number.isNaN(days) ? null : days, kpi_pct: kpi == null || Number.isNaN(kpi) ? null : kpi,
      errors: Math.round(errors || 0), ...m, note: text(r.note) };
  });
}

// ---------- ③④ Kiểm tra / Nhập (cùng 1 hàm: Kiểm tra chạy thử rồi hoàn tác) ----------
const DRY = Symbol('dry');
async function run(type, buffer, user, { apply = false, month } = {}) {
  if (!allowed(type, user)) throw bad('Bạn không có quyền nhập mẫu này');
  const { rows, sheet } = await readRows(buffer, type);
  if (!rows.length) throw bad('File chưa có dòng dữ liệu nào (dòng 2 trở xuống)');
  if (type === 'payroll' && month) {
    const m = String(sheet).match(/(\d{4}-\d{2})/);
    if (m && m[1] !== month) throw bad(`File là mẫu tháng ${m[1]}, bạn đang chọn tháng ${month}`);
  }
  let result;
  try {
    db.transaction(() => {
      if (type === 'purchase') result = applyPurchase(rows, user);
      else if (type === 'stockout') result = applyStockout(rows, user);
      else result = applyPayroll(rows, month, user);
      if (!apply) throw DRY;
    })();
  } catch (e) { if (e !== DRY) throw e; }
  const list = result.rows;
  const summary = { total: list.length, ok: list.filter((r) => !r.errs.length && !r.skip).length, error: list.filter((r) => r.errs.length).length,
    skip: list.filter((r) => !r.errs.length && r.skip).length, ...result.summary };
  if (apply) audit(user.id, 'import_template', type, null, { month: month || null, ...summary });
  return { type, title: TYPES[type].title, applied: apply, summary, rows: list.map((r) => ({ row: r.row, text: r.text, after: r.after || null, errs: r.errs, warns: r.warns, skip: r.skip || null })) };
}

function applyPurchase(rows, user) {
  const P = require('./purchase');
  const { lines, groups } = checkPurchase(rows);
  let made = 0, newItems = 0, total = 0, owe = 0;
  for (const g of groups) {
    if (g.dup || g.bad || g.dupDraft) continue;
    const r = P.create({ date: g.date, supplier: g.supplier, ref_no: g.ref, note: 'Nhập theo mẫu Excel' + (g.lines.map((l) => l.note).filter(Boolean).length ? ' · ' + g.lines.map((l) => l.note).filter(Boolean).join('; ') : ''),
      paid: g.paid, due_date: g.due, hold: g.hold, pay_method: (g.lines.find((l) => l.paid) || g.lines[0]).method,
      lines: g.lines.map((l) => ({ material_id: l.mat ? l.mat.id : null, new: l.mat ? null : { name: l.name, kind: l.kind, unit: l.unit }, qty: l.qty, price: l.price, discount: l.disc, sell_price: l.sell })) }, user);
    if (r.draft) { made++; g.lines.forEach((l) => { l.after = '→ chờ xác nhận (chưa cộng kho)'; }); continue; }
    made++; newItems += r.created; total += r.total; owe += r.owe;
    g.lines.forEach((l, i) => { l.after = i === 0 ? `→ ${r.code}${r.owe ? ` · nợ NCC ${r.owe.toLocaleString('vi-VN')}${r.due_date ? ', hẹn trả ' + r.due_date.split('-').reverse().join('/') : ''}` : ''}` : `→ ${r.code}`; });
  }
  for (const l of lines) l.text = `${l.date ? l.date.split('-').reverse().join('/') : '?'} · ${l.supplier || 'NCC?'}${l.ref ? ' #' + l.ref : ''} · ${l.name || '?'} × ${l.qty || '?'} · ${(l.price - l.disc).toLocaleString('vi-VN')}`;
  return { rows: lines, summary: { purchases: made, new_items: newItems, amount: Math.round(total), owe: Math.round(owe) } };
}

function applyStockout(rows, user) {
  const list = checkStockout(rows);
  const ins = db.prepare("INSERT INTO stock_moves(material_id,date,kind,qty,unit_cost,note,created_by) VALUES (?,?,'adjust',?,?,?,?)");
  let n = 0, cost = 0;
  for (const l of list) {
    l.text = `${l.date ? l.date.split('-').reverse().join('/') : '?'} · ${l.mat ? l.mat.name : l.name || '?'} × ${l.qty || '?'} · ${l.reason || '?'}`;
    if (l.errs.length || l.skip) continue;
    ins.run(l.mat.id, l.date, -l.qty, l.unit_cost, l.note, user.id);
    n++; cost += l.qty * l.unit_cost;
    l.after = `còn ${l.left}`;
  }
  return { rows: list, summary: { moves: n, cost: Math.round(cost) } };
}

function applyPayroll(rows, month, user) {
  const P = require('./payroll');
  const list = checkPayroll(rows, month);
  const up = db.prepare(`INSERT INTO payroll_inputs(month,user_id,days,kpi_pct,errors,advance,plus,minus,note) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(month,user_id) DO UPDATE SET days=excluded.days,kpi_pct=excluded.kpi_pct,errors=excluded.errors,advance=excluded.advance,plus=excluded.plus,minus=excluded.minus,note=excluded.note`);
  for (const l of list) {
    l.text = `${l.name || '?'} · công ${l.days ?? 'theo chấm công'}${l.advance ? ' · ứng ' + l.advance.toLocaleString('vi-VN') : ''}${l.plus ? ' · +' + l.plus.toLocaleString('vi-VN') : ''}${l.minus ? ' · −' + l.minus.toLocaleString('vi-VN') : ''}`;
    if (l.errs.length) continue;
    up.run(month, l.user_id, l.days, l.kpi_pct, l.errors, l.advance, l.plus, l.minus, l.note || null);
  }
  // Lương app tự tính lại sau khi nhập số gốc
  const after = P.compute(month).rows;
  let net = 0;
  for (const l of list) {
    const a = l.user_id && after.find((x) => x.user_id === l.user_id);
    if (a && !l.errs.length) { l.after = `thực nhận ${a.net.toLocaleString('vi-VN')}`; net += a.net; }
  }
  if (list.some((l) => !l.errs.length)) audit(user.id, 'payroll_inputs', 'payroll', null, { month, via: 'mẫu Excel' });
  return { rows: list, summary: { month, net } };
}

function mount(app, { MGR, upload }) {
  app.get('/api/xltpl/:type', MGR, async (req, res) => {
    const type = req.params.type;
    if (!allowed(type, req.user)) throw bad('Bạn không có quyền với mẫu này');
    const month = isMonth(req.query.month) ? req.query.month : today().slice(0, 7);
    const buf = await template(type, { month });
    const fname = `Mau-${TYPES[type].sheet.replace(/\s+/g, '-')}${type === 'payroll' ? '-' + month : ''}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.end(Buffer.from(buf));
  });
  app.post('/api/xltpl/:type', MGR, upload.single('file'), async (req, res) => {
    if (!req.file) throw bad('Chưa chọn file Excel');
    res.json(await run(req.params.type, req.file.buffer, req.user, { apply: req.body.dry_run === '0', month: req.body.month }));
  });
}

module.exports = { mount, template, run, TYPES };
