'use strict';
// Khách nghi trùng (Vinh 17/12): sổ ghi sai chính tả 1–2 chữ ("Quân lợn" / "Quâm lợn") → app tạo khách mới.
// App KHÔNG tự gộp (dễ gộp nhầm 2 người thật) mà liệt kê cặp nghi trùng để Lãnh đạo bấm Gộp / Khác người.
// Gộp xong: tên sai được nhớ làm "tên gọi khác" (customer_refs source='ALIAS') → lần đồng bộ sau tự nhận về khách đúng.
const { db, audit } = require('./db');
const BM = require('./bookmoney');

db.exec(`CREATE TABLE IF NOT EXISTS customer_notdup (a INTEGER NOT NULL, b INTEGER NOT NULL, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), PRIMARY KEY (a, b))`);

const LEAD = new Set(['a', 'anh', 'e', 'em', 'c', 'chi', 'ch', 'b', 'be', 'ban', 'chu', 'co', 'ong', 'ba', 'kh', 'khach']);
const MALE = new Set(['a', 'anh', 'chu', 'ong', 'cau']), FEMALE = new Set(['c', 'chi', 'ch', 'co', 'ba']);
// Khóa tên: bỏ dấu, hoa/thường, ngoặc, số, danh xưng đầu
function aliasKey(name) {
  const w = BM.fold(String(BM.cleanName(name) || name || '')).replace(/\(.*?\)/g, ' ').replace(/[^a-z ]+/g, ' ').split(/\s+/).filter(Boolean);
  while (w.length > 1 && LEAD.has(w[0])) w.shift();
  return w.join(' ');
}
const sexOf = (name) => { const w = BM.fold(String(name || '')).split(/[^a-z]+/).filter(Boolean)[0] || ''; return MALE.has(w) ? 'm' : FEMALE.has(w) ? 'f' : null; };

function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

function suspects(limit = 200) {
  const cs = db.prepare(`SELECT c.id, c.code, c.name, c.phone, c.created_at,
      (SELECT COUNT(*) FROM visits v WHERE v.customer_id=c.id AND v.status='done') visits,
      (SELECT MAX(date) FROM visits v WHERE v.customer_id=c.id AND v.status='done') last_visit
    FROM customers c WHERE c.deleted=0`).all().map((c) => ({ ...c, key: aliasKey(c.name), sex: sexOf(c.name) })).filter((c) => c.key.length >= 3);
  const notdup = new Set(db.prepare('SELECT a, b FROM customer_notdup').all().map((r) => r.a + '-' + r.b));
  const out = [];
  for (let i = 0; i < cs.length; i++) {
    for (let j = i + 1; j < cs.length; j++) {
      const x = cs[i], y = cs[j];
      if (x.phone && y.phone && x.phone !== y.phone) continue;
      if (x.sex && y.sex && x.sex !== y.sex) continue;
      const [a, b] = x.id < y.id ? [x, y] : [y, x];
      if (notdup.has(a.id + '-' + b.id)) continue;
      const kx = x.key, ky = y.key;
      // Tên 1 chữ ngắn ("Lan"/"Lam") dễ là 2 người → chỉ xét khi trùng hẳn
      const short = Math.min(kx.length, ky.length);
      // Sổ ghi thêm chữ sau tên ("A Quân lợn +tt", "a quân lợn ca bill lần trc") → tên ngắn là phần đầu tên dài
      const [ks, kl] = kx.length <= ky.length ? [kx, ky] : [ky, kx];
      if (kx !== ky && ks.includes(' ') && ks.length >= 6 && kl.startsWith(ks + ' ')) {
        out.push({ a, b, why: 'Tên này là phần đầu tên kia (sổ ghi thêm chữ)' });
        if (out.length >= limit) return out;
        continue;
      }
      const max = kx === ky ? 0 : short >= 8 ? 2 : short >= 5 && kx.includes(' ') ? 1 : -1;
      if (max < 0) continue;
      const d = kx === ky ? 0 : lev(kx, ky, max);
      if (d > max) continue;
      out.push({ a, b, why: d === 0 ? 'Cùng tên (khác cách viết hoa / danh xưng)' : `Tên khác ${d} chữ cái` });
      if (out.length >= limit) return out;
    }
  }
  // Cặp có lượt làm gần đây lên trước
  return out.sort((p, q) => String(q.a.last_visit || q.b.last_visit || '').localeCompare(String(p.a.last_visit || p.b.last_visit || '')));
}

function merge(fromId, toId, user) {
  const f = db.prepare('SELECT * FROM customers WHERE id=? AND deleted=0').get(fromId);
  const t = db.prepare('SELECT * FROM customers WHERE id=? AND deleted=0').get(toId);
  if (!f || !t || fromId === toId) { const e = new Error('Không tìm thấy 2 hồ sơ khách để gộp'); e.status = 400; throw e; }
  if (f.phone && t.phone && f.phone !== t.phone) { const e = new Error('2 khách khác SĐT – không gộp được'); e.status = 400; throw e; }
  const ok = require('./importer').mergeCustomer(fromId, toId);
  if (!ok) { const e = new Error('Không gộp được'); e.status = 400; throw e; }
  db.transaction(() => {
    // Tên đã viết sai → nhớ làm tên gọi khác của khách giữ lại; các tên gọi khác của hồ sơ cũ cũng chuyển theo
    db.prepare('UPDATE OR IGNORE customer_refs SET customer_id=? WHERE customer_id=?').run(toId, fromId);
    const k = aliasKey(f.name);
    if (k && k !== aliasKey(t.name)) db.prepare("INSERT OR REPLACE INTO customer_refs(source,code,customer_id) VALUES ('ALIAS',?,?)").run(k, toId);
    audit(user.id, 'merge_customer_manual', 'customer', toId, { from: f.code, from_name: f.name, to: t.code, to_name: t.name });
  })();
  return { ok: true, kept: { id: t.id, code: t.code, name: t.name } };
}

function notDup(a, b, user) {
  const [x, y] = a < b ? [a, b] : [b, a];
  db.prepare('INSERT OR IGNORE INTO customer_notdup(a,b,created_by) VALUES (?,?,?)').run(x, y, user.id);
  return { ok: true };
}

// Đồng bộ sổ: tên đã từng gộp → trả về khách đúng
function byAlias(name) {
  const k = aliasKey(name);
  if (!k) return null;
  const r = db.prepare("SELECT r.customer_id id FROM customer_refs r JOIN customers c ON c.id=r.customer_id AND c.deleted=0 WHERE r.source='ALIAS' AND r.code=?").get(k);
  return r ? r.id : null;
}

module.exports = { suspects, merge, notDup, byAlias, aliasKey, lev };
