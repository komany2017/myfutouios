<template>
  <div class="water-intake-view">
    <!-- 日期选择 -->
    <div class="card">
      <h2 class="card-title">喝水记录</h2>
      <div class="form-group">
        <label for="wi-date">选择日期</label>
        <div class="date-row">
          <input type="date" id="wi-date" v-model="selectedDateInput" @change="loadRecords">
          <div class="date-quicks">
            <button
              type="button"
              class="quick-btn"
              :class="{ active: selectedDate === todayDate }"
              @click="pickDay(0)"
            >今天</button>
            <button
              type="button"
              class="quick-btn"
              :class="{ active: selectedDate === yesterdayDate }"
              @click="pickDay(-1)"
            >昨天</button>
          </div>
        </div>
        <p class="date-hint">日界为早 7:00：0:00–6:59 计入前一天，7:00 及之后计入当天</p>
      </div>
    </div>

    <!-- 手动输入 -->
    <div class="card">
      <h2 class="card-title">{{ editingTotal ? '修改当日总量' : (editingTimestamp ? '修改记录' : '记录喝水') }}</h2>

      <template v-if="editingTotal">
        <div class="form-group">
          <label for="wi-total">当日总量 (ml)</label>
          <input id="wi-total" type="number" inputmode="numeric" v-model.number="totalInput" min="0" placeholder="如 1200">
        </div>
        <p class="date-hint">只调整合计，已有的逐条明细不会被删除；明细合计与合计的差值会记成一条「合计调整」。</p>
      </template>

      <template v-else>
        <div class="form-row">
          <div class="form-group">
            <label for="wi-time">喝水时间</label>
            <input type="time" id="wi-time" v-model="form.time">
          </div>
          <div class="form-group">
            <label for="wi-amount">饮水量 (ml)</label>
            <input type="number" id="wi-amount" v-model.number="form.amount" min="1" placeholder="如 200">
          </div>
        </div>
        <div class="form-group">
          <label for="wi-type">饮水类型</label>
          <select id="wi-type" v-model="form.type">
            <option v-for="t in waterTypes" :key="t" :value="t">{{ t }}</option>
          </select>
        </div>
      </template>

      <div class="form-actions">
        <button type="button" class="primary-button" :disabled="isSaving" @click="editingTotal ? submitTotal() : submitForm()">
          <span class="button-icon">{{ isSaving ? '⏳' : (editingTotal || editingTimestamp ? '✏️' : '💾') }}</span>
          <span>{{ isSaving ? '保存中...' : (editingTotal || editingTimestamp ? '更新' : '记录') }}</span>
        </button>
        <button v-if="editingTotal || editingTimestamp" type="button" class="cancel-button" :disabled="isSaving" @click="cancelEdit">
          <span>取消</span>
        </button>
      </div>

      <transition name="fade">
        <div v-if="message" class="status-bar" :class="'status-' + message.type">
          <span class="status-icon">{{ statusIcon(message.type) }}</span>
          <span>{{ message.text }}</span>
        </div>
      </transition>
    </div>

    <!-- 当日统计 -->
    <div class="card" v-if="records.length">
      <h2 class="card-title">当日统计</h2>
      <div class="stat-total">
        <span class="stat-label">总饮水量</span>
        <span class="stat-value">{{ totalAmount }} <span class="unit">ml</span></span>
      </div>
      <p v-if="adjustTotal" class="stat-note">
        逐条明细合计 {{ detailTotal }} ml · 合计调整 {{ adjustTotal > 0 ? '+' : '' }}{{ adjustTotal }} ml
      </p>
      <div class="type-breakdown">
        <div class="type-row" v-for="s in typeStats" :key="s.type">
          <span class="type-name">{{ s.type }}</span>
          <div class="bar">
            <div class="bar-fill" :style="{ width: s.percent + '%' }"></div>
          </div>
          <span class="type-meta">{{ s.amount }}ml · {{ s.percent }}%</span>
        </div>
      </div>
    </div>

    <!-- 当日记录表 -->
    <div class="card">
      <div class="list-header">
        <h2 class="card-title">当日记录（{{ records.length }} 条）</h2>
      </div>
      <div v-if="!records.length" class="empty-state">当日暂无记录</div>
      <div v-else class="table-wrapper">
        <table class="record-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>饮水量(ml)</th>
              <th>饮水类型</th>
              <th>记录时间戳</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, idx) in sortedRecords" :key="idx" :class="{ 'adjust-row': isAdjust(r) }">
              <td>
                <span v-if="isAdjust(r)" class="adjust-tag">合计调整</span>
                <template v-else>{{ r.time }}</template>
              </td>
              <td>{{ r.amount }}</td>
              <td>{{ isAdjust(r) ? '—' : r.type }}</td>
              <td class="muted">{{ formatStamp(r.timestamp) }}</td>
              <td class="action-cell">
                <button type="button" class="action-btn edit-btn" :disabled="isSaving" @click="editRecord(r)">
                  {{ isAdjust(r) ? '改总量' : '编辑' }}
                </button>
                <button type="button" class="action-btn delete-btn" :disabled="isSaving" @click="deleteRecord(r)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<script>
