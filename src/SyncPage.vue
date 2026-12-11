<template>
  <div class="sync-page">
    <header class="head">
      <h1>云端同步</h1>
      <p class="sub">可选功能：把本机数据库手动备份到你自己的服务器，或从服务器取回</p>
    </header>

    <div class="tip">
      本机 SQLite 始终是唯一数据源。只有你点「上传」或「恢复」时才会联网；服务器上保存的是整库快照，不会逐条上传记录。
    </div>

    <section v-if="!loggedIn" class="card">
      <div class="card-title">连接服务器</div>
      <label class="field">
        <span>服务器地址</span>
        <input v-model="server" type="url" inputmode="url" placeholder="http://140.143.240.202:9011" />
      </label>
      <label class="field">
        <span>账号</span>
        <input v-model="username" type="text" autocomplete="username" placeholder="用于同步的账号" />
      </label>
      <label class="field">
        <span>密码</span>
        <input v-model="password" type="password" autocomplete="current-password" placeholder="账号密码" />
      </label>
      <button type="button" class="btn primary" :disabled="busy" @click="doLogin">
        {{ busy ? '连接中…' : '登录' }}
      </button>
      <div class="hint">账号由服务器管理员创建，App 内不提供注册。</div>
    </section>

    <template v-else>
      <section class="card">
        <div class="card-title">连接状态</div>
        <div class="info">
          <div><span>服务器</span><b class="ellipsis">{{ config.server }}</b></div>
          <div><span>账号</span><b>{{ config.username }}</b></div>
        </div>
        <button type="button" class="btn plain" :disabled="busy" @click="refresh">
          {{ busy ? '刷新中…' : '刷新服务器状态' }}
        </button>
      </section>

      <section class="card">
        <div class="card-title">服务器上的数据</div>
        <div v-if="remote" class="info">
          <div><span>版本</span><b>{{ remote.revision === 0 ? '尚无数据' : `第 ${remote.revision} 版` }}</b></div>
          <div v-if="remote.updatedAt"><span>更新时间</span><b>{{ fmtTime(remote.updatedAt) }}</b></div>
          <div v-if="remote.size"><span>大小</span><b>{{ Math.round(remote.size / 1024) }} KB</b></div>
          <div v-if="remote.device"><span>来源设备</span><b>{{ remote.device }}</b></div>
          <div><span>本机上次同步</span><b>{{ config.lastSyncAt ? `第 ${config.lastRevision} 版 · ${fmtTime(config.lastSyncAt)}` : '从未同步' }}</b></div>
        </div>
        <div v-else class="hint">尚未获取服务器状态</div>
      </section>

      <section class="card">
        <div class="card-title">上传本机数据</div>
        <button type="button" class="btn primary" :disabled="busy" @click="upload">
          {{ busy ? '处理中…' : '上传本机数据库到服务器' }}
        </button>
        <div class="hint">先把本机库的新版本覆盖到服务器，用于换机前备份。</div>
      </section>

      <section class="card">
        <div class="card-title">从服务器恢复</div>
        <button type="button" class="btn danger" :disabled="busy" @click="download">
          用服务器数据覆盖本机
        </button>
        <div class="hint">恢复前会自动把当前库另存一份到应用文件目录的「备份」下，但仍建议先上传一次。</div>
      </section>

      <section class="card">
        <button type="button" class="btn plain" :disabled="busy" @click="logout">退出登录</button>
      </section>
    </template>

    <section v-if="messages.length" class="card">
      <div class="card-title">操作结果</div>
      <div v-for="(m, i) in messages" :key="i" class="msg" :class="m.type">{{ m.text }}</div>
    </section>
  </div>
</template>

<script>
import { Filesystem } from '@capacitor/filesystem';
import { initSQLite, checkpointSQLite, DB_FILE_NAME } from './utils/sqliteDb.js';
import {
  IS_NATIVE,
  PLATFORM_LABEL,
  getExportDirectory,
  locateDatabaseFile
} from './utils/nativePlatform.js';
import {
  DEFAULT_SERVER,
  SyncError,
  loadConfig,
  saveConfig,
  clearAuth,
  normalizeServer,
  login,
  fetchStatus,
  pushSnapshot,
  pullSnapshot
} from './utils/syncClient.js';

const DEVICE_KEY = 'futou_sync_device_id';

