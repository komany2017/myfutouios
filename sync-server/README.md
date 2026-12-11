# 腹透康同步服务端

给「腹透康」App 做数据库同步的后端。App 仍然以本地 SQLite 为唯一数据源，服务端只保存整库快照，由用户在 App 里手动触发上传或下载。

- Node.js 18+，零数据库依赖，快照直接落盘
- 账号 + JWT，每个账号的数据互相隔离
- 版本号 + sha256 校验，防止并发覆盖
- 每账号保留最近 20 个版本，可回滚
- 单文件服务，Docker / systemd 都能跑

## 同步模型

不是逐条增量同步，而是**整库快照**：

1. App 侧先 `checkpoint`，把 WAL 合并进主库，再读出整个 `.db` 文件（当前约 230 KB）
2. 上传时带 `baseRevision`（本地记住的服务器版本）和 `sha256`
3. 服务端比对版本：
   - `baseRevision` 等于服务器当前版本 → 写入新版本（版本号 +1）
   - 内容 sha256 没变 → 直接返回当前版本，不产生新快照
   - `baseRevision` 落后 → 返回 `409` 和服务器版本信息，由 App 决定"覆盖服务器"还是"先下载"
4. 下载就是取最新或指定版本，App 覆盖本地库并重载

这个模型的好处是实现简单、和现有「数据库备份 / 恢复」逻辑完全一致，坏处是两台设备同时改会冲突——因为只有手动同步，冲突时让用户选一次就够了。

## 目录结构

```
sync-server/
├── src/
│   ├── server.js      # 启动入口
│   ├── app.js         # 路由、鉴权、校验、限流
│   ├── store.js       # 文件存储：账号、快照、版本索引
│   └── auth.js        # bcrypt + JWT
├── scripts/add-user.mjs
├── test/smoke.mjs     # 16 项冒烟测试
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

数据目录：

```
data/
├── users.json
└── users/<userId>/
    ├── index.json
    └── snapshots/1.db, 2.db …
