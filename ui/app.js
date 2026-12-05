import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Antigravity Quota Monitor', version: '1.0.0' }, {});

const SERIES_COLORS = ['#3b82f6', '#10b981', '#a855f7', '#f59e0b', '#ec4899', '#06b6d4'];

const state = {
  snapshot: null,
  settings: {
    autoRefreshSeconds: 300,
    lowThresholdPct: 20,
    criticalThresholdPct: 10,
  },
  paused: false,
  loading: false,
  nextRefreshAt: null,
};

const els = {
  statusLine: document.getElementById('statusLine'),
  refreshInterval: document.getElementById('refreshInterval'),
  togglePauseBtn: document.getElementById('togglePauseBtn'),
  refreshBtn: document.getElementById('refreshBtn'),
  errorBanner: document.getElementById('errorBanner'),
  summaryStrip: document.getElementById('summaryStrip'),
  groupsContainer: document.getElementById('groupsContainer'),
  chartLegend: document.getElementById('chartLegend'),
  chartContainer: document.getElementById('chartContainer'),
  chartSubtitle: document.getElementById('chartSubtitle'),
  clearHistoryBtn: document.getElementById('clearHistoryBtn'),
  lowThresholdInput: document.getElementById('lowThresholdInput'),
  criticalThresholdInput: document.getElementById('criticalThresholdInput'),
  saveThresholdsBtn: document.getElementById('saveThresholdsBtn'),
  quotaNote: document.getElementById('quotaNote'),
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getSeverity(pct) {
  if (pct <= state.settings.criticalThresholdPct) return 'danger';
  if (pct <= state.settings.lowThresholdPct) return 'warn';
  return 'ok';
}

function isEpochZero(isoStr) {
  if (!isoStr) return true;
  const ms = Date.parse(isoStr);
  return !Number.isFinite(ms) || ms <= 86_400_000;
}

function formatCountdown(isoStr) {
  if (isEpochZero(isoStr)) {
    return { text: '尚未開始計時（100% 滿額）', exact: '' };
  }
  const targetMs = Date.parse(isoStr);
  const diffMs = targetMs - Date.now();
  const exact = new Date(targetMs).toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  if (diffMs <= 0) {
    return { text: '即將重置 / 已可刷新', exact };
  }
  const totalSec = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (days > 0) {
    return { text: `${days} 天 ${hours} 小時 ${mins} 分後重置`, exact };
  }
  if (hours > 0) {
    return { text: `${hours} 小時 ${mins} 分 ${secs} 秒後重置`, exact };
  }
  return { text: `${mins} 分 ${secs} 秒後重置`, exact };
}

function formatWindowLabel(windowType, fallbackName) {
  if (windowType === '5h') return '5 小時滾動額度';
  if (windowType === 'weekly') return '每週總額度';
  return fallbackName || windowType || '額度';
}

function formatTimeShort(isoStr) {
  if (!isoStr) return '--';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function computeBurnRates(history) {
  const rates = {};
  if (!Array.isArray(history) || history.length < 2) return rates;

  const latest = history[history.length - 1];
  const latestMs = Date.parse(latest.ts);
  // Look back up to 2 hours (or earliest available point)
  let base = history[0];
  for (let i = history.length - 2; i >= 0; i--) {
    base = history[i];
    if (latestMs - Date.parse(base.ts) >= 2 * 3600 * 1000) break;
  }
  const hours = (latestMs - Date.parse(base.ts)) / 3600_000;
  if (hours < 0.01) return rates;

  for (const [id, curVal] of Object.entries(latest.buckets || {})) {
    const prevVal = base.buckets?.[id];
    if (typeof prevVal === 'number' && typeof curVal === 'number') {
      const deltaPct = (prevVal - curVal) * 100;
      if (deltaPct > 0.05) {
        rates[id] = deltaPct / hours; // % per hour
      }
    }
  }
  return rates;
}

function updateStatusLine() {
  if (state.loading) {
    els.statusLine.textContent = '正在透過本地 agy usage 更新額度…';
    return;
  }
  if (!state.snapshot) {
    els.statusLine.textContent = '等待資料…';
    return;
  }
  const timeStr = formatTimeShort(state.snapshot.fetchedAt);
  const cacheTag = state.snapshot.fromCache ? '（快取）' : '';
  const interval = state.settings.autoRefreshSeconds;
  let autoText = '手動更新模式';
  if (interval > 0) {
    if (state.paused) {
      autoText = '自動更新已暫停';
    } else if (document.hidden) {
      autoText = '視窗隱藏中（已節電暫停）';
    } else if (state.nextRefreshAt) {
      const leftSec = Math.max(0, Math.ceil((state.nextRefreshAt - Date.now()) / 1000));
      const m = Math.floor(leftSec / 60);
      const s = leftSec % 60;
      autoText = `下次自動更新：${m > 0 ? `${m}分${s}秒` : `${s}秒`}`;
    }
  }
  els.statusLine.textContent = `上次更新：${timeStr}${cacheTag} ・ ${autoText}`;
}

function renderSummary(groups) {
  const allBuckets = [];
  for (const g of groups) {
    for (const b of g.buckets || []) {
      allBuckets.push({ group: g.name, ...b, pct: (b.remaining_fraction ?? 0) * 100 });
    }
  }
  if (allBuckets.length === 0) {
    els.summaryStrip.innerHTML = '';
    return;
  }

  const lowest = allBuckets.reduce((min, b) => (b.pct < min.pct ? b : min), allBuckets[0]);
  const lowestSev = getSeverity(lowest.pct);

  const activeResets = allBuckets
    .filter((b) => !isEpochZero(b.reset_time) && Date.parse(b.reset_time) > Date.now())
    .sort((a, b) => Date.parse(a.reset_time) - Date.parse(b.reset_time));
  const nextReset = activeResets[0];
  const nextResetInfo = nextReset ? formatCountdown(nextReset.reset_time) : { text: '目前皆滿額', exact: '' };

  const historyCount = state.snapshot?.history?.length || 0;
  const burnRates = computeBurnRates(state.snapshot?.history || []);
  const topBurnEntry = Object.entries(burnRates).sort((a, b) => b[1] - a[1])[0];

  els.summaryStrip.innerHTML = `
    <div class="stat-card">
      <div class="stat-label">最低剩餘額度</div>
      <div class="stat-value pct-${lowestSev}">${lowest.pct.toFixed(1)}%</div>
      <div class="stat-sub">${escapeHtml(lowest.group)}・${escapeHtml(formatWindowLabel(lowest.window, lowest.name))}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">最近一次重置</div>
      <div class="stat-value" style="font-size:16px" data-countdown="${escapeHtml(nextReset?.reset_time || '')}">${escapeHtml(nextResetInfo.text)}</div>
      <div class="stat-sub">${nextReset ? `${escapeHtml(nextReset.group)} (${escapeHtml(nextResetInfo.exact)})` : '無進行中的額度週期'}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">近期消耗速率</div>
      <div class="stat-value" style="font-size:18px">${topBurnEntry ? `${topBurnEntry[1].toFixed(1)}% / hr` : '0.0% / hr'}</div>
      <div class="stat-sub">${topBurnEntry ? `最高消耗池：${escapeHtml(topBurnEntry[0])}` : `已累積 ${historyCount} 筆本地快照`}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">監控本身消耗</div>
      <div class="stat-value pct-ok">0 Tokens</div>
      <div class="stat-sub">純本地 CLI 讀取・不觸發 AI 對話</div>
    </div>
  `;
}

function renderGroups(groups) {
  if (!groups || groups.length === 0) {
    els.groupsContainer.innerHTML = `<div class="panel chart-empty">尚無額度資料，請點擊「立即更新」。</div>`;
    return;
  }

  const burnRates = computeBurnRates(state.snapshot?.history || []);

  els.groupsContainer.innerHTML = groups
    .map((group) => {
      const buckets = group.buckets || [];
      const minPct = buckets.reduce((m, b) => Math.min(m, (b.remaining_fraction ?? 0) * 100), 100);
      const groupSev = getSeverity(minPct);
      const badgeLabel = groupSev === 'danger' ? '危急' : groupSev === 'warn' ? '偏低' : '健康';

      const bucketsHtml = buckets
        .map((b) => {
          const pct = Math.max(0, Math.min(100, (b.remaining_fraction ?? 0) * 100));
          const usedPct = Math.max(0, 100 - pct);
          const sev = getSeverity(pct);
          const cd = formatCountdown(b.reset_time);
          const rate = burnRates[b.id];
          const etaText =
            rate && rate > 0.1 && pct > 0
              ? `・約 ${(pct / rate).toFixed(1)}h 用盡`
              : '';

          return `
            <div class="bucket-item">
              <div class="bucket-top">
                <span class="bucket-name">${escapeHtml(formatWindowLabel(b.window, b.name))}</span>
                <span class="bucket-pct pct-${sev}">${pct.toFixed(1)}%</span>
              </div>
              <div class="progress-track" role="progressbar" aria-valuenow="${pct.toFixed(1)}" aria-valuemin="0" aria-valuemax="100">
                <div class="progress-fill fill-${sev}" style="width: ${pct.toFixed(2)}%"></div>
              </div>
              <div class="bucket-meta">
                <span>已用 ${usedPct.toFixed(1)}%${escapeHtml(etaText)}</span>
                <span data-countdown="${escapeHtml(b.reset_time || '')}" title="${escapeHtml(cd.exact)}">${escapeHtml(cd.text)}</span>
              </div>
            </div>
          `;
        })
        .join('');

      return `
        <article class="group-card">
          <div class="group-header">
            <div class="group-title-row">
              <h2>${escapeHtml(group.name)}</h2>
              <span class="pill pill-${groupSev}">${badgeLabel}</span>
            </div>
            ${group.description ? `<div class="group-models">${escapeHtml(group.description)}</div>` : ''}
          </div>
          <div class="bucket-list">${bucketsHtml}</div>
        </article>
      `;
    })
    .join('');
}

function renderChart(history, groups) {
  const bucketLabels = {};
  for (const g of groups || []) {
    for (const b of g.buckets || []) {
      const shortGroup = g.name.split(' ')[0];
      const shortWin = b.window === '5h' ? '5h' : b.window === 'weekly' ? '週' : b.name;
      bucketLabels[b.id] = `${shortGroup} (${shortWin})`;
    }
  }

  if (!Array.isArray(history) || history.length < 2) {
    els.chartLegend.innerHTML = '';
    els.chartSubtitle.textContent = `目前已記錄 ${history?.length || 0} 筆快照（累積 2 筆以上即顯示趨勢圖）`;
    els.chartContainer.innerHTML = `<div class="chart-empty">累積 2 筆以上本地快照後，這裡會顯示各模型池的剩餘額度變化曲線。</div>`;
    return;
  }

  const recent = history.slice(-60);
  const seriesIds = Array.from(
    new Set(recent.flatMap((pt) => Object.keys(pt.buckets || {})))
  );

  els.chartSubtitle.textContent = `顯示最近 ${recent.length} 筆本地快照（${formatTimeShort(recent[0].ts)} ～ ${formatTimeShort(recent[recent.length - 1].ts)}）`;

  els.chartLegend.innerHTML = seriesIds
    .map((id, idx) => {
      const color = SERIES_COLORS[idx % SERIES_COLORS.length];
      return `<span class="legend-item"><span class="legend-dot" style="background:${color}"></span>${escapeHtml(bucketLabels[id] || id)}</span>`;
    })
    .join('');

  const W = 760;
  const H = 175;
  const padL = 38;
  const padR = 14;
  const padT = 12;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const times = recent.map((p) => Date.parse(p.ts));
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const spanT = Math.max(1, maxT - minT);

  const xOf = (ts) => padL + ((ts - minT) / spanT) * plotW;
  const yOf = (frac) => padT + (1 - Math.max(0, Math.min(1, frac))) * plotH;

  const gridLines = [0, 25, 50, 75, 100]
    .map((pct) => {
      const y = yOf(pct / 100);
      return `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="currentColor" stroke-opacity="0.12" stroke-dasharray="${pct === 0 || pct === 100 ? '' : '3 3'}" />
        <text x="${padL - 6}" y="${y + 4}" text-anchor="end" font-size="10.5" fill="currentColor" opacity="0.6">${pct}%</text>
      `;
    })
    .join('');

  const paths = seriesIds
    .map((id, idx) => {
      const color = SERIES_COLORS[idx % SERIES_COLORS.length];
      const pts = recent
        .filter((p) => typeof p.buckets?.[id] === 'number')
        .map((p) => `${xOf(Date.parse(p.ts)).toFixed(1)},${yOf(p.buckets[id]).toFixed(1)}`);
      if (pts.length < 2) return '';
      const lastPt = pts[pts.length - 1].split(',');
      return `
        <polyline fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(' ')}" />
        <circle cx="${lastPt[0]}" cy="${lastPt[1]}" r="3.5" fill="${color}" />
      `;
    })
    .join('');

  const xLabels = `
    <text x="${padL}" y="${H - 5}" text-anchor="start" font-size="10.5" fill="currentColor" opacity="0.55">${escapeHtml(formatTimeShort(recent[0].ts))}</text>
    <text x="${W - padR}" y="${H - 5}" text-anchor="end" font-size="10.5" fill="currentColor" opacity="0.55">${escapeHtml(formatTimeShort(recent[recent.length - 1].ts))}</text>
  `;

  els.chartContainer.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;max-height:200px;display:block;color:var(--text-2)" role="img" aria-label="剩餘額度歷史趨勢圖">
      ${gridLines}
      ${paths}
      ${xLabels}
    </svg>
  `;
}

function applySnapshot(snap) {
  if (!snap) return;
  state.snapshot = snap;
  if (snap.settings) {
    state.settings = { ...state.settings, ...snap.settings };
    syncSettingsInputs();
  }

  if (snap.error) {
    els.errorBanner.textContent = `讀取額度時發生錯誤：${snap.error}`;
    els.errorBanner.classList.remove('hidden');
  } else {
    els.errorBanner.classList.add('hidden');
  }

  renderSummary(snap.groups || []);
  renderGroups(snap.groups || []);
  renderChart(snap.history || [], snap.groups || []);
  els.quotaNote.textContent = snap.description || '';
  scheduleNextRefresh();
  updateStatusLine();
}

function syncSettingsInputs() {
  const intervalStr = String(state.settings.autoRefreshSeconds);
  if ([...els.refreshInterval.options].some((o) => o.value === intervalStr)) {
    els.refreshInterval.value = intervalStr;
  }
  els.lowThresholdInput.value = String(state.settings.lowThresholdPct);
  els.criticalThresholdInput.value = String(state.settings.criticalThresholdPct);
  els.togglePauseBtn.textContent = state.paused ? '恢復' : '暫停';
  els.togglePauseBtn.disabled = state.settings.autoRefreshSeconds === 0;
}

let refreshTimerId = null;

function scheduleNextRefresh() {
  if (refreshTimerId) {
    clearTimeout(refreshTimerId);
    refreshTimerId = null;
  }
  const sec = state.settings.autoRefreshSeconds;
  if (sec <= 0 || state.paused || document.hidden) {
    state.nextRefreshAt = null;
    return;
  }
  state.nextRefreshAt = Date.now() + sec * 1000;
  refreshTimerId = setTimeout(() => {
    fetchLatest({ force: true });
  }, sec * 1000);
}

async function fetchLatest({ force = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  els.refreshBtn.disabled = true;
  els.refreshBtn.querySelector('.btn-label').textContent = '更新中…';
  updateStatusLine();

  try {
    const result = await app.callServerTool({
      name: 'get_quota_snapshot',
      arguments: { force },
    });
    if (result?.structuredContent) {
      applySnapshot(result.structuredContent);
    }
  } catch (err) {
    els.errorBanner.textContent = `呼叫監控工具失敗：${err?.message || err}`;
    els.errorBanner.classList.remove('hidden');
  } finally {
    state.loading = false;
    els.refreshBtn.disabled = false;
    els.refreshBtn.querySelector('.btn-label').textContent = '立即更新';
    scheduleNextRefresh();
    updateStatusLine();
  }
}

async function persistSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  syncSettingsInputs();
  scheduleNextRefresh();
  if (state.snapshot) {
    renderSummary(state.snapshot.groups || []);
    renderGroups(state.snapshot.groups || []);
  }
  updateStatusLine();
  try {
    const res = await app.callServerTool({
      name: 'update_monitor_settings',
      arguments: patch,
    });
    if (res?.structuredContent?.settings) {
      state.settings = { ...state.settings, ...res.structuredContent.settings };
      syncSettingsInputs();
    }
  } catch {
    // Non-fatal: UI still reflects local choice
  }
}

// Live 1-second local tick for countdowns (zero network/CLI calls!)
setInterval(() => {
  const nodes = document.querySelectorAll('[data-countdown]');
  for (const el of nodes) {
    const iso = el.getAttribute('data-countdown');
    if (iso && !isEpochZero(iso)) {
      el.textContent = formatCountdown(iso).text;
    }
  }
  updateStatusLine();
}, 1000);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    scheduleNextRefresh();
  } else {
    scheduleNextRefresh();
    // If stale while hidden, refresh once on return
    if (
      state.settings.autoRefreshSeconds > 0 &&
      !state.paused &&
      state.snapshot &&
      Date.now() - Date.parse(state.snapshot.fetchedAt) >= state.settings.autoRefreshSeconds * 1000
    ) {
      fetchLatest({ force: true });
    }
  }
  updateStatusLine();
});

els.refreshBtn.addEventListener('click', () => fetchLatest({ force: true }));

els.refreshInterval.addEventListener('change', (e) => {
  const sec = Number(e.target.value);
  state.paused = false;
  persistSettings({ autoRefreshSeconds: sec });
});

els.togglePauseBtn.addEventListener('click', () => {
  state.paused = !state.paused;
  syncSettingsInputs();
  scheduleNextRefresh();
  updateStatusLine();
});

els.saveThresholdsBtn.addEventListener('click', () => {
  const low = Number(els.lowThresholdInput.value) || 20;
  const crit = Number(els.criticalThresholdInput.value) || 10;
  persistSettings({ lowThresholdPct: low, criticalThresholdPct: crit });
});

els.clearHistoryBtn.addEventListener('click', async () => {
  try {
    await app.callServerTool({ name: 'clear_quota_history', arguments: {} });
    if (state.snapshot) {
      state.snapshot.history = [];
      renderChart([], state.snapshot.groups || []);
      renderSummary(state.snapshot.groups || []);
    }
  } catch (err) {
    els.errorBanner.textContent = `清除紀錄失敗：${err?.message || err}`;
    els.errorBanner.classList.remove('hidden');
  }
});

// Register MCP App handlers BEFORE connect()
app.ontoolinput = () => {
  els.statusLine.textContent = '正在讀取額度資料…';
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
};

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  // Fallback if opened without initial toolresult payload
  if (!state.snapshot) {
    await fetchLatest({ force: false });
  }
}

init().catch((err) => {
  els.errorBanner.textContent = `初始化失敗：${err?.message || err}`;
  els.errorBanner.classList.remove('hidden');
});
