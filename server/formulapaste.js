'use strict';
// Dán công thức thợ ghi (nhóm chat / sổ tay) → tách theo ngày + khách → gắn vào đúng hồ sơ khách + hóa đơn hóa chất ngày đó.
// Vinh 23/12/2026: "cập nhật vào đúng khách hàng mà các bạn ấy đã ghi và cập nhật công thức để vào bảng tính giá cốt".
// Lưu xong: visits.formula → app tự trừ kho + tính giá cốt (stock.syncFormulaUse); customers.formula = công thức gần nhất.
const { db, audit } = require('./db');
const L = require('./logic');
const { bad, int, str, today, isDate } = L;

const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
const HAS_AMT = /\d\s*(ml|g|gr)\b|\boxi|\boxy/i;
const DATE_RE = /^(\d{1,2})\s*[/.-]\s*(\d{1,2})(?:\s*[/.-]\s*(\d{2,4}))?(?!\d)\s*[-:,.]?\s*(.*)$/;
const PERSON_RE = /^(c|ch[iị]|a|anh|em|e|ch[aá]u|b[eé]|c[oô]|ch[uú])[\s.]+\S/i;
const PREFIX_RE = /^(c|chi|a|anh|em|e|chau|be|co|chu|ban)\.?\s+/;
const REL_RE = /\s+\(?\b(me|bo|vo|chong|con|em gai|e gai|em trai|e trai|chi gai|anh trai|ban|chau)\b.*$/;
const PHONE_RE = /(0\d{9})(?!\d)|(?<!\d)(\d{4})(?!\d)/;

function toDate(d, m, y) {
  d = Number(d); m = Number(m);
  if (m > 12 && d <= 12) [d, m] = [m, d]; // "12/13" = 13/12 (Vinh 23/12)
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const t = today();
  let year = y ? (String(y).length === 2 ? 2000 + Number(y) : Number(y)) : Number(t.slice(0, 4));
  let s = `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (!y && s > t) { year -= 1; s = `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
  return isDate(s) ? s : null;
}

// Tách đoạn dán → [{date, raw_date, header, name, phone, hint, hair_before, wish, formula, result}]
function parse(textIn) {
  const lines = String(textIn || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l && !/^\*+$/.test(l));
  const out = [];
  let date = null, rawDate = '', cur = null, waitName = false;
  const start = (header) => {
    let h = header.trim(), body = '';
    const colon = h.indexOf(':');
    if (colon > 0 && colon < 25 && HAS_AMT.test(h.slice(colon))) { body = h.slice(colon + 1).trim(); h = h.slice(0, colon).trim(); }
    cur = { date, raw_date: rawDate, header: h, body: [] };
    if (body) cur.body.push(body);
    out.push(cur);
  };
  for (const line of lines) {
    const dm = line.match(DATE_RE);
    if (dm && !HAS_AMT.test(line.slice(0, dm[0].length - dm[4].length))) {
      date = toDate(dm[1], dm[2], dm[3]); rawDate = dm[0].slice(0, dm[0].length - dm[4].length).trim();
      if (dm[4]) { start(dm[4]); waitName = false; } else { waitName = true; cur = null; }
      continue;
    }
    if (waitName || !cur) { start(line); waitName = false; continue; }
    if (PERSON_RE.test(line) && !HAS_AMT.test(line) && cur.body.length && !/^(c[hâ]n|ch[aâ]m)\b/i.test(fold(line))) { start(line); continue; }
    cur.body.push(line);
  }
  return out.map((e) => {
    let h = e.header, hint = [];
    const par = h.match(/\(([^)]*)\)/); if (par) { hint.push(par[1].trim()); h = h.replace(par[0], ' '); }
    const ph = h.match(/0\d{9}/); const phone = ph ? ph[0] : null; if (ph) h = h.replace(ph[0], ' ');
    const tail4 = !phone && h.match(/(?<!\d)(\d{4})(?!\d)/); if (tail4) h = h.replace(tail4[0], ' ');
    // mô tả tóc lẫn trong dòng tên: "khoa điền tóc tẩy lv 8", "C Thanh tráng màu"
    const desc = h.match(/\s(t[oó]c|tr[aá]ng|ch[aâ]n|th[aâ]n|glossing|nhu[oộ]m|t[aẩ]y)\b.*$/i);
    const body = [...e.body];
    if (desc) h = h.slice(0, desc.index);
    const r = { date: e.date, raw_date: e.raw_date, header: e.header, name: h.replace(/\s+/g, ' ').trim(), phone, phone_tail: tail4 ? tail4[1] : null, hint: hint.join(', '),
      hair_before: [], wish: [], formula: [], result: [] };
    if (desc) { const d = desc[0].trim(); (/^(toc|chan|than)/.test(fold(d)) ? r.hair_before : r.wish).push(d); }
    let seenFormula = false;
    for (const raw of body) {
      const l = raw.replace(/^[-–•]\s*/, '');
      const f = fold(l);
      let m;
      if ((m = l.match(/^(kqua|kqa|kq|k[eế]t qu[aả])\s*[:.]?\s*/i))) { r.result.push(l.slice(m[0].length)); continue; }
      if (/^\*/.test(l) || /^luu y\b/.test(f)) { r.result.push(l.replace(/^\*+\s*/, '')); continue; }
      if ((m = l.match(/^(kh\s+)?(mm|mong mu[oố]n)\s*[:.]?\s*/i))) {
        const rest = l.slice(m[0].length);
        const c = rest.indexOf(':');
        if (HAS_AMT.test(rest) && c > 0) { r.wish.push(rest.slice(0, c).trim()); r.formula.push(rest.slice(c + 1).trim()); seenFormula = true; }
        else r.wish.push(rest);
        continue;
      }
      if (!seenFormula && !HAS_AMT.test(l) && (/^(toc|chan|than|da uon|da ep|da nhuom)/.test(f) || /\blv\s*\d/.test(f))) { r.hair_before.push(l); continue; }
      if (HAS_AMT.test(l)) seenFormula = true;
      r.formula.push(l);
    }
    for (const k of ['hair_before', 'wish', 'formula', 'result']) r[k] = r[k].join('\n').trim();
    return r;
  });
}

