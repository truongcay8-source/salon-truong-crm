'use strict';
// Thẻ tri ân dùng chung cho nhiều hóa đơn đi cùng (Vinh 29/12, vd Long gà + bố: cắt 685k Trường, gội/rửa mặt/massage Thu, 190k Thoại, thẻ 1tr):
// thẻ chia theo tỷ lệ giá từng hóa đơn (trong hóa đơn báo cáo lại chia theo từng dòng) → mọi dòng cùng gánh 1 tỷ lệ,
// không dồn hết vào 1 thợ. Phần thẻ trừ không có hoa hồng (quy tắc 17/12), phần còn lại tính bình thường.
const { db, audit } = require('./db');
const L = require('./logic');
const D = require('./debts');

const bad = (m) => new D.HttpError(400, m);
const visitStmt = () => db.prepare(`SELECT v.*, c.name customer_name, u.full_name staff_name FROM visits v LEFT JOIN customers c ON c.id=v.customer_id
  LEFT JOIN users u ON u.id=v.main_staff_id WHERE v.id=? AND v.status='done'`);

// Chia số tiền theo tỷ lệ, làm tròn đồng, phần lẻ dồn cho số dư lớn nhất → tổng luôn đúng
function prorate(amount, weights) {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!(sum > 0) || !(amount > 0)) return weights.map(() => 0);
  const raw = weights.map((w) => (amount * w) / sum);
  const out = raw.map(Math.floor);
  let rest = amount - out.reduce((s, x) => s + x, 0);
  raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (rest > 0) { out[i]++; rest--; } });
  return out;
}

