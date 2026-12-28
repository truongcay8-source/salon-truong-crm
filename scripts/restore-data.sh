#!/usr/bin/env bash
# Khôi phục dữ liệu CRM vào máy chủ MỚI (đã chạy install-vps.sh xong).
#   bash /opt/salon/scripts/restore-data.sh /root/salon-data-2026-12-28.tar.gz
#   (hoặc 1 file sao lưu .db:  bash /opt/salon/scripts/restore-data.sh /root/salon-2026-12-27.db)
#
# Chỉ lấy DỮ LIỆU (cơ sở dữ liệu + ảnh jpg/png/webp). Không lấy file chạy, script hay file lạ
# từ máy cũ, nên dùng được cả khi máy cũ bị nhiễm mã độc.
# Sau khi khôi phục: xóa mọi phiên đăng nhập, khóa thông báo đẩy và khóa Claude API cũ
# (đã nằm trên máy cũ nên coi như lộ), rồi in danh sách tài khoản để kiểm tra.
set -euo pipefail
[ "${EUID:-1}" = 0 ] || { echo "Hãy chạy bằng tài khoản root"; exit 1; }
SRC="${1:-}"
[ -n "$SRC" ] && [ -f "$SRC" ] || { echo "Cách dùng: bash $0 <file .tar.gz hoặc .db>"; exit 1; }

APP_DIR="${APP_DIR:-/opt/salon}"
DATA_DIR="${DATA_DIR:-/opt/salon-data}"
WORK=$(mktemp -d /root/khoiphuc.XXXXXX)
trap 'rm -rf "$WORK"' EXIT

echo "==> Đọc file $SRC"
DB=""
case "$SRC" in
  *.tar.gz|*.tgz)
    # Liệt kê trước, chỉ giải nén đúng các file cần (không giải nén đường dẫn lạ / link)
    tar -tzf "$SRC" > "$WORK/list.txt"
    grep -E '(^|/)salon\.db(-wal)?$|(^|/)backups/salon-[0-9-]+\.db$|(^|/)photos/[0-9]+/[A-Za-z0-9._-]+\.(jpg|png|webp)$' "$WORK/list.txt" \
      | grep -v '\.\.' > "$WORK/want.txt" || true
    [ -s "$WORK/want.txt" ] || { echo "Không thấy salon.db trong file nén"; exit 1; }
    mkdir -p "$WORK/x"
    tar -xzf "$SRC" -C "$WORK/x" --no-same-owner --no-same-permissions --no-overwrite-dir -T "$WORK/want.txt"
    find "$WORK/x" -type l -delete
    DB=$(find "$WORK/x" -path '*/backups' -prune -o -type f -name salon.db -print | head -1)
    PHOTOS=$(find "$WORK/x" -type d -name photos | head -1)
    ;;
  *.db) DB="$SRC"; PHOTOS="";;
  *) echo "Chỉ nhận file .tar.gz hoặc .db"; exit 1;;
esac
[ -n "$DB" ] || { echo "Không thấy salon.db"; exit 1; }
head -c 16 "$DB" | grep -q "SQLite format 3" || { echo "File $DB không phải cơ sở dữ liệu SQLite"; exit 1; }

command -v file >/dev/null || apt-get install -y file >/dev/null
echo "==> Kiểm tra cơ sở dữ liệu"
cp "$DB" "$WORK/salon.db"
# Nếu app cũ đang chạy lúc nén, dữ liệu mới nhất còn nằm trong salon.db-wal: gộp vào
[ -f "$DB-wal" ] && cp "$DB-wal" "$WORK/salon.db-wal"
cd "$APP_DIR"
node -e '
const D = require("better-sqlite3"); const db = new D(process.argv[1]);
db.pragma("wal_checkpoint(TRUNCATE)"); db.pragma("journal_mode = DELETE");
const ok = db.pragma("integrity_check", { simple: true });
if (ok !== "ok") { console.error("Cơ sở dữ liệu bị hỏng: " + ok); process.exit(2); }
const n = (t) => { try { return db.prepare("SELECT COUNT(*) n FROM " + t).get().n; } catch { return "-"; } };
console.log("  Khách: " + n("customers") + " · Hóa đơn: " + n("visits") + " · Lịch hẹn: " + n("appointments") + " · Thẻ: " + n("cards"));
let last = "-"; try { last = db.prepare("SELECT MAX(date) d FROM visits").get().d; } catch {}
if (n("users") === "-") { console.error("File này không phải dữ liệu CRM Salon (không có bảng tài khoản)"); process.exit(3); }
console.log("  Hóa đơn mới nhất: " + last);
' "$WORK/salon.db"

