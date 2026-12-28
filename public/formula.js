// Đọc công thức pha màu thợ gõ (vd "9nb 35ml 7glca 25ml oxi 20") → danh sách hóa chất + lượng để tính giá cốt.
// Dùng chung cho trình duyệt (window.parseFormula) và máy chủ/test (require).
(function (root) {
  'use strict';
  const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
  const squash = (s) => fold(s).replace(/[^a-z0-9.]/g, '');
  const OXI = /\b(oxi|oxy|oxit|oxidant|developer|activator|tro nhuom)\b/;
  const PCT_TO_VOL = { 1.5: 5, 3: 10, 6: 20, 9: 30, 12: 40 };
  const volOf = (n, unit) => (unit === '%' ? PCT_TO_VOL[n] || null : [5, 10, 20, 30, 40].includes(n) ? n : PCT_TO_VOL[n] || null);

  // materials: [{id, name, size, size_unit, formula_keys, formula_default, active, kind}]
  // opts.date (YYYY-MM-DD): ngày làm. Tuýp Conscious theo số màu chỉ được chọn khi kho đã có hàng (first_in) trước/đúng ngày đó.
  function parseFormula(text, materials, opts) {
    const f = fold(text).replace(/[’'′]/g, "'");
    let f2 = f.replace(/(\d),(\d)/g, '$1.$2').replace(/\b(?:oxic|ooiv?|oxiv|oxy?c)\s*(?=\d)/g, 'oxi ').replace(/(\d)\s*(ml|g|gr)(?=\d)/g, '$1$2 ');
    const mats = (materials || []).filter((m) => m.kind !== 'retail' && m.active !== 0);
    const keyed = [];
    for (const m of mats) for (const k of String(m.formula_keys || '').split(',')) { const s = squash(k); if (s.length >= 2) keyed.push({ k: s, m }); }
    // Mã hàng kho (VT0123) cũng đọc được: trang Ghi công thức chọn tuýp chưa có mã viết tắt thì chèn mã hàng
    for (const m of mats) { const s = squash(m.code); if (s.length >= 4) keyed.push({ k: s, m }); }
    keyed.sort((a, b) => b.k.length - a.k.length);
    // Vinh 28/12: tuýp có số màu ngay trong tên (vd "Thuốc nhuộm tóc Conscious 8NB – 80gr") → thợ ghi "8nb", "ta", "10p" là trừ đúng tuýp đó
    // (ưu tiên hơn Ordeve mặc định). Mã ngắn nên chỉ khớp NGUYÊN TỪ, không khớp chữ nằm trong chữ khác.
    const shade = new Map();
    const onDate = opts && opts.date;
    // Vinh 28/12: 10P, 5NB mới nhập 25/12 mà công thức 30/11, 23/12 đã ghi "10p", "5nb" → lúc đó là hãng khác, không trừ Conscious
    for (const m of mats) { const x = fold(m.name).match(/\bconscious\s+(\d{0,2}[a-z]{1,3})\b/); if (!x || shade.has(x[1])) continue; if (onDate && !(m.first_in && m.first_in <= onDate)) continue; shade.set(x[1], m); }
    // Vinh 28/12: thợ hay gõ số màu (có dấu chấm) DÍNH LIỀN lượng: "6.4640ml" = 6.46 + 40ml. Số màu chỉ có 1–2 chữ số sau dấu chấm,
    // nên phần thập phân ≥3 chữ số là bị dính. Tách thử: lượng 1–200, không bắt đầu bằng 0. Còn nhiều cách đọc thì ưu tiên cách
    // có số màu khớp kho; vẫn nhiều cách → KHÔNG đoán (không trừ kho), báo để người ghi sửa lại.
    const glued = [], ambiguous = [];
    const hasKey = (code) => keyed.some((x) => x.k === code || (x.k.endsWith(code) && !/[\d.]/.test(x.k.slice(-code.length - 1, -code.length))));
    f2 = f2.replace(/(^|[^\d.])(\d{1,2})\.(\d{3,5})\s*(ml|gr|gam|g)?(?![\d.]|[a-z])/g, (all, pre, a, d, unit) => {
      const opts = [];
      for (const k of [1, 2]) {
        const amtS = d.slice(k);
        if (!amtS || amtS[0] === '0' || Number(amtS) > 200) continue;
        opts.push({ code: a + '.' + d.slice(0, k), amt: Number(amtS) });
      }
      const raw = a + '.' + d + (unit || '');
      const inKho = opts.filter((o) => hasKey(o.code));
      const pick = opts.length === 1 ? opts[0] : inKho.length === 1 ? inKho[0] : null;
      if (!pick) { if (opts.length) ambiguous.push({ raw, options: opts }); return pre + ' '; }
      glued.push({ raw, code: pick.code, amt: pick.amt });
      return `${pre}${pick.code} ${pick.amt}${unit || 'ml'} `;
    });
    const def = mats.find((m) => m.formula_default);
    const oxiMat = (vol) => mats.find((m) => { const x = fold(m.name).match(/(\d+)\s*vol/); return x && Number(x[1]) === vol && /activator|oxi|oxy|tro nhuom|developer/.test(fold(m.name)); });
    const ratioM = f.replace(/(\d),(\d)/g, '$1.$2').match(/\b1\s*[:/]\s*(\d+(?:\.\d+)?)/);
    const ratio = ratioM ? Number(ratioM[1].replace(',', '.')) : 1;

    // Vinh 23/12: công thức nhiều màu bị sót → đọc theo từng đoạn (tách bởi + , ; xuống dòng, "chấm chân:", "thân ngọn:"),
    // tự nhận chiều "màu rồi lượng" (9nb 30ml) hay "lượng rồi màu" (40ml 5.15), bỏ chữ thừa (chấm chân, thêm, màu…),
    // oxi không ghi lượng = tổng màu TRƯỚC nó trong cùng bước × tỷ lệ, sửa lỗi gõ (colbalt, oxic20, oõi10).
    const colors = [], oxis = [], unknown = [], unknownKeys = [];
    const AMT = /(\d+(?:\.\d+)?)\s*(ml|gr|gam|g)(?![a-z])/g;
    const OXM = /\b(?:oxi|oxy|oxit|oxidant|developer|activator)\s*(\d+(?:\.\d+)?)\s*(%|vol)?/g;
    const NOISE = new Set(['cham', 'chan', 'than', 'ngon', 'toan', 'bo', 'them', 'mau', 'con', 'lai', 'vao', 'de', 'xong', 'phan', 'toning', 'lan', 'la', 'va', 'sau', 'do', 'roi', 'r',
      'tren', 'duoi', 'nua', 'ha', 'moi', 'nhuom', 'tay', 'buoc', 'lop', 'mom', 'cach', 'tu', 'nhien', 'sang', 'nang', 'ra', 'ban', 'goi', 'pha', 'voi', 'cung', 'luc', 'dau', 'p1', 'p2', 'p3', 'ket', 'thuc']);
    const clean = (t) => t.replace(/[.:'"’]+$/g, ' ').split(/\s+/).filter((w) => w && !NOISE.has(w.replace(/[.:]$/, '')) && !/^\d+('|cm|phut)$/.test(w) && !/^[-–.]+$/.test(w) && !/^lv\d*$/.test(w)).map((w) => w.replace(/[.:]$/, ''));
    let pending = 0, pendingRatio = ratio, anyOxi = false;
    const lineRatio = (ln) => { const r = ln.match(/\b1\s*[:/]\s*(\d+(?:\.\d+)?)/); return r ? Number(r[1]) : ratio; };
    for (const ln of f2.split(/\n|\|/)) {
      const lr = lineRatio(ln);
      for (const seg of ln.split(/[+;,(]|(?<!\d)\s*:|\.\s/)) {
        const ams = [...seg.matchAll(AMT)];
        const ox = [...seg.matchAll(OXM)].filter((o) => !/^\s*\d+(?:\.\d+)?\s*(ml|gr|gam|g)(?![a-z])/.test(seg.slice(o.index + o[0].length)));
        const events = [...ams.map((m) => ({ k: 'a', m, at: m.index })), ...ox.map((m) => ({ k: 'o', m, at: m.index }))].sort((a, b) => a.at - b.at);
        if (!events.length) continue;
        const after = ams.length && !clean(seg.slice(0, ams[0].index)).length;
        ams.forEach((m, n) => {
          const amt = Number(m[1]);
          const lab = after ? clean(seg.slice(m.index + m[0].length, n + 1 < ams.length ? ams[n + 1].index : seg.length)) : clean(seg.slice(n ? ams[n - 1].index + ams[n - 1][0].length : 0, m.index));
          let words = after ? lab.slice(0, 2) : lab.slice(-2);
          if (after && words.length > 1 && /^(oxi|oxy|oxit)/.test(words[1])) words = words.slice(0, 1);
          m.label = words.join(' ');
          m.amt = amt;
        });
        for (const e of events) {
          if (e.k === 'a') {
            const { label, amt } = e.m;
            if (!label || !(amt > 0)) continue;
            if (OXI.test(label)) { const v = label.match(/(\d+(?:\.\d+)?)\s*(%|vol)?/); oxis.push({ vol: v ? volOf(Number(v[1]), v[2]) : null, amt, label }); pending = 0; anyOxi = true; continue; }
            colors.push({ label, amt }); pending += amt; pendingRatio = lr;
          } else if (pending > 0) {
            oxis.push({ vol: volOf(Number(e.m[1]), e.m[2]), amt: Math.round(pending * lr * 10) / 10, label: e.m[0].trim(), guessed: true, ratio: lr });
            pending = 0; anyOxi = true;
          }
        }
      }
    }
    void pendingRatio; void anyOxi;
    // Gõ sai nhẹ (colbalt ↔ cobalt, graypearl ↔ graypear): so gần đúng với mã đã khai
    const lev = (a, b) => { const d = Array.from({ length: a.length + 1 }, (_, i) => [i]); for (let j = 1; j <= b.length; j++) d[0][j] = j;
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[a.length][b.length]; };
    const fuzzy = (s) => { const L = s.replace(/[^a-z]/g, ''); if (L.length < 4) return null; let best = null;
      for (const x of keyed) { const k = x.k.replace(/[^a-z]/g, ''); if (k.length < 5 || k !== x.k.replace(/[\d.]/g, '')) continue; const tol = k.length >= 8 ? 2 : 1;
        for (let w = k.length - 1; w <= k.length + 1; w++) for (let i = 0; i + w <= L.length; i++) { const dd = lev(L.slice(i, i + w), k); if (dd <= tol && (!best || dd < best.d)) best = { d: dd, x }; } }
      return best && best.x; };
    const lines = [], warn = [];
    const add = (mat, amt, label, guessed) => {
      if (!mat.size) { const w = `${mat.name}: chưa khai dung tích 1 tuýp/chai (vào Kho › Sửa để điền)`; if (!warn.includes(w)) warn.push(w); return; }
      const ex = lines.find((l) => l.material_id === mat.id);
      if (ex) { ex.amt = Math.round((ex.amt + amt) * 10) / 10; ex.labels.push(label); } else lines.push({ material_id: mat.id, name: mat.name, amt, unit: mat.size_unit, labels: [label], guessed: !!guessed });
    };
    for (const c of colors) {
      const s = squash(c.label);
      const sh = c.label.split(/\s+/).map(squash).map((w) => shade.get(w)).find(Boolean);
      const hit = keyed.find((x) => s.includes(x.k)) || (sh && { m: sh }) || fuzzy(s);
      const mat = hit ? hit.m : /[a-z]/.test(s) && /\d/.test(s) ? def : null;
      if (mat) add(mat, c.amt, c.label, !hit); else { unknown.push(c.label + ' ' + c.amt + 'ml'); unknownKeys.push({ label: c.label, amt: c.amt }); }
    }
    for (const o of oxis) {
      const mat = o.vol ? oxiMat(o.vol) : null;
      if (mat) add(mat, o.amt, o.label + (o.guessed ? ` (= lượng màu × ${o.ratio || ratio})` : ''), o.guessed); else { unknown.push(o.label + (o.vol ? ` (chưa có oxi ${o.vol}vol trong kho)` : '')); unknownKeys.push({ label: o.label, amt: o.amt, oxi: o.vol || true }); }
    }
    // Số màu dính lượng đã tách → đánh dấu "đoán" để người xem kiểm lại
    for (const g of glued) for (const l of lines) if (l.labels.some((x) => squash(x) === squash(g.code))) l.guessed = true;
    for (const a of ambiguous) {
      const msg = `${a.raw} (đọc là ${a.options.map((o) => `${o.code} ${o.amt}ml`).join(' hay ')}? ghi cách ra)`;
      unknown.push(msg); unknownKeys.push({ label: a.raw, amt: 0, ambiguous: a.options });
    }
    return { lines, unknown, unknownKeys, warn, ratio, glued, ambiguous };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { parseFormula, fold };
  else root.parseFormula = parseFormula;
})(typeof window !== 'undefined' ? window : globalThis);
