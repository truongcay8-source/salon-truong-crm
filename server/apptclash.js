'use strict';
// Trùng giờ thợ: 1 thợ có 2 lịch (đã đặt / đã đến) chồng thời gian nhau trong cùng ngày.
// Không chặn cứng vì thợ hóa chất có lúc nhận khách xen kẽ khi chờ thuốc → chỉ hỏi lại + đánh dấu trên lịch.
const { db } = require('./db');

const LIVE = "('booked','arrived')";
const hm = (s) => { const m = String(s || '').match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const fm = (t) => String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
const dur = (d) => Math.max(15, Number(d) || 60);
const overlaps = (a, b) => {
  const s1 = hm(a.time), s2 = hm(b.time);
  if (s1 == null || s2 == null) return false;
  return s1 < s2 + dur(b.duration) && s2 < s1 + dur(a.duration);
};

// Các lịch còn hiệu lực của thợ bị chồng giờ với lịch a (bỏ qua lịch excludeId)
function clashes(a, excludeId) {
  if (!a || !a.staff_id || !a.date || hm(a.time) == null) return [];
  return db.prepare(`SELECT a.id, a.time, a.duration, a.service, a.from_book, COALESCE(c.name, a.guest_name) name
      FROM appointments a LEFT JOIN customers c ON c.id=a.customer_id
      WHERE a.staff_id=? AND a.date=? AND a.status IN ${LIVE} AND a.id<>? ORDER BY a.time`)
    .all(a.staff_id, a.date, excludeId || 0)
    .filter((o) => overlaps(a, o));
}

function message(a, list) {
  const u = db.prepare('SELECT full_name FROM users WHERE id=?').get(a.staff_id);
  const name = u ? u.full_name : 'Thợ này';
  const lines = list.map((o) => `• ${o.time}–${fm(hm(o.time) + dur(o.duration))} ${o.name || 'khách'}${o.service ? ' (' + o.service + ')' : ''}${o.from_book ? ' – từ sổ đặt lịch' : ''}`);
  return `⚠ TRÙNG GIỜ: ${name} đã có khách ${a.date.split('-').reverse().join('/')}:\n${lines.join('\n')}\n\nLịch mới ${a.time}–${fm(hm(a.time) + dur(a.duration))} sẽ chồng lên.\nChỉ đặt khi thợ làm xen kẽ được (vd khách kia đang chờ thuốc). Vẫn đặt?`;
}

// Gắn danh sách lịch trùng vào từng dòng (để Lịch hẹn hiện ⚠)
function tag(rows) {
  const live = rows.filter((r) => r.staff_id && ['booked', 'arrived'].includes(r.status));
  for (const r of live) {
    const o = live.filter((x) => x !== r && x.staff_id === r.staff_id && x.date === r.date && overlaps(r, x));
    if (o.length) r.overlap = o.map((x) => `${x.time} ${x.name || 'khách'}`);
  }
  return rows;
}

module.exports = { clashes, message, tag, overlaps };