function deviceLabel() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = Math.random().toString(36).slice(2, 6).toUpperCase();
    localStorage.setItem(DEVICE_KEY, id);
  }
  return `${PLATFORM_LABEL}-${id}`;
}

export default {
  name: 'SyncPage',
  data() {
    const config = loadConfig();
    return {
      config,
      server: config.server || DEFAULT_SERVER,
      username: config.username || '',
      password: '',
      remote: null,
      busy: false,
      messages: []
    };
  },
  computed: {
    loggedIn() {
      return !!(this.config.token && this.config.server);
    }
  },
  created() {
    if (!IS_NATIVE) this.log('网页端无法读写本机数据库，请在手机 App 内使用同步', 'warn');
    if (this.loggedIn) this.refresh();
  },
  methods: {
    log(text, type = 'ok') {
      this.messages.push({ text, type });
    },
    fmtTime(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    },
    async doLogin() {
      const server = normalizeServer(this.server);
      if (!server) return this.log('请填写服务器地址', 'err');
      if (!this.username.trim()) return this.log('请填写账号', 'err');
      if (!this.password) return this.log('请填写密码', 'err');
      this.busy = true;
      this.messages = [];
      try {
        const data = await login(server, this.username.trim(), this.password);
        this.config = saveConfig({ server, username: this.username.trim(), token: data.token, lastRevision: null, lastSyncAt: '' });
        this.server = server;
        this.password = '';
        this.log(`登录成功：${data.user?.username || this.username}`);
        await this.refresh();
      } catch (error) {
        this.log(`登录失败：${error.message}`, 'err');
      } finally {
        this.busy = false;
      }
    },
    logout() {
      this.config = clearAuth();
      this.remote = null;
      this.messages = [];
      this.log('已退出登录，本机数据不受影响');
    },
    async refresh() {
      this.busy = true;
      try {
        this.remote = await fetchStatus(this.config.server, this.config.token);
      } catch (error) {
        if (error.status === 401) {
          this.config = clearAuth();
          this.log('登录已失效，请重新登录', 'warn');
        } else {
          this.log(`获取状态失败：${error.message}`, 'err');
        }
      } finally {
        this.busy = false;
      }
    },
    async upload() {
      if (!IS_NATIVE) return this.log('请在手机 App 内使用同步', 'err');
      this.busy = true;
      this.messages = [];
      try {
        const status = await fetchStatus(this.config.server, this.config.token);
        this.remote = status;
        let base = this.config.lastRevision;

        if (base === null || base !== status.revision) {
          const remoteDesc = status.revision === 0
            ? '服务器上还没有数据'
            : `服务器上已有第 ${status.revision} 版（${this.fmtTime(status.updatedAt)}，来自 ${status.device || '未知设备'}）`;
          const ok = confirm(`${remoteDesc}。\n\n继续上传会用本机数据覆盖服务器上的版本，确定继续？`);
          if (!ok) {
            this.log('已取消上传', 'warn');
            return;
          }
          base = status.revision;
        }

        const result = await this.pushSnapshotWithRetry(base);
        this.config = saveConfig({ lastRevision: result.revision, lastSyncAt: new Date().toISOString() });
        this.log(result.unchanged
          ? `本机数据与服务器一致，未产生新版本（第 ${result.revision} 版）`
          : `上传成功：第 ${result.revision} 版，${Math.round(result.localSize / 1024)} KB`);
        await this.refresh();
      } catch (error) {
        this.log(`上传失败：${error.message}`, 'err');
      } finally {
        this.busy = false;
      }
    },
    async pushSnapshotWithRetry(baseRevision) {
      try {
        return await pushSnapshot({
          server: this.config.server,
          token: this.config.token,
          baseRevision,
          device: deviceLabel()
        });
      } catch (error) {
        if (error.status === 409 && error.payload?.server) {
          const s = error.payload.server;
          const ok = confirm(`上传时发现服务器已被更新到第 ${s.revision} 版（${this.fmtTime(s.updatedAt)}，来自 ${s.device || '未知设备'}）。\n\n点「确定」用本机数据覆盖这个新版本，点「取消」先下载服务器数据。`);
          if (!ok) throw new SyncError('已取消：服务器版本较新，建议先恢复');
          return pushSnapshot({
            server: this.config.server,
            token: this.config.token,
            baseRevision: s.revision,
            device: deviceLabel()
          });
        }
        throw error;
      }
    },
    async download() {
      if (!IS_NATIVE) return this.log('请在手机 App 内使用同步', 'err');
      const revision = this.remote?.revision || 'latest';
      if (revision === 0) return this.log('服务器上还没有可恢复的数据，请先上传', 'warn');

      const ok = confirm(`将从服务器下载第 ${revision} 版数据库，覆盖本机全部记录。\n\n当前数据会被替换（会先自动另存一份备份）。确定继续？`);
      if (!ok) return;

      this.busy = true;
      this.messages = [];
      try {
        await this.backupBeforeRestore();
        const result = await pullSnapshot({
          server: this.config.server,
          token: this.config.token,
          revision
        });
        this.config = saveConfig({ lastRevision: result.revision, lastSyncAt: new Date().toISOString() });
        this.log(`恢复成功：第 ${result.revision} 版，${Math.round(result.size / 1024)} KB`);
        this.log('应用即将重新加载以生效…', 'warn');
        setTimeout(() => window.location.reload(), 1400);
      } catch (error) {
        this.log(`恢复失败：${error.message}`, 'err');
        this.busy = false;
      }
    },
    async backupBeforeRestore() {
      try {
        await initSQLite();
        await checkpointSQLite();
        const loc = await locateDatabaseFile(DB_FILE_NAME);
        const src = await Filesystem.readFile({ path: loc.path, directory: loc.directory });
        const d = new Date();
        const p = n => String(n).padStart(2, '0');
        const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
        const target = `备份/恢复前_${stamp}.db`;
        await Filesystem.writeFile({
          path: target,
          data: src.data,
          directory: getExportDirectory(),
          recursive: true
        });
        this.log(`已备份当前数据库：应用文件目录/${target}`);
      } catch (error) {
        this.log(`恢复前自动备份失败：${error.message}`, 'warn');
      }
    }
  }
};
</script>

