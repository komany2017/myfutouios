#!/usr/bin/env bash
# 在服务器上安装「同步数据每日备份」
set -euo pipefail

install -d -m 700 /var/backups/futou-sync
install -m 700 /tmp/futou-backup.sh /usr/local/bin/futou-sync-backup
chown root:root /usr/local/bin/futou-sync-backup

cat > /etc/systemd/system/futou-sync-backup.service <<'EOF'
[Unit]
Description=FuTou Sync data backup
After=local-fs.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/futou-sync-backup
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=/var/backups/futou-sync
EOF

# 每天 03:30 备份，机器关机错过则开机后补跑一次
cat > /etc/systemd/system/futou-sync-backup.timer <<'EOF'
[Unit]
Description=Daily backup of FuTou Sync data

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true
RandomizedDelaySec=300
Unit=futou-sync-backup.service

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable -q futou-sync-backup.timer
systemctl restart futou-sync-backup.timer
sleep 1

echo "== 立即执行一次 =="
systemctl start futou-sync-backup.service
sleep 1
systemctl status futou-sync-backup.service --no-pager -n 5 || true

echo "== 备份文件 =="
ls -lh /var/backups/futou-sync
echo "== 下次触发 =="
systemctl list-timers futou-sync-backup.timer --no-pager
