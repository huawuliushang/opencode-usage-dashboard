/* global Vue, echarts */
const { createApp, reactive, computed, onMounted, nextTick, toRefs, watch } = Vue;

const DEFAULT_TZ_OFFSET = 480;

function formatUsd(v) {
  if (v === null || v === undefined || v === '') return '-';
  const n = Number(v);
  if (!Number.isFinite(n)) return '-';
  if (n === 0) return '$0';
  if (Math.abs(n) < 0.01) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(4)}`;
}

function formatInt(v) {
  if (v === null || v === undefined || v === '') return '-';
  const n = Number(v);
  if (!Number.isFinite(n)) return '-';
  return n.toLocaleString('zh-CN');
}

function formatCompact(v) {
  if (v === null || v === undefined || v === '') return '-';
  const n = Number(v);
  if (!Number.isFinite(n)) return '-';
  if (Math.abs(n) >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (Math.abs(n) >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatMs(v) {
  if (v === null || v === undefined || v === '') return '-';
  const n = Number(v);
  if (!Number.isFinite(n)) return '-';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(2)} s`;
}

const CHART_THEMES = {
  default: {
    name: '经典',
    primary: '#3B6EF6',
    accounts: ['#5B8FF9', '#61DDAA', '#F6BD16', '#7262FD', '#F6903D', '#008685'],
    models: ['#78D3F8', '#65789B', '#F08BB4', '#FF9D4D', '#9270CA', '#5AD8A6', '#FFC75F', '#B6A2DE'],
  },
  cool: {
    name: '海盐',
    primary: '#2F80ED',
    accounts: ['#1E88E5', '#00ACC1', '#43A047', '#8E24AA', '#00897B', '#5E72E4'],
    models: ['#64B5F6', '#4DD0E1', '#81C784', '#BA68C8', '#4FC3F7', '#9575CD', '#7986CB', '#26A69A'],
  },
  warm: {
    name: '日落',
    primary: '#F4511E',
    accounts: ['#E53935', '#FB8C00', '#F9A825', '#D81B60', '#8E24AA', '#8D6E63'],
    models: ['#FF8A65', '#FFB74D', '#FFD54F', '#F06292', '#BA68C8', '#FF7043', '#A1887F', '#FFCC80'],
  },
  vivid: {
    name: '霓虹',
    primary: '#D500F9',
    accounts: ['#00BCD4', '#FF4081', '#FFC107', '#00C853', '#7C4DFF', '#FF9100'],
    models: ['#E040FB', '#448AFF', '#FFD600', '#00E676', '#FF5252', '#00E5FF', '#FFAB40', '#651FFF'],
  },
  pastel: {
    name: '莫兰迪',
    primary: '#5E7487',
    accounts: ['#6F8499', '#7E946F', '#B88763', '#8B7E99', '#A66B6B', '#5F7C7C'],
    models: ['#A8B8C8', '#A9BFA0', '#D4B08C', '#B3A8C9', '#C99A9A', '#8FB3B3', '#D8C3A5', '#9BAEBF'],
  },
  nord: {
    name: '极地',
    primary: '#BF616A',
    accounts: ['#5E81AC', '#88C0D0', '#A3BE8C', '#D08770', '#B48EAD', '#8FBCBB'],
    models: ['#6D8EAE', '#9FC3D9', '#B8CBA0', '#E3B08A', '#C9A3C0', '#A8CFC9', '#F0D79B', '#7E93AE'],
  },
  candy: {
    name: '糖果',
    primary: '#8B5CF6',
    accounts: ['#F472B6', '#38BDF8', '#FBBF24', '#34D399', '#C084FC', '#FB7185'],
    models: ['#F9A8D4', '#7DD3FC', '#FDE047', '#6EE7B7', '#D8B4FE', '#FDA4AF', '#A5B4FC', '#67E8F9'],
  },
};
const DEFAULT_CHART_THEME = 'default';
const CHART_THEME_STORAGE_KEY = 'opencode-usage.chart-theme.v1';
const CHART_THEME_OPTIONS = Object.entries(CHART_THEMES).map(([key, theme]) => ({
  key,
  name: theme.name,
  preview: [theme.primary, theme.accounts[0], theme.accounts[1], theme.models[0], theme.models[1]],
}));
const COLOR_STORAGE_KEY = 'opencode-usage.colors.v1';
const THEME_STORAGE_KEY = 'opencode-usage.theme.v1';