<style scoped>
.sync-page {
  min-height: 100vh;
  background: #f2f4f7;
  padding: 16px 14px 40px;
  box-sizing: border-box;
}
.head h1 {
  margin: 0;
  font-size: 20px;
  color: #1f2a37;
}
.head .sub {
  margin: 4px 0 14px;
  font-size: 12px;
  color: #6b7280;
  line-height: 1.5;
}
.tip {
  background: #eef4ff;
  border: 1px solid #c7d7fe;
  color: #1e40af;
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.6;
  margin-bottom: 14px;
}
.card {
  background: #fff;
  border-radius: 12px;
  padding: 14px;
  margin-bottom: 12px;
  box-shadow: 0 1px 3px rgba(16, 24, 40, 0.06);
}
.card-title {
  font-size: 14px;
  font-weight: 600;
  color: #374151;
  margin-bottom: 10px;
}
.field {
  display: block;
  margin-bottom: 10px;
}
.field span {
  display: block;
  font-size: 12px;
  color: #6b7280;
  margin-bottom: 6px;
}
.field input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  padding: 9px 10px;
  font-size: 13px;
  color: #111827;
  background: #fafafa;
}
.btn {
  width: 100%;
  padding: 11px 0;
  border-radius: 8px;
  border: 1px solid #d1d5db;
  background: #fff;
  color: #374151;
  font-size: 14px;
}
.btn.primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #fff;
}
.btn.danger {
  background: #fff;
  border-color: #fca5a5;
  color: #b91c1c;
}
.btn.plain {
  background: #f2f4f7;
  border-color: #dfe3e8;
  color: #374151;
  margin-top: 8px;
}
.btn:disabled {
  opacity: 0.6;
}
.hint {
  margin-top: 8px;
  font-size: 11px;
  line-height: 1.5;
  color: #6b7280;
}
.msg {
  font-size: 13px;
  padding: 8px 10px;
  border-radius: 8px;
  margin-bottom: 6px;
  word-break: break-all;
}
.msg.ok {
  background: #ecfdf5;
  color: #047857;
}
.msg.warn {
  background: #fffbeb;
  color: #b45309;
}
.msg.err {
  background: #fef2f2;
  color: #b91c1c;
}
.info div {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  padding: 4px 0;
}
.info span {
  color: #6b7280;
  flex: none;
}
.info b {
  color: #111827;
  font-weight: 500;
  text-align: right;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
