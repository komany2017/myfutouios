import express from 'express';
import crypto from 'node:crypto';
import { Store } from './store.js';
import {
    hashPassword, checkPassword, signToken, requireAuth, usingDefaultSecret, DUMMY_HASH
} from './auth.js';

const MAX_USERNAME = 32;
const MAX_PASSWORD = 128;

function sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function numericEnv(name, fallback) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 简单的内存限流：同一 IP 在窗口内最多 N 次 */
function rateLimit({ windowMs, max, key = req => req.ip }) {
    const hits = new Map();
    return (req, res, next) => {
        const now = Date.now();
        const k = key(req) || 'unknown';
        const entry = hits.get(k);
        if (!entry || entry.resetAt <= now) {
            hits.set(k, { count: 1, resetAt: now + windowMs });
            return next();
        }
        entry.count += 1;
        if (entry.count > max) {
            res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
            return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
        }
        next();
    };
}

export async function createApp({ dataDir, maxSnapshots = 20 } = {}) {
    const store = new Store(dataDir || process.env.DATA_DIR || './data');
    await store.init();

    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', true);

    // CORS：App 的 WebView 来源是 capacitor://localhost / http://localhost，默认全放开，
    // 可用 CORS_ORIGIN 限定为具体域名（逗号分隔）。
    app.use((req, res, next) => {
        const allowed = (process.env.CORS_ORIGIN || '*').split(',').map(s => s.trim());
        const origin = req.get('origin');
        if (allowed.includes('*')) {
            res.set('Access-Control-Allow-Origin', origin || '*');
        } else if (origin && allowed.includes(origin)) {
            res.set('Access-Control-Allow-Origin', origin);
        }
        res.set('Vary', 'Origin');
        res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        if (req.method === 'OPTIONS') return res.sendStatus(204);
        next();
    });

    const maxUploadMb = numericEnv('MAX_UPLOAD_MB', 20);
    app.use(express.json({ limit: `${maxUploadMb}mb` }));

    const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    const authLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30 });
    const syncLimiter = rateLimit({ windowMs: 60 * 1000, max: 60 });

    app.get('/', (req, res) => {
        res.json({
            name: 'futou-sync-server',
            version: '1.0.0',
            docs: '/healthz, /api/auth/*, /api/sync/*'
        });
    });

    app.get('/healthz', (req, res) => {
        res.json({ ok: true, time: new Date().toISOString() });
    });

    // ---------- 账号 ----------
    app.post('/api/auth/register', authLimiter, asyncRoute(async (req, res) => {
        const username = String(req.body?.username || '').trim();
        const password = String(req.body?.password || '');

        if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username) || username.length > MAX_USERNAME) {
            return res.status(400).json({ error: '用户名需为 3-32 位字母、数字、下划线、点或横线' });
        }
        if (password.length < 8 || password.length > MAX_PASSWORD) {
            return res.status(400).json({ error: '密码至少 8 位' });
        }

        const allowRegister = process.env.ALLOW_REGISTER !== 'false';
        if (!allowRegister) {
            return res.status(403).json({ error: '注册已关闭，请联系服务端管理员' });
        }

        const user = await store.createUser({
            username,
            passwordHash: await hashPassword(password),
            allowRegister
        });
        res.status(201).json({
            token: signToken(user),
            user: { id: user.id, username: user.username }
        });
    }));

    app.post('/api/auth/login', authLimiter, asyncRoute(async (req, res) => {
        const username = String(req.body?.username || '').trim();
        const password = String(req.body?.password || '');

        const user = await store.findUserByUsername(username);
        // 账号不存在也走一次哈希比对，避免通过响应时间枚举用户名
        const ok = user
            ? await checkPassword(password, user.passwordHash)
            : await checkPassword(password, DUMMY_HASH);

        if (!user || !ok) return res.status(401).json({ error: '用户名或密码错误' });
        res.json({
            token: signToken(user),
            user: { id: user.id, username: user.username }
        });
    }));

    // ---------- 同步 ----------
    const auth = requireAuth(store);

    app.get('/api/sync/status', syncLimiter, auth, asyncRoute(async (req, res) => {
        const index = await store.getIndex(req.user.id);
        res.json({
            revision: index.revision,
            sha256: index.sha256,
            size: index.size,
            updatedAt: index.updatedAt,
            device: index.device,
            clientTime: index.clientTime,
            history: (index.snapshots || []).slice(-10).reverse()
        });
    }));

    app.get('/api/sync/snapshot', syncLimiter, auth, asyncRoute(async (req, res) => {
        const revision = req.query.revision ? String(req.query.revision) : 'latest';
        const snap = await store.readSnapshot(req.user.id, revision);
        if (!snap) return res.status(404).json({ error: '没有可用的快照' });

        res.set('Cache-Control', 'no-store');
        res.json({
            revision: snap.revision,
            sha256: snap.meta?.sha256 || sha256(snap.data),
            size: snap.data.length,
            updatedAt: snap.meta?.createdAt || null,
            device: snap.meta?.device || null,
            data: snap.data.toString('base64')
        });
    }));

    app.put('/api/sync/snapshot', syncLimiter, auth, asyncRoute(async (req, res) => {
        const { baseRevision = 0, sha256: clientSha, size: clientSize, data, device, clientTime } = req.body || {};
        if (typeof data !== 'string' || data.length === 0) {
            return res.status(400).json({ error: '缺少 data（base64）' });
        }

        let buffer;
        try {
            buffer = Buffer.from(data, 'base64');
        } catch {
            return res.status(400).json({ error: 'data 不是合法的 base64' });
        }
        if (buffer.length === 0) return res.status(400).json({ error: '快照为空' });
        if (buffer.length > maxUploadMb * 1024 * 1024) {
            return res.status(413).json({ error: `快照超过 ${maxUploadMb} MB 限制` });
        }

        const digest = sha256(buffer);
        if (clientSha && clientSha !== digest) {
            return res.status(400).json({ error: 'sha256 校验失败' });
        }
        if (clientSize && Number(clientSize) !== buffer.length) {
            return res.status(400).json({ error: 'size 与 data 实际长度不一致' });
        }
        // 只接受 SQLite 文件，防止误传其他内容
        if (buffer.subarray(0, 15).toString('utf8') !== 'SQLite format 3') {
            return res.status(400).json({ error: '不是有效的 SQLite 数据库文件' });
        }

        const result = await store.putSnapshot(req.user.id, {
            baseRevision: Number(baseRevision) || 0,
            data: buffer,
            sha256: digest,
            size: buffer.length,
            device: String(device || '').slice(0, 100),
            clientTime: String(clientTime || '').slice(0, 64),
            maxSnapshots
        });

        res.json({
            revision: result.revision,
            unchanged: !!result.unchanged,
            sha256: digest,
            size: buffer.length,
            updatedAt: new Date().toISOString()
        });
    }));

    // 统一错误处理
    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        if (err.status === 409 && err.server) {
            return res.status(409).json({
                error: '版本冲突：服务器上已有更新的快照',
                server: err.server
            });
        }
        if (err.type === 'entity.too.large') {
            return res.status(413).json({ error: `请求体超过 ${maxUploadMb} MB 限制` });
        }
        if (err.status && err.status < 500) {
            return res.status(err.status).json({ error: err.message });
        }
        console.error(`[${new Date().toISOString()}] 未处理异常`, err);
        res.status(500).json({ error: '服务器内部错误' });
    });

    if (usingDefaultSecret()) {
        console.warn('[warn] 正在使用默认 JWT_SECRET，生产环境请通过环境变量设置随机密钥');
    }

    app.locals.store = store;
    return app;
}
