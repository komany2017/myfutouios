import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'futou-sync-test-'));
const app = await createApp({ dataDir });

const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

let token = '';
let passed = 0;

async function call(method, url, { body, auth = true, raw = false } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    return { status: res.status, json, text, raw };
}

function ok(name) {
    passed += 1;
    console.log(`  ✓ ${name}`);
}

function sqlitePayload(size = 4096) {
    const head = Buffer.from('SQLite format 3\0', 'binary');
    const body = crypto.randomBytes(size - head.length);
    return Buffer.concat([head, body]);
}

try {
    console.log('同步服务冒烟测试');

    let r = await call('GET', '/healthz', { auth: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    ok('健康检查');

    r = await call('POST', '/api/auth/register', {
        auth: false,
        body: { username: 'tester', password: 'test-password-123' }
    });
    assert.equal(r.status, 201);
    assert.ok(r.json.token);
    token = r.json.token;
    ok('注册并签发 token');

    r = await call('POST', '/api/auth/register', {
        auth: false,
        body: { username: 'Tester', password: 'test-password-123' }
    });
    assert.equal(r.status, 409);
    ok('重复用户名被拒绝');

    const savedToken = token;
    token = '';
    r = await call('POST', '/api/auth/login', {
        auth: false,
        body: { username: 'tester', password: 'wrong-password' }
    });
    assert.equal(r.status, 401);
    ok('错误密码被拒绝');

    r = await call('POST', '/api/auth/login', {
        auth: false,
        body: { username: 'tester', password: 'test-password-123' }
    });
    assert.equal(r.status, 200);
    assert.ok(r.json.token);
    assert.equal(r.json.user.username, 'tester');
    token = r.json.token || savedToken;
    ok('登录成功');

    r = await call('GET', '/api/sync/status');
    assert.equal(r.status, 200);
    assert.equal(r.json.revision, 0);
    ok('初始状态为版本 0');

    const db1 = sqlitePayload();
    const sha1 = crypto.createHash('sha256').update(db1).digest('hex');
    r = await call('PUT', '/api/sync/snapshot', {
        body: {
            baseRevision: 0,
            sha256: sha1,
            size: db1.length,
            device: 'smoke-test',
            clientTime: new Date().toISOString(),
            data: db1.toString('base64')
        }
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.revision, 1);
    ok('首次上传生成版本 1');

    r = await call('PUT', '/api/sync/snapshot', {
        body: { baseRevision: 1, sha256: sha1, size: db1.length, data: db1.toString('base64') }
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.revision, 1);
    assert.equal(r.json.unchanged, true);
    ok('内容未变化时不上新版本');

    const stale = await call('PUT', '/api/sync/snapshot', {
        body: { baseRevision: 0, sha256: sha1, size: db1.length, data: db1.toString('base64') }
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.server.revision, 1);
    ok('过期 baseRevision 返回 409 与服务器版本');

    r = await call('GET', '/api/sync/snapshot');
    assert.equal(r.status, 200);
    assert.equal(r.json.revision, 1);
    assert.equal(r.json.sha256, sha1);
    assert.deepEqual(Buffer.from(r.json.data, 'base64'), db1);
    ok('下载内容与上传一致');

    r = await call('PUT', '/api/sync/snapshot', {
        body: { baseRevision: 1, data: Buffer.from('not a sqlite file').toString('base64') }
    });
    assert.equal(r.status, 400);
    ok('非 SQLite 文件被拒绝');

    r = await call('PUT', '/api/sync/snapshot', {
        body: {
            baseRevision: 1,
            data: db1.toString('base64'),
            sha256: 'deadbeef'
        }
    });
    assert.equal(r.status, 400);
    ok('sha256 不匹配被拒绝');

    r = await call('GET', '/api/sync/status', { auth: false });
    assert.equal(r.status, 401);
    ok('缺少 token 返回 401');

    const db2 = sqlitePayload(8192);
    const sha2 = crypto.createHash('sha256').update(db2).digest('hex');
    r = await call('PUT', '/api/sync/snapshot', {
        body: { baseRevision: 1, sha256: sha2, size: db2.length, data: db2.toString('base64') }
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.revision, 2);
    ok('第二次上传生成版本 2');

    r = await call('GET', '/api/sync/snapshot?revision=1');
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(r.json.data, 'base64'), db1);
    ok('可按版本号取历史快照');

    r = await call('GET', '/api/sync/status');
    assert.equal(r.json.history.length, 2);
    assert.equal(r.json.history[0].revision, 2);
    ok('状态返回历史版本列表');

    console.log(`\n全部通过：${passed} 项`);
} catch (error) {
    console.error('\n测试失败：', error);
    process.exitCode = 1;
} finally {
    server.close();
    await fs.rm(dataDir, { recursive: true, force: true });
}