```

## 本机跑起来

```bash
cd sync-server
npm install
cp .env.example .env          # Windows: copy .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# 把输出填进 .env 的 JWT_SECRET
npm start
```

验证：

```bash
curl http://127.0.0.1:8787/healthz
# {"ok":true,"time":"..."}
```

跑测试：

```bash
npm test
```

## Docker 部署

```bash
cp .env.example .env
# 改 JWT_SECRET，建好账号后把 ALLOW_REGISTER 改成 false
docker compose up -d --build
docker compose logs -f
```

数据落在 `./data`，删容器不丢。升级只需 `docker compose up -d --build`。

## 生产环境建议

1. **必须上 HTTPS**。这是健康数据，明文 HTTP 等于把透析记录挂在网上。用 Nginx / Caddy 反代到 `127.0.0.1:8787`：

```nginx
server {
    listen 443 ssl http2;
    server_name sync.example.com;

    ssl_certificate     /etc/letsencrypt/live/sync.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/sync.example.com/privkey.pem;

    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

2. **建好账号后关闭注册**：`.env` 里 `ALLOW_REGISTER=false`，需要加人时用命令行：

```bash
npm run user:add -- komany "一个足够长的密码"
```

3. systemd 托管（不用 Docker 时）：

```ini
[Unit]
Description=futou sync server
After=network.target

[Service]
WorkingDirectory=/opt/sync-server
EnvironmentFile=/opt/sync-server/.env
ExecStart=/usr/bin/node src/server.js
Restart=always
User=futou

[Install]
WantedBy=multi-user.target
```

4. **备份 `data/` 目录**。它就是你所有快照的唯一副本，丢了等于没有云端。

## API

除注册和登录外都要带 `Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/healthz` | 健康检查，无需鉴权 |
| POST | `/api/auth/register` | 注册，返回 token |
| POST | `/api/auth/login` | 登录，返回 token |
| GET | `/api/sync/status` | 当前版本、大小、sha256、更新时间、最近 10 个版本 |
| GET | `/api/sync/snapshot?revision=latest` | 下载快照（base64） |
| PUT | `/api/sync/snapshot` | 上传快照 |

### 注册 / 登录

```bash
curl -X POST https://sync.example.com/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"komany","password":"至少八位的密码"}'
```

响应：

```json
{ "token": "eyJ...", "user": { "id": "u_...", "username": "komany" } }
```

### 查看状态

```bash
curl https://sync.example.com/api/sync/status -H "Authorization: Bearer $TOKEN"
```

```json
{
  "revision": 2,
  "sha256": "8f0c...",
  "size": 233472,
  "updatedAt": "2026-12-10T10:31:00.000Z",
  "device": "Xiaomi 23127PN0CC",
  "history": [{ "revision": 2, "sha256": "8f0c...", "size": 233472, "createdAt": "...", "device": "..." }]
}
```

### 上传

```json
{
  "baseRevision": 2,
  "sha256": "8f0c...",
  "size": 233472,
  "device": "Xiaomi 23127PN0CC",
  "clientTime": "2026-12-10T18:31:00+08:00",
  "data": "<base64 的 .db 文件>"
}
```

成功：

```json
{ "revision": 3, "unchanged": false, "sha256": "…", "size": 233472, "updatedAt": "…" }
```

版本冲突（服务器上已有别人/别的设备传的新版本）：

```json
{
  "error": "版本冲突：服务器上已有更新的快照",
  "server": { "revision": 3, "sha256": "…", "size": 233472, "updatedAt": "…", "device": "…" }
}
```

### 下载

```bash
curl "https://sync.example.com/api/sync/snapshot?revision=latest" -H "Authorization: Bearer $TOKEN"
```

返回里 `data` 是 base64 的 SQLite 文件，`sha256` 可用于校验。历史版本把 `latest` 换成版本号即可。

## App 端接入

服务端只提供接口，App 里还需要一个"同步"入口。核心代码大概这样（基于项目现有工具函数，可直接放进 `src/utils/syncClient.js`）：

```js
import { Filesystem } from '@capacitor/filesystem';
import { initSQLite, closeSQLite, checkpointSQLite, DB_FILE_NAME } from './sqliteDb.js';
import { locateDatabaseFile, clearDatabaseJournal } from './nativePlatform.js';

const CONFIG_KEY = 'sync_config_v1';

export function loadSyncConfig() {
  try { return JSON.parse(localStorage.getItem(CONFIG_KEY) || '{}'); } catch { return {}; }
}
export function saveSyncConfig(cfg) {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
}

/** 读当前数据库为 base64（先合并 WAL） */
async function readDbBase64() {
  await initSQLite();
  await checkpointSQLite();
  const loc = await locateDatabaseFile(DB_FILE_NAME);
  const file = await Filesystem.readFile({ path: loc.path, directory: loc.directory });
  return file.data;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function sha256Hex(b64) {
  const digest = await crypto.subtle.digest('SHA-256', base64ToBytes(b64));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** 上传：baseRevision 用上次同步记住的服务器版本 */
export async function pushSnapshot({ baseRevision }) {
  const { server, token, deviceName } = loadSyncConfig();
  const data = await readDbBase64();
  const res = await fetch(`${server}/api/sync/snapshot`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      baseRevision,
      sha256: await sha256Hex(data),
      size: base64ToBytes(data).length,
      device: deviceName,
      clientTime: new Date().toISOString(),
      data
    })
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok && body.revision) saveSyncConfig({ ...loadSyncConfig(), baseRevision: body.revision });
  return { ok: res.ok, status: res.status, body };
}

/** 下载并覆盖本地库，覆盖前自动备份一份 */
export async function pullSnapshot() {
  const { server, token } = loadSyncConfig();
  const res = await fetch(`${server}/api/sync/snapshot?revision=latest`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
  const body = await res.json();

  // 先备份现有库，出问题还能从「数据库备份 / 恢复」找回
  await initSQLite();
  await checkpointSQLite();
  const loc = await locateDatabaseFile(DB_FILE_NAME);
  const current = await Filesystem.readFile({ path: loc.path, directory: loc.directory });
  await Filesystem.writeFile({
    path: `备份/pre-sync-${Date.now()}.db`,
    data: current.data,
    directory: 'EXTERNAL',
    recursive: true
  });

  await closeSQLite();
  await Filesystem.writeFile({
    path: loc.path,
    data: body.data,
    directory: loc.directory,
    recursive: true
  });
  await clearDatabaseJournal(loc);
  saveSyncConfig({ ...loadSyncConfig(), baseRevision: body.revision });
  window.location.reload();
}
```

⚠️ 接入前必须处理这几件事，否则装到手机上会直接失败或与上架材料冲突：

1. **加 INTERNET 权限**。`android/app/src/main/AndroidManifest.xml` 现在明确没有网络权限（注释里也写了"无网络请求"），需要加：
   ```xml
   <uses-permission android:name="android.permission.INTERNET" />
   ```
2. **明文 HTTP 的限制**。Android 9+ 默认禁止 http。局域网测试要么给 `application` 加 `android:usesCleartextTraffic="true"`（仅调试用），要么直接上 HTTPS——正式环境强烈建议后者。iOS 用 http 还要加 ATS 例外。
3. **隐私政策与上架材料要同步改**。`store/` 里的隐私政策、应用信息填写表、权限说明目前都写着"数据仅保存在本机、无网络请求"，改成"可选同步到用户自建服务器"之后，这些文案必须一起更新，否则和实际行为不一致。

## 安全设计

- 密码用 bcrypt（cost 10）存储；登录失败时对不存在的账号也做一次哈希比对，避免时间侧信道枚举用户名
- token 为 HS256 JWT，默认 30 天；`JWT_SECRET` 泄露等于所有令牌可伪造，务必用随机值并只放在服务端
- 上传限制 `MAX_UPLOAD_MB`，并校验 SQLite 文件头、长度、sha256，防止误传和垃圾数据
- 登录/注册按 IP 限流（10 分钟 30 次），同步接口 60 次/分钟
- 账号之间按 `userId` 目录隔离，路径不来自用户输入
- 服务端不提供找回密码，忘记只能由管理员重置

## 已知限制

- 整库快照，没有逐条 diff；库变大后上传会变慢（20 MB 上限够用很久）
- 冲突只能由用户选择"覆盖服务器"或"用服务器覆盖本地"，没有自动合并
- 没有 Web 管理界面，排查靠 `data/` 目录和日志

## 生产部署记录（2026-12-10）

已在 `140.143.240.202`（Debian 13）部署完成，Nginx 监听 9011 反向代理到本机 8787：

| 项目 | 值 |
| --- | --- |
| 对外地址 | `http://140.143.240.202:9011` |
| 代码目录 | `/opt/futou-sync` |
| 数据目录 | `/opt/futou-sync/data`（含 `users.json`、`users/<id>/snapshots/*.db`、`index.json`） |
| 运行用户 | `futousync`（系统账号，无登录 shell） |
| 进程管理 | `systemctl status futou-sync` / `journalctl -u futou-sync -f` |
| 配置 | `/etc/futou-sync.env`（600，含随机 `JWT_SECRET`，`ALLOW_REGISTER=false`） |
| Nginx | `/etc/nginx/sites-available/futou-sync`（`listen 9011`、`client_max_body_size 30m`） |
| 依赖 | Debian 源安装的 Node 20.19.2 / Nginx 1.26.3，无 Docker |

常用操作：

```bash
# 建号（ALLOW_REGISTER=false 时唯一的开号方式）
cd /opt/futou-sync && DATA_DIR=/opt/futou-sync/data node scripts/add-user.mjs <用户名> '<密码>'
chown -R futousync:futousync /opt/futou-sync/data

# 更新代码
# 本地 pscp 上传后：
systemctl restart futou-sync
```

App 端接入要点（已实现）：

- `capacitor.config.json` 开启 `plugins.CapacitorHttp.enabled`，让 `fetch` 走原生 OkHttp，绕开 WebView 的 https 混合内容限制与 CORS
- `AndroidManifest.xml` 声明 `INTERNET`，并用 `res/xml/network_security_config.xml` 只对 `140.143.240.202` 放行明文
- 同步页：`src/SyncPage.vue`，客户端：`src/utils/syncClient.js`

> ⚠️ 9011 目前是明文 HTTP，登录密码与健康数据在公网裸传。建议尽快加域名 + Let's Encrypt 证书，把 Nginx 改成 443 并在 App 里把地址换成 `https://...`。

## 数据定时备份

服务器上已配置 systemd timer，每天 03:30（±5 分钟随机抖动）把 `/opt/futou-sync/data` 打包到 `/var/backups/futou-sync/`：

| 项目 | 值 |
| --- | --- |
| 备份脚本 | `/usr/local/bin/futou-sync-backup`（源文件 `deploy/backup.sh`） |
| service / timer | `futou-sync-backup.service` / `futou-sync-backup.timer` |
| 落盘位置 | `/var/backups/futou-sync/futou-sync-data-YYYYmmdd_HHMMSS.tar.gz` |
| 保留策略 | 最近 14 份，按份数清理（每天一份约等于两周） |
| 权限 | 目录 700、文件 600、属主 root（含健康数据） |
| 错过补跑 | `Persistent=true`，关机错过会在开机后补一次 |
| 并发保护 | `flock`，定时任务与手工执行不会同时跑 |

常用操作：

```bash
# 立刻备份一次
systemctl start futou-sync-backup && journalctl -u futou-sync-backup -n 5 --no-pager

# 看排期
systemctl list-timers futou-sync-backup.timer

# 看备份列表
ls -lh /var/backups/futou-sync
```

从备份还原（会覆盖当前全部账号与快照，建议先手工再备份一次）：

```bash
systemctl stop futou-sync
cd /opt/futou-sync
mv data data.broken.$(date +%s)
tar -xzf /var/backups/futou-sync/futou-sync-data-20261210_182325.tar.gz -C /opt/futou-sync
chown -R futousync:futousync /opt/futou-sync/data
systemctl start futou-sync
curl -s http://127.0.0.1:8787/healthz
```

注意：备份和原始数据在**同一块磁盘**上，只能防误删、防程序写坏，防不了磁盘故障或机器丢失。要真正异地容灾，需要把备份再同步到另一台机器或对象存储。
