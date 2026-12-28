#!/usr/bin/env bash
# Siết bảo mật VPS (chạy 1 lần trên máy MỚI, sau khi đã đăng nhập được bằng KHÓA SSH):
#   bash /opt/salon/scripts/harden-vps.sh
# - SSH chỉ cho đăng nhập bằng khóa, tắt mật khẩu (kẻ xấu không dò mật khẩu được nữa)
# - Tường lửa: chỉ mở SSH, 80, 443
# - fail2ban: tự chặn IP thử sai nhiều lần
# - Tự cài bản vá bảo mật Ubuntu mỗi ngày
# Script DỪNG nếu máy chưa có khóa SSH nào, để không tự khóa mình ở ngoài.
set -euo pipefail
[ "${EUID:-1}" = 0 ] || { echo "Hãy chạy bằng tài khoản root"; exit 1; }
export DEBIAN_FRONTEND=noninteractive

AK=/root/.ssh/authorized_keys
if ! grep -qE '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-)' "$AK" 2>/dev/null; then
  echo "DỪNG: máy chưa có khóa SSH nào trong $AK."
  echo "Trên Mac chạy:  ssh-copy-id -i ~/.ssh/id_ed25519.pub root@<IP máy chủ>   rồi chạy lại script này."
  exit 1
fi
chmod 700 /root/.ssh; chmod 600 "$AK"

echo "==> SSH: chỉ dùng khóa, tắt mật khẩu"
# File 00- được đọc TRƯỚC 50-cloud-init.conf nên thắng (sshd lấy giá trị gặp đầu tiên)
cat > /etc/ssh/sshd_config.d/00-salon-hardening.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PermitEmptyPasswords no
PubkeyAuthentication yes
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
CONF
mkdir -p /run/sshd
sshd -t
# Ubuntu 24.04+ bật ssh theo kiểu socket: reload khi dịch vụ đang chạy, không thì restart (phiên đang mở không bị ngắt)
systemctl reload ssh 2>/dev/null || systemctl restart ssh 2>/dev/null || systemctl restart sshd

echo "==> Tường lửa"
apt-get update -y >/dev/null
apt-get install -y ufw fail2ban python3-systemd unattended-upgrades >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

echo "==> fail2ban (chặn IP dò mật khẩu)"
cat > /etc/fail2ban/jail.d/salon.local <<'J'
[sshd]
enabled = true
# Ubuntu mới có thể không còn /var/log/auth.log: đọc nhật ký từ systemd
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1d
J
systemctl enable --now fail2ban >/dev/null
systemctl restart fail2ban

echo "==> Tự cài bản vá bảo mật mỗi ngày"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'A'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
A
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true

echo
echo "======================================================"
echo " XONG. Kiểm tra:"
echo "  - SSH mật khẩu:  $(sshd -T 2>/dev/null | awk '/^passwordauthentication/{print $2}')  (phải là no)"
echo "  - Tường lửa:     $(ufw status | head -1)"
echo "  - fail2ban:      $(systemctl is-active fail2ban)"
echo " ĐỪNG đóng cửa sổ này. Mở 1 cửa sổ Terminal MỚI, gõ  ssh root@<IP>"
echo " để chắc vẫn vào được bằng khóa rồi mới đóng."
echo "======================================================"