echo "==> Xóa phiên đăng nhập + khóa cũ đã nằm trên máy cũ"
node -e '
const D = require("better-sqlite3"); const db = new D(process.argv[1]);
db.exec("DELETE FROM sessions");
try { db.exec("DELETE FROM push_subs"); } catch {}
db.prepare("DELETE FROM settings WHERE key IN (?,?,?)").run("vapid_public", "vapid_private", "anthropic_api_key");
console.log("  Đã xóa: phiên đăng nhập, đăng ký thông báo, khóa thông báo, khóa Claude API");
console.log("\n==> DANH SÁCH TÀI KHOẢN (kiểm tra không có tài khoản lạ):");
for (const u of db.prepare("SELECT id, username, full_name, role, active, can_login FROM users ORDER BY id").all())
  console.log("  #" + u.id + "  " + u.username.padEnd(12) + " " + u.full_name.padEnd(14) + " " + ({ owner: "Lãnh đạo", manager: "Quản lý", staff: "Nhân viên" }[u.role] || u.role) + (u.active && u.can_login ? "" : "  (đã khóa)"));
' "$WORK/salon.db"

echo "==> Dừng app, cất dữ liệu hiện tại sang chỗ khác"
systemctl stop salon || true
STAMP=$(date +%Y%m%d-%H%M%S)
[ -d "$DATA_DIR" ] && mv "$DATA_DIR" "$DATA_DIR.truoc-khoi-phuc-$STAMP"
mkdir -p "$DATA_DIR/photos" "$DATA_DIR/backups"
cp "$WORK/salon.db" "$DATA_DIR/salon.db"

if [ -n "${PHOTOS:-}" ] && [ -d "$PHOTOS" ]; then
  echo "==> Chép ảnh khách (chỉ ảnh thật jpg/png/webp)"
  cnt=0
  while IFS= read -r -d '' f; do
    rel="${f#"$PHOTOS"/}"
    if file -b --mime-type "$f" | grep -qE '^image/(jpeg|png|webp)$'; then
      mkdir -p "$DATA_DIR/photos/$(dirname "$rel")"; cp "$f" "$DATA_DIR/photos/$rel"; cnt=$((cnt+1))
    fi
  done < <(find "$PHOTOS" -type f -print0)
  echo "  Đã chép $cnt ảnh"
fi
# Chỉ khôi phục file .db: giữ ảnh đang có trên máy này
OLD="$DATA_DIR.truoc-khoi-phuc-$STAMP"
if [ -z "${PHOTOS:-}" ] && [ -d "$OLD/photos" ]; then cp -a "$OLD/photos/." "$DATA_DIR/photos/"; fi
# Giữ lại các bản sao lưu tự động cũ (cũng chỉ là cơ sở dữ liệu)
for b in $(find "$WORK/x" -path '*/backups/salon-*.db' 2>/dev/null); do
  head -c 16 "$b" | grep -q "SQLite format 3" && cp "$b" "$DATA_DIR/backups/"
done

chown -R salon:salon "$DATA_DIR" && chmod 700 "$DATA_DIR"
systemctl start salon
sleep 3
systemctl is-active --quiet salon && echo "==> XONG. App đã chạy lại với dữ liệu cũ." || { echo "App chưa chạy được, xem lỗi: journalctl -u salon -n 50"; exit 1; }
echo "   Dữ liệu trước khi khôi phục (nếu có) cất ở: $DATA_DIR.truoc-khoi-phuc-$STAMP"
echo "   Nhớ: mọi người đăng nhập lại; Lãnh đạo nhập KHÓA CLAUDE API MỚI ở Cài đặt › Tham số (nếu dùng)."