const nameKey = (n) => fold(n).replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim().replace(PREFIX_RE, '').replace(REL_RE, '').trim();
function visitsOn(cid, date) {
  return db.prepare(`SELECT v.id, v.code, v.date, v.formula, u.full_name staff,
      (SELECT GROUP_CONCAT(i.name, ', ') FROM visit_items i WHERE i.visit_id=v.id) items,
      EXISTS (SELECT 1 FROM visit_items i WHERE i.visit_id=v.id AND i.grp='Hóa chất') chem
    FROM visits v LEFT JOIN users u ON u.id=v.main_staff_id WHERE v.customer_id=? AND v.date=? AND v.status='done' ORDER BY chem DESC, v.total DESC`).all(cid, date);
}
// Gợi ý khách: SĐT → đúng người; không có thì theo tên, ưu tiên người có hóa đơn HÓA CHẤT đúng ngày đó
function candidates(e) {
  const custs = db.prepare('SELECT id, code, name, phone FROM customers WHERE deleted=0').all();
  let list = [];
  if (e.phone) list = custs.filter((c) => c.phone === e.phone);
  if (!list.length) {
    const key = nameKey(e.name);
    const toks = key.split(' ').filter(Boolean);
    if (toks.length) {
      const nm = (c) => ' ' + fold(c.name).replace(/[.,()]/g, ' ').replace(/\s+/g, ' ') + ' ';
      list = custs.filter((c) => nm(c).includes(' ' + key + ' ') || (toks[0].length >= 2 && nm(c).includes(' ' + toks[0] + ' ')));
      if (e.phone_tail) { const t = list.filter((c) => String(c.phone || '').endsWith(e.phone_tail)); if (t.length) list = t; }
    }
  }
  const key = nameKey(e.name);
  const scored = list.map((c) => {
    const vs = e.date ? visitsOn(c.id, e.date) : [];
    const score = (e.phone && c.phone === e.phone ? 100 : 0) + (vs.some((v) => v.chem) ? 50 : vs.length ? 20 : 0) + (fold(c.name).includes(key) ? 10 : 0)
      + (e.hint && fold(c.name).includes(fold(e.hint).split(' ')[0]) ? 5 : 0);
    return { id: c.id, code: c.code, name: c.name, phone: c.phone, score, visits: vs };
  }).sort((a, b) => b.score - a.score).slice(0, 8);
  const top = scored[0];
  const sure = top && (top.score >= 100 || (top.score >= 50 && !(scored[1] && scored[1].score >= 50)));
  return { list: scored, pick: sure ? top.id : null };
}

