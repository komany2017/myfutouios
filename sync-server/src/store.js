import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 极简文件存储：不依赖任何数据库，所有数据落在 DATA_DIR 下。
 *
 * data/
 *   users.json                    账号表
 *   users/<userId>/index.json     快照索引（版本号、sha256、大小、时间、历史）
 *   users/<userId>/snapshots/<rev>.db   数据库快照
 *
 * 所有写操作串行化（withLock），写入用临时文件 + rename，避免半截文件。
 */
export class Store {
    constructor(dataDir) {
        this.dir = dataDir;
        this.usersFile = path.join(dataDir, 'users.json');
        this.queue = Promise.resolve();
    }

    async init() {
        await fs.mkdir(this.dir, { recursive: true });
        try {
            await fs.access(this.usersFile);
        } catch {
            await this.writeJSON(this.usersFile, { users: [] });
        }
    }

    /** 串行执行写操作 */
    withLock(fn) {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => {});
        return run;
    }

    async writeJSON(file, value) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
        await fs.rename(tmp, file);
    }

    async readJSON(file, fallback) {
        try {
            return JSON.parse(await fs.readFile(file, 'utf8'));
        } catch (error) {
            if (error.code === 'ENOENT') return fallback;
            throw error;
        }
    }

    userDir(userId) {
        return path.join(this.dir, 'users', userId);
    }

    indexFile(userId) {
        return path.join(this.userDir(userId), 'index.json');
    }

    snapshotFile(userId, revision) {
        return path.join(this.userDir(userId), 'snapshots', `${revision}.db`);
    }

    async listUsers() {
        const data = await this.readJSON(this.usersFile, { users: [] });
        return data.users || [];
    }

    async findUserByUsername(username) {
        const users = await this.listUsers();
        const key = String(username).toLowerCase();
        return users.find(u => u.username.toLowerCase() === key) || null;
    }

    async findUserById(id) {
        const users = await this.listUsers();
        return users.find(u => u.id === id) || null;
    }

    async createUser({ username, passwordHash, allowRegister = true }) {
        return this.withLock(async () => {
            const data = await this.readJSON(this.usersFile, { users: [] });
            if (!allowRegister) {
                const error = new Error('注册已关闭');
                error.status = 403;
                throw error;
            }
            if (data.users.some(u => u.username.toLowerCase() === username.toLowerCase())) {
                const error = new Error('用户名已存在');
                error.status = 409;
                throw error;
            }
            const user = {
                id: `u_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
                username,
                passwordHash,
                createdAt: new Date().toISOString()
            };
            data.users.push(user);
            await this.writeJSON(this.usersFile, data);
            await fs.mkdir(path.join(this.userDir(user.id), 'snapshots'), { recursive: true });
            await this.writeJSON(this.indexFile(user.id), {
                revision: 0,
                sha256: null,
                size: 0,
                updatedAt: null,
                device: null,
                clientTime: null,
                snapshots: []
            });
            return user;
        });
    }

    async getIndex(userId) {
        const index = await this.readJSON(this.indexFile(userId), {
            revision: 0,
            sha256: null,
            size: 0,
            updatedAt: null,
            device: null,
            clientTime: null,
            snapshots: []
        });
        // 容错：索引被手工改坏或旧版本格式缺少 snapshots 时，退化为空历史，避免 500
        if (!Array.isArray(index.snapshots)) index.snapshots = [];
        if (!Number.isFinite(Number(index.revision))) index.revision = 0;
        return index;
    }

    /** 读取某个版本（默认最新）的数据库内容 */
    async readSnapshot(userId, revision) {
        const index = await this.getIndex(userId);
        const target = revision === 'latest' ? index.revision : Number(revision);
        if (!target) return null;
        const file = this.snapshotFile(userId, target);
        try {
            const data = await fs.readFile(file);
            const meta = index.snapshots.find(s => s.revision === target) || null;
            return { revision: target, data, meta };
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    }

    /**
     * 写入新快照。baseRevision 与当前版本不一致时抛 409，由调用方返回冲突。
     * 返回 { revision, unchanged }。
     */
    async putSnapshot(userId, { baseRevision, data, sha256, size, device, clientTime, maxSnapshots = 20 }) {
        return this.withLock(async () => {
            const index = await this.getIndex(userId);
            const base = Number(baseRevision) || 0;
            if (base !== index.revision) {
                const error = new Error('版本冲突');
                error.status = 409;
                error.server = {
                    revision: index.revision,
                    sha256: index.sha256,
                    size: index.size,
                    updatedAt: index.updatedAt,
                    device: index.device
                };
                throw error;
            }
            if (index.revision > 0 && index.sha256 === sha256) {
                return { revision: index.revision, unchanged: true };
            }

            const revision = index.revision + 1;
            const file = this.snapshotFile(userId, revision);
            await fs.mkdir(path.dirname(file), { recursive: true });
            const tmp = `${file}.${process.pid}.tmp`;
            await fs.writeFile(tmp, data);
            await fs.rename(tmp, file);

            const now = new Date().toISOString();
            const next = {
                revision,
                sha256,
                size,
                updatedAt: now,
                device: device || null,
                clientTime: clientTime || null,
                snapshots: [
                    ...index.snapshots,
                    { revision, sha256, size, createdAt: now, device: device || null }
                ]
            };

            // 只保留最近 maxSnapshots 个版本
            while (next.snapshots.length > maxSnapshots) {
                const dropped = next.snapshots.shift();
                await fs.rm(this.snapshotFile(userId, dropped.revision), { force: true });
            }

            await this.writeJSON(this.indexFile(userId), next);
            return { revision, unchanged: false };
        });
    }
}