function readStoredTheme() {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

function readStoredChartTheme() {
  try {
    const v = localStorage.getItem(CHART_THEME_STORAGE_KEY);
    return CHART_THEMES[v] ? v : DEFAULT_CHART_THEME;
  } catch {
    return DEFAULT_CHART_THEME;
  }
}

function systemTheme() {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(preference) {
  const resolved = preference === 'auto' ? systemTheme() : preference;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  return resolved;
}

function chartTheme() {
  const style = getComputedStyle(document.documentElement);
  const v = (name) => style.getPropertyValue(name).trim();
  return {
    text: v('--text'),
    muted: v('--muted'),
    axis: v('--border'),
    split: v('--border'),
    panel: v('--panel'),
    tooltipBg: v('--panel'),
    tooltipBorder: v('--border'),
    tooltipText: v('--text'),
  };
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

// richText 提示框画在 canvas 内，长文案会被图表边界裁掉；HTML + appendToBody 才能溢出面板显示。
function tooltipBase(t, extra) {
  return {
    renderMode: 'html',
    appendToBody: true,
    confine: true,
    backgroundColor: t.tooltipBg,
    borderColor: t.tooltipBorder,
    borderWidth: 1,
    padding: [8, 10],
    textStyle: { color: t.tooltipText, fontSize: 12 },
    extraCssText: 'max-width:min(360px,80vw);white-space:normal;word-break:break-word;line-height:1.7;border-radius:10px;box-shadow:0 10px 28px rgba(15,23,42,.22);',
    ...extra,
  };
}

function normalizeHex(value) {
  const v = String(value ?? '').trim();
  if (/^#[0-9a-f]{3}$/i.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`.toUpperCase();
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toUpperCase() : null;
}

function sanitizeColorMap(source) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const [key, value] of Object.entries(source)) {
    const color = normalizeHex(value);
    if (color) out[String(key)] = color;
  }
  return out;
}

function readStoredColors() {
  const fallback = { primary: '', accounts: {}, models: {} };
  try {
    const data = JSON.parse(localStorage.getItem(COLOR_STORAGE_KEY) || 'null');
    if (!data || typeof data !== 'object') return fallback;
    return {
      primary: normalizeHex(data.primary) || '',
      accounts: sanitizeColorMap(data.accounts),
      models: sanitizeColorMap(data.models),
    };
  } catch {
    return fallback;
  }
}

const app = createApp({
  setup() {
    const state = reactive({
      meta: { accounts: [], models: [], dateRange: { totalLogs: 0 }, timezone: { offsetMinutes: DEFAULT_TZ_OFFSET }, colorDefaults: { accounts: {}, models: {} } },
      health: { authStatus: 'unknown', logsCoveredUntil: null, gapMinutes: null, backfill: null, scheduler: {}, totalLogs: 0 },
      filters: { preset: 'today', customFrom: '', customTo: '', specificDate: '', accounts: [], model: '', category: 'inference', outcome: 'succeeded', q: '' },
      activeTab: 'dashboard',
      theme: readStoredTheme(),
      chartTheme: readStoredChartTheme(),
      autoRefresh: true,
      loading: false,
      clock: 0,
      summary: {},
      tsGroupBy: 'account',
      tsData: null,
      modelCost: [],
      colorOverrides: readStoredColors(),
      colorSyncState: 'idle',
      colorSyncError: '',
      colorSyncAt: null,
      statusBreakdown: [],
      costShare: [],
      tokenShare: [],
      logs: { items: [], total: 0, page: 1, pageSize: 50, pageCount: 1, sort: 'started_at', order: 'desc' },
      status: { snapshot: null },
      statusHistory: [],
      accountsData: { accounts: [] },
      authStatus: { cookie: {} },
      cookieInput: '',
      cookieError: '',
      cookieOk: '',
      cookiePreview: null,
      parsingCookie: false,
      settingsMessage: '',
      savingCookie: false,
      backfill: { active: null, last: null },
      backfillHistory: [],
      gaps: [],
      detail: { open: false, data: null },
    });

    const charts = {};
    const tzOffset = () => Number(state.meta.timezone?.offsetMinutes ?? DEFAULT_TZ_OFFSET);

    function fmtTime(v) {
      if (v === null || v === undefined || v === '') return '-';
      let ms;
      if (typeof v === 'number') ms = v;
      else {
        const parsed = Date.parse(v);
        ms = Number.isFinite(parsed) ? parsed : null;
      }
      if (!ms) return '-';
      return new Date(ms + tzOffset() * 60_000).toISOString().replace('T', ' ').slice(0, 19);
    }

    function pretty(v) {
      if (v === null || v === undefined) return '';
      if (typeof v === 'string') return v;
      try {
        return JSON.stringify(v, null, 2);
      } catch {
        return String(v);
      }
    }

    const DAY = 86_400_000;

    function todayLocalStr() {
      return new Date(Date.now() + tzOffset() * 60_000).toISOString().slice(0, 10);
    }

    function localDayStart(dateStr) {
      const [y, m, d] = String(dateStr).split('-').map(Number);
      if (!y || !m || !d) return null;
      return Date.UTC(y, m - 1, d) - tzOffset() * 60_000;
    }

    function range() {
      const now = Date.now();
      const p = state.filters.preset;

      if (p === 'custom') {
        const from = state.filters.customFrom ? new Date(state.filters.customFrom).getTime() : now - DAY;
        const to = state.filters.customTo ? new Date(state.filters.customTo).getTime() : now;
        return { from, to };
      }
      if (p === 'today') {
        return { from: localDayStart(todayLocalStr()), to: now };
      }
      if (p === 'yesterday') {
        const start = localDayStart(todayLocalStr()) - DAY;
        return { from: start, to: start + DAY - 1 };
      }
      if (p === 'date') {
        const start = localDayStart(state.filters.specificDate || todayLocalStr());
        return { from: start, to: start + DAY - 1 };
      }
      if (p === '7d') {
        const start = localDayStart(todayLocalStr()) - 6 * DAY;
        return { from: start, to: now };
      }
      if (p === '30d') {
        const start = localDayStart(todayLocalStr()) - 29 * DAY;
        return { from: start, to: now };
      }
      return { from: now - 24 * 3_600_000, to: now };
    }

    const presetNames = {
      today: '今天',
      yesterday: '昨天',
      '24h': '最近 24 小时',
      '7d': '最近 7 天',
      '30d': '最近 30 天',
      date: '指定日期',
      custom: '自定义区间',
    };

    const rangeLabel = computed(() => {
      void state.clock; // 让时间范围随刷新更新
      const { from, to } = range();
      const name = presetNames[state.filters.preset] || '';
      return `${name} · ${formatTimePart(from)} ~ ${formatTimePart(to)}`;
    });

    function formatTimePart(ts) {
      return new Date(ts + tzOffset() * 60_000).toISOString().replace('T', ' ').slice(5, 16);
    }

    function onPresetChange() {
      if (state.filters.preset === 'date' && !state.filters.specificDate) {
        state.filters.specificDate = todayLocalStr();
      }
      loadActiveTab();
    }

    function queryParams(extra = {}) {
      const { from, to } = range();
      const p = new URLSearchParams();
      p.set('from', String(from));
      p.set('to', String(to));
      p.set('category', state.filters.category || 'inference');
      if (state.filters.model) p.set('model', state.filters.model);
      if (state.filters.outcome) p.set('outcome', state.filters.outcome);
      else p.set('outcome', 'all');
      if (state.filters.q) p.set('q', state.filters.q);
      for (const a of state.filters.accounts) p.append('account', a);
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
      }
      return p;
    }

    async function api(path, params) {
      const url = params ? `${path}?${params.toString()}` : path;
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`${res.status} ${text.slice(0, 200)}`);
      }
      return res.json();
    }

    function chart(id) {
      const el = document.getElementById(id);
      if (!el) return null;
      if (!charts[id]) charts[id] = echarts.init(el);
      return charts[id];
    }

    function resizeCharts() {
      for (const c of Object.values(charts)) c.resize();
      if (state.costShare.length || state.tokenShare.length) {
        renderCostDonut(state.costShare);
        renderTokenDonut(state.tokenShare);
      }
    }

    const accountSummary = computed(() => {
      if (!state.filters.accounts.length) return '全部账号';
      const names = state.filters.accounts.map(
        (id) => state.meta.accounts.find((a) => a.id === id)?.name || id,
      );
      return names.length > 2 ? `已选 ${names.length} 个` : names.join('、');
    });

    const healthClass = computed(() => {
      if (state.health.authStatus === 'expired') return 'bad';
      if (state.health.gapMinutes != null && state.health.gapMinutes > 15) return 'warn';
      return 'ok';
    });

    const healthText = computed(() => {
      if (state.health.authStatus === 'expired') return '登录已过期';
      if (state.health.gapMinutes != null && state.health.gapMinutes > 15) return '数据延迟';
      return '同步正常';
    });

    const backfillText = computed(() => {
      const b = state.health.backfill;
      if (!b) return '';
      const total = Math.max(1, (b.gapTo || 0) - (b.gapFrom || 0));
      const done = Math.max(0, (b.cursorFrom || 0) - (b.gapFrom || 0));
      return `${b.status} ${Math.round((done / total) * 100)}% · ${formatInt(b.recordsDone)} 条`;
    });

    const statusMeters = computed(() => {
      const s = state.status.snapshot;
      if (!s) return [];
      return [
        { key: 'fiveHour', label: '5 小时窗口', ...s.meters.fiveHour },
        { key: 'week', label: '周窗口', ...s.meters.week },
        { key: 'month', label: '月窗口', ...s.meters.month },
      ].map((m) => ({ ...m, pct: Math.min(100, Math.round((m.pct || 0) * 1000) / 10) }));
    });

    const exportUrl = computed(() => `/api/export.csv?${queryParams().toString()}`);

    const backfillPct = computed(() => {
      const b = state.backfill.active;
      if (!b) return 0;
      const total = Math.max(1, b.gap_to - b.gap_from);
      return Math.min(100, Math.round(((b.cursor_from - b.gap_from) / total) * 100));
    });

    // 库里最早数据明显晚于「可回填最早时间」→ 提示历史可能没补全
    const historyGapHint = computed(() => {
      const earliestInDb = state.meta.dateRange?.min;
      const recoverable = state.health.earliestRecoverable;
      if (!earliestInDb || !recoverable) return false;
      return earliestInDb - recoverable > 86_400_000;
    });

    function outcomeText(v) {
      return { succeeded: '成功', failed: '失败', rejected: '拒绝' }[v] || v;
    }

    // ---- 加载 ----

    async function loadMeta() {
      const [data, remote] = await Promise.all([
        api('/api/meta'),
        api('/api/color-settings').catch((err) => ({ error: err })),
      ]);
      state.meta = data;
      state.health = data.health;
      if (!colorSettingsLoaded && remote && !remote.error) {
        colorSettingsLoaded = true;
        if (remote.settings) {
          applyServerColorSettings(remote.settings);
          state.colorSyncState = 'saved';
          state.colorSyncAt = remote.updatedAt || Date.now();
        } else if (hasLocalColorSettings()) {
          syncColorsNow();
        }
      }
      seedPalette(data);
    }

    async function loadHealth() {
      try {
        state.health = await api('/api/health');
      } catch {
        // ignore
      }
    }

    async function loadDashboard() {
      const params = queryParams();
      const { from, to } = range();
      const bucket = to - from <= 3 * 86_400_000 ? 'hour' : 'day';

      const [summary, ts, byModel, byAccount, byAccountModel, byStatus] = await Promise.all([
        api('/api/stats/summary', params),
        api('/api/stats/timeseries', queryParams({ bucket, groupBy: state.tsGroupBy })),
        api('/api/stats/breakdown', queryParams({ by: 'model' })),
        api('/api/stats/breakdown', queryParams({ by: 'account' })),
        api('/api/stats/breakdown', queryParams({ by: 'account_model' })),
        api('/api/stats/breakdown', queryParams({ by: 'status', outcome: 'all' })),
      ]);

      state.summary = summary;
      state.tsData = ts;
      state.modelCost = byModel.items;
      state.statusBreakdown = byStatus.items
        .filter((i) => {
          const code = Number(i.key);
          return Number.isFinite(code) ? code >= 400 : i.key !== '(unknown)';
        })
        .slice(0, 8);

      await nextTick();
      renderCostChart(ts);
      renderAccountCharts(byAccount.items, byAccountModel.items);
      renderModelChart(byModel.items);
      requestAnimationFrame(resizeCharts);
    }

    function renderCostChart(ts) {
      const c = chart('chart-cost');
      if (!c) return;
      const t = chartTheme();
      c.setOption({
        animation: false,
        backgroundColor: 'transparent',
        tooltip: tooltipBase(t, { trigger: 'axis' }),
        legend: { top: 0, type: 'scroll', textStyle: { color: t.text } },
        grid: { left: 56, right: 16, top: 36, bottom: 28 },
        xAxis: {
          type: 'category',
          data: ts.buckets,
          axisLabel: { hideOverlap: true, color: t.muted },
          axisLine: { lineStyle: { color: t.axis } },
          axisTick: { lineStyle: { color: t.axis } },
        },
        yAxis: {
          type: 'value',
          axisLabel: { formatter: (v) => `$${v}`, color: t.muted },
          splitLine: { lineStyle: { color: t.split } },
          axisLine: { show: false },
        },
        series: ts.series.map((s) => {
          const color = ts.groupBy === 'account'
            ? accountColorFor(s.key)
            : ts.groupBy === 'model'
              ? modelColorFor(s.key)
              : primaryColor();
          return {
            name: s.name,
            type: 'line',
            smooth: true,
            showSymbol: false,
            lineStyle: { color },
            itemStyle: { color },
            areaStyle: ts.groupBy === 'none' ? { color, opacity: 0.12 } : undefined,
            data: s.cost,
          };
        }),
      }, true);
    }

    const accountColorMap = new Map();
    const modelColorMap = new Map();

    function activeChartTheme() {
      return CHART_THEMES[state.chartTheme] || CHART_THEMES[DEFAULT_CHART_THEME];
    }

    function accountColorFor(key) {
      const k = String(key);
      if (!accountColorMap.has(k)) {
        const palette = activeChartTheme().accounts;
        accountColorMap.set(k, palette[accountColorMap.size % palette.length]);
      }
      const defaults = state.meta.colorDefaults?.accounts || {};
      const account = state.meta.accounts.find((a) => String(a.id) === k);
      const preset = defaults[k] || (account ? defaults[account.name] : null);
      return state.colorOverrides.accounts[k] || preset || accountColorMap.get(k);
    }

    function modelColorFor(name) {
      const k = String(name);
      if (!modelColorMap.has(k)) {
        const palette = activeChartTheme().models;
        modelColorMap.set(k, palette[modelColorMap.size % palette.length]);
      }
      const preset = state.meta.colorDefaults?.models?.[k];
      return state.colorOverrides.models[k] || preset || modelColorMap.get(k);
    }

    function primaryColor() {
      return state.colorOverrides.primary || activeChartTheme().primary;
    }

    function seedPalette(meta) {
      const accounts = [...(meta.accounts || [])].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      for (const account of accounts) accountColorFor(account.id);
      for (const model of meta.models || []) modelColorFor(model);
    }

    function persistColors() {
      try {
        localStorage.setItem(COLOR_STORAGE_KEY, JSON.stringify({
          primary: state.colorOverrides.primary,
          accounts: state.colorOverrides.accounts,
          models: state.colorOverrides.models,
        }));
      } catch (err) {
        console.warn('配色保存失败', err);
      }
    }

    let colorSyncTimer = null;
    let colorSyncInFlight = false;
    let colorSyncQueued = false;
    let colorSettingsLoaded = false;

    function colorPayload() {
      return {
        primary: state.colorOverrides.primary,
        accounts: state.colorOverrides.accounts,
        models: state.colorOverrides.models,
        chartTheme: state.chartTheme,
      };
    }

    function hasLocalColorSettings() {
      return Boolean(
        state.colorOverrides.primary ||
        Object.keys(state.colorOverrides.accounts).length ||
        Object.keys(state.colorOverrides.models).length ||
        state.chartTheme !== DEFAULT_CHART_THEME,
      );
    }

    function applyServerColorSettings(settings) {
      if (!settings || typeof settings !== 'object') return;
      state.colorOverrides.primary = normalizeHex(settings.primary) || '';
      state.colorOverrides.accounts = sanitizeColorMap(settings.accounts);
      state.colorOverrides.models = sanitizeColorMap(settings.models);
      if (CHART_THEMES[settings.chartTheme]) state.chartTheme = settings.chartTheme;
      persistColors();
      try {
        localStorage.setItem(CHART_THEME_STORAGE_KEY, state.chartTheme);
      } catch {
        // ignore
      }
      accountColorMap.clear();
      modelColorMap.clear();
    }

    function scheduleColorSync() {
      clearTimeout(colorSyncTimer);
      colorSyncTimer = setTimeout(() => syncColorsNow(), 500);
    }

    async function syncColorsNow() {
      clearTimeout(colorSyncTimer);
      if (colorSyncInFlight) {
        colorSyncQueued = true;
        return;
      }
      colorSyncInFlight = true;
      state.colorSyncState = 'saving';
      state.colorSyncError = '';
      try {
        const res = await fetch('/api/color-settings', {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            'x-opencode-usage': '1',
          },
          body: JSON.stringify(colorPayload()),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`${res.status}${text ? ` ${text.slice(0, 120)}` : ''}`);
        }
        const data = await res.json();
        state.colorSyncState = 'saved';
        state.colorSyncAt = data.updatedAt || Date.now();
      } catch (err) {
        state.colorSyncState = 'error';
        state.colorSyncError = err.message;
      } finally {
        colorSyncInFlight = false;
        if (colorSyncQueued) {
          colorSyncQueued = false;
          syncColorsNow();
        }
      }
    }

    const colorSyncText = computed(() => {
      if (state.colorSyncState === 'saving') return '正在同步配色到服务器…';
      if (state.colorSyncState === 'saved') return `已同步到服务器 · ${fmtTime(state.colorSyncAt).slice(11)}`;
      if (state.colorSyncState === 'error') return `同步失败：${state.colorSyncError}（修改仍保存在本浏览器）`;
      return '修改后自动同步到服务器';
    });

    function applyColorOverrides() {
      for (const row of state.costShare) row.color = accountColorFor(row.key);
      for (const account of state.tokenShare) {
        account.color = accountColorFor(account.key);
        for (const model of account.models) model.color = modelColorFor(model.name);
      }
    }

    function rerenderColorCharts() {
      applyColorOverrides();
      if (state.tsData) renderCostChart(state.tsData);
      if (state.costShare.length) renderCostDonut(state.costShare);
      if (state.tokenShare.length) renderTokenDonut(state.tokenShare);
      if (state.modelCost.length) renderModelChart(state.modelCost);
    }

    function setChartTheme(key) {
      if (!CHART_THEMES[key] || state.chartTheme === key) return;
      state.chartTheme = key;
      try {
        localStorage.setItem(CHART_THEME_STORAGE_KEY, key);
      } catch {
        // ignore
      }
      accountColorMap.clear();
      modelColorMap.clear();
      seedPalette(state.meta);
      rerenderColorCharts();
      if (state.activeTab === 'status' && state.statusHistory.length) {
        renderStatusChart(state.statusHistory);
      }
      scheduleColorSync();
    }

    function setPrimaryColor(value, event) {
      const color = normalizeHex(value);
      if (!color) {
        if (event?.target) event.target.value = primaryColor();
        return;
      }
      state.colorOverrides.primary = color;
      if (event?.target) event.target.value = color;
      persistColors();
      rerenderColorCharts();
      scheduleColorSync();
    }

    function resetPrimaryColor() {
      state.colorOverrides.primary = '';
      persistColors();
      rerenderColorCharts();
      scheduleColorSync();
    }

    function isPrimaryCustomized() {
      return Boolean(state.colorOverrides.primary);
    }

    function setAccountColor(id, value, event) {
      const color = normalizeHex(value);
      if (!color) {
        if (event?.target) event.target.value = accountColorFor(id);
        return;
      }
      state.colorOverrides.accounts[String(id)] = color;
      if (event?.target) event.target.value = color;
      persistColors();
      rerenderColorCharts();
      scheduleColorSync();
    }

    function resetAccountColor(id) {
      delete state.colorOverrides.accounts[String(id)];
      persistColors();
      rerenderColorCharts();
      scheduleColorSync();
    }

    function isAccountCustomized(id) {
      return Boolean(state.colorOverrides.accounts[String(id)]);
    }

    function setModelColor(name, value, event) {
      const color = normalizeHex(value);
      if (!color) {
        if (event?.target) event.target.value = modelColorFor(name);
        return;
      }
      state.colorOverrides.models[String(name)] = color;
      if (event?.target) event.target.value = color;
      persistColors();
      rerenderColorCharts();
      scheduleColorSync();
    }

    function resetModelColor(name) {
      delete state.colorOverrides.models[String(name)];
      persistColors();
      rerenderColorCharts();
      scheduleColorSync();
    }

    function isModelCustomized(name) {
      return Boolean(state.colorOverrides.models[String(name)]);
    }

    function hasCustomColors() {
      return Boolean(
        state.colorOverrides.primary ||
        Object.keys(state.colorOverrides.accounts).length ||
        Object.keys(state.colorOverrides.models).length,
      );
    }

    function resetAllColors() {
      if (!window.confirm('恢复所有图表的默认颜色？')) return;
      state.colorOverrides.primary = '';
      state.colorOverrides.accounts = {};
      state.colorOverrides.models = {};
      persistColors();
      rerenderColorCharts();
      scheduleColorSync();
    }

    const colorModels = computed(() => {
      const seen = new Set();
      const out = [];
      const add = (name) => {
        if (name === null || name === undefined || name === '') return;
        const key = String(name);
        if (seen.has(key)) return;
        seen.add(key);
        out.push(key);
      };
      for (const model of state.meta.models || []) add(model);
      for (const account of state.tokenShare) for (const model of account.models) add(model.name);
      return out;
    });

    function renderAccountCharts(items, modelItems) {
      for (const account of [...state.meta.accounts].sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
        accountColorFor(account.id);
      }

      const totalCost = items.reduce((sum, i) => sum + Math.max(0, i.cost), 0);
      const costRows = items
        .filter((i) => i.cost > 0)
        .sort((a, b) => b.cost - a.cost)
        .map((i) => ({
          key: i.key,
          name: i.label,
          value: i.cost,
          share: totalCost > 0 ? i.cost / totalCost : 0,
          color: accountColorFor(i.key),
        }));
      state.costShare = costRows;
      renderCostDonut(costRows);

      const tokenRows = buildTokenHierarchy(modelItems);
      state.tokenShare = tokenRows;
      renderTokenDonut(tokenRows);
    }

    function ringRadius() {
      const costEl = document.getElementById('chart-account-cost');
      const tokenEl = document.getElementById('chart-account-token');
      if (!costEl || !tokenEl) return 60;
      const size = Math.min(costEl.clientWidth, costEl.clientHeight, tokenEl.clientWidth, tokenEl.clientHeight);
      return Math.max(24, size / 2);
    }

    function buildTokenHierarchy(items) {
      const accounts = new Map();
      for (const item of items) {
        if (!(item.totalTokens > 0)) continue;
        let account = accounts.get(item.key);
        if (!account) {
          account = {
            key: item.key,
            name: item.label,
            value: 0,
            color: accountColorFor(item.key),
            models: new Map(),
          };
          accounts.set(item.key, account);
        }
        account.value += item.totalTokens;
        const modelName = item.model || '(unknown)';
        const model = account.models.get(modelName) || { name: modelName, value: 0 };
        model.value += item.totalTokens;
        account.models.set(modelName, model);
      }

      const rows = [...accounts.values()].sort((a, b) => b.value - a.value);
      const total = rows.reduce((sum, a) => sum + a.value, 0);
      for (const account of rows) {
        account.share = total > 0 ? account.value / total : 0;
        for (const model of account.models.values()) {
          model.color = modelColorFor(model.name);
          model.share = total > 0 ? model.value / total : 0;
        }
        account.models = [...account.models.values()].sort((a, b) => b.value - a.value);
      }
      return rows;
    }

    function renderCostDonut(rows) {
      const c = chart('chart-account-cost');
      if (!c) return;
      const r = ringRadius();
      const t = chartTheme();
      c.setOption({
        animation: false,
        backgroundColor: 'transparent',
        tooltip: tooltipBase(t, {
          trigger: 'item',
          formatter: (p) => `${escapeHtml(p.name)}<br/>${formatUsd(p.value)} (${p.percent}%)`,
        }),
        series: [{
          type: 'pie',
          radius: [r * 0.42, r * 0.9],
          center: ['50%', '50%'],
          avoidLabelOverlap: true,
          minAngle: 2,
          label: { show: false },
          labelLine: { show: false },
          itemStyle: { borderColor: t.panel, borderWidth: 2, borderRadius: 4 },
          data: rows.map((r) => ({
            name: r.name,
            value: Number(r.value.toFixed(6)),
            itemStyle: { color: r.color },
          })),
        }],
      }, true);
    }

    function renderTokenDonut(accounts) {
      const c = chart('chart-account-token');
      if (!c) return;
      const total = accounts.reduce((sum, a) => sum + a.value, 0) || 1;
      const r = ringRadius();
      const t = chartTheme();
      const modelData = accounts.flatMap((account) =>
        account.models.map((model) => ({
          name: model.name,
          value: model.value,
          account: account.name,
          accountValue: account.value,
          itemStyle: { color: model.color },
        })),
      );
      c.setOption({
        animation: false,
        backgroundColor: 'transparent',
        tooltip: tooltipBase(t, {
          trigger: 'item',
          formatter: (p) => {
            const share = ((p.value / total) * 100).toFixed(1);
            if (p.seriesName === '模型') {
              const within = p.data.accountValue
                ? ((p.value / p.data.accountValue) * 100).toFixed(1)
                : '0.0';
              return `${escapeHtml(p.data.account)} / ${escapeHtml(p.name)}<br/>${formatInt(p.value)} Token<br/>占账号 ${within}%，占总 ${share}%`;
            }
            return `${escapeHtml(p.name)}<br/>${formatInt(p.value)} Token（占总 ${share}%）`;
          },
        }),
        series: [
          {
            name: '账号',
            type: 'pie',
            radius: [r * 0.42, r * 0.62],
            center: ['50%', '50%'],
            label: { show: false },
            itemStyle: { borderColor: t.panel, borderWidth: 2, borderRadius: 4 },
            data: accounts.map((account) => ({
              name: account.name,
              value: account.value,
              itemStyle: { color: account.color },
            })),
          },
          {
            name: '模型',
            type: 'pie',
            radius: [r * 0.65, r * 0.9],
            center: ['50%', '50%'],
            label: { show: false },
            labelLine: { show: false },
            itemStyle: { borderColor: t.panel, borderWidth: 2, borderRadius: 4 },
            data: modelData,
          },
        ],
      }, true);
    }

    function renderModelChart(items) {
      const c = chart('chart-model');
      if (!c) return;
      const top = items.slice(0, 10).reverse();
      const t = chartTheme();
      c.setOption({
        animation: false,
        backgroundColor: 'transparent',
        tooltip: tooltipBase(t, {
          trigger: 'axis',
          axisPointer: { type: 'shadow' },
          formatter: (p) => `${escapeHtml(p[0].name)}<br/>${formatUsd(p[0].value)}`,
        }),
        grid: { left: 140, right: 24, top: 16, bottom: 24 },
        xAxis: {
          type: 'value',
          axisLabel: { formatter: (v) => `$${v}`, color: t.muted },
          splitLine: { lineStyle: { color: t.split } },
          axisLine: { show: false },
        },
        yAxis: {
          type: 'category',
          data: top.map((i) => i.label),
          axisLabel: { fontSize: 11, color: t.muted },
          axisLine: { lineStyle: { color: t.axis } },
          axisTick: { lineStyle: { color: t.axis } },
        },
        series: [{ type: 'bar', data: top.map((i) => Number(i.cost.toFixed(6))), itemStyle: { color: primaryColor(), borderRadius: [0, 4, 4, 0] } }],
      }, true);
    }

    function rerenderChartsForTheme() {
      if (state.activeTab === 'dashboard') {
        if (state.tsData) renderCostChart(state.tsData);
        if (state.costShare.length) renderCostDonut(state.costShare);
        if (state.tokenShare.length) renderTokenDonut(state.tokenShare);
        if (state.modelCost.length) renderModelChart(state.modelCost);
      } else if (state.activeTab === 'status' && state.statusHistory.length) {
        renderStatusChart(state.statusHistory);
      }
    }

    async function loadLogs(page = state.logs.page) {
      const params = queryParams({ page, pageSize: state.logs.pageSize, sort: state.logs.sort, order: state.logs.order });
      const data = await api('/api/logs', params);
      state.logs.items = data.items;
      state.logs.total = data.total;
      state.logs.page = data.page;
      state.logs.pageSize = data.pageSize;
      state.logs.pageCount = data.pageCount;
    }

    function sortLogs(field) {
      if (state.logs.sort === field) state.logs.order = state.logs.order === 'desc' ? 'asc' : 'desc';
      else {
        state.logs.sort = field;
        state.logs.order = 'desc';
      }
      loadLogs(1);
    }

    async function openDetail(id) {
      state.detail = { open: true, data: null };
      try {
        state.detail.data = await api(`/api/logs/${id}`);
      } catch (err) {
        state.detail.data = { id, error: err.message };
      }
    }

    function renderStatusChart(items) {
      const c = chart('chart-status');
      if (!c) return;
      const t = chartTheme();
      const palette = activeChartTheme().models;
      c.setOption({
        animation: false,
        backgroundColor: 'transparent',
        tooltip: tooltipBase(t, { trigger: 'axis' }),
        legend: { top: 0, textStyle: { color: t.text } },
        grid: { left: 64, right: 16, top: 36, bottom: 28 },
        xAxis: {
          type: 'category',
          data: items.map((i) => fmtTime(i.capturedAt).slice(5, 16)),
          axisLabel: { hideOverlap: true, color: t.muted },
          axisLine: { lineStyle: { color: t.axis } },
          axisTick: { lineStyle: { color: t.axis } },
        },
        yAxis: {
          type: 'value',
          axisLabel: { formatter: (v) => `$${v}`, color: t.muted },
          splitLine: { lineStyle: { color: t.split } },
          axisLine: { show: false },
        },
        series: [
          { name: '月用量', type: 'line', smooth: true, showSymbol: false, lineStyle: { color: palette[0] }, itemStyle: { color: palette[0] }, data: items.map((i) => i.monthUsedUsd) },
          { name: '周用量', type: 'line', smooth: true, showSymbol: false, lineStyle: { color: palette[1] }, itemStyle: { color: palette[1] }, data: items.map((i) => i.weekUsedUsd) },
          { name: '5 小时', type: 'line', smooth: true, showSymbol: false, lineStyle: { color: palette[2] }, itemStyle: { color: palette[2] }, data: items.map((i) => i.fiveHourUsedUsd) },
        ],
      }, true);
    }

    async function loadStatus() {
      const [snapshot, history] = await Promise.all([
        api('/api/status/latest'),
        api('/api/status/history', new URLSearchParams({ from: String(Date.now() - 7 * 86_400_000) })),
      ]);
      state.status.snapshot = snapshot.snapshot;
      state.statusHistory = history.items;
      await nextTick();
      renderStatusChart(history.items);
    }

    async function loadAccounts() {
      state.accountsData = await api('/api/accounts');
    }

    async function loadSettings() {
      const [health, auth, backfill, history, gaps] = await Promise.all([
        api('/api/health'),
        api('/api/auth/status'),
        api('/api/backfill/current'),
        api('/api/backfill/history'),
        api('/api/gaps'),
      ]);
      state.health = health;
      state.authStatus = auth;
      state.backfill = backfill;
      state.backfillHistory = history;
      state.gaps = gaps;
    }

    async function loadActiveTab() {
      state.loading = true;
      try {
        if (state.activeTab === 'dashboard') await loadDashboard();
        else if (state.activeTab === 'logs') await loadLogs(1);
        else if (state.activeTab === 'status') await loadStatus();
        else if (state.activeTab === 'accounts') await loadAccounts();
        else if (state.activeTab === 'settings') await loadSettings();
      } catch (err) {
        console.error('加载失败', err);
        state.settingsMessage = `加载失败：${err.message}`;
      } finally {
        state.loading = false;
      }
    }

    function switchTab(tab) {
      state.activeTab = tab;
      loadActiveTab();
    }

    watch(
      () => state.activeTab,
      (tab) => {
        document.body.classList.toggle('is-dashboard', tab === 'dashboard');
        if (tab === 'dashboard') requestAnimationFrame(resizeCharts);
      },
    );

    function onFilterChange() {
      loadActiveTab();
    }

    function onThemeChange() {
      applyTheme(state.theme);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, state.theme);
      } catch {
        // ignore
      }
      rerenderChartsForTheme();
    }

    async function refreshAll() {
      await loadMeta();
      await loadActiveTab();
    }

    async function manualSync() {
      state.settingsMessage = '已触发同步，稍后查看状态...';
      await fetch('/api/sync', { method: 'POST', headers: { 'x-opencode-usage': '1' } });
      setTimeout(loadSettings, 2000);
    }

    async function manualBackfill() {
      state.settingsMessage = '已触发回填...';
      await fetch('/api/sync/backfill', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-opencode-usage': '1' },
        body: '{}',
      });
      setTimeout(loadSettings, 1500);
    }

    async function rebootstrapHistory() {
      const earliest = state.health.earliestRecoverable || Date.now() - 29 * 86_400_000;
      const days = state.health.recoverableDays || 29;
      if (!window.confirm(`将从 ${fmtTime(earliest)} 开始重新回溯最近 ${days} 天的历史数据，可能耗时几分钟。\n已存在的数据不会重复计算（按 ID 覆盖）。继续吗？`)) return;
      state.settingsMessage = '已触发历史回溯，请在下方查看进度...';
      try {
        const res = await fetch('/api/sync/backfill', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-opencode-usage': '1' },
          body: JSON.stringify({ from: earliest, to: Date.now(), reason: 'manual_bootstrap' }),
        });
        const data = await res.json().catch(() => ({}));
        if (data.job) state.settingsMessage = `已创建回填任务 #${data.job.id}：${fmtTime(data.job.gap_from)} 起`;
      } catch (err) {
        state.settingsMessage = `触发失败：${err.message}`;
      }
      setTimeout(loadSettings, 1500);
    }

    async function parseCookie() {
      state.cookieError = '';
      state.cookieOk = '';
      state.cookiePreview = null;
      if (!state.cookieInput.trim()) {
        state.cookieError = '请先粘贴 curl 命令或 Cookie';
        return;
      }
      state.parsingCookie = true;
      try {
        const res = await fetch('/api/auth/parse', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-opencode-usage': '1' },
          body: JSON.stringify({ text: state.cookieInput }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        state.cookiePreview = data;
      } catch (err) {
        state.cookieError = err.message;
      } finally {
        state.parsingCookie = false;
      }
    }

    async function saveCookie() {
      state.cookieError = '';
      state.cookieOk = '';
      if (!state.cookieInput.trim()) {
        state.cookieError = '请先粘贴 curl 命令或 Cookie';
        return;
      }
      state.savingCookie = true;
      try {
        const res = await fetch('/api/auth/cookie', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-opencode-usage': '1' },
          body: JSON.stringify({ cookie: state.cookieInput.trim() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        state.cookieOk = `校验通过，已创建回填任务 #${data.backfillJob?.id ?? '-'}`;
        state.cookiePreview = null;
        state.cookieInput = '';
        await loadSettings();
      } catch (err) {
        state.cookieError = err.message;
      } finally {
        state.savingCookie = false;
      }
    }

    onMounted(async () => {
      document.body.classList.toggle('is-dashboard', state.activeTab === 'dashboard');
      applyTheme(state.theme);
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (state.theme === 'auto') {
          applyTheme('auto');
          rerenderChartsForTheme();
        }
      });
      await loadMeta();
      await loadActiveTab();
      await loadHealth();

      setInterval(() => {
        state.clock = Date.now();
        loadHealth();
      }, 30_000);
      setInterval(() => {
        state.clock = Date.now();
        if (state.autoRefresh && document.visibilityState === 'visible' && !state.detail.open) {
          loadActiveTab();
        }
      }, 30_000);

      window.addEventListener('resize', () => {
        for (const c of Object.values(charts)) c.resize();
      });

      document.addEventListener('click', (e) => {
        for (const el of document.querySelectorAll('.dropdown[open]')) {
          if (!el.contains(e.target)) el.removeAttribute('open');
        }
      });
    });

    return {
      ...toRefs(state),
      fmtUsd: formatUsd,
      fmtInt: formatInt,
      fmtCompact: formatCompact,
      fmtMs: formatMs,
      fmtTime,
      pretty,
      pct: (v) => `${((Number(v) || 0) * 100).toFixed(1)}%`,
      primaryColor,
      accountColor: accountColorFor,
      modelColor: modelColorFor,
      colorModels,
      chartThemeOptions: CHART_THEME_OPTIONS,
      setChartTheme,
      colorSyncText,
      syncColorsNow,
      setPrimaryColor,
      resetPrimaryColor,
      isPrimaryCustomized,
      setAccountColor,
      resetAccountColor,
      isAccountCustomized,
      setModelColor,
      resetModelColor,
      isModelCustomized,
      hasCustomColors,
      resetAllColors,
      outcomeText,
      accountSummary,
      healthClass,
      healthText,
      backfillText,
      statusMeters,
      exportUrl,
      backfillPct,
      historyGapHint,
      rangeLabel,
      switchTab,
      onPresetChange,
      onFilterChange,
      onThemeChange,
      refreshAll,
      loadLogs,
      sortLogs,
      openDetail,
      loadAccounts,
      loadSettings,
      loadDashboard,
      manualSync,
      manualBackfill,
      rebootstrapHistory,
      parseCookie,
      saveCookie,
    };
  },
});

app.mount('#app');