// Kế hoạch chia (chưa ghi): thẻ trừ bao nhiêu ở mỗi hóa đơn, còn lại bao nhiêu, từng dòng gánh bao nhiêu
function plan(cardId, visitIds) {
  const card = db.prepare('SELECT * FROM cards WHERE id=?').get(Number(cardId));
  if (!card || card.sale_type !== 'gift') throw bad('Chỉ chia được thẻ tri ân');
  const ids = [...new Set((visitIds || []).map(Number).filter(Boolean))];
  if (!ids.length) throw bad('Chọn ít nhất 1 hóa đơn');
  const vs = ids.map((id) => visitStmt().get(id));
  if (vs.some((v) => !v)) throw bad('Có hóa đơn không còn – tải lại trang');
  if (new Set(vs.map((v) => v.date)).size > 1) throw bad('Các hóa đơn phải cùng 1 ngày');
  for (const v of vs) {
    if (v.card_id && v.card_id !== card.id && v.card_paid > 0) throw bad(`Hóa đơn ${v.code} đã trừ thẻ khác – bỏ thẻ đó trước`);
    if (db.prepare("SELECT 1 FROM debt_payments WHERE visit_id=? AND kind='pay'").get(v.id)) throw bad(`Hóa đơn ${v.code} đã thu nợ – sửa lần trả nợ trước`);
  }
  // Số thẻ dùng được = số dư + phần đang trừ ở chính các hóa đơn này (kể cả phần "dư không hoàn" đang ghi ở đó)
  const own = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM card_txns WHERE card_id=? AND visit_id IN (${ids.map(() => '?').join(',')})`).get(card.id, ...ids).s;
  const avail = L.cardBalance(card.id) - own;
  if (!(avail > 0)) throw bad(`Thẻ ${card.code} đã dùng ở hóa đơn khác – tick cả hóa đơn đó`);
  const totals = vs.map((v) => v.total);
  const T = totals.reduce((s, x) => s + x, 0);
  const gift = Math.min(avail, T);
  const shares = prorate(gift, totals);
  const rows = vs.map((v, i) => {
    const items = db.prepare('SELECT vi.id, vi.name, vi.price, COALESCE(vi.staff_id, ?) staff_id, u.full_name staff_name FROM visit_items vi LEFT JOIN users u ON u.id=COALESCE(vi.staff_id, ?) WHERE vi.visit_id=? ORDER BY vi.id')
      .all(v.main_staff_id, v.main_staff_id, v.id);
    const rate = v.total > 0 ? shares[i] / v.total : 0;
    return { id: v.id, code: v.code, name: v.customer_name, staff_name: v.staff_name, total: v.total, old: v.card_id === card.id ? v.card_paid : 0, share: shares[i], rest: v.total - shares[i],
      items: items.map((it) => ({ name: it.name, staff_name: it.staff_name, price: it.price, gift: Math.round(it.price * rate), rest: it.price - Math.round(it.price * rate) })) };
  });
  return { card: { id: card.id, code: card.code, name: card.name, value: card.value }, avail, total: T, gift, rate: T > 0 ? gift / T : 0, pay: T - gift, rows, date: vs[0].date };
}

// Ghi: đổi phần trừ thẻ từng hóa đơn; tiền khách trả / nợ dịch theo (hóa đơn được thẻ trừ thêm → bớt nợ trước rồi bớt tiền đã thu;
// hóa đơn bị bớt thẻ → nhận lại phần tiền đó, cùng hình thức). Tổng tiền thực thu cả nhóm = tổng − thẻ.
function apply(cardId, visitIds, user, opts = {}) {
  const run = () => {
    const p = plan(cardId, visitIds);
    const get = (id) => db.prepare('SELECT * FROM visits WHERE id=?').get(id);
    const pool = []; // { method | null (nợ), amt }
    const changes = [];
    const upd = (v, f) => db.prepare('UPDATE visits SET cash_paid=?, payment_method=?, pay2_method=?, pay2_amount=?, debt=?, updated_at=? WHERE id=?')
      .run(f.cash_paid, f.cash_paid > 0 ? f.payment_method : null, f.pay2_amount > 0 ? f.pay2_method : null, f.pay2_amount > 0 ? f.pay2_amount : 0, f.debt, new Date().toISOString(), v.id);
    // 1) Hóa đơn thẻ trừ thêm: nợ giảm trước, rồi tiền đã thu (phần chính trước, phần trả cách 2 sau)
    for (const r of p.rows.filter((x) => x.share > x.old)) {
      const v = get(r.id); const f = { ...v }; let need = r.share - r.old;
      const fromDebt = Math.min(need, f.debt); if (fromDebt) { f.debt -= fromDebt; need -= fromDebt; pool.push({ method: null, amt: fromDebt }); }
      const mainPart = f.cash_paid - (f.pay2_amount || 0);
      const fromMain = Math.min(need, mainPart); if (fromMain) { f.cash_paid -= fromMain; need -= fromMain; pool.push({ method: f.payment_method, amt: fromMain }); }
      const from2 = Math.min(need, f.pay2_amount || 0); if (from2) { f.cash_paid -= from2; f.pay2_amount -= from2; need -= from2; pool.push({ method: f.pay2_method, amt: from2 }); }
      if (need > 0) throw bad(`Hóa đơn ${v.code}: không đủ tiền để chuyển sang thẻ`);
      if (f.pay2_amount && f.pay2_amount >= f.cash_paid) { f.payment_method = f.pay2_method; f.pay2_amount = 0; }
      upd(v, f); changes.push({ code: v.code, card: r.share, was: r.old });
    }
    // 2) Hóa đơn thẻ trừ bớt: nhận lại tiền thật trước (tiền mặt/CK chuyển từ hóa đơn kia), hết thì ghi nợ
    pool.sort((a, b) => (a.method ? 0 : 1) - (b.method ? 0 : 1));
    for (const r of p.rows.filter((x) => x.share < x.old)) {
      const v = get(r.id); const f = { ...v }; let need = r.old - r.share;
      while (need > 0) {
        const src = pool.find((x) => x.amt > 0);
        const take = src ? Math.min(need, src.amt) : need;
        if (!src || !src.method) f.debt += take;
        else if (!(f.cash_paid > 0) || f.payment_method === src.method) { f.payment_method = src.method; f.cash_paid += take; }
        else if (!f.pay2_method || f.pay2_method === src.method) { f.pay2_method = src.method; f.pay2_amount = (f.pay2_amount || 0) + take; f.cash_paid += take; }
        else throw bad(`Hóa đơn ${v.code} đã trả 2 cách khác – sửa tay`);
        if (src) src.amt -= take;
        need -= take;
      }
      upd(v, f); changes.push({ code: v.code, card: r.share, was: r.old });
    }
    // 3) Ghi lại giao dịch thẻ: mỗi hóa đơn 1 dòng, rồi đóng thẻ (dùng 1 lần, dư không hoàn)
    const ids = p.rows.map((r) => r.id);
    db.prepare(`DELETE FROM card_txns WHERE card_id=? AND visit_id IN (${ids.map(() => '?').join(',')})`).run(p.card.id, ...ids);
    const codes = p.rows.map((r) => r.code).join(', ');
    for (const r of p.rows) {
      db.prepare('UPDATE visits SET card_id=?, card_paid=? WHERE id=?').run(r.share > 0 ? p.card.id : null, r.share, r.id);
      if (r.share > 0) db.prepare('INSERT INTO card_txns(card_id,visit_id,amount,note,created_by) VALUES (?,?,?,?,?)').run(p.card.id, r.id, -r.share, `Dùng chung (${codes}) – ${r.name || ''}`, user.id);
    }
    L.closeGiftAfterUse(p.card.id, p.rows.find((r) => r.share > 0).id, user.id);
    const leftover = pool.filter((x) => x.amt > 0);
    audit(user.id, 'gift_spread', 'card', p.card.id, { visits: changes, gift: p.gift, freed: leftover });
    return { ...p, freed: leftover };
  };
  return opts.inTx ? run() : db.transaction(run)();
}

// Hóa đơn cùng ngày để tick chia chung (Lãnh đạo sửa hóa đơn đã thu)
function sameDay(visitId) {
  const v = db.prepare("SELECT date FROM visits WHERE id=? AND status='done'").get(Number(visitId));
  if (!v) throw bad('Không thấy hóa đơn');
  return db.prepare(`SELECT v.id, v.code, v.time, v.total, v.card_id, v.card_paid, c.name, u.full_name staff_name,
      (SELECT GROUP_CONCAT(name, ' + ') FROM visit_items WHERE visit_id=v.id) services
    FROM visits v LEFT JOIN customers c ON c.id=v.customer_id LEFT JOIN users u ON u.id=v.main_staff_id
    WHERE v.status='done' AND v.date=? ORDER BY v.time, v.id`).all(v.date);
}

// Thẻ tri ân còn dùng được của các khách (để chọn trừ khi thu chung)
function giftsFor(customerIds) {
  const ids = [...new Set((customerIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return [];
  return db.prepare(`SELECT cd.id, cd.code, cd.name, cd.customer_id, cd.expires_at, c.name customer_name FROM cards cd JOIN customers c ON c.id=cd.customer_id
    WHERE cd.sale_type='gift' AND cd.status='active' AND cd.customer_id IN (${ids.map(() => '?').join(',')})`).all(...ids)
    .map((c) => ({ ...c, balance: L.cardBalance(c.id) })).filter((c) => c.balance > 0);
}

module.exports = { prorate, plan, apply, sameDay, giftsFor };
