'use strict';
// Trang "Ghi công thức" cho nhân viên (Vinh 23/12/2026): danh sách đầu hóa chất hôm nay / trong tháng chưa ghi công thức,
// nhân viên tự ghi (chọn tuýp trong kho hoặc gõ chữ) + chụp ảnh lưu hồ sơ. Nhân viên KHÔNG thấy giá; giá cốt chỉ Lãnh đạo xem ở Báo cáo tài chính.
const { db, audit } = require('./db');
const L = require('./logic');
const { bad, int, str } = L;

const EDIT_DAYS = 40; // nhân viên chỉ ghi/sửa công thức lượt trong 40 ngày gần nhất (Lãnh đạo không giới hạn)

function todo(user, scope) {
  const t = L.today();
  const from = scope === 'month' ? t.slice(0, 8) + '01' : scope === 'week' ? L.addDays(t, -6) : t;
  const rows = db.prepare(`SELECT v.id, v.code, v.date, v.time, v.formula, v.result, v.customer_id, c.name customer, c.code customer_code, c.formula cformula,
      v.main_staff_id, u.full_name staff, (SELECT full_name FROM users WHERE id=v.assistant_id) assistant,
      (SELECT GROUP_CONCAT(name, ' + ') FROM visit_items WHERE visit_id=v.id AND grp='Hóa chất') services,
      (SELECT COUNT(*) FROM photos WHERE visit_id=v.id) photos,
      EXISTS (SELECT 1 FROM visit_items WHERE visit_id=v.id AND (staff_id=? OR assistant_id=?)) OR v.main_staff_id=? OR v.assistant_id=? mine
    FROM visits v JOIN customers c ON c.id=v.customer_id LEFT JOIN users u ON u.id=v.main_staff_id
    WHERE v.status='done' AND v.date BETWEEN ? AND ? AND EXISTS (SELECT 1 FROM visit_items WHERE visit_id=v.id AND grp='Hóa chất')
    ORDER BY v.date DESC, v.time DESC`).all(user.id, user.id, user.id, user.id, from, t);
  return { from, to: t, rows: rows.map((r) => ({ ...r, mine: !!r.mine, has_formula: !!String(r.formula || '').trim() })) };
}

function save(user, id, b) {
  const v = db.prepare('SELECT v.id, v.date, v.customer_id, v.formula, c.formula_at FROM visits v JOIN customers c ON c.id=v.customer_id WHERE v.id=?').get(id);
  if (!v) throw bad('Không tìm thấy hóa đơn');
  if (user.role !== 'owner' && v.date < L.addDays(L.today(), -EDIT_DAYS)) throw bad(`Chỉ ghi được công thức lượt trong ${EDIT_DAYS} ngày gần đây – nhờ Lãnh đạo sửa`);
  const formula = str(b.formula);
  if (!formula) throw bad('Nhập công thức');
  const result = str(b.result);
  db.transaction(() => {
    db.prepare('UPDATE visits SET formula=?, result=COALESCE(?, result) WHERE id=?').run(formula, result, id);
    // Công thức chuẩn của khách = lần làm gần nhất
    if (!v.formula_at || v.formula_at <= v.date) db.prepare('UPDATE customers SET formula=?, formula_at=?, formula_by=? WHERE id=?').run(formula, v.date, user.id, v.customer_id);
  })();
  try { require('./stock').syncFormulaUse(true); } catch (e) { console.error('syncFormulaUse', e.message); }
  audit(user.id, 'formula_note', 'visit', id, { before: v.formula || null, formula });
  return { ok: true };
}

function mount(app) {
  app.get('/api/formula-todo', (req, res) => res.json(todo(req.user, ['day', 'week', 'month'].includes(req.query.scope) ? req.query.scope : 'day')));
  app.post('/api/visits/:id/formula', (req, res) => res.json(save(req.user, int(req.params.id), req.body || {})));
}
module.exports = { mount, todo, save };
