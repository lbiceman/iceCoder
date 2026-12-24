// @ts-nocheck
import { t } from './i18n.ts';
/**
 * Token 用量统计页：上图保留会话 / 子 Agent / 记忆，并叠加当前范围内 Token 前三的模型。
 * 日 / 当周 / 当月 / 当年为滚动窗口：24 小时 / 7 天 / 30 天 / 365 天。
 * 当年按自然月汇总，首尾月只计入这 365 天内的用量。
 */

/* exported StatsPage */

export const StatsPage = (() => {

  const RANGE_KEYS = [
    { key: 'day', labelKey: 'stats.day', days: 1 },
    { key: 'week', labelKey: 'stats.week', days: 7 },
    { key: 'month', labelKey: 'stats.month', days: 30 },
    { key: 'year', labelKey: 'stats.year', days: 365 },
  ];

  const CHART_COLOR_VARS = ['--chart-1', '--chart-2', '--chart-3'];
  const MODEL_COLOR_VARS = ['--model-line-1', '--model-line-2', '--model-line-3'];
  const MODEL_COLOR_FALLBACKS = ['#e38b9a', '#b794f6', '#67d4e8'];
  const MEM_COLOR_VARS = [
    '--mem-1', '--mem-2', '--mem-3', '--mem-4', '--mem-5', '--mem-6', '--mem-7', '--mem-8',
    '--mem-9', '--mem-10', '--mem-11', '--mem-12', '--mem-13', '--mem-14', '--mem-15', '--mem-16',
  ];
  const MEM_COLOR_FALLBACKS = [
    '#8eb4e8', '#b794f6', '#7ec8d4', '#8dce78', '#e09a4a', '#e38b9a', '#e0c56a', '#d4656a',
    '#d48bc4', '#d4b86a', '#9a86d4', '#8cbe74', '#e0a0b0', '#74c4b0', '#9080d0', '#70b0c8',
  ];
  /** 修改是改动的文件数，和卡片上的「修改」一致；Dream 是执行次数。 */
  const MEMORY_LINE_SPECS = [
    { field: 'recall', labelKey: 'stats.read', scale: 'count' },
    { field: 'extract', labelKey: 'stats.write', scale: 'count' },
    { field: 'dreamModified', labelKey: 'stats.edit', scale: 'count' },
    { field: 'dream', label: 'Dream', scale: 'count', dashed: true, mem: 6 },
    { field: 'recallMs', labelKey: 'stats.readTime', scale: 'ms', unit: 'ms', dashed: true, mem: 2, avgOver: 'recall' },
    { field: 'extractMs', labelKey: 'stats.writeTime', scale: 'ms', unit: 'ms', dashed: true, mem: 4, avgOver: 'extract' },
    { field: 'recallLlm', label: 'LLM', scale: 'count', dashed: true, mem: 1 },
  ];
  const TOP_MODEL_COUNT = 3;

  let containerEl = null;
  let mainEl = null;
  let tooltipEl = null;
  let abortCtrl = null;
  let auxAbort = null;
  let resizeObs = null;
  let summary = null;
  let memorySummary = null;
  let rangeKey = 'week';
  let chartSeq = 0;
  let trendChart = null;
  let memoryChart = null;
  let resizeTimer = null;
  let lastChartW = -1;
  let lastChartH = -1;
  /** 辅助数据（记忆遥测）请求在飞行中：此时不要用旧数据重绘，否则骨架会被覆盖成上一范围的图。 */
  let auxLoading = false;

  function destroy() {
    if (abortCtrl) {
      abortCtrl.abort();
      abortCtrl = null;
    }
    if (auxAbort) {
      auxAbort.abort();
      auxAbort = null;
    }
    if (resizeObs) {
      resizeObs.disconnect();
      resizeObs = null;
    }
    if (resizeTimer) {
      clearTimeout(resizeTimer);
      resizeTimer = null;
    }
    lastChartW = -1;
    lastChartH = -1;
    unbindChart(trendChart);
    unbindChart(memoryChart);
    trendChart = null;
    memoryChart = null;
    tooltipEl = null;
    mainEl = null;
    containerEl = null;
    summary = null;
    memorySummary = null;
  }

  function render(parentEl) {
    destroy();
    containerEl = parentEl;
    parentEl.innerHTML =
      `<div class="stats-root"><header class="stats-header"><div class="stats-header-text"><h1 class="stats-title">${t('stats.title')}</h1><p class="stats-hint">${t('stats.hint')}</p></div><div class="stats-range" role="group" aria-label="${t('stats.range')}">${renderRangeButtons()}</div></header><main class="stats-main"></main><div class="stats-tooltip" hidden></div></div>`;
    mainEl = parentEl.querySelector('.stats-main');
    tooltipEl = parentEl.querySelector('.stats-tooltip');
    bindRangeButtons(containerEl);
    paintLoading();
    load();
  }

  function load() {
    if (abortCtrl) abortCtrl.abort();
    abortCtrl = new AbortController();
    const ctrl = abortCtrl;
    const timer = setTimeout(() => { ctrl.abort(); }, 30000);
    fetch('/api/token-usage', {
      signal: ctrl.signal,
      headers: { Accept: 'application/json' },
    })
      .then((res) => {
        return res.json().then((body) =>  ({ ok: res.ok, body }), () =>  ({ ok: res.ok, body: null }));
      })
      .then((out) => {
        clearTimeout(timer);
        if (ctrl !== abortCtrl) return;
        const body = out.body;
        if (!out.ok || !body || !body.success) {
          paintError((body && body.error) || t('stats.failed'));
          return;
        }
        summary = body;
        paint();
      })
      .catch((err) => {
        clearTimeout(timer);
        if (ctrl !== abortCtrl) return;
        if (err && err.name === 'AbortError') return;
        paintError(err && err.message ? err.message : t('stats.network'));
      });
  }

  function fetchJson(url, signal) {
    return fetch(url, { signal, headers: { Accept: 'application/json' } }).then((res) => {
      return res.json().then((body) => {
        if (!res.ok) throw new Error((body && body.error) || (`HTTP ${res.status}`));
        return body;
      }, () => {
        throw new Error(`HTTP ${res.status}`);
      });
    });
  }

  function paintLoading() {
    if (!mainEl) return;
    mainEl.innerHTML =
      `<section class="stats-card stats-card-main" aria-busy="true"><div class="stats-card-head"><span class="stats-skel is-label"></span></div><div class="stats-aux-metrics">${skelMetrics(4)}</div><div class="stats-skel-chart"></div></section><div class="stats-split stats-split-aux"><section class="stats-card" aria-busy="true"><div class="stats-card-head"><span class="stats-skel is-label"></span></div><div class="stats-skel-chart"></div></section></div>`;
  }

  function paintError(message) {
    if (!mainEl) return;
    mainEl.innerHTML =
      `<div class="stats-status" role="alert"><p>${escapeHtml(t('stats.failedDetail', { message }))}</p><button type="button" class="stats-retry">${t('common.retry')}</button></div>`;
    const retry = mainEl.querySelector('.stats-retry');
    if (retry) {
      retry.addEventListener('click', () => {
        paintLoading();
        load();
      });
    }
  }

  function paint() {
    if (!mainEl || !summary) return;
    unbindChart(trendChart);
    unbindChart(memoryChart);
    trendChart = null;
    memoryChart = null;
    if (resizeObs) {
      resizeObs.disconnect();
      resizeObs = null;
    }

    mainEl.innerHTML =
      '<section class="stats-card stats-card-main">' +
        '<div class="stats-card-head">' +
          '<span class="stats-card-label">' + t('stats.tokens') + '</span>' +
          '<span class="stats-card-value" data-role="trend-total"></span>' +
        '</div>' +
        '<div class="stats-aux-metrics" data-role="trend-metrics"></div>' +
        '<div class="stats-chart" data-chart="trend"></div>' +
        '<div class="stats-legend" data-role="trend-legend"></div>' +
      '</section>' +
      '<div class="stats-split stats-split-aux">' +
        '<section class="stats-card">' +
          '<div class="stats-card-head">' +
            '<span class="stats-card-label">' + t('stats.memory') + '</span>' +
            '<span class="stats-card-value" data-role="memory-store"></span>' +
          '</div>' +
          '<div class="stats-aux-metrics" data-role="memory-metrics"></div>' +
          '<div class="stats-chart" data-chart="memory"></div>' +
          '<div class="stats-legend" data-role="memory-legend"></div>' +
        '</section>' +
      '</div>';

    bindRangeButtons(mainEl);
    paintRangeDependent();
    observeCharts();
    loadAux();
  }

  function renderRangeButtons() {
    let html = '';
    for (let i = 0; i < RANGE_KEYS.length; i++) {
      const row = RANGE_KEYS[i];
      html +=
        '<button type="button" class="stats-range-btn" data-range="' + row.key + '"' +
          ' aria-pressed="' + (rangeKey === row.key ? 'true' : 'false') + '">' +
          escapeHtml(t(row.labelKey)) +
        '</button>';
    }
    return html;
  }

  function bindRangeButtons(root) {
    if (!root) return;
    const buttons = root.querySelectorAll('[data-range]');
    for (let i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', (ev) => {
        const next = ev.currentTarget.getAttribute('data-range');
        setRange(next);
      });
    }
  }

  function setRange(next) {
    if (!next || next === rangeKey) return;
    rangeKey = next;
    if (containerEl) {
      const buttons = containerEl.querySelectorAll('[data-range]');
      for (let j = 0; j < buttons.length; j++) {
        buttons[j].setAttribute('aria-pressed', buttons[j].getAttribute('data-range') === rangeKey ? 'true' : 'false');
      }
    }
    paintRangeDependent();
    loadAux();
  }

  function paintRangeDependent() {
    if (!mainEl || !summary) return;
    const range = currentRange();
    const buckets = bucketsForRange(range.key);
    const mount = mainEl.querySelector('[data-chart="trend"]');
    if (mount) {
      lastChartW = mount.clientWidth;
      lastChartH = mount.clientHeight;
    }
    paintTrendChart(buckets, range);
    paintAuxCharts();
  }

  function daysForRange(key) {
    for (let i = 0; i < RANGE_KEYS.length; i++) {
      if (RANGE_KEYS[i].key === key) return RANGE_KEYS[i].days || 7;
    }
    return 7;
  }

  function loadAux() {
    if (auxAbort) auxAbort.abort();
    auxAbort = new AbortController();
    const ctrl = auxAbort;
    paintAuxLoading();
    const days = daysForRange(rangeKey);
    fetchJson(`/api/memory/telemetry?days=${encodeURIComponent(String(days))}&format=json`, ctrl.signal)
      .catch(() =>  null)
      .then((body) => {
        if (ctrl !== auxAbort) return;
        memorySummary = body;
        auxLoading = false;
        paintAux();
      });
  }

  function paintAuxLoading() {
    auxLoading = true;
    const memoryEl = mainEl && mainEl.querySelector('[data-role="memory-metrics"]');
    if (memoryEl) memoryEl.innerHTML = skelMetrics();
    paintChartSkeleton(mainEl && mainEl.querySelector('[data-chart="memory"]'));
    hideTooltip();
  }

  function paintChartSkeleton(mount) {
    unbindChart(memoryChart);
    memoryChart = null;
    if (!mount) return;
    mount.innerHTML = '<div class="stats-skel-chart"></div>';
  }

  function paintAux() {
    paintMemoryPanel();
    paintAuxCharts();
  }

  function num(value) {
    return typeof value === 'number' && isFinite(value) ? value : 0;
  }

  function paintMemoryPanel() {
    if (!mainEl) return;
    const panel = mainEl.querySelector('[data-role="memory-metrics"]');
    const storeEl = mainEl.querySelector('[data-role="memory-store"]');
    if (!panel) return;
    const log = memorySummary && memorySummary.log ? memorySummary.log : {};
    const store = memorySummary && memorySummary.store ? memorySummary.store : {};
    const recall = log.recall || {};
    const extract = log.extract || {};
    const dream = log.dream || {};
    const files = num(store.totalFiles);
    if (storeEl) storeEl.textContent = files ? t('stats.files', { n: files }) : '';
    if (!memorySummary) {
      panel.innerHTML = '<p class="stats-muted">' + t('stats.noTelemetry') + '</p>';
      return;
    }
    panel.innerHTML =
        auxMetric(t('stats.read'), formatTokenCount(num(recall.count)), t('stats.readSelected', { n: num(recall.totalSelected) })) +
        auxMetric(t('stats.write'), formatTokenCount((num(extract.totalMemories) || num(extract.count)) + num(extract.explicitWrites)),
          t('stats.extract', { n: num(extract.count) }) + (num(extract.explicitWrites) ? ' · ' + t('stats.explicitWrites', { n: num(extract.explicitWrites) }) : '')) +
        auxMetric(t('stats.edit'), formatTokenCount(num(dream.totalModified)), t('stats.dream', { n: num(dream.count) }));
  }

  function paintAuxCharts() {
    if (!mainEl || auxLoading) return;
    paintMemoryChart(currentRange(), chartColors());
  }

  function paintMemoryChart(range, colors) {
    const mount = mainEl.querySelector('[data-chart="memory"]');
    const legendEl = mainEl.querySelector('[data-role="memory-legend"]');
    if (!mount) return;
    unbindChart(memoryChart);
    const rawBuckets = memorySummary && Array.isArray(memorySummary.series) ? memorySummary.series : [];
    const buckets = range.key === 'year' ? rollupMemoryByMonth(rawBuckets) : rawBuckets;
    if (!buckets.length) {
      mount.innerHTML = '<p class="stats-muted">' + t('stats.noTrend') + '</p>';
      if (legendEl) legendEl.innerHTML = '';
      memoryChart = null;
      return;
    }
    const series = buildMemorySeries(buckets, colors, memoryChartColors());
    if (legendEl) legendEl.innerHTML = renderLegend(series);
    const axis = axisFormats(range);
    memoryChart = bindAreaChart(mount, {
      id: 'memory',
      labels: buckets.map((b) =>  b.key),
      series,
      stacked: false,
      filled: false,
      emptyText: t('stats.noMemory'),
      formatX: axis.formatX,
      formatTipTitle: axis.formatTipTitle,
    });
  }

  function buildMemorySeries(buckets, kindColors, memColors) {
    const series = [];
    for (let i = 0; i < MEMORY_LINE_SPECS.length; i++) {
      const spec = MEMORY_LINE_SPECS[i];
      const values = memoryLineValues(buckets, spec);
      if (spec.hideZero && sumValues(values) <= 0) continue;
      series.push({
        key: spec.field,
        label: spec.labelKey ? t(spec.labelKey) : spec.label,
        color: memoryLineColor(spec, kindColors, memColors),
        values,
        dashed: !!spec.dashed,
        scale: spec.scale,
        unit: spec.unit || '',
      });
    }
    return series;
  }

  function memoryLineValues(buckets, spec) {
    if (spec.avgOver) {
      return buckets.map((bucket) => {
        const count = num(bucket && bucket[spec.avgOver]);
        const sum = num(bucket && bucket[spec.field]);
        return count > 0 ? Math.round(sum / count) : 0;
      });
    }
    return buckets.map((bucket) => num(bucket && bucket[spec.field]));
  }

  function memoryLineColor(spec, kindColors, memColors) {
    if (spec.field === 'recall') return kindColors[0];
    if (spec.field === 'extract') return kindColors[1];
    if (spec.field === 'dreamModified') return kindColors[2];
    const idx = typeof spec.mem === 'number' ? spec.mem : 0;
    return memColors[idx % memColors.length] || memColors[0];
  }

  function auxMetric(label, value, sub, role) {
    const roleAttr = role ? ` data-role="${role}"` : '';
    return (
      `<div class="stats-aux-metric"${roleAttr}><div class="stats-aux-metric-label">${escapeHtml(label)}</div><div class="stats-aux-metric-value">${escapeHtml(value)}</div><div class="stats-aux-metric-sub">${escapeHtml(sub)}</div></div>`
    );
  }

  function skelMetric() {
    return (
      '<div class="stats-aux-metric">' +
        '<div class="stats-aux-metric-label"><span class="stats-skel is-label"></span></div>' +
        '<div class="stats-aux-metric-value"><span class="stats-skel is-value"></span></div>' +
        '<div class="stats-aux-metric-sub"><span class="stats-skel is-hint"></span></div>' +
      '</div>'
    );
  }

  function skelMetrics(count) {
    const n = count || 3;
    let html = '';
    for (let i = 0; i < n; i++) html += skelMetric();
    return html;
  }

  function observeCharts() {
    if (!mainEl || typeof ResizeObserver !== 'function') return;
    resizeObs = new ResizeObserver(() => {
      const mount = mainEl.querySelector('[data-chart="trend"]');
      const width = mount ? mount.clientWidth : 0;
      const height = mount ? mount.clientHeight : 0;
      if (Math.abs(width - lastChartW) < 2 && Math.abs(height - lastChartH) < 2) return;
      lastChartW = width;
      lastChartH = height;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        paintRangeDependent();
      }, 80);
    });
    const charts = mainEl.querySelectorAll('.stats-chart');
    for (let i = 0; i < charts.length; i++) resizeObs.observe(charts[i]);
  }

  function paintTrendChart(buckets, range) {
    const mount = mainEl && mainEl.querySelector('[data-chart="trend"]');
    const totalEl = mainEl && mainEl.querySelector('[data-role="trend-total"]');
    const legendEl = mainEl && mainEl.querySelector('[data-role="trend-legend"]');
    if (!mount) return;
    unbindChart(trendChart);
    paintTrendMetrics(buckets);
    const totals = buckets.map((b) =>  Number(b.totalTokens) || 0);
    const series = buildTokenSeries(buckets, chartColors()).concat(
      buildTopModelSeries(buckets, modelChartColors()),
    );
    if (totalEl) totalEl.textContent = formatTokenCount(sumValues(totals));
    if (legendEl) legendEl.innerHTML = renderLegend(series);
    const axis = axisFormats(range);
    trendChart = bindAreaChart(mount, {
      id: 'trend',
      labels: buckets.map((b) =>  b.key),
      series,
      stacked: false,
      filled: false,
      emptyText: t('stats.noUsage'),
      formatX: axis.formatX,
      formatTipTitle: axis.formatTipTitle,
    });
  }

  function paintTrendMetrics(buckets) {
    const panel = mainEl && mainEl.querySelector('[data-role="trend-metrics"]');
    if (!panel) return;
    const kinds = sumKindTotals(buckets);
    const chat = kinds.chat.totalTokens;
    const subAgent = kinds.subAgent.totalTokens;
    const memory = kinds.memory.totalTokens;
    const total = chat + subAgent + memory;
    const chatShare = total > 0 ? Math.round((chat / total) * 100) : 0;
    const subShare = total > 0 ? Math.round((subAgent / total) * 100) : 0;
    const memoryShare = total > 0 ? Math.max(0, 100 - chatShare - subShare) : 0;
    const turns = kinds.chat.turns + kinds.subAgent.turns + kinds.memory.turns;
    const cache = promptCacheHit(buckets);
    panel.innerHTML =
      auxMetric(t('stats.session'), formatTokenCount(chat), `${chatShare}%`) +
      auxMetric(t('stats.subAgent'), formatTokenCount(subAgent), `${subShare}%`) +
      auxMetric(t('stats.memory'), formatTokenCount(memory), `${memoryShare}%`) +
      auxMetric(t('stats.requests'), formatTokenCount(turns), t('stats.times')) +
      auxMetric(
        t('stats.cacheHit'),
        cache ? `${cache.pct}%` : '—',
        cache && cache.read > 0 ? formatTokenCount(cache.read) : '',
        'cache-hit',
      );
  }

  /** 与 token-usage-stats.promptCacheHitRate 同一公式，按当前时间范围的桶汇总。 */
  function promptCacheHit(buckets) {
    let read = 0;
    let miss = 0;
    let creation = 0;
    let input = 0;
    let hasMiss = false;
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i] || {};
      read += num(bucket.cacheReadTokens);
      creation += num(bucket.cacheCreationTokens);
      input += num(bucket.inputTokens);
      if (typeof bucket.cacheMissTokens === 'number') {
        hasMiss = true;
        miss += num(bucket.cacheMissTokens);
      }
    }
    if (read <= 0 && miss <= 0 && creation <= 0) return null;
    const uncached = Math.max(0, input - read - creation);
    const denom = hasMiss ? read + miss : read + creation + uncached;
    if (denom <= 0) return null;
    return { pct: Math.round((read / denom) * 100), read };
  }

  function buildTokenSeries(buckets, colors) {
    return [
      {
        key: 'chat',
        label: t('stats.session'),
        color: colors[0],
        values: buckets.map((b) => Number(kindFromBucket(b, 'chat').totalTokens) || 0),
      },
      {
        key: 'subAgent',
        label: t('stats.subAgent'),
        color: colors[2] || colors[0],
        values: buckets.map((b) => Number(kindFromBucket(b, 'subAgent').totalTokens) || 0),
      },
      {
        key: 'memory',
        label: t('stats.memory'),
        color: colors[1] || colors[0],
        values: buckets.map((b) => Number(kindFromBucket(b, 'memory').totalTokens) || 0),
      },
    ];
  }

  /** 当前时间范围内按 Token 合计取前三名模型。虚线叠在原有三条之上，避免和会话曲线重合时被盖住。 */
  function buildTopModelSeries(buckets, colors) {
    const totals = new Map();
    for (let i = 0; i < buckets.length; i++) {
      const byModel = buckets[i] && buckets[i].byModel;
      if (!byModel) continue;
      const names = Object.keys(byModel);
      for (let n = 0; n < names.length; n++) {
        const name = names[n];
        if (!name) continue;
        const row = byModel[name];
        const tokens = Number(row && row.totalTokens) || 0;
        if (tokens <= 0) continue;
        totals.set(name, (totals.get(name) || 0) + tokens);
      }
    }
    const ranked = Array.from(totals, (entry) => ({ name: entry[0], tokens: entry[1] }));
    ranked.sort((a, b) => {
      if (b.tokens !== a.tokens) return b.tokens - a.tokens;
      return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
    });
    const top = ranked.slice(0, TOP_MODEL_COUNT);
    const series = [];
    for (let r = 0; r < top.length; r++) {
      const name = top[r].name;
      series.push({
        key: name,
        label: name,
        color: colors[r] || colors[0],
        dashed: true,
        values: buckets.map((bucket) => {
          const row = bucket && bucket.byModel ? bucket.byModel[name] : null;
          return Number(row && row.totalTokens) || 0;
        }),
      });
    }
    return series;
  }

  function renderLegend(series) {
    let html = '';
    for (let i = 0; i < series.length; i++) {
      const label = escapeHtml(series[i].label);
      const dashed = !!series[i].dashed;
      const swatchStyle = dashed
        ? `border-color:${series[i].color}`
        : `background:${series[i].color}`;
      html +=
        `<span class="stats-legend-item" title="${label}"><span class="stats-legend-swatch${dashed ? ' is-dashed' : ''}" style="${swatchStyle}"></span><span class="stats-legend-label">${label}</span></span>`;
    }
    return html;
  }

  function bindAreaChart(mount, opts) {
    const showX = opts.showX !== false;
    const width = Math.max(120, mount.clientWidth || 0);
    const height = mount.clientHeight > 40 ? mount.clientHeight : 160;
    const pad = { top: 10, right: 8, bottom: showX ? 24 : 8, left: 8 };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);
    const labels = opts.labels || [];
    let series = opts.series || [];
    const n = labels.length;
    chartSeq += 1;
    const uid = `${opts.id}-${chartSeq}`;

    if (!n) {
      mount.innerHTML = '<p class="stats-muted">' + t('stats.noSeries') + '</p>';
      return null;
    }

    const stacked = !!opts.stacked;
    const filled = opts.filled !== false;
    const emptyText = opts.emptyText || t('stats.noUsage');
    if (stacked && series.length > 1) {
      series = series.slice().sort((a, b) =>  sumValues(a.values) - sumValues(b.values));
    }
    const tops = [];
    const bottoms = [];
    let i;
    let s;
    for (s = 0; s < series.length; s++) {
      tops[s] = [];
      bottoms[s] = [];
      for (i = 0; i < n; i++) {
        const prev = s === 0 ? 0 : tops[s - 1][i];
        const value = Number(series[s].values[i]) || 0;
        bottoms[s][i] = stacked ? prev : 0;
        tops[s][i] = (stacked ? prev : 0) + value;
      }
    }

    const scaleMax = {};
    for (s = 0; s < series.length; s++) {
      const scale = series[s].scale || 'count';
      if (!Object.prototype.hasOwnProperty.call(scaleMax, scale)) scaleMax[scale] = 0;
      for (i = 0; i < n; i++) if (tops[s][i] > scaleMax[scale]) scaleMax[scale] = tops[s][i];
    }
    const scaleNames = Object.keys(scaleMax);
    let maxY = 0;
    for (i = 0; i < scaleNames.length; i++) if (scaleMax[scaleNames[i]] > maxY) maxY = scaleMax[scaleNames[i]];
    const empty = maxY <= 0;
    for (i = 0; i < scaleNames.length; i++) {
      if (scaleMax[scaleNames[i]] <= 0) scaleMax[scaleNames[i]] = 1;
    }

    const xs = [];
    for (i = 0; i < n; i++) {
      xs[i] = n === 1 ? pad.left + plotW / 2 : pad.left + (plotW * i) / (n - 1);
    }
    function yAt(seriesIndex, v) {
      const scale = series[seriesIndex].scale || 'count';
      const max = scaleMax[scale] || 1;
      return pad.top + plotH - (v / max) * plotH;
    }

    let defs = '';
    let areas = '';
    for (s = 0; s < series.length; s++) {
      const gid = `${uid}-g${s}`;
      const topYs = tops[s].map((v) => yAt(s, v));
      const botYs = bottoms[s].map((v) => yAt(s, v));
      if (filled) {
        defs +=
          `<linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stop-color="${series[s].color}" stop-opacity="0.8"/><stop offset="95%" stop-color="${series[s].color}" stop-opacity="0.08"/></linearGradient>`;
        areas +=
          `<path class="stats-area-fill" d="${areaPath(xs, topYs, botYs)}" fill="url(#${gid})"/>`;
      }
      const dashClass = series[s].dashed ? ' is-dashed' : '';
      areas +=
        `<path class="stats-area-stroke${dashClass}" d="${linePath(xs, topYs)}" stroke="${series[s].color}"/>`;
    }

    let grid = '';
    for (i = 0; i <= 3; i++) {
      const gy = pad.top + (plotH * i) / 3;
      grid += '<line x1="' + pad.left + '" x2="' + (pad.left + plotW) + '" y1="' + gy + '" y2="' + gy + '" class="stats-grid-line"/>';
    }

    const ticks = showX ? tickIndices(n, n > 16 ? 6 : (n > 8 ? 7 : n)) : [];
    let axis = '';
    for (i = 0; i < ticks.length; i++) {
      const idx = ticks[i];
      const label = opts.formatX ? opts.formatX(labels[idx]) : labels[idx];
      const anchor = idx === 0 ? 'start' : (idx === n - 1 ? 'end' : 'middle');
      axis +=
        '<text x="' + xs[idx] + '" y="' + (height - 6) + '" text-anchor="' + anchor + '" class="stats-axis-label">' +
          escapeHtml(label) +
        '</text>';
    }

    let hoverDots = '';
    for (s = 0; s < series.length; s++) {
      hoverDots +=
        `<circle class="stats-hover-dot" data-series="${s}" r="3.5" cx="0" cy="0" fill="${series[s].color}"></circle>`;
    }

    mount.innerHTML =
      '<svg class="stats-svg" viewBox="0 0 ' + width + ' ' + height + '" width="' + width + '" height="' + height + '" role="img">' +
        '<defs>' + defs + '</defs>' +
        '<g class="stats-grid">' + grid + '</g>' +
        '<g class="stats-areas">' + areas + '</g>' +
        '<g class="stats-axis">' + axis + '</g>' +
        '<g class="stats-hover" visibility="hidden">' +
          '<line class="stats-hover-line" x1="0" x2="0" y1="' + pad.top + '" y2="' + (pad.top + plotH) + '"/>' +
          hoverDots +
        '</g>' +
      '</svg>' +
      (empty ? `<div class="stats-chart-empty">${escapeHtml(emptyText)}</div>` : '');

    const svg = mount.querySelector('.stats-svg');
    const hoverG = mount.querySelector('.stats-hover');
    const hoverLine = mount.querySelector('.stats-hover-line');
    const dots = mount.querySelectorAll('.stats-hover-dot');
    const state = { mount, onMove: null, onLeave: null, svg };

    function nearestIndex(clientX) {
      const rect = svg.getBoundingClientRect();
      const x = ((clientX - rect.left) / rect.width) * width;
      let best = 0;
      let bestDist = Infinity;
      for (let p = 0; p < xs.length; p++) {
        const dist = Math.abs(xs[p] - x);
        if (dist < bestDist) {
          bestDist = dist;
          best = p;
        }
      }
      return best;
    }

    function onMove(ev) {
      const idx = nearestIndex(ev.clientX);
      const x = xs[idx];
      hoverG.setAttribute('visibility', 'visible');
      hoverLine.setAttribute('x1', String(x));
      hoverLine.setAttribute('x2', String(x));
      for (let d = 0; d < dots.length; d++) {
        const rawDot = Number(series[d].values[idx]) || 0;
        dots[d].setAttribute('cx', String(x));
        if (rawDot <= 0 && series.length > 2) {
          dots[d].setAttribute('visibility', 'hidden');
          continue;
        }
        dots[d].setAttribute('visibility', 'visible');
        dots[d].setAttribute('cy', String(yAt(d, tops[d][idx])));
      }
      let rows = '';
      let shown = 0;
      for (let r = series.length - 1; r >= 0; r--) {
        const raw = Number(series[r].values[idx]) || 0;
        if (raw <= 0 && series.length > 2) continue;
        shown += 1;
        rows +=
          `<div class="stats-tooltip-row"><span class="stats-tooltip-swatch" style="background:${series[r].color}"></span><span class="stats-tooltip-name">${escapeHtml(series[r].label)}</span><span class="stats-tooltip-value">${formatSeriesValue(series[r], raw)}</span></div>`;
      }
      if (!shown) {
        rows =
          '<div class="stats-tooltip-row">' +
            '<span class="stats-tooltip-name">' + t('stats.total') + '</span>' +
            '<span class="stats-tooltip-value">0</span>' +
          '</div>';
      }
      showTooltip(
        ev.clientX,
        ev.clientY,
        `<div class="stats-tooltip-title">${escapeHtml(opts.formatTipTitle ? opts.formatTipTitle(labels[idx]) : labels[idx])}</div>${rows}`,
      );
    }

    function onLeave() {
      hoverG.setAttribute('visibility', 'hidden');
      hideTooltip();
    }

    svg.addEventListener('mousemove', onMove);
    svg.addEventListener('mouseleave', onLeave);
    state.onMove = onMove;
    state.onLeave = onLeave;
    return state;
  }

  function unbindChart(chart) {
    if (!chart) return;
    if (chart.svg && chart.onMove) chart.svg.removeEventListener('mousemove', chart.onMove);
    if (chart.svg && chart.onLeave) chart.svg.removeEventListener('mouseleave', chart.onLeave);
  }

  function showTooltip(clientX, clientY, html) {
    if (!tooltipEl) return;
    tooltipEl.hidden = false;
    tooltipEl.innerHTML = html;
    const pad = 12;
    const tw = tooltipEl.offsetWidth || 180;
    const th = tooltipEl.offsetHeight || 80;
    let x = clientX + 16;
    let y = clientY + 16;
    if (x + tw + pad > window.innerWidth) x = clientX - tw - 12;
    if (y + th + pad > window.innerHeight) y = clientY - th - 12;
    tooltipEl.style.left = `${Math.max(8, x)}px`;
    tooltipEl.style.top = `${Math.max(8, y)}px`;
  }

  function hideTooltip() {
    if (!tooltipEl) return;
    tooltipEl.hidden = true;
  }

  function linePath(xs, ys) {
    const n = ys.length;
    if (!n) return '';
    if (n === 1) return 'M' + xs[0] + ',' + ys[0];
    const m = monotoneTangents(xs, ys);
    let d = 'M' + xs[0] + ',' + ys[0];
    for (let i = 0; i < n - 1; i++) {
      const dx = xs[i + 1] - xs[i];
      d += 'C'
        + (xs[i] + dx / 3) + ',' + (ys[i] + m[i] * dx / 3) + ' '
        + (xs[i + 1] - dx / 3) + ',' + (ys[i + 1] - m[i + 1] * dx / 3) + ' '
        + xs[i + 1] + ',' + ys[i + 1];
    }
    return d;
  }

  function areaPath(xs, topYs, bottomYs) {
    const top = linePath(xs, topYs);
    if (!top) return '';
    const revXs = xs.slice().reverse();
    const revYs = bottomYs.slice().reverse();
    const bottom = linePath(revXs, revYs).replace(/^M/, 'L');
    return `${top}${bottom}Z`;
  }

  function monotoneTangents(xs, ys) {
    const n = ys.length;
    const delta = new Array(Math.max(0, n - 1));
    const m = new Array(n);
    let i;
    for (i = 0; i < n - 1; i++) {
      const dx = xs[i + 1] - xs[i];
      delta[i] = dx ? (ys[i + 1] - ys[i]) / dx : 0;
    }
    if (n === 1) {
      m[0] = 0;
      return m;
    }
    m[0] = delta[0];
    m[n - 1] = delta[n - 2];
    for (i = 1; i < n - 1; i++) {
      m[i] = (delta[i - 1] * delta[i] <= 0) ? 0 : (delta[i - 1] + delta[i]) / 2;
    }
    for (i = 0; i < n - 1; i++) {
      if (delta[i] === 0) {
        m[i] = 0;
        m[i + 1] = 0;
      } else {
        const a = m[i] / delta[i];
        const b = m[i + 1] / delta[i];
        const ss = a * a + b * b;
        if (ss > 9) {
          const t = 3 / Math.sqrt(ss);
          m[i] = t * a * delta[i];
          m[i + 1] = t * b * delta[i];
        }
      }
    }
    return m;
  }

  function tickIndices(n, maxTicks) {
    if (n <= maxTicks) {
      const all = [];
      for (let i = 0; i < n; i++) all.push(i);
      return all;
    }
    const step = Math.ceil((n - 1) / (maxTicks - 1));
    const out = [];
    for (let j = 0; j < n; j += step) out.push(j);
    if (out[out.length - 1] !== n - 1) out.push(n - 1);
    return out;
  }

  function currentRange() {
    for (let i = 0; i < RANGE_KEYS.length; i++) {
      if (RANGE_KEYS[i].key === rangeKey) return RANGE_KEYS[i];
    }
    return RANGE_KEYS[1];
  }

  function bucketsForRange(key) {
    const series = (summary && summary.series) || {};
    if (key === 'day') return Array.isArray(series.hourly) ? series.hourly : [];
    if (key === 'year') return Array.isArray(series.monthly) ? series.monthly : [];
    const daily = Array.isArray(series.daily) ? series.daily : [];
    if (key === 'week') return daily.slice(Math.max(0, daily.length - 7));
    return daily.slice(Math.max(0, daily.length - 30));
  }

  function axisFormats(range) {
    if (range.key === 'day') return { formatX: formatHourTick, formatTipTitle: formatHourTip };
    if (range.key === 'year') return { formatX: formatMonthTick, formatTipTitle: formatMonthTip };
    return { formatX: formatDayTick, formatTipTitle: formatDayTip };
  }

  function rollupMemoryByMonth(buckets) {
    const out = [];
    const map = new Map();
    for (let i = 0; i < buckets.length; i++) {
      const row = buckets[i];
      const matched = /^(\d{4}-\d{2})/.exec(row && row.key || '');
      if (!matched) continue;
      const key = matched[1];
      let bucket = map.get(key);
      if (!bucket) {
        bucket = { key, timestamp: row.timestamp };
        map.set(key, bucket);
        out.push(bucket);
      }
      mergeMemoryBucket(bucket, row);
    }
    return out;
  }

  function mergeMemoryBucket(target, row) {
    const keys = Object.keys(row || {});
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === 'key' || key === 'timestamp') continue;
      const value = row[key];
      if (typeof value === 'number') {
        target[key] = num(target[key]) + value;
      } else if (key === 'skips' && value && typeof value === 'object') {
        if (!target.skips) target.skips = {};
        const reasons = Object.keys(value);
        for (let r = 0; r < reasons.length; r++) {
          target.skips[reasons[r]] = num(target.skips[reasons[r]]) + num(value[reasons[r]]);
        }
      }
    }
  }

  function formatSeriesValue(series, raw) {
    if (series && series.unit === 'ms') {
      const ms = Math.max(0, Math.round(Number(raw) || 0));
      if (ms >= 10000) {
        const sec = ms / 1000;
        const text = sec >= 100 ? String(Math.round(sec)) : String(Math.round(sec * 10) / 10);
        return t('stats.seconds', { n: text });
      }
      return formatTokenCount(ms) + ' ms';
    }
    return formatTokenCount(raw);
  }

  function emptyKindTotals() {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 };
  }

  function kindFromBucket(bucket, kind) {
    const row = bucket && bucket.byKind ? bucket.byKind[kind] : null;
    if (row && typeof row === 'object') {
      return {
        inputTokens: Number(row.inputTokens) || 0,
        outputTokens: Number(row.outputTokens) || 0,
        totalTokens: Number(row.totalTokens) || 0,
        turns: Number(row.turns) || 0,
      };
    }
    if (kind === 'chat') {
      return {
        inputTokens: Number(bucket && bucket.inputTokens) || 0,
        outputTokens: Number(bucket && bucket.outputTokens) || 0,
        totalTokens: Number(bucket && bucket.totalTokens) || 0,
        turns: Number(bucket && bucket.turns) || 0,
      };
    }
    return emptyKindTotals();
  }

  function sumKindTotals(buckets) {
    const out = { chat: emptyKindTotals(), subAgent: emptyKindTotals(), memory: emptyKindTotals() };
    for (let i = 0; i < buckets.length; i++) {
      const chat = kindFromBucket(buckets[i], 'chat');
      const subAgent = kindFromBucket(buckets[i], 'subAgent');
      const memory = kindFromBucket(buckets[i], 'memory');
      out.chat.inputTokens += chat.inputTokens;
      out.chat.outputTokens += chat.outputTokens;
      out.chat.totalTokens += chat.totalTokens;
      out.chat.turns += chat.turns;
      out.subAgent.inputTokens += subAgent.inputTokens;
      out.subAgent.outputTokens += subAgent.outputTokens;
      out.subAgent.totalTokens += subAgent.totalTokens;
      out.subAgent.turns += subAgent.turns;
      out.memory.inputTokens += memory.inputTokens;
      out.memory.outputTokens += memory.outputTokens;
      out.memory.totalTokens += memory.totalTokens;
      out.memory.turns += memory.turns;
    }
    return out;
  }

  function sumValues(values) {
    let total = 0;
    for (let i = 0; i < values.length; i++) total += Number(values[i]) || 0;
    return total;
  }

  function chartColors() {
    const styles = getComputedStyle(document.documentElement);
    const out = [];
    for (let i = 0; i < CHART_COLOR_VARS.length; i++) {
      const value = styles.getPropertyValue(CHART_COLOR_VARS[i]).trim();
      out.push(value || '#6d8cff');
    }
    return out;
  }

  function modelChartColors() {
    return readColorVars(MODEL_COLOR_VARS, MODEL_COLOR_FALLBACKS);
  }

  function memoryChartColors() {
    return readColorVars(MEM_COLOR_VARS, MEM_COLOR_FALLBACKS);
  }

  function readColorVars(names, fallbacks) {
    const root = containerEl && containerEl.querySelector('.stats-root');
    const styles = getComputedStyle(root || document.documentElement);
    const out = [];
    for (let i = 0; i < names.length; i++) {
      const value = styles.getPropertyValue(names[i]).trim();
      out.push(value || fallbacks[i] || fallbacks[0]);
    }
    return out;
  }

  function formatTokenCount(n) {
    const num = typeof n === 'number' && isFinite(n) ? Math.max(0, Math.round(n)) : 0;
    try {
      return num.toLocaleString();
    } catch (_err) {
      return String(num);
    }
  }

  function parseStamp(key) {
    if (!key) return null;
    if (key.includes('T')) {
      const d = new Date(key.length === 16 ? `${key}:00` : key);
      return isNaN(d.getTime()) ? null : d;
    }
    const day = new Date(`${key}T00:00:00`);
    return isNaN(day.getTime()) ? null : day;
  }

  function formatHourTick(key) {
    const m = /T(\d{2}):/.exec(key || '');
    return m ? m[1] + ':00' : key;
  }

  function formatDayTick(key) {
    const d = parseStamp(key);
    if (!d) return key;
    return (d.getMonth() + 1) + '/' + d.getDate();
  }

  function formatMonthTick(key) {
    const matched = /^(\d{4})-(\d{2})/.exec(key || '');
    if (!matched) return key;
    return String(Number(matched[1]) % 100) + '/' + Number(matched[2]);
  }

  function formatMonthTip(key) {
    const matched = /^(\d{4})-(\d{2})/.exec(key || '');
    if (!matched) return key;
    return t('stats.yearMonth', { year: matched[1], month: Number(matched[2]) });
  }

  function formatHourTip(key) {
    const d = parseStamp(key);
    if (!d) return key;
    return t('stats.hourTip', { month: d.getMonth() + 1, day: d.getDate(), hour: pad2(d.getHours()) });
  }

  function formatDayTip(key) {
    const d = parseStamp(key);
    if (!d) return key;
    return t('stats.dayTip', { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() });
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  return {
    render,
    destroy,
  };
})();

if (typeof window !== 'undefined') {
  window.StatsPage = StatsPage;
}