function preview(text) {
  const entries = parse(text);
  if (!entries.length) throw bad('Không tách được công thức nào. Mỗi lần ghi bắt đầu bằng ngày (vd 7/11) rồi tên khách.');
  return entries.map((e) => {
    const c = candidates(e);
    const p = c.list.find((x) => x.id === c.pick);
    const v = p && p.visits[0];
    return { ...e, candidates: c.list, customer_id: c.pick, visit_id: v ? v.id : null, visit_has_formula: !!(v && v.formula), issues: [
      !e.date ? `Ngày "${e.raw_date || '?'}" không đọc được` : null,
      !e.formula ? 'Không thấy lượng thuốc (ml/g)' : null,
      !c.pick ? (c.list.length ? 'Nhiều khách trùng tên – chọn đúng người' : 'Không tìm thấy khách – gõ tìm hoặc bỏ qua') : null,
      c.pick && !v ? 'Khách không có hóa đơn ngày này – chỉ lưu vào hồ sơ khách' : null,
    ].filter(Boolean) };
  });
}

function apply(entries, user) {
  if (!Array.isArray(entries) || !entries.length) throw bad('Chưa chọn công thức nào');
  const saved = [];
  db.transaction(() => {
    for (const [i, e] of entries.entries()) {
      const cid = int(e.customer_id); const date = isDate(e.date) ? e.date : null; const formula = str(e.formula);
      if (!cid || !date || !formula) throw bad(`Công thức ${i + 1}: thiếu khách, ngày hoặc công thức`);
      if (date > today()) throw bad(`Công thức ${i + 1}: ngày sau hôm nay`);
      const c = db.prepare('SELECT id, name, formula_at FROM customers WHERE id=? AND deleted=0').get(cid);
      if (!c) throw bad(`Công thức ${i + 1}: không tìm thấy khách`);
      let by = null, vcode = null;
      const vid = int(e.visit_id);
      if (vid) {
        const v = db.prepare("SELECT id, code, main_staff_id FROM visits WHERE id=? AND customer_id=? AND status='done'").get(vid, cid);
        if (!v) throw bad(`Công thức ${i + 1}: hóa đơn không thuộc khách này`);
        db.prepare(`UPDATE visits SET formula=?, result=COALESCE(NULLIF(?,''),result), hair_before=COALESCE(NULLIF(hair_before,''),?), wish=COALESCE(NULLIF(wish,''),?) WHERE id=?`)
          .run(formula, str(e.result) || '', str(e.hair_before), str(e.wish), v.id);
        by = v.main_staff_id; vcode = v.code;
      }
      if (!c.formula_at || c.formula_at <= date) db.prepare('UPDATE customers SET formula=?, formula_at=?, formula_by=COALESCE(?,formula_by) WHERE id=?').run(formula, date, by, cid);
      saved.push({ customer: c.name, date, visit: vcode });
    }
  })();
  let stock = 0;
  try { stock = require('./stock').syncFormulaUse(true); } catch (err) { console.error('syncFormulaUse', err.message); }
  audit(user.id, 'formula_paste', 'visits', null, { count: saved.length, saved });
  return { saved: saved.length, with_visit: saved.filter((s) => s.visit).length, cost_updated: stock, rows: saved };
}

function mount(app, { MGR }) {
  app.post('/api/formula-paste/preview', MGR, (req, res) => res.json(preview(req.body && req.body.text)));
  app.get('/api/formula-paste/visits', MGR, (req, res) => res.json(isDate(req.query.date) ? visitsOn(int(req.query.customer_id), req.query.date) : []));
  app.post('/api/formula-paste/apply', MGR, (req, res) => res.json(apply(req.body && req.body.entries, req.user)));
}
module.exports = { mount, parse, preview, apply, toDate };