import {
  saveWaterIntakeToSQLite,
  deleteWaterIntakeFromSQLite,
  getWaterIntakeFromSQLite,
  setDailyWaterTotal,
  isWaterAdjustRow,
  getWaterDate,
  parseRecordDate
} from '../utils/sqliteDb.js';

function shiftDay(dateStr, days) {
  const d = parseRecordDate(dateStr);
  if (!d) return dateStr;
  d.setDate(d.getDate() + days);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
}

export default {
  name: 'WaterIntakeView',
  data() {
    return {
      selectedDate: this.getTodayDate(),
      // 日期是否跟随系统时间自动刷新（用户手动改过日期后置为 false）
      dateAuto: true,
      form: {
        time: this.nowTime(),
        amount: '',
        type: '白开水'
      },
      waterTypes: ['白开水', '矿泉水', '茶', '果汁', '牛奶', '其他'],
      records: [],
      message: null,
      isSaving: false,
      editingTimestamp: null,
      // 「修改当日总量」模式
      editingTotal: false,
      totalInput: ''
    };
  },
  computed: {
    // <input type="date"> 只接受 YYYY-MM-DD，内部统一存 YYYY/MM/DD
    selectedDateInput: {
      get() {
        return String(this.selectedDate || '').replace(/\//g, '-');
      },
      set(val) {
        const v = String(val || '').trim();
        this.selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(v) ? v.replace(/-/g, '/') : '';
        // 用户手动选择日期后，不再自动跟随系统日期
        this.dateAuto = false;
      }
    },
    todayDate() {
      return getWaterDate();
    },
    yesterdayDate() {
      return shiftDay(getWaterDate(), -1);
    },
    detailRows() {
      return this.records.filter(r => !isWaterAdjustRow(r));
    },
    detailTotal() {
      return Math.round(this.detailRows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0));
    },
    adjustTotal() {
      return Math.round(this.records
        .filter(r => isWaterAdjustRow(r))
        .reduce((sum, r) => sum + (Number(r.amount) || 0), 0));
    },
    totalAmount() {
      return Math.round(this.records.reduce((sum, r) => sum + (Number(r.amount) || 0), 0));
    },
    typeStats() {
      const map = {};
      this.detailRows.forEach(r => {
        const t = r.type || '其他';
        if (!map[t]) map[t] = { type: t, amount: 0, count: 0 };
        map[t].amount += Number(r.amount) || 0;
        map[t].count += 1;
      });
      const total = this.detailTotal || 1;
      return Object.values(map)
        .map(s => ({ ...s, percent: Math.round((s.amount / total) * 100) }))
        .sort((a, b) => b.amount - a.amount);
    },
    sortedRecords() {
      // 「合计调整」固定排在最前，其余按时间排
      return [...this.records].sort((a, b) => {
        const aAdjust = isWaterAdjustRow(a) ? '' : '1';
        const bAdjust = isWaterAdjustRow(b) ? '' : '1';
        return (aAdjust + String(a.time)).localeCompare(bAdjust + String(b.time));
      });
    }
  },
  mounted() {
    // 如果从记录页带了 ?date= 过来，优先使用传入的日期
    const qDate = this.$route && this.$route.query && this.$route.query.date;
    if (qDate && /^\d{4}-\d{2}-\d{2}$/.test(String(qDate))) {
      this.selectedDate = String(qDate);
      this.dateAuto = false;
    }
    this.loadRecords();
  },
  watch: {
    selectedDate() {
      // 切换日期时退出编辑模式
      if (this.editingTimestamp || this.editingTotal) {
        this.cancelEdit();
      }
    }
  },
  methods: {
    getTodayDate() {
      // 饮水记录以早 7 点为日界，凌晨 0-7 点归属前一天
      return getWaterDate();
    },
    /** 是否是「合计调整」伪记录 */
    isAdjust(record) {
      return isWaterAdjustRow(record);
    },
    /** 今天 / 昨天 快速切换，offset = 0 为今天，-1 为昨天 */
    pickDay(offset) {
      this.selectedDate = shiftDay(getWaterDate(), offset);
      this.dateAuto = offset === 0;
      this.loadRecords();
    },
    nowTime() {
      const d = new Date();
      const p = n => String(n).padStart(2, '0');
      return `${p(d.getHours())}:${p(d.getMinutes())}`;
    },
    /**
     * 按「早 7:00 日界」确定一条记录归属的记录日
     * - 7:00 及之后：归入所选日期当天
     * - 0:00–6:59：这个时刻有两种可能（所选日期当天凌晨 / 次日凌晨），
     *   取离当前时间更近的那一次，避免把凌晨补记错记到再前一天
     */
    resolveRecordDay(bucketDate, timeStr) {
      const base = parseRecordDate(bucketDate);
      const m = /^(\d{1,2}):(\d{2})/.exec(String(timeStr || '').trim());
      if (!base || !m) return bucketDate;
      const hour = Number(m[1]);
      const minute = Number(m[2]);
      if (hour >= 7) return bucketDate;
      const ownMorning = new Date(base);
      ownMorning.setHours(hour, minute, 0, 0);
      const nextMorning = new Date(base);
      nextMorning.setDate(nextMorning.getDate() + 1);
      nextMorning.setHours(hour, minute, 0, 0);
      const now = Date.now();
      const dOwn = Math.abs(now - ownMorning.getTime());
      const dNext = Math.abs(now - nextMorning.getTime());
      // 更接近次日凌晨 → 属于所选日期本身的凌晨，不用前移
      if (dNext < dOwn) return bucketDate;
      const prev = new Date(base);
      prev.setDate(prev.getDate() - 1);
      const p = n => String(n).padStart(2, '0');
      return `${prev.getFullYear()}/${p(prev.getMonth() + 1)}/${p(prev.getDate())}`;
    },
    async loadRecords() {
      this.records = [];
      this.message = null;
      try {
        const rows = await getWaterIntakeFromSQLite(this.selectedDate);
        this.records = rows.map(r => ({
          date: r.date,
          time: r.time,
          amount: Number(r.amount),
          type: r.type,
          timestamp: r.timestamp
        }));
      } catch (e) {
        console.error(`[${new Date().toISOString()}] 加载喝水记录失败: ${e.message}`);
        this.records = [];
      }
    },
    async submitForm() {
      this.message = null;
      const amount = Number(this.form.amount);
      // 数据验证
      if (!this.form.time) {
        this.message = { type: 'error', text: '请选择喝水时间' };
        return;
      }
      if (isNaN(amount) || amount <= 0) {
        this.message = { type: 'error', text: '饮水量必须为大于0的数字' };
        return;
      }
      // 重复记录检测（编辑时排除自身）
      const dup = this.records.find(r =>
        r.time === this.form.time &&
        Number(r.amount) === amount &&
        r.type === this.form.type &&
        r.timestamp !== this.editingTimestamp
      );
      if (dup) {
        this.message = { type: 'error', text: '该记录已存在（相同时间/饮水量/类型），请勿重复提交' };
        return;
      }

      this.isSaving = true;
      try {
        if (this.editingTimestamp) {
          // 更新模式：按 timestamp 覆盖
          const result = await saveWaterIntakeToSQLite({
            date: this.selectedDate,
            time: this.form.time,
            amount: amount,
            type: this.form.type,
            timestamp: this.editingTimestamp
          });
          if (!result.success) {
            this.message = { type: 'error', text: `更新失败：${result.message}` };
            return;
          }
          const updatedText = `已更新为 ${amount}ml ${this.form.type}`;
          this.cancelEdit();
          await this.loadRecords();
          this.message = { type: 'success', text: updatedText };
          return;
        } else {
          // 新增模式：按「早 7:00 日界」确定归属日期
          // 若日期仍在自动跟随状态，先刷新到当前记录日，避免页面跨 7 点后仍记到前一天
          if (this.dateAuto) {
            const todayBucket = this.getTodayDate();
            if (todayBucket && todayBucket !== this.selectedDate) {
              this.selectedDate = todayBucket;
            }
          }
          const effectiveDate = this.resolveRecordDay(this.selectedDate, this.form.time);
          const timestamp = new Date().toISOString();
          const result = await saveWaterIntakeToSQLite({
            date: effectiveDate,
            time: this.form.time,
            amount: amount,
            type: this.form.type,
            timestamp: timestamp
          });
          if (!result.success) {
            this.message = { type: 'error', text: `保存失败：${result.message}` };
            return;
          }
          if (effectiveDate !== this.selectedDate) {
            // 早于 7:00 的记录归入前一日，同步切换视图日期，保证能看到刚记的这条
            this.message = {
              type: 'success',
              text: `已记录 ${amount}ml ${this.form.type}（7:00 前计入前一日 ${effectiveDate.replace(/\//g, '-')}）`
            };
            this.selectedDate = effectiveDate;
            this.dateAuto = true;
          } else {
            this.message = { type: 'success', text: `已记录 ${amount}ml ${this.form.type}` };
          }
          this.form.amount = '';
          this.form.time = this.nowTime();
        }
        await this.loadRecords();
      } catch (e) {
        console.error(`[${new Date().toISOString()}] 保存喝水记录失败: ${e.message}`);
        this.message = { type: 'error', text: `保存失败：${e.message}` };
      } finally {
        this.isSaving = false;
      }
    },
    editRecord(record) {
      this.message = null;
      // 「合计调整」没有具体时刻，改为编辑当日总量
      if (isWaterAdjustRow(record)) {
        this.editTotal();
        return;
      }
      // 进入编辑模式，填充表单
      this.editingTotal = false;
      this.editingTimestamp = record.timestamp;
      this.form.time = record.time;
      this.form.amount = record.amount;
      this.form.type = record.type;
      // 滚动到表单区域
      this.$el.querySelector('.card-title').scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
    /** 进入「修改当日总量」模式 */
    editTotal() {
      this.editingTotal = true;
      this.editingTimestamp = null;
      this.totalInput = this.totalAmount;
      this.message = null;
      this.$el.querySelector('.card-title').scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
    /** 保存当日总量：只补差额，不动逐条明细 */
    async submitTotal() {
      this.message = null;
      const total = Number(this.totalInput);
      if (!Number.isFinite(total) || total < 0) {
        this.message = { type: 'error', text: '总量必须是不小于 0 的数字' };
        return;
      }
      this.isSaving = true;
      try {
        const result = await setDailyWaterTotal(this.selectedDate, total);
        if (!result.success) {
          this.message = { type: 'error', text: `保存失败：${result.message}` };
          return;
        }
        this.cancelEdit();
        await this.loadRecords();
        this.message = {
          type: 'success',
          text: total > 0
            ? `已将 ${this.selectedDate.replace(/\//g, '-')} 的总量调整为 ${total}ml，明细已保留`
            : `已清空 ${this.selectedDate.replace(/\//g, '-')} 的喝水记录`
        };
      } catch (e) {
        console.error(`[${new Date().toISOString()}] 保存当日喝水总量失败: ${e.message}`);
        this.message = { type: 'error', text: `保存失败：${e.message}` };
      } finally {
        this.isSaving = false;
      }
    },
    cancelEdit() {
      // 退出编辑模式，重置表单
      this.editingTimestamp = null;
      this.editingTotal = false;
      this.totalInput = '';
      this.form.amount = '';
      this.form.time = this.nowTime();
      this.form.type = '白开水';
      this.message = null;
    },
    async deleteRecord(record) {
      const isAdjust = isWaterAdjustRow(record);
      const label = isAdjust
        ? `「合计调整」${record.amount}ml`
        : `${record.time} 的 ${record.amount}ml ${record.type}`;
      if (!confirm(`确定删除 ${label} 记录？`)) {
        return;
      }
      this.isSaving = true;
      this.message = null;
      try {
        const result = await deleteWaterIntakeFromSQLite(record.timestamp);
        if (!result.success) {
          this.message = { type: 'error', text: `删除失败：${result.message}` };
          return;
        }

        // 如果正在编辑被删除的记录，取消编辑
        if (this.editingTimestamp === record.timestamp || (isAdjust && this.editingTotal)) {
          this.cancelEdit();
        }
        await this.loadRecords();
        this.message = { type: 'success', text: isAdjust ? '已删除合计调整记录' : `已删除 ${record.time} 的记录` };
      } catch (e) {
        console.error(`[${new Date().toISOString()}] 删除喝水记录失败: ${e.message}`);
        this.message = { type: 'error', text: `删除失败：${e.message}` };
      } finally {
        this.isSaving = false;
      }
    },
    formatStamp(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (isNaN(d)) return iso;
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    },
    statusIcon(type) {
      return { success: '✓', error: '✗', warn: '⚠', info: '⏳' }[type] || '';
    }
  }
};
</script>

<style scoped>
.date-hint {
  margin: 6px 0 0;
  font-size: 12px;
  color: #8a9099;
  line-height: 1.4;
}

.date-row {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.date-row input[type="date"] {
  flex: 1;
  min-width: 140px;
}
.date-quicks {
  display: flex;
  gap: 8px;
}
.quick-btn {
  border: 1.5px solid #dfe6ee;
  background: #fff;
  color: #4a5160;
  border-radius: 10px;
  padding: 10px 14px;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s ease;
}
.quick-btn.active {
  border-color: #2980b9;
  background: #eaf2f8;
  color: #2980b9;
}

.stat-note {
  margin: -8px 0 16px;
  font-size: 12px;
  color: #7f8c8d;
}

.adjust-tag {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 8px;
  background: #eef1f6;
  color: #5a6472;
  font-size: 12px;
  font-weight: 600;
}
.adjust-row td {
  background: #fafbfd;
  color: #5a6472;
}

.water-intake-view {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.card {
  background: #ffffff;
  border-radius: 16px;
  padding: 22px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.06);
}

.card-title {
  margin: 0 0 14px;
  font-size: 19px;
  color: #2c3e50;
  font-weight: 700;
}

.form-row {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
}
.form-group {
  flex: 1;
  display: flex;
  flex-direction: column;
  margin-bottom: 14px;
  min-width: 140px;
}
.form-group label {
  margin-bottom: 8px;
  font-weight: 600;
  color: #34495e;
  font-size: 14px;
}
.form-group input,
.form-group select {
  padding: 12px 14px;
  border: 2px solid #e0e6ed;
  border-radius: 12px;
  font-size: 15px;
  color: #2c3e50;
  background: #fff;
  transition: border-color 0.2s ease;
}
.form-group input:focus,
.form-group select:focus {
  outline: none;
  border-color: #2980b9;
}

.primary-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: linear-gradient(135deg, #2980b9, #1f6fa0);
  color: #fff;
  border: none;
  border-radius: 12px;
  padding: 11px 22px;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  transition: transform 0.15s ease, opacity 0.15s ease;
}
.primary-button:hover:not(:disabled) { transform: translateY(-1px); }
.primary-button:disabled { opacity: 0.5; cursor: not-allowed; }

.form-actions {
  display: flex;
  gap: 10px;
}

.cancel-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: #ecf0f1;
  color: #34495e;
  border: 1.5px solid #bdc3c7;
  border-radius: 12px;
  padding: 11px 22px;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  transition: transform 0.15s ease, opacity 0.15s ease;
}
.cancel-button:hover:not(:disabled) { transform: translateY(-1px); border-color: #95a5a6; }
.cancel-button:disabled { opacity: 0.5; cursor: not-allowed; }

.action-cell {
  white-space: nowrap;
  display: flex;
  gap: 6px;
}
.action-btn {
  border: none;
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.15s ease, transform 0.15s ease;
}
.action-btn:hover:not(:disabled) { opacity: 0.85; transform: translateY(-1px); }
.action-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.edit-btn {
  background: #eaf2f8;
  color: #2980b9;
}
.delete-btn {
  background: #fdecea;
  color: #e74c3c;
}

.status-bar {
  margin-top: 14px;
  padding: 10px 14px;
  border-radius: 10px;
  font-size: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.status-icon { font-weight: 700; }
.status-success { background: #e8f6ef; color: #27ae60; }
.status-error   { background: #fdecea; color: #e74c3c; }
.status-warn    { background: #fff8e1; color: #f39c12; }
.status-info    { background: #eaf2f8; color: #2980b9; }

.stat-total {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 14px;
  background: linear-gradient(135deg, #eaf2f8, #f4f9fc);
  border-radius: 12px;
  margin-bottom: 16px;
}
.stat-label { font-size: 14px; color: #34495e; font-weight: 600; }
.stat-value { font-size: 26px; color: #2980b9; font-weight: 700; }
.unit { font-size: 14px; color: #2980b9; }

.type-breakdown {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.type-row {
  display: grid;
  grid-template-columns: 70px 1fr auto;
  align-items: center;
  gap: 10px;
}
.type-name { font-size: 13px; color: #34495e; font-weight: 600; }
.bar {
  height: 10px;
  background: #ecf0f1;
  border-radius: 6px;
  overflow: hidden;
}
.bar-fill {
  height: 100%;
  background: linear-gradient(90deg, #2980b9, #1f6fa0);
  border-radius: 6px;
  transition: width 0.4s ease;
}
.type-meta { font-size: 12px; color: #7f8c8d; white-space: nowrap; }

.list-header { margin-bottom: 12px; }
.table-wrapper {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}
.record-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  min-width: 520px;
}
.record-table th,
.record-table td {
  padding: 10px 12px;
  text-align: left;
  border-bottom: 1px solid #ecf0f1;
  white-space: nowrap;
}
.record-table th {
  background: #f5f7fa;
  color: #34495e;
  font-weight: 600;
}
.muted { color: #95a5a6; font-size: 12px; }

.empty-state {
  text-align: center;
  color: #95a5a6;
  padding: 20px;
  font-size: 14px;
}

.fade-enter-active, .fade-leave-active { transition: opacity 0.3s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }

@media (max-width: 600px) {
  .card { padding: 16px; }
  .form-row { flex-direction: column; }
  .type-row { grid-template-columns: 60px 1fr; }
  .type-meta { grid-column: 2; }
}
</style>
