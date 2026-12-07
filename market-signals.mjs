import { closeMoments, closeZScore, closingRanges, compareHistoricalClose, curveStarts, historicalCloseReader, historicalPercentiles, liveBoardReader, londonDay, markets,
  currentMonth, minimumPercentileDays, monthLabel, percentileRank, readStrategy, strategyLegArgs, strategyRangeWindows, strategyStarts, strategySeries, typeLabel } from './curve-engine.mjs';
import { formatValue, showChart } from './chart.mjs';

const dayMs = 86_400_000;
const dateName = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'medium' });
const date = day => Number.isFinite(day) ? dateName.format(day * dayMs) : '—';
const unit = (value, suffix = 'bp') => Number.isFinite(value) ? `${formatValue(value, 'bp', true)} ${suffix}` : '—';
const esc = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const heatmapWindow = 560;
const sessionHistory = 30;
const lowBand = 20;
const highBand = 80;
const isoSession = day => new Date(day * dayMs).toISOString().slice(0, 10);
const utcClock = stamp => new Date(stamp).toISOString().slice(11, 16);
const shortDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const heatmapBucket = (start, front, fixed) => fixed ? 'Fixed delivery' :
  start < front + 12 ? 'Front' : start < front + 24 ? 'Belly' : 'Back';

function closeBaseline(closes, asOf, lookback) {
  return closes.filter(([day]) => day >= asOf - lookback && day < asOf);
}

function heatmapMark(level, baseline) {
  return { level, rank: baseline.length >= minimumPercentileDays ? percentileRank(level, baseline) : null, count: baseline.length };
}

function rankCell(mark, prior, { start, day, stamp, market, live = false }) {
  const flag = live ? ' heatmap-live' : '';
  const { rank, level, count } = mark ?? {};
  const roundedRank = Number.isFinite(rank) ? Math.round(rank * 10) / 10 : null;
  const direction = rank >= highBand ? ' heat-up heat-high' : Number.isFinite(rank) && rank <= lowBand ? ' heat-down heat-high'
    : rank >= 60 ? ' heat-up' : Number.isFinite(rank) && rank <= 40 ? ' heat-down' : '';
  const delta = Number.isFinite(rank) && Number.isFinite(prior?.rank) ? Number((rank - prior.rank).toFixed(1)) : null;
  const change = delta === null ? '' : `<small>${delta > 0 ? '+' : ''}${delta} pp</small>`;
  const value = roundedRank === null ? '—' : `${roundedRank}%`;
  const when = live ? 'live' : `${date(day)}${stamp === undefined ? '' : ` at ${utcClock(stamp)} UTC`}`;
  const detail = Number.isFinite(level) ? `${unit(level)} · ${count} prior daily closes${roundedRank === null ? ` · Need at least ${minimumPercentileDays} closes` : ''}` : 'No observation';
  return `<td class="heatmap-cell${flag}${direction}"><button type="button" data-heatmap-open="${start}/${day}/${stamp ?? ''}/${market}" class="heatmap-cell-button"
    title="${detail} · Open percentile chart" aria-label="${esc(`Open percentile chart for ${monthLabel(start)}, ${market}, ${when}${roundedRank === null ? '' : `, ${value}`}`)}"><strong>${value}</strong>${change}</button></td>`;
}

function firstExtreme(marks, threshold, hit) {
  let previous;
  for (const [time, { rank }] of marks) {
    if (!Number.isFinite(rank)) continue;
    if (hit(rank, threshold)) {
      if (previous === undefined) return `Already at ${utcClock(time)}`;
      if (!hit(previous, threshold)) return utcClock(time);
    }
    previous = rank;
  }
  return '—';
}

function intradayRanks(data, orders, history, day, lookback) {
  return orders.map((recipe, index) => {
    const legs = recipe.map(([market, family, delivery, tenor, weight]) => ({ market, family, delivery, tenor, weight }));
    const closes = history.strategyRows({ legs }, 'intermarket', 0, () => null);
    const baseline = closeBaseline(closes, day, lookback);
    const bars = (data.series[index] ?? []).filter(([stamp]) => Math.floor(stamp / dayMs) === day);
    return new Map(bars.map(([stamp, , , , close]) => [stamp, heatmapMark(close, baseline)]));
  });
}

function rankTimes(byMarket) {
  return [...new Set(byMarket.flatMap(marks => [...marks.keys()]))].sort((a, b) => a - b);
}

