#!/usr/bin/env bash
set -euo pipefail

APP=/opt/futou-sync
PORT=8787
PROXY_PORT=9011

echo "== 1. 解包 =="
mkdir -p "$APP"
rm -rf "$APP/src" "$APP/scripts" "$APP/test"
unzip -o -q /tmp/futou-sync.zip -d "$APP"

echo "== 2. 系统用户 =="
id futousync >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin futousync

echo "== 3. 安装依赖 =="
cd "$APP"
npm ci --omit=dev --no-audit --no-fund 2>&1 | tail -3

echo "== 4. 环境变量 =="
mkdir -p "$APP/data"
if [ ! -f /etc/futou-sync.env ]; then
  SECRET="$(openssl rand -hex 48)"
  cat > /etc/futou-sync.env <<EOF
PORT=$PORT
HOST=127.0.0.1
DATA_DIR=$APP/data
JWT_SECRET=$SECRET
TOKEN_TTL=30d
MAX_UPLOAD_MB=20
ALLOW_REGISTER=false
EOF
  chmod 600 /etc/futou-sync.env
  echo "已生成新的 JWT_SECRET"
else
  echo "沿用已有 /etc/futou-sync.env"
fi
chown -R futousync:futousync "$APP"

echo "== 5. systemd =="
cat > /etc/systemd/system/futou-sync.service <<'EOF'
[Unit]
Description=FuTou Record Sync Server
After=network.target

[Service]
Type=simple
User=futousync
WorkingDirectory=/opt/futou-sync
EnvironmentFile=/etc/futou-sync.env
ExecStart=/usr/bin/node /opt/futou-sync/src/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable -q futou-sync
systemctl restart futou-sync
sleep 2
systemctl is-active futou-sync

echo "== 6. nginx 反代 $PROXY_PORT =="
cat > /etc/nginx/sites-available/futou-sync <<EOF
server {
    listen $PROXY_PORT;
    listen [::]:$PROXY_PORT;
    server_name _;

    client_max_body_size 30m;
    proxy_read_timeout 120s;
    proxy_send_timeout 120s;

    access_log /var/log/nginx/futou-sync.access.log;
    error_log  /var/log/nginx/futou-sync.error.log;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
ln -sf /etc/nginx/sites-available/futou-sync /etc/nginx/sites-enabled/futou-sync
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable -q nginx
systemctl restart nginx
sleep 1

echo "== 7. 自检 =="
ss -lntp | grep -E ":($PORT|$PROXY_PORT)\b" || true
echo -n "直连 8787: "; curl -s -m 5 http://127.0.0.1:$PORT/healthz || echo fail
echo
echo -n "经 nginx $PROXY_PORT: "; curl -s -m 5 http://127.0.0.1:$PROXY_PORT/healthz || echo fail
echo
echo "== 完成 =="