function crossingTable(series, byMarket) {
  const rows = series.map(({ name }, index) => {
    const marks = [...byMarket[index]].sort(([left], [right]) => left - right);
    const high = firstExtreme(marks, highBand, (rank, band) => rank >= band);
    const low = firstExtreme(marks, lowBand, (rank, band) => rank <= band);
    return `<tr><th scope="row">${esc(name)}</th><td>${high}</td><td>${low}</td></tr>`;
  });
  return `<div class="table-scroll"><table class="heatmap-crossings">
    <caption>First observed band entry · UTC</caption><thead><tr><th scope="col">Market</th>
    <th scope="col">Top 20%</th><th scope="col">Bottom 20%</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

export function mountPercentileHeatmap(main, { getBook, getFeed, getGroups, getOrders }) {
  main.innerHTML = `<section class="panel percentile-heatmap">
    <div class="panel-head wrap"><div><h2>Percentile Heatmap</h2>
      <p id="heatmap-coverage">QuantHub daily history</p></div>
      <div class="price-key"><span><i class="heat-down heat-high"></i>Bottom 20%</span>
      <span><i class="heat-up heat-high"></i>Top 20%</span></div></div>
    <div class="toolbar">
      <label class="input-label">Strategy <select id="heatmap-strategy"></select></label>
      <label class="input-label">Market <select id="heatmap-market"></select></label>
      <label class="input-label">View <select id="heatmap-view"><option value="daily">Daily</option><option value="intraday">Intraday</option></select></label>
      <label class="input-label">Lookback <select id="heatmap-window">${[30, 60, 240, heatmapWindow].map(days =>
        `<option value="${days}"${days === 240 ? ' selected' : ''}>${days} days</option>`).join('')}</select></label>
      <label class="input-label" id="heatmap-sessions-label">Sessions <select id="heatmap-sessions"><option>5</option><option selected>10</option><option>20</option></select></label>
      <label class="input-label" id="heatmap-bucket-label">Curve <select id="heatmap-bucket">
        <option value="all">All deliveries</option><option>Front</option><option>Belly</option><option>Back</option></select></label>
      <div class="control-group" id="heatmap-intraday" hidden>
        <label class="input-label">Delivery <select id="heatmap-delivery"></select></label>
        <label class="input-label">Session (UTC) <input id="heatmap-day" type="date" required></label>
        <label class="input-label">Interval <select id="heatmap-interval"><option value="10m">10 min</option><option value="1h">1 hour</option></select></label>
        <button type="button" class="button small" id="heatmap-refresh">Refresh intraday</button>
      </div>
    </div>
    <p id="heatmap-note" class="heatmap-note"></p>
    <p id="heatmap-status" class="heatmap-note heatmap-status" role="status" hidden></p>
    <div id="heatmap-results"></div>
  </section>
  <dialog id="heatmap-chart-dialog" class="heatmap-chart-dialog" aria-labelledby="heatmap-chart-title">
    <div class="dialog-head"><div><h2 id="heatmap-chart-title"></h2><p id="heatmap-chart-context"></p></div>
      <form method="dialog"><button type="submit" class="icon-button" aria-label="Close percentile chart">×</button></form>
    </div>
    <div class="control-group">
      <label class="input-label">Chart session (UTC) <input id="heatmap-chart-day" type="date" required></label>
      <label class="input-label">Chart interval <select id="heatmap-chart-interval"><option value="10m">10 min</option><option value="1h">1 hour</option></select></label>
      <button type="button" class="button small" id="heatmap-chart-refresh">Refresh chart</button>
    </div>
    <div id="heatmap-chart-legend" class="price-curve-legend chart-legend" role="group" aria-label="Market lines"></div>
    <p id="heatmap-chart-status" class="heatmap-note" role="status" hidden></p>
    <div id="heatmap-chart-plot" class="chart-shell" hidden></div>
    <div id="heatmap-chart-crossings"></div>
  </dialog>`;
  const field = id => main.querySelector(`#heatmap-${id}`);
  const product = field('strategy'), market = field('market'), view = field('view'), windowField = field('window');
  const sessionField = field('sessions'), bucketField = field('bucket'), delivery = field('delivery'), dateField = field('day'), interval = field('interval');
  const refresh = field('refresh'), results = field('results'), status = field('status');
  const dialog = field('chart-dialog'), chartDay = field('chart-day'), chartInterval = field('chart-interval');
  const chartRefresh = field('chart-refresh'), legend = field('chart-legend'), plot = field('chart-plot');
  const chartStatus = field('chart-status'), crossings = field('chart-crossings');
  const cache = new Map(), dailyRanks = new WeakMap();
  let book, history, today, choices, model, request, currentQuery, previousGrid;
  let chartSelection, chartRequest;
  const setOptions = (select, html, preferred) => {
    const value = select.value;
    select.innerHTML = html;
    if ([...select.options].some(option => option.value === value)) select.value = value;
    else if (preferred !== undefined && [...select.options].some(option => option.value === preferred)) select.value = preferred;
  };

  function setup() {
    const nextBook = getBook(), nextDay = Math.max(londonDay(), Math.floor(Date.now() / dayMs));
    if (book !== nextBook || today !== nextDay) {
      book = nextBook;
      today = nextDay;
      history = historicalPercentiles(book, today + 1, heatmapWindow + sessionHistory + 1);
    }
    if (!choices) {
      const groups = getGroups().filter(([, items]) => items.length);
      choices = new Map(groups.flatMap(([, items]) => items.map(strategy => [strategy.key, strategy])));
      setOptions(product, groups.map(([label, items]) => `<optgroup label="${esc(label)}">${items.map(strategy =>
        `<option value="${esc(strategy.key)}">${esc(strategy.name)}</option>`).join('')}</optgroup>`).join(''), 'spread/3');
    }
    const strategy = choices.get(product.value);
    const utcDay = Math.floor(Date.now() / dayMs);
    dateField.min = isoSession(utcDay - sessionHistory);
    dateField.max = isoSession(utcDay);
    if (!dateField.value || !dateField.validity.valid) dateField.value = dateField.max;
    if (!strategy) return null;
    if (model?.book !== book || model?.strategy !== strategy || model?.today !== today) {
      const fixed = strategy.legs.every(leg => leg.delivery != null);
      const front = currentMonth() + (2 - currentMonth() % 3);
      const starts = strategyStarts(book, strategy, { cadence: 'quarterly' }).sort((a, b) => a - b);
      const series = strategySeries(strategy);
      setOptions(market, (series.length > 1 ? '<option value="all">All three markets</option>' : '') + series.map(({ id, name }) =>
        `<option value="${id}">${esc(name)}</option>`).join(''));
      const bucket = start => heatmapBucket(start, front, fixed);
      setOptions(delivery, starts.map(start => `<option value="${start}">${monthLabel(start)} · ${bucket(start)}</option>`).join(''));
      model = { book, strategy, today, starts, series, bucket };
    }
    return { ...model, series: model.series.filter(({ id }) => market.value === 'all' || market.value === id), lookback: Number(windowField.value) };
  }

  function table(columns, rows, live = false) {
    return `<div class="table-scroll heatmap-scroll" tabindex="0" role="region" aria-label="Percentile heatmap grid"><table class="heatmap-grid" aria-label="Strategy percentiles">
      <thead><tr><th scope="col">Delivery</th><th scope="col">Market</th>${live ? '<th scope="col" class="heatmap-live">Live</th>' : ''}${columns.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead>
      ${rows.map(group => `<tbody><tr class="heatmap-band"><th scope="rowgroup" colspan="${columns.length + 2 + Number(live)}">${group.bucket}</th></tr>${group.rows.join('')}</tbody>`).join('')}
    </table></div>`;
  }

  function daily({ strategy, starts, series, bucket, lookback }) {
    const sessionDay = londonDay();
    const sessions = book.closeDays.filter(day => day < sessionDay).slice(-Number(sessionField.value));
    const feed = getFeed();
    const reader = liveBoardReader(book, feed.quotes);
    const sessionKey = [lookback, ...sessions].join('/');
    const groups = new Map();
    bucketField.disabled = strategy.legs.every(leg => leg.delivery != null);
    for (const start of starts) {
      const group = bucket(start);
      if (!bucketField.disabled && bucketField.value !== 'all' && bucketField.value !== group) continue;
      if (!groups.has(group)) groups.set(group, []);
      for (const { id, name } of series) {
        const closes = history.strategyRows(strategy, id, start, reader, true);
        let daily = dailyRanks.get(closes);
        if (daily?.key !== sessionKey) {
          const levels = new Map(closes);
          daily = { key: sessionKey, marks: sessions.map(day => heatmapMark(levels.get(day), closeBaseline(closes, day, lookback))) };
          dailyRanks.set(closes, daily);
        }
        const { marks } = daily;
        const live = feed.state === 'connected' ? readStrategy(strategy, id, start, reader) : null;
        const current = heatmapMark(live?.value, closeBaseline(closes, sessionDay, lookback));
        const cell = { start, market: name };
        groups.get(group).push(`<tr><th scope="row">${monthLabel(start)}</th><td>${esc(name)}</td>
          ${rankCell(current, marks.at(-1), { ...cell, day: Math.floor(Date.now() / dayMs), live: true })}
          ${marks.map((mark, i) => rankCell(mark, marks[i - 1], { ...cell, day: sessions[i] })).reverse().join('')}</tr>`);
      }
    }
    status.hidden = Boolean(groups.size && (sessions.length || feed.state === 'connected'));
    status.textContent = groups.size ? 'No published closes or connected live quotes.' :
      starts.length ? 'No deliveries in this curve section for the selected strategy.' : 'No quarterly deliveries are available for this strategy.';
    const grid = groups.size ? table(sessions.map(day => shortDay.format(day * dayMs)).reverse(),
      [...groups].map(([bucket, rows]) => ({ bucket, rows })), true) : '';
    if (grid === previousGrid) return;
    const oldScroll = results.querySelector('.heatmap-scroll');
    const focusedCell = results.contains(document.activeElement) ? document.activeElement.dataset.heatmapOpen : undefined;
    results.innerHTML = grid;
    previousGrid = grid;
    const scroll = results.querySelector('.heatmap-scroll');
    if (scroll && oldScroll) {
      scroll.scrollTop = oldScroll.scrollTop;
      scroll.scrollLeft = oldScroll.scrollLeft;
    }
    if (focusedCell) focusCell(focusedCell);
  }

  function intraday(data, selection, orders) {
    const { series, bucket, lookback } = selection;
    const start = Number(delivery.value), day = Date.parse(dateField.value) / dayMs;
    const byMarket = intradayRanks(data, orders, history, day, lookback);
    const times = rankTimes(byMarket);
    const warnings = data.warnings ?? [];
    status.hidden = Boolean(times.length && !warnings.length);
    status.textContent = warnings.join(' · ') || (times.length ? '' : 'No matching QuantHub bars for this session. Try another date or delivery.');
    if (!times.length) { results.innerHTML = ''; return; }
    const rows = series.map(({ name }, index) => `<tr><th scope="row">${monthLabel(start)}</th><td>${esc(name)}</td>
      ${times.map(stamp => rankCell(byMarket[index].get(stamp), null, { start, day, stamp, market: name })).join('')}</tr>`);
    const focusedCell = results.contains(document.activeElement) ? document.activeElement.dataset.heatmapOpen : undefined;
    results.innerHTML = crossingTable(series, byMarket) + table(times.map(utcClock), [{ bucket: bucket(start), rows }]);
    if (focusedCell) focusCell(focusedCell);
  }

  const barQuery = (interval, session, orders) => new URLSearchParams({
    interval, from: session, through: session, legs: JSON.stringify(orders),
  });

  async function fetchBars(params, signal) {
    const response = await fetch(`/api/structure-bars?${params}`, { signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || data.warnings?.join(' · ') || `HTTP ${response.status}`);
    if (!data.warnings?.length && data.series.some(rows => rows.length)) {
      if (cache.size >= 24) cache.delete(cache.keys().next().value);
      cache.set(params.toString(), { at: Date.now(), data });
    }
    return data;
  }

  function cachedBars(params) {
    const cached = cache.get(params.toString());
    if (cached && (params.get('from') !== dateField.max || Date.now() - cached.at < 60_000)) return cached.data;
  }

  async function update(force = false) {
    const previousHistory = history;
    const selection = setup();
    const isIntraday = view.value === 'intraday';
    field('intraday').hidden = !isIntraday;
    field('sessions-label').hidden = isIntraday;
    field('bucket-label').hidden = isIntraday;
    field('coverage').textContent = `QuantHub daily closes through ${date(history.latest)}`;
    field('note').textContent = isIntraday
      ? 'UTC bar start times · Select any cell to compare market lines.'
      : 'Front Q1–Q4 · Belly Q5–Q8 · Back Q9+ · Changes are in percentile points. Select a cell to open its intraday chart.';
    if (!isIntraday || !selection?.starts.length) {
      request?.abort();
      request = currentQuery = undefined;
      refresh.disabled = false;
      if (!isIntraday && selection) daily(selection);
      else {
        results.innerHTML = '';
        previousGrid = undefined;
        status.hidden = false;
        status.textContent = 'No quarterly deliveries are available for this strategy.';
      }
      return;
    }
    previousGrid = undefined;
    const { strategy, series, lookback } = selection;
    const orders = series.map(({ id }) => getOrders(strategy, id, Number(delivery.value)));
    const params = barQuery(interval.value, dateField.value, orders);
    const renderKey = JSON.stringify([params.toString(), lookback]);
    if (!force && currentQuery === renderKey && (history === previousHistory || request)) return;
    currentQuery = renderKey;
    request?.abort();
    request = undefined;
    const cached = !force && cachedBars(params);
    if (cached) {
      refresh.disabled = false;
      intraday(cached, selection, orders);
      return;
    }
    const controller = new AbortController();
    request = controller;
    results.innerHTML = '';
    status.hidden = false;
    status.textContent = 'Loading QuantHub intraday bars…';
    refresh.disabled = true;
    try {
      const data = await fetchBars(params, controller.signal);
      if (request !== controller) return;
      intraday(data, selection, orders);
    } catch (error) {
      if (request === controller) status.textContent = `Could not load intraday bars. ${error.message}`;
    } finally {
      if (request === controller) {
        request = undefined;
        refresh.disabled = false;
      }
    }
  }

  function focusCell(key) {
    results.querySelector(`[data-heatmap-open="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }

  function renderChart() {
    const { start, strategy, series, data, marks, day, stamp, clickedInterval } = chartSelection;
    if (!data) return;
    const starts = rankTimes(marks);
    const shown = series.map((line, index) => ({ ...line, ranks: marks[index] }))
      .filter(line => !chartSelection.hidden.has(line.id));
    const lines = shown.map(line => ({ ...line, label: line.name, points: starts.map(time => ({ value: line.ranks.get(time)?.rank })) }));
    const message = data.warnings?.join(' · ') || (starts.length ? '' : 'No matching QuantHub bars for this session. Try another date.');
    chartStatus.textContent = message;
    chartStatus.hidden = !message;
    plot.hidden = !starts.length;
    if (!starts.length) { crossings.innerHTML = ''; return; }
    const pinned = clickedInterval === chartInterval.value && stamp !== undefined && Math.floor(stamp / dayMs) === day;
    showChart(plot, {
      label: `${strategy.name} · ${monthLabel(start)} · Intraday percentile`,
      starts, series: lines, unit: '%', axisTitle: 'Percentile', yRange: [0, 100], connectGaps: true,
      selectedStart: pinned ? stamp : undefined, tickLabel: utcClock, describe: time => `${utcClock(time)} UTC`,
      sigmaPreference: { enabled: false },
      empty: shown.length ? 'No percentile ranks for the visible markets in this session.' : 'Turn on a market to show its percentile.',
    });
    crossings.innerHTML = shown.length ? crossingTable(shown, shown.map(line => line.ranks)) : '';
  }

  async function loadChart(force = false) {
    chartRequest?.abort();
    chartRequest = undefined;
    const selection = chartSelection;
    if (!chartDay.validity.valid || !chartDay.value) {
      selection.data = undefined;
      selection.key = undefined;
      plot.hidden = true;
      crossings.innerHTML = '';
      chartStatus.textContent = 'Select a valid UTC session.';
      chartStatus.hidden = false;
      chartRefresh.disabled = false;
      return;
    }
    const params = barQuery(chartInterval.value, chartDay.value, selection.orders);
    const day = Date.parse(chartDay.value) / dayMs;
    const key = params.toString();
    const cached = !force && cachedBars(params);
    const show = data => {
      Object.assign(selection, { data, day, key, marks: intradayRanks(data, selection.orders, history, day, selection.lookback) });
      renderChart();
    };
    if (cached) {
      chartRefresh.disabled = false;
      show(cached);
      return;
    }
    if (selection.key !== key) {
      selection.data = undefined;
      plot.hidden = true;
      crossings.innerHTML = '';
    }
    const controller = new AbortController();
    chartRequest = controller;
    chartStatus.hidden = false;
    chartStatus.textContent = selection.data ? 'Refreshing QuantHub intraday bars…' : 'Loading QuantHub intraday bars…';
    chartRefresh.disabled = true;
    try {
      const data = await fetchBars(params, controller.signal);
      if (chartRequest === controller) show(data);
    } catch (error) {
      if (chartRequest === controller) {
        chartStatus.hidden = false;
        chartStatus.textContent = `Could not load intraday bars. ${error.message}`;
      }
    } finally {
      if (chartRequest === controller) {
        chartRequest = undefined;
        chartRefresh.disabled = false;
      }
    }
  }

  results.addEventListener('click', event => {
    const button = event.target.closest('[data-heatmap-open]');
    if (!button || !model) return;
    const [delivery, session, timestamp] = button.dataset.heatmapOpen.split('/');
    const start = Number(delivery), day = Number(session);
    const { strategy, series } = model;
    chartSelection = {
      start, strategy, series, lookback: Number(windowField.value),
      stamp: timestamp ? Number(timestamp) : undefined, clickedInterval: interval.value,
      cell: button.dataset.heatmapOpen, hidden: new Set(),
      orders: series.map(({ id }) => getOrders(strategy, id, start)),
    };
    field('chart-title').textContent = `${strategy.name} · ${monthLabel(start)}`;
    field('chart-context').textContent = `Intraday percentiles against the prior ${chartSelection.lookback} days of daily closes`;
    chartDay.min = isoSession(Math.min(day, Date.parse(dateField.min) / dayMs));
    chartDay.max = dateField.max;
    chartDay.value = isoSession(day);
    chartInterval.value = interval.value;
    plot.replaceChildren();
    legend.innerHTML = series.map(({ id, name }) => `<button type="button" data-heatmap-line="${esc(id)}" aria-pressed="true">
      <i class="legend-line ${esc(id)}" aria-hidden="true"></i>${esc(name)}</button>`).join('')
      + '<span class="zoom-hint">Scroll to zoom · Double-click to reset</span>';
    dialog.showModal();
    loadChart();
  });

  legend.addEventListener('click', event => {
    const button = event.target.closest('[data-heatmap-line]');
    if (!button || !chartSelection) return;
    const id = button.dataset.heatmapLine;
    const off = button.getAttribute('aria-pressed') === 'true';
    if (off) chartSelection.hidden.add(id);
    else chartSelection.hidden.delete(id);
    button.setAttribute('aria-pressed', String(!off));
    renderChart();
  });
  chartDay.addEventListener('change', () => loadChart());
  chartInterval.addEventListener('change', () => loadChart());
  chartRefresh.addEventListener('click', () => loadChart(true));
  dialog.addEventListener('close', () => {
    chartRequest?.abort();
    chartRequest = undefined;
    if (chartSelection) focusCell(chartSelection.cell);
    chartSelection = undefined;
  });

  for (const control of [product, market, view, windowField, sessionField, bucketField, delivery, dateField, interval]) {
    control.addEventListener('change', () => update());
  }
  refresh.addEventListener('click', () => update(true));
  const poll = setInterval(() => {
    if (document.hidden) return;
    if (dialog.open) {
      if (!chartRequest && chartDay.value === chartDay.max) loadChart(true);
    } else if (view.value === 'intraday' && !request && dateField.value === dateField.max) update(true);
  }, 120_000);
  update();
  return {
    update,
    invalidate() { choices = undefined; currentQuery = undefined; update(); },
    dispose() {
      clearInterval(poll);
      request?.abort();
      chartRequest?.abort();
      request = chartRequest = undefined;
      chartSelection = undefined;
      if (dialog.open) dialog.close();
    },
  };
}

const average = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const deviation = values => {
  if (values.length < 10) return null;
  const mean = average(values);
  return Math.sqrt(average(values.map(value => (value - mean) ** 2)));
};
const instruments = ['spread', 'fly'].flatMap(family => [3, 6, 12].map(tenor => ({
  id: `${family}/${tenor}`, name: typeLabel(family, tenor), family, tenor,
})));
const macro = [
  ['2s10s', 'Treasury 2s10s', rates => (rates[2] - rates[0]) * 100],
  ['10s30s', 'Treasury 10s30s', rates => (rates[3] - rates[2]) * 100],
  ['2s5s10s', 'Treasury 2s5s10s fly', rates => (2 * rates[1] - rates[0] - rates[2]) * 100],
];

export function dailyMoves(levels) {
  return levels.map((level, i) => Number.isFinite(level) && Number.isFinite(levels[i - 1]) ? level - levels[i - 1] : null);
}

function fit(rows) {
  if (rows.length < 10) return null;
  const x = average(rows.map(pair => pair[0])), y = average(rows.map(pair => pair[1]));
  let xx = 0, yy = 0, xy = 0;
  for (const [a, b] of rows) {
    xx += (a - x) ** 2;
    yy += (b - y) ** 2;
    xy += (a - x) * (b - y);
  }
  if (!(xx > 0 && yy > 0)) return null;
  const beta = xy / xx;
  return { correlation: xy / Math.sqrt(xx * yy), beta, intercept: y - beta * x };
}

export function lagEvidence(leader, follower, lag) {
  const pairs = [];
  for (let i = lag; i < follower.length; i++) {
    const a = leader[i - lag], b = follower[i];
    if (Number.isFinite(a) && Number.isFinite(b)) pairs.push([a, b]);
  }
  const split = Math.floor(pairs.length * .7);
  const train = fit(pairs.slice(0, split)), validation = pairs.slice(split);
  if (!train || validation.length < 10) return { pairs: pairs.length };
  const directional = validation.filter(([a, b]) => a !== 0 && b !== 0);
  const hit = directional.length
    ? directional.filter(([a, b]) => Math.sign(train.intercept + train.beta * a) === Math.sign(b)).length / directional.length
    : null;
  return { ...train, pairs: pairs.length, validation: validation.length, testCorrelation: fit(validation)?.correlation, hit,
    directional: directional.length };
}

export function quarterlyBreakoutPairs(points, minimumBreak, direction = 'all', oppositeOnly = false) {
  const byStart = new Map(points.map(point => [point.start, point]));
  const results = [];
  for (const lead of points) {
    if (!Number.isFinite(lead.value) || !lead.range || lead.range.count < minimumPercentileDays) continue;
    const side = compareHistoricalClose(lead.value, lead.range.high) > 0 ? 'up'
      : compareHistoricalClose(lead.value, lead.range.low) < 0 ? 'down' : '';
    if (!side || (direction !== 'all' && direction !== side)) continue;
    const sign = side === 'up' ? 1 : -1;
    const boundary = side === 'up' ? 'high' : 'low';
    const distance = sign * (lead.value - lead.range[boundary]);
    if (compareHistoricalClose(distance, minimumBreak) < 0) continue;
    for (const offset of [-3, 3]) {
      const lag = byStart.get(lead.start + offset);
      if (!Number.isFinite(lag?.value) || !lag.range || lag.range.count < minimumPercentileDays ||
        compareHistoricalClose(lag.value, lag.range.low) < 0 || compareHistoricalClose(lag.value, lag.range.high) > 0) continue;
      const lagMove = Number.isFinite(lag.previous) ? lag.value - lag.previous : null;
      if (oppositeOnly && (lagMove === null || compareHistoricalClose(sign * lagMove, 0) >= 0)) continue;
      results.push({ lead, lag, side, distance, offset, lagMove, boundary,
        toBoundary: Math.max(0, sign * (lag.range[boundary] - lag.value)) });
    }
  }
  return results;
}

export function breakoutPairHistory(leadCloses, lagCloses, today, window) {
  const lag = new Map(lagCloses);
  const rows = leadCloses.flatMap(([day, lead]) => {
    const follower = lag.get(day);
    return day >= today - window && day < today && Number.isFinite(lead) && Number.isFinite(follower)
      ? [[day, lead, follower, lead - follower]] : [];
  }).sort(([a], [b]) => a - b);
  const changes = rows.slice(1).map(([, lead, follower], i) => [lead - rows[i][1], follower - rows[i][2]]);
  return { rows, changes: changes.length, correlation: fit(changes)?.correlation ?? null };
}

export function breakoutGapStatistics(rows, today) {
  const gaps = rows.map(([day, , , gap]) => [day, gap]);
  const latest = gaps.at(-1);
  return closingRanges(gaps, today).map(range => {
    const sample = gaps.filter(([day]) => day >= today - range.days && day < today);
    const prior = sample.at(-1) === latest ? sample.slice(0, -1) : sample;
    return { ...range, liveMoments: closeMoments(sample), priorMoments: closeMoments(prior) };
  });
}

export function mountQuarterlyBreakouts(main, { getBook, getFeed, getGroups, openCharts }) {
  main.innerHTML = `<div class="page-header"><div class="page-title"><h1>Quarterly Breakouts</h1>
    <p>Find spreads, flies, and structures where one delivery has broken its range and an adjacent delivery is still inside its own range.</p></div>
    <div id="breakout-chart-controls" class="control-group" hidden>
      <output aria-live="polite"></output>
      <button type="button" class="button small" data-tile-charts>Tile charts</button>
      <button type="button" class="button small" data-show-charts>Hide charts</button>
    </div></div>
    <section class="panel">
      <div class="toolbar breakout-controls">
        <label class="input-label">Range lookback <select name="window">${strategyRangeWindows.map(days => `<option value="${days}">${days} days</option>`).join('')}</select></label>
        <label class="input-label">Market / pair <select name="market"></select></label>
        <label class="input-label">Product group <select name="group"></select></label>
        <label class="input-label">Breakout <select name="direction"><option value="all">Both directions</option><option value="up">Above range</option><option value="down">Below range</option></select></label>
        <label class="input-label">Minimum break (bp) <input type="number" name="minimum" min="0" step="0.01" value="0.25" required></label>
        <label class="check"><input type="checkbox" name="opposite"> Laggard moving opposite</label>
      </div>
      <p class="notice" id="breakout-status" role="status"></p>
      <div id="breakout-results" class="table-scroll breakout-results"></div>
    </section>
    <dialog class="breakout-compare-dialog" aria-labelledby="breakout-compare-title">
      <div class="dialog-head"><div><h2 id="breakout-compare-title"></h2><p data-breakout-context></p></div>
        <form method="dialog"><button type="submit" class="icon-button" aria-label="Close breakout comparison">×</button></form>
      </div>
      <div class="control-group breakout-compare-actions">
        <label class="input-label">History lookback <select name="compare-lookback">
          ${strategyRangeWindows.map(days => `<option value="${days}">${days} days</option>`).join('')}
        </select></label>
        <button class="button small" type="button" data-breakout-candles>Open individual OHLC charts</button>
        <span class="as-num" data-breakout-live-gap></span>
      </div>
      <div class="price-curve-legend chart-legend" aria-label="Chart lines">
        <button type="button" data-breakout-line="lead" aria-pressed="true"><i class="legend-line SR3"></i><span></span></button>
        <button type="button" data-breakout-line="lag" aria-pressed="true"><i class="legend-line SO3"></i><span></span></button>
        <button type="button" data-breakout-gap-overlay aria-pressed="false"><i class="legend-line I"></i>Historical gap overlay</button>
        <span class="zoom-hint">Scroll to zoom · Double-click to reset</span>
      </div>
      <div class="chart-shell breakout-pair-levels"></div>
      <h3 class="breakout-gap-title">Historical gap</h3>
      <p class="breakout-pair-summary" data-breakout-pair-summary></p>
      <div class="table-scroll breakout-gap-stats" data-breakout-gap-stats></div>
      <div class="chart-shell breakout-pair-gap"></div>
    </dialog>`;
  main.scrollTop = 0;
  const controls = main.querySelector('.breakout-controls');
  const fields = Object.fromEntries([...controls.querySelectorAll('select, input')].map(field => [field.name, field]));
  const status = main.querySelector('#breakout-status');
  const results = main.querySelector('#breakout-results');
  const comparison = main.querySelector('.breakout-compare-dialog');
  const compareLookback = comparison.querySelector('select');
  const leadChart = comparison.querySelector('.breakout-pair-levels');
  const gapChart = comparison.querySelector('.breakout-pair-gap');
  const gapOverlay = comparison.querySelector('[data-breakout-gap-overlay]');
  const gapStats = comparison.querySelector('[data-breakout-gap-stats]');
  const lineButtons = [...comparison.querySelectorAll('[data-breakout-line]')];
  const windows = new WeakMap();
  let observedBook, groups, today, history, selection, candidates = [];

  function showLiveGap(reader) {
    if (!comparison.open || !selection) return;
    const { group, lead, lag } = selection.candidate;
    const level = point => reader ? readStrategy(group.strategy, group.id, point.start, reader)?.value : undefined;
    const first = level(lead), second = level(lag);
    const hasLive = Number.isFinite(first) && Number.isFinite(second);
    const gap = hasLive ? first - second : selection.latestGap;
    const live = comparison.querySelector('[data-breakout-live-gap]');
    const text = hasLive ? `Live gap ${unit(gap)}`
      : Number.isFinite(gap) ? `Last shared gap ${unit(gap)} · ${date(selection.latestDay)}` : 'Gap unavailable';
    if (live.textContent !== text) live.textContent = text;
    const markup = `<table aria-label="Leader minus laggard gap statistics">
      <thead><tr><th scope="col">Lookback</th><th scope="col">Low (bp)</th><th scope="col">High (bp)</th>
        <th scope="col">Gap z-score</th><th scope="col">Shared closes</th><th scope="col">Gap position</th></tr></thead>
      <tbody>${selection.stats.map(range => {
        const score = closeZScore(gap, hasLive ? range.liveMoments : range.priorMoments);
        let position = '';
        if (range.count >= minimumPercentileDays && Number.isFinite(gap)) {
          const low = compareHistoricalClose(gap, range.low), high = compareHistoricalClose(gap, range.high);
          position = low < 0 ? 'Below low' : high > 0 ? 'Above high' : low === 0 && high === 0 ? 'At both'
            : low === 0 ? 'At low' : high === 0 ? 'At high' : 'Inside range';
        }
        return `<tr><th scope="row">${range.days} days</th>
          <td class="as-num">${formatValue(range.low, 'bp')}</td><td class="as-num">${formatValue(range.high, 'bp')}</td>
          <td class="as-num">${score === null ? '—' : `${formatValue(score, 'bp', true)}σ`}</td>
          <td class="as-num">${range.count}</td>
          <td class="${position && position !== 'Inside range' ? 'breakout-gap-extreme' : ''}">${position || '—'}</td></tr>`;
      }).join('')}</tbody></table>`;
    if (gapStats.dataset.markup !== markup) {
      gapStats.innerHTML = markup;
      gapStats.dataset.markup = markup;
    }
  }

  function renderPair() {
    const { lead, lag } = selection.candidate;
    const window = Number(compareLookback.value);
    const { rows, correlation, changes } = breakoutPairHistory(lead.closes, lag.closes, today, window);
    const [leader, laggard] = [`Leader · ${monthLabel(lead.start)}`, `Laggard · ${monthLabel(lag.start)}`];
    const starts = rows.map(([day]) => day);
    const tickLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: '2-digit' });
    const base = { starts, unit: 'bp', describe: date, tickLabel: day => tickLabel.format(day * dayMs), sigmaBasis: 'shared daily closes' };
    const visible = [
      { id: 'SR3', label: leader, points: rows.map(([, value]) => ({ value })) },
      { id: 'SO3', label: laggard, points: rows.map(([, , value]) => ({ value })) },
    ].filter((_, index) => lineButtons[index].getAttribute('aria-pressed') === 'true');
    const empty = 'No shared daily closes in this lookback.';
    const gap = { id: 'I', label: 'Historical gap', points: rows.map(([, , , value]) => ({ value })), unit: 'bp', axisTitle: 'Gap (bp)' };
    const showGap = gapOverlay.getAttribute('aria-pressed') === 'true';
    showChart(leadChart, { ...base, label: 'Leader and laggard daily closes', series: visible,
      secondary: showGap ? gap : undefined,
      empty: visible.length || showGap ? empty : 'Turn on a chart line to show its history.' });
    gapChart.hidden = showGap;
    if (!showGap) showChart(gapChart, { ...base, label: 'Leader minus laggard daily closes', series: [gap], empty });
    const latest = rows.at(-1);
    const score = correlation === null ? 'Correlation unavailable' : `Correlation ${formatValue(correlation, 'bp', true)}`;
    comparison.querySelector('[data-breakout-pair-summary]').textContent = [
      'Leader minus laggard',
      latest ? `Latest shared close ${unit(latest[3])} on ${date(latest[0])}` : '',
      `${score} on ${changes} matched daily changes`,
    ].filter(Boolean).join(' · ');
  }

  function openComparison(candidate, triggerLabel) {
    const { group, lead, lag } = candidate;
    const { rows } = breakoutPairHistory(lead.closes, lag.closes, today, strategyRangeWindows.at(-1));
    const last = rows.at(-1);
    selection = { candidate, triggerLabel, stats: breakoutGapStatistics(rows, today), latestDay: last?.[0], latestGap: last?.[3] };
    comparison.querySelector('h2').textContent = group.name;
    comparison.querySelector('[data-breakout-context]').textContent = `${group.marketLabel} · ${monthLabel(lead.start)} vs ${monthLabel(lag.start)}`;
    lineButtons.forEach((button, i) => {
      button.setAttribute('aria-pressed', 'true');
      button.querySelector('span').textContent = i === 0 ? `Leader · ${monthLabel(lead.start)}` : `Laggard · ${monthLabel(lag.start)}`;
    });
    compareLookback.value = String(strategyRangeWindows.at(-1));
    gapOverlay.setAttribute('aria-pressed', 'false');
    leadChart.replaceChildren();
    gapChart.replaceChildren();
    comparison.returnValue = '';
    comparison.showModal();
    comparison.scrollTop = 0;
    renderPair();
    const feed = getFeed();
    showLiveGap(feed.state === 'connected' ? liveBoardReader(getBook(), feed.quotes) : null);
  }

  function rebuildOptions(field, values, label) {
    const selected = field.value;
    field.replaceChildren(new Option(label, 'all'), ...values.map(value => new Option(value, value)));
    if (values.includes(selected)) field.value = selected;
  }

  function historyFor(closes, window) {
    if (!windows.has(closes)) {
      const ranges = new Map(closingRanges(closes, today).map(range => [range.days, range]));
      let previous;
      for (const close of closes) if (!previous || close[0] > previous[0]) previous = close;
      windows.set(closes, { ranges, previous });
    }
    const entry = windows.get(closes);
    return { range: entry.ranges.get(window), previous: entry.previous?.[1], previousDay: entry.previous?.[0] };
  }

  function update() {
    const book = getBook();
    const day = londonDay();
    if (book !== observedBook || day !== today) {
      observedBook = book;
      today = day;
      history = historicalPercentiles(book, today, strategyRangeWindows.at(-1));
      groups = getGroups().map(group => ({
        ...group, starts: strategyStarts(book, group.strategy, { cadence: 'quarterly' }).sort((a, b) => a - b),
      })).filter(group => group.starts.some((start, index) => group.starts[index + 1] - start === 3));
      rebuildOptions(fields.market, [...new Set(groups.map(group => group.marketLabel))], 'All markets and pairs');
      rebuildOptions(fields.group, [...new Set(groups.map(group => group.group))], 'All products');
    }
    const feed = getFeed();
    if (feed.state !== 'connected') {
      showLiveGap(null);
      candidates = [];
      status.textContent = 'Connect live prices to scan for breakouts.';
      results.replaceChildren();
      return;
    }
    if (!fields.minimum.validity.valid) {
      candidates = [];
      status.textContent = 'Enter a valid minimum breakout in basis points.';
      results.replaceChildren();
      return;
    }
    const reader = liveBoardReader(book, feed.quotes);
    showLiveGap(reader);
    const window = Number(fields.window.value);
    const selected = groups.filter(group => (fields.market.value === 'all' || group.marketLabel === fields.market.value)
      && (fields.group.value === 'all' || group.group === fields.group.value));
    let assessed = 0;
    candidates = selected.flatMap(group => {
      const series = group.starts.map(start => {
        const point = readStrategy(group.strategy, group.id, start, reader);
        if (!point) return { start };
        const closes = history.strategyRows(group.strategy, group.id, start, reader);
        const values = historyFor(closes, window);
        if (values.range.count >= minimumPercentileDays) assessed++;
        return { start, value: point.value, closes, ...values };
      });
      return quarterlyBreakoutPairs(series, fields.minimum.valueAsNumber, fields.direction.value, fields.opposite.checked)
        .map(pair => ({ ...pair, group }));
    }).sort((a, b) => b.distance - a.distance || a.toBoundary - b.toBoundary);
    const summary = `${candidates.length} candidate${candidates.length === 1 ? '' : 's'} · ${assessed.toLocaleString('en-GB')} quoted deliveries with enough history · QuantHub closes through ${date(history.latest)}`;
    if (status.textContent !== summary) status.textContent = summary;
    const markup = candidates.length ? `<table aria-label="Quarterly lead–lag breakouts">
      <thead><tr><th scope="col">Structure</th><th scope="col">Market / pair</th><th scope="col">Leader</th><th scope="col">Leader VWAP</th>
        <th scope="col">Breakout</th><th scope="col">Laggard</th><th scope="col">Laggard VWAP</th><th scope="col">Laggard Δ vs close</th>
        <th scope="col">To laggard’s boundary</th><th scope="col">Charts</th></tr></thead>
      <tbody>${candidates.map(({ group, lead, lag, side, distance, offset, lagMove, boundary, toBoundary }, index) => `<tr>
        <th scope="row">${esc(group.name)}</th><td>${esc(group.marketLabel)}</td><td>${monthLabel(lead.start)}</td>
        <td class="as-num" title="${esc(`Range ${formatValue(lead.range.low, 'bp')} to ${formatValue(lead.range.high, 'bp')} bp · Last close ${date(lead.previousDay)}`)}">${formatValue(lead.value, 'bp')}</td>
        <td><span class="breakout-${side}">${side === 'up' ? 'Above' : 'Below'} by ${formatValue(distance, 'bp')} bp</span></td>
        <td>${monthLabel(lag.start)} <small>${offset < 0 ? 'Previous' : 'Next'}</small></td>
        <td class="as-num" title="${esc(`Range ${formatValue(lag.range.low, 'bp')} to ${formatValue(lag.range.high, 'bp')} bp · Last close ${date(lag.previousDay)}`)}">${formatValue(lag.value, 'bp')}</td>
        <td class="as-num">${unit(lagMove)}</td><td class="as-num">${formatValue(toBoundary, 'bp')} bp to ${boundary}</td>
        <td><button class="button small" type="button" data-breakout-index="${index}"
          aria-label="${esc(`Compare ${group.name} · ${group.marketLabel} · ${monthLabel(lead.start)} and ${monthLabel(lag.start)}`)}">Compare</button></td>
      </tr>`).join('')}</tbody></table>` : '<p class="empty">No adjacent deliveries match the current breakout filters.</p>';
    if (markup !== results.dataset.markup || !results.firstChild) {
      const focused = results.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
      const { scrollLeft, scrollTop } = results;
      results.innerHTML = markup;
      results.dataset.markup = markup;
      results.scrollLeft = scrollLeft;
      results.scrollTop = scrollTop;
      if (focused) [...results.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === focused)?.focus({ preventScroll: true });
    }
  }

  controls.addEventListener('change', update);
  compareLookback.addEventListener('change', renderPair);
  for (const button of [...lineButtons, gapOverlay]) button.addEventListener('click', () => {
    button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
    renderPair();
  });
  comparison.querySelector('[data-breakout-candles]').addEventListener('click', () => {
    const { candidate, triggerLabel } = selection;
    comparison.close('candles');
    openCharts(candidate, triggerLabel, today);
  });
  comparison.addEventListener('close', () => {
    if (comparison.returnValue === 'candles') return;
    const label = selection?.triggerLabel;
    [...results.querySelectorAll('[data-breakout-index]')].find(button => button.getAttribute('aria-label') === label)
      ?.focus({ preventScroll: true });
  });
  results.addEventListener('click', event => {
    const button = event.target.closest('[data-breakout-index]');
    const candidate = button ? candidates[Number(button.dataset.breakoutIndex)] : undefined;
    if (candidate) openComparison(candidate, button.getAttribute('aria-label'));
  });
  return {
    update,
    invalidate() { observedBook = undefined; update(); },
  };
}

export function mountMarketSignals(main, getBook, getFeed, structures, getSaved) {
  main.innerHTML = `<div class="page-header"><div class="page-title"><h1>Market Signals</h1>
    <p>Track moves across rates, Treasury curvature and gold.</p></div></div>
    <section class="panel signals-context" aria-label="Cross-asset context"></section>
    <div class="signals-grid">
      <section class="panel"><div class="panel-head"><div><h2>Lead–lag lab</h2>
        <p>Positive lag means the leader moved first. Fit uses the earliest 70% of matched sessions and validation uses the rest.</p></div></div>
        <div class="toolbar signals-controls">
          <label class="input-label">Leader <select id="signal-lead"></select></label>
          <label class="input-label">Leader delivery <select id="signal-lead-month"></select></label>
          <label class="input-label">Follower <select id="signal-follow"></select></label>
          <label class="input-label">Follower delivery <select id="signal-follow-month"></select></label>
          <label class="input-label">History <select id="signal-window"><option value="60">60 sessions</option><option value="120" selected>120 sessions</option><option value="240">240 sessions</option></select></label>
          <label class="input-label">Chart lag <select id="signal-lag"><option value="0">Same session</option><option value="1" selected>1 session</option><option value="2">2 sessions</option><option value="3">3 sessions</option></select></label>
        </div>
        <p class="notice" id="signal-reading" role="status"></p>
        <div class="chart-shell" id="signal-chart"></div><div class="chart-legend" id="signal-legend"></div>
        <div id="signal-stats" class="table-scroll"></div>
      </section>
      <section class="panel signals-plan">
        <div class="panel-head"><div><h2>Paper trade plan</h2><p>Set your own entry, stop, and target for the selected rates follower.</p></div></div>
        <form id="signal-plan">
          <label class="input-label">Direction <select name="side"><option value="1">Long</option><option value="-1">Short</option></select></label>
          <label class="input-label">Entry (bp) <input name="entry" type="number" step="0.01" required></label>
          <button type="button" class="button small" id="signal-use-live">Use live follower</button>
          <label class="input-label">Stop distance (bp) <input name="stop" type="number" min="0.01" step="0.01" required></label>
          <label class="input-label">Target distance (bp) <input name="target" type="number" min="0.01" step="0.01" required></label>
          <output id="signal-plan-result"></output>
        </form>
      </section>
    </div>
    <section class="panel lower-section">
      <div class="panel-head wrap"><div><h2>Catch-up watchlist</h2>
        <p>Two peers moved the same way in the last completed session. See how the third market is moving today across the first six deliveries.</p></div>
        <label class="input-label">Peer move threshold <select id="signal-shock"><option value="0.75">0.75σ</option><option value="1" selected>1σ</option><option value="1.5">1.5σ</option><option value="2">2σ</option></select></label></div>
      <div class="table-scroll signals-scanner" id="signal-scanner"></div>
    </section>
    <div class="signals-grid signals-market-charts">
      <section class="panel"><div class="panel-head"><div><h2>U.S. Treasury par yield curve</h2><p id="signal-treasury-dates"></p></div></div>
        <div class="chart-shell" id="signal-treasury-chart"></div></section>
      <section class="panel"><div class="panel-head"><div><h2>COMEX gold intraday</h2><p id="signal-gold-move"></p></div></div>
        <div class="chart-shell" id="signal-gold-chart"></div></section>
    </div>`;
  main.scrollTop = 0;
  const find = id => main.querySelector(`#${id}`);
  const lead = find('signal-lead'), follow = find('signal-follow'), leadMonth = find('signal-lead-month'), followMonth = find('signal-follow-month');
  const lookback = find('signal-window'), lagPicker = find('signal-lag'), shock = find('signal-shock');
  const plan = find('signal-plan');
  const goldDefault = 'GCG27';
  let gold = goldDefault, context, contextError, controller, lastContext = 0, closed = false;
  let selectedFollower, followerKey, watchRows = [], observedBook, definitions, catalogue;
  let moveCache = new Map(), scannerSignature = '';

  function refreshDefinitions(book) {
    const saved = getSaved();
    if (book === observedBook && saved === catalogue) return;
    observedBook = book;
    catalogue = saved;
    moveCache = new Map();
    scannerSignature = '';
    const configs = [...instruments, ...[...structures, ...saved].map(strategy => ({ id: `strategy/${strategy.id}`, name: strategy.name, strategy }))];
    definitions = configs.flatMap(config => (config.strategy ? strategySeries(config.strategy) : markets).map(market => ({
      ...config, key: `${market.id}/${config.id}`, market: market.id, label: `${market.name} · ${config.name}`, unit: 'bp',
    })));
    const leaders = [...definitions, ...macro.map(([key, label]) => ({ key, label })), { key: 'gold', label: 'COMEX gold futures' }];
    for (const [select, choices, fallback] of [[lead, leaders, 'SR3/fly/6'], [follow, definitions, 'I/fly/6']]) {
      const selected = select.value || fallback;
      select.innerHTML = choices.map(option => `<option value="${esc(option.key)}">${esc(option.label)}</option>`).join('');
      if (choices.some(option => option.key === selected)) select.value = selected;
    }
  }

  function setupMonth(select, book, def) {
    const choices = def ? (def.strategy ? strategyStarts(book, def.strategy, { cadence: 'quarterly' })
      : curveStarts(book, [def.market], def.family, def.tenor, { cadence: 'quarterly' })) : [];
    const markup = choices.map(month => `<option value="${month}">${monthLabel(month)}</option>`).join('');
    if (select.dataset.options !== markup) {
      const old = select.value;
      select.innerHTML = markup;
      select.dataset.options = markup;
      if (old && choices.includes(Number(old))) select.value = old;
    }
    select.disabled = !choices.length;
    return select.value ? Number(select.value) : null;
  }

  function rateSeries(book, days, def, start, live) {
    if (!def || start === null) return { levels: days.map(() => null), live: null };
    const read = reader => def.strategy ? readStrategy(def.strategy, def.market, start, reader) : reader(def.market, def.family, start, def.tenor);
    const legs = def.strategy ? def.strategy.legs.map(leg => strategyLegArgs(leg, def.market, start))
      : [[def.market, def.family, start, def.tenor]];
    const modes = legs.map(args => live(...args)?.source ?? '');
    const key = JSON.stringify([def.key, start, days[0], days.at(-1), modes]);
    if (!moveCache.has(key)) {
      const levels = days.map(day => read(historicalCloseReader(book, day, live))?.value ?? null);
      if (moveCache.size >= 600) moveCache.clear();
      moveCache.set(key, { levels, moves: dailyMoves(levels) });
    }
    return { ...moveCache.get(key), live: read(live)?.value ?? null };
  }

  function renderContext() {
    const treasury = context?.treasury ?? [], last = treasury.at(-1), prior = treasury.at(-2);
    const closes = context?.gold.closes ?? [], intraday = context?.gold.intraday ?? [], recent = intraday.at(-1);
    const previous = recent ? closes.findLast(row => row[0] < Math.floor(recent[0] / dayMs)) : closes.at(-1);
    const goldMove = recent && previous ? 100 * (recent[1] / previous[1] - 1) : null;
    const goldVol = deviation(closes.slice(-61).flatMap(([_, value], i, rows) => i ? [100 * (value / rows[i - 1][1] - 1)] : []));
    const markup = macro.map(([, label, read]) => `<div><h2>${label}</h2><strong>${last ? unit(read(last[1])) : '—'}</strong>
      <small>${last && prior ? `${unit(read(last[1]) - read(prior[1]))} change · ${date(last[0])}` : 'Daily published yields'}</small></div>`).join('')
      + `<div><label class="input-label">COMEX gold <select id="signal-gold">
          <option value="GCG27"${gold === 'GCG27' ? ' selected' : ''}>Feb 27</option><option value="GCZ26"${gold === 'GCZ26' ? ' selected' : ''}>Dec 26</option>
        </select></label><strong>${unit(goldMove, '%')}</strong><small>${recent
          ? `${new Date(recent[0] + 300_000).toISOString().slice(0, 16).replace('T', ' ')} UTC · 5m close${goldVol && Number.isFinite(goldMove) ? ` · ${formatValue(goldMove / goldVol, 'bp', true)}σ vs daily moves` : ''}`
          : 'Awaiting QuantHub candles'}</small></div>`
      + (contextError || context?.warnings.length ? `<p class="notice warning">${esc([contextError, ...context?.warnings ?? []].filter(Boolean).join(' · '))}</p>` : '');
    const host = main.querySelector('.signals-context');
    if (host.dataset.markup !== markup) { host.dataset.markup = markup; host.innerHTML = markup; }
    find('signal-treasury-dates').textContent = last ? `${date(last[0])} solid${prior ? ` · ${date(prior[0])} dashed` : ''}` : 'Published daily yields';
    showChart(find('signal-treasury-chart'), {
      label: 'U.S. Treasury par yields by tenor', axisTitle: 'Yield (%)', unit: 'price',
      starts: [2, 5, 10, 30], describe: year => `${year}Y`, tickLabel: year => `${year}Y`, empty: 'No published Treasury yields loaded.',
      series: [last, prior].filter(Boolean).map(([day, rates], index) => ({
        id: 'SR3', dashed: index === 1, label: date(day), points: rates.map(value => ({ value })),
      })),
    });
    const intradayMoves = intraday.map(([stamp, price], i) =>
      i && stamp - intraday[i - 1][0] === 300_000 ? price - intraday[i - 1][1] : null);
    const lastMove = intradayMoves.at(-1);
    const intradayVol = deviation(intradayMoves.slice(0, -1).filter(Number.isFinite));
    const impulse = intradayVol > 0 && Number.isFinite(lastMove) ? ` · ${formatValue(lastMove / intradayVol, 'bp', true)}σ` : '';
    const clockLabel = stamp => new Date(stamp).toISOString().slice(11, 16);
    find('signal-gold-move').textContent = recent
      ? `${gold} · Last 5-minute change ${unit(lastMove, 'USD')}${impulse} · UTC` : `${gold} · Awaiting QuantHub candles`;
    showChart(find('signal-gold-chart'), {
      label: 'COMEX gold five-minute closes', axisTitle: 'USD per troy ounce', unit: 'price',
      sigmaBasis: 'five-minute closes',
      starts: intraday.map(row => row[0] + 300_000), describe: stamp => `${clockLabel(stamp)} UTC`, tickLabel: clockLabel,
      empty: 'No gold candles loaded.',
      series: [{ id: 'SO3', label: gold, points: intraday.map(row => ({ value: row[1] })) }],
    });
  }

  function renderPlan() {
    const output = find('signal-plan-result');
    find('signal-use-live').disabled = !Number.isFinite(selectedFollower);
    const [entry, stop, target] = ['entry', 'stop', 'target'].map(name => plan.elements[name].valueAsNumber);
    if (!Number.isFinite(entry) || !(stop > 0) || !(target > 0)) {
      output.textContent = 'Enter the three levels to calculate the plan.';
      return;
    }
    const sign = Number(plan.elements.side.value);
    output.textContent = `Stop ${unit(entry - sign * stop)} · Target ${unit(entry + sign * target)} · ${(target / stop).toFixed(2)}× reward to risk`;
  }

  function renderScanner(book, days, live) {
    const host = find('signal-scanner');
    const previous = days.at(-1);
    const configs = new Map(definitions.filter(def => def.market !== 'intermarket').map(def => [def.id, def]));
    const candidates = [];
    for (const config of configs.values()) {
      const members = definitions.filter(def => def.id === config.id);
      if (members.length !== 3) continue;
      const starts = config.strategy ? strategyStarts(book, config.strategy, { cadence: 'quarterly' })
        : curveStarts(book, markets.map(m => m.id), config.family, config.tenor, { cadence: 'quarterly' });
      for (const start of starts.slice(0, 6)) {
        const quotes = members.map(def => {
          const rates = rateSeries(book, days, def, start, live);
          const vol = deviation(rates.moves.slice(-61, -1).filter(Number.isFinite));
          return { def, now: rates.live, prior: rates.levels.at(-1), move: rates.moves.at(-1), vol };
        });
        for (const follower of quotes) {
          const peers = quotes.filter(item => item !== follower);
          if (![follower.now, follower.prior, follower.move].every(Number.isFinite)
            || !peers.every(peer => Number.isFinite(peer.move) && peer.vol > 0)) continue;
          const sign = Math.sign(peers[0].move);
          const strength = Math.min(...peers.map(peer => sign * peer.move / peer.vol));
          if (strength < Number(shock.value)) continue;
          const current = follower.now - follower.prior;
          const status = sign * follower.move > Math.abs(peers[0].move + peers[1].move) / 4 ? 'Moved with peers'
            : sign * current > 0 ? 'Following today' : sign * current < 0 ? 'Diverging today' : 'Flat today';
          candidates.push({ config, start, follower, peers, current, strength, status });
        }
      }
    }
    candidates.sort((a, b) => b.strength - a.strength);
    watchRows = candidates;
    const markup = candidates.length ? `<table aria-label="Catch-up candidates"><thead><tr><th>Strategy / Delivery</th><th>Peer moves · ${date(previous)}</th>
      <th>Follower · prior move</th><th>Follower · live vs close</th><th>Pattern</th></tr></thead><tbody>
      ${candidates.map(({ config, start, follower, peers, current, strength, status }, i) => `<tr>
        <th scope="row"><button type="button" class="button small" data-signal-candidate="${i}">${esc(config.name)} · ${monthLabel(start)}</button></th>
        <td>${peers.map(peer => `${esc(peer.def.market)} ${unit(peer.move)}`).join(' · ')}</td>
        <td>${esc(follower.def.market)} ${unit(follower.move)}</td><td>${unit(current)}</td>
        <td>${status} · ${strength.toFixed(1)}σ peer move</td></tr>`).join('')}</tbody></table>`
      : '<p class="empty">No matched moves at this threshold.</p>';
    if (host.dataset.markup !== markup) { host.dataset.markup = markup; host.innerHTML = markup; }
  }

  function update() {
    if (closed) return;
    const book = getBook(), feed = getFeed();
    refreshDefinitions(book);
    renderContext();
    const today = londonDay();
    const sessions = book.closeDays.filter(day => day < today);
    const days = sessions.slice(-Math.max(120, Number(lookback.value)) - 1);
    const active = feed.state === 'connected';
    const live = liveBoardReader(book, active ? feed.quotes : {});
    const leadDef = definitions.find(def => def.key === lead.value), followDef = definitions.find(def => def.key === follow.value);
    const left = setupMonth(leadMonth, book, leadDef), right = setupMonth(followMonth, book, followDef);
    const a = leadDef ? rateSeries(book, days, leadDef, left, live) : {};
    const b = rateSeries(book, days, followDef, right, live);
    const maturity = macro.find(([key]) => key === lead.value);
    const extra = new Map(maturity ? (context?.treasury ?? []).map(([day, values]) => [day, maturity[2](values)]) : context?.gold.closes ?? []);
    const leadMoves = a.moves ?? dailyMoves(days.map(day => extra.get(day)));
    const followMoves = b.moves ?? days.map(() => null);
    const window = Number(lookback.value), shift = Number(lagPicker.value);
    const evidence = [0, 1, 2, 3].map(lag => lagEvidence(leadMoves.slice(-window), followMoves.slice(-window), lag));
    const recentMove = leadMoves.at(-1 - Math.max(0, shift - 1)), followerMove = Number.isFinite(b.live) && Number.isFinite(b.levels.at(-1)) ? b.live - b.levels.at(-1) : null;
    const leadVol = deviation(leadMoves.slice(-61, -Math.max(1, shift)).filter(Number.isFinite));
    const signal = evidence[shift];
    const reading = find('signal-reading');
    let message = `Leader ${date(days.at(-Math.max(1, shift)))} ${unit(recentMove, lead.value === 'gold' ? 'USD' : 'bp')} · Follower live vs ${date(days.at(-1))} ${unit(followerMove)}`;
    if (shift && active && Number.isFinite(recentMove) && leadVol > 0 && Math.abs(recentMove) >= leadVol
      && Math.abs(signal.correlation) >= .25 && signal.hit >= .55 && signal.directional >= 10) {
      const fittedMove = signal.intercept + recentMove * signal.beta;
      message += ` · Historical fit ${unit(fittedMove)} · ${Math.round(signal.hit * 100)}% direction agreement in ${signal.directional} later nonzero sessions`;
    }
    if (reading.textContent !== message) reading.textContent = message;
    const stats = `<table aria-label="Lag evidence"><thead><tr><th>Leader ahead</th><th>Fit correlation</th><th>Later-period correlation</th><th>Later-period direction</th><th>Matched sessions</th></tr></thead>
      <tbody>${evidence.map((row, i) => `<tr><th scope="row">${i ? `${i} session${i === 1 ? '' : 's'}` : 'Same session'}</th>
        <td>${formatValue(row.correlation, 'bp')}</td><td>${formatValue(row.testCorrelation, 'bp')}</td>
        <td>${Number.isFinite(row.hit) ? `${Math.round(row.hit * 100)}% (${row.directional})` : '—'}</td><td>${row.pairs}</td></tr>`).join('')}</tbody></table>`;
    const statsHost = find('signal-stats');
    if (statsHost.dataset.markup !== stats) { statsHost.dataset.markup = stats; statsHost.innerHTML = stats; }
    const startIndex = Math.max(0, days.length - Math.min(window, 90));
    const leadScale = deviation(leadMoves.slice(-window).filter(Number.isFinite)), followScale = deviation(followMoves.slice(-window).filter(Number.isFinite));
    const standardized = (values, scale, lag = 0) => days.slice(startIndex).map((_, i) => {
      const value = values[startIndex + i - lag];
      return scale && Number.isFinite(value) ? { value: value / scale } : null;
    });
    const labels = [lead.selectedOptions[0]?.textContent ?? 'Leader', follow.selectedOptions[0]?.textContent ?? 'Follower'];
    showChart(find('signal-chart'), { label: 'Standardized daily moves', axisTitle: 'Standard deviations (σ)', unit: 'bp', sigmaBasis: 'daily moves',
      starts: days.slice(startIndex), describe: date, tickLabel: date, empty: 'Not enough aligned history for this selection.',
      series: [{ id: 'SR3', label: `${labels[0]}${shift ? ` · shifted +${shift} sessions` : ''}`, points: standardized(leadMoves, leadScale, shift) },
        { id: 'SO3', label: labels[1], points: standardized(followMoves, followScale) }],
    });
    find('signal-legend').textContent = `Blue · ${labels[0]}${shift ? ` shifted forward ${shift}` : ''}     Gold · ${labels[1]}`;
    if (followerKey !== `${follow.value}/${right}`) {
      followerKey = `${follow.value}/${right}`;
      plan.elements.entry.value = '';
    }
    selectedFollower = b.live;
    renderPlan();
    const scannerKey = `${feed.received}/${feed.state}/${shock.value}/${days[0]}/${days.at(-1)}`;
    if (scannerKey !== scannerSignature) {
      scannerSignature = scannerKey;
      renderScanner(book, sessions.slice(-101), live);
    }
  }

  async function loadContext() {
    controller?.abort();
    const request = controller = new AbortController();
    lastContext = Date.now();
    try {
      const response = await fetch(`/api/market-context?gold=${encodeURIComponent(gold)}`, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(28_000)]),
      });
      if (!response.ok) throw new Error('Cross-asset data could not be loaded.');
      const data = await response.json();
      if (request.signal.aborted) return;
      context = data;
      contextError = '';
    } catch (error) {
      if (request.signal.aborted) return;
      contextError = context ? 'Showing the last received cross-asset data.' : 'Treasury or gold data is currently unavailable.';
    }
    update();
  }

  const changed = event => {
    if (event.target.id === 'signal-gold') {
      gold = event.target.value;
      if (context) context = { ...context, gold: { code: gold, closes: [], intraday: [] } };
      loadContext();
    }
    update();
  };
  const clicked = event => {
    const button = event.target.closest('button');
    if (button?.id === 'signal-use-live' && Number.isFinite(selectedFollower)) {
      plan.elements.entry.value = selectedFollower.toFixed(2);
      renderPlan();
    } else if (button?.dataset.signalCandidate !== undefined) {
      const candidate = watchRows[Number(button.dataset.signalCandidate)];
      if (!candidate) return;
      lead.value = candidate.peers[0].def.key;
      follow.value = candidate.follower.def.key;
      update();
      leadMonth.value = String(candidate.start);
      followMonth.value = String(candidate.start);
      lagPicker.value = '1';
      update();
      lead.focus();
    }
  };
  main.addEventListener('change', changed);
  main.addEventListener('click', clicked);
  plan.addEventListener('input', renderPlan);
  plan.addEventListener('submit', event => event.preventDefault());
  const timer = setInterval(() => { if (!document.hidden && Date.now() - lastContext >= 120_000) loadContext(); }, 30_000);
  update();
  loadContext();
  return {
    update,
    dispose() {
      closed = true;
      clearInterval(timer);
      controller?.abort();
      main.removeEventListener('change', changed);
      main.removeEventListener('click', clicked);
    },
  };
}
