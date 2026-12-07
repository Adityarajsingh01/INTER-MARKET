import {
  closeMoments, closeZScore, closingRanges, curveStarts, currentMonth, historicalCloseReader, historicalPercentiles, isQuarter,
  liveBoardReader, londonDay, marketReader, markets, minimumPercentileDays, monthLabel, outrightPivotChoices, packageDeliveries,
  packageValue, readStrategy, strategyRangeWindows, strategySeries, strategyStarts, typeLabel,
} from './curve-engine.mjs';
import { formatValue, showChart } from './chart.mjs';

const dayMs = 86_400_000;
const storageKey = 'intermarket-comparison-v1';
const formatDay = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
const iso = day => new Date(day * dayMs).toISOString().slice(0, 10);
const dateText = day => formatDay.format(day * dayMs);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const option = (value, label) => `<option value="${escape(value)}">${escape(label)}</option>`;
const marketPairs = markets.flatMap((left, index) => markets.slice(index + 1).map(right => ({
  key: `${left.id}-${right.id}`,
  label: `${left.name} − ${right.name}`, left: left.id, right: right.id,
}))).map((pair, index) => ({ ...pair, id: markets[index].id }));
const marketChoices = markets.map(({ id, name }) => ({ key: id, id, label: name }));
const fixedChoice = { key: 'intermarket', id: 'intermarket', label: 'Fixed intermarket' };
const matchSettingsKey = 'intermarket-usd-match-v1';
const matchProducts = [['spread', 3], ['spread', 6], ['fly', 3], ['fly', 6]];
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const signedUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', signDisplay: 'exceptZero' });
const positiveNumber = value => Number(value) > 0 && Number.isFinite(Number(value)) ? Number(value) : null;

function trendBatches(items, recipe) {
  const batches = [];
  let batch = [], codes = new Set();
  for (const item of items) {
    const legs = item[recipe].map(order => order.slice(0, 4).join('/'));
    if (batch.length === 3 || new Set([...codes, ...legs]).size > 50) {
      if (batch.length) batches.push(batch);
      batch = [];
      codes = new Set();
    }
    batch.push(item);
    legs.forEach(code => codes.add(code));
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function quarterlyTrades(items, interval, day, signal) {
  async function fetchBatch(batch, recipe) {
    const params = new URLSearchParams({ interval, from: iso(day - 13), through: iso(day),
      legs: JSON.stringify(batch.map(item => item[recipe])) });
    try {
      const response = await fetch(`/api/structure-bars?${params}`, { signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.warnings?.join(' · ') || `HTTP ${response.status}`);
      return batch.map((item, index) => [item.key, {
        rows: new Map((data.series[index] ?? []).map(([stamp, open, high, low, close]) =>
          [stamp, item.pivot ? { value: close / 100 } : { open, high, low, value: close }])),
        warnings: data.warnings ?? [],
        implied: recipe === 'outrights' || item.implied,
      }]);
    } catch (error) {
      if (signal.aborted) throw error;
      return batch.map(item => [item.key, { rows: new Map(), warnings: [error.message] }]);
    }
  }

  const results = new Map((await Promise.all(trendBatches(items, 'legs').map(batch => fetchBatch(batch, 'legs')))).flat());
  const cutoff = (day - 6) * dayMs;
  const recentCount = record => [...record.rows.keys()].filter(stamp => stamp >= cutoff).length;
  const fallback = items.filter(item => item.outrights?.length && JSON.stringify(item.legs) !== JSON.stringify(item.outrights) &&
    recentCount(results.get(item.key)) < 2 && !results.get(item.key).warnings.length);
  const alternate = (await Promise.all(trendBatches(fallback, 'outrights').map(batch => fetchBatch(batch, 'outrights')))).flat();
  for (const [key, record] of alternate) {
    const primary = results.get(key);
    if (recentCount(record) > recentCount(primary) || (!primary.rows.size && record.rows.size)) results.set(key, record);
    else primary.warnings.push(...record.warnings);
  }
  return results;
}

export function mountQuarterlyTrends(main, { getBook, getFeed, getStrategies, getTarget }) {
  main.innerHTML = `<section class="panel quarterly-trends">
    <div class="panel-head"><div><h2>Quarterly Strategy Trends</h2>
      <p>QuantHub strategy OHLC and pivot outright trade prices.</p></div></div>
    <div class="toolbar">
      <label class="input-label">Market <select id="trend-market">${marketChoices.map(({ id, label }) => option(id, label)).join('')}
        <option value="intermarket">Fixed intermarket</option></select></label>
      <label class="input-label">Strategy <select id="trend-strategy"></select></label>
      <label class="input-label">Delivery <select id="trend-delivery"></select></label>
      <label class="input-label">Window <select id="trend-window"><option value="7">1 week</option><option value="14" selected>2 weeks</option></select></label>
      <label class="input-label">Interval <select id="trend-interval"><option value="1h">1 hour</option><option value="10m">10 min</option></select></label>
      <label class="input-label">Pivot outright <select id="trend-pivot"></select></label>
      <button type="button" class="button small" id="trend-refresh">Refresh</button>
    </div>
    <p class="trend-status" id="trend-status" role="status"></p>
    <h3 id="trend-strategy-title" class="trend-strategy-title">Strategy candlesticks</h3>
    <div class="chart-shell" id="trend-chart"></div>
    <div class="chart-legend" id="trend-legend" role="group" aria-label="Choose a strategy candlestick chart"></div>
    <section class="trend-pivot-panel" id="trend-pivot-panel">
      <div class="panel-head"><div><h2 id="trend-pivot-title">Pivot outright</h2><p id="trend-pivot-status"></p></div></div>
      <div class="chart-shell" id="trend-pivot-plot"></div>
    </section>
  </section>`;
  const field = id => main.querySelector(`#trend-${id}`);
  const market = field('market'), product = field('strategy'), delivery = field('delivery');
  const windowField = field('window'), pivotField = field('pivot'), plot = field('chart'), legend = field('legend');
  const interval = field('interval'), refresh = field('refresh'), pivotPlot = field('pivot-plot');
  const pivotPanel = field('pivot-panel'), pivotTitle = field('pivot-title'), pivotStatus = field('pivot-status');
  const status = field('status'), strategyTitle = field('strategy-title');
  const tickDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
  const timeLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const noQuote = () => null;
  const tradeCache = new Map();
  let book, today, history, strategies, scoped, scope, rendered, pending;
  let revision = 0, disposed = false, selectedStrategy;

  function options(field, choices, preferred) {
    const next = JSON.stringify(choices);
    if (field.dataset.options === next) return;
    const previous = field.value;
    field.replaceChildren(...choices.map(([value, label]) => new Option(label, value)));
    if (choices.some(([value]) => String(value) === previous)) field.value = previous;
    else if (preferred !== undefined) field.value = String(preferred);
    field.dataset.options = next;
  }

  function setup() {
    const nextBook = getBook(), nextDay = londonDay();
    if (book !== nextBook || today !== nextDay) {
      book = nextBook;
      today = nextDay;
      history = historicalPercentiles(book, today, 30);
      scoped = rendered = undefined;
    }
    strategies ??= getStrategies();
    if (!scoped || scope !== market.value) {
      scope = market.value;
      const isIntermarket = scope === 'intermarket';
      scoped = strategies.flatMap((strategy, index) => {
        const marketIds = new Set(strategy.legs.map(leg => leg.market));
        const marketRelative = marketIds.has('same');
        if (marketRelative ? isIntermarket : isIntermarket ? marketIds.size < 2 : marketIds.size !== 1 || !marketIds.has(scope)) return [];
        return [{
          strategy, market: marketRelative ? scope : 'intermarket', index,
          fixed: strategy.legs.every(leg => leg.delivery != null),
          deliveries: strategyStarts(book, strategy, { cadence: 'quarterly' }, marketRelative ? scope : 'intermarket'),
        }];
      });
      options(product, [['all', 'All quarterly strategies'], ...scoped.map(({ strategy }) => [strategy.key, strategy.name])]);
    }
    return product.value === 'all' ? scoped : scoped.filter(({ strategy }) => strategy.key === product.value);
  }

  function pivotFor(items, asOf) {
    const preferred = scope === 'intermarket' ? [...new Set(items.flatMap(({ strategy }) => strategy.legs.map(leg => leg.market)))] : [scope];
    const contracts = markets.filter(({ id }) => preferred.includes(id)).flatMap(({ id, name }) =>
      curveStarts(book, [id], 'out', 0, {}).map(start => ({ id, start, key: `${id}/${start}`, label: `${name} ${monthLabel(start)}` })));
    options(pivotField, [['low', 'Auto · Pivot low'], ['high', 'Auto · Next peak'], ['off', 'Off'],
      ...contracts.map(({ key, label }) => [key, label])]);
    const picked = pivotField.value;
    if (picked === 'off') return { message: 'Pivot overlay off' };
    if (picked === 'low' || picked === 'high') {
      const feed = getFeed();
      const find = list => preferred.map(id => list.find(choice => choice.id === id && choice.kind === picked)).find(Boolean);
      const live = find(outrightPivotChoices(book, feed, preferred));
      if (live) return { ...live, message: 'Pivot identified from live quotes' };
      const prior = Number.isFinite(asOf) ? find(outrightPivotChoices(book, feed, preferred, asOf)) : undefined;
      if (prior) return { ...prior, message: `Pivot identified from the ${dateText(asOf)} close` };
      return { message: `No confirmed ${picked === 'low' ? 'pivot low' : 'next peak'}. Choose an outright to overlay.` };
    }
    const selected = contracts.find(({ key }) => key === picked);
    if (!selected) return {};
    return selected;
  }

  function ensureTrades(entries, bucket, day, force) {
    const plan = JSON.stringify(entries.map(item => item.key));
    if (pending?.plan !== plan) {
      pending?.controller.abort();
      pending = undefined;
    }
    if (pending) return;
    const now = Date.now();
    const needed = entries.filter(item => force || now - (tradeCache.get(item.key)?.at ?? 0) >= 120_000);
    if (!needed.length) return;
    const controller = new AbortController();
    pending = { plan, controller };
    quarterlyTrades(needed, bucket, day, controller.signal).then(results => {
      if (controller.signal.aborted || disposed) return;
      for (const [key, record] of results) {
        const previous = tradeCache.get(key);
        const usable = record.warnings.length && !record.rows.size && previous?.rows.size
          ? { ...previous, warnings: record.warnings } : record;
        tradeCache.delete(key);
        tradeCache.set(key, { ...usable, at: Date.now() });
      }
      while (tradeCache.size > 180) tradeCache.delete(tradeCache.keys().next().value);
    }).catch(error => {
      if (!controller.signal.aborted && !disposed) {
        for (const { key } of needed) tradeCache.set(key, {
          ...tradeCache.get(key), at: Date.now(), warnings: [error.message],
        });
      }
    }).finally(() => {
      if (pending?.controller !== controller || disposed) return;
      pending = undefined;
      revision++;
      update();
    });
  }

  function update(force = false) {
    const items = setup();
    const end = today - 1, first = today - Number(windowField.value);
    const rowsFor = (item, start) => history.strategyRows(item.strategy, item.market, start, noQuote, true);
    const starts = [...new Set(items.filter(item => !item.fixed).flatMap(item => item.deliveries))];
    const fixedOnly = !starts.length;
    if (fixedOnly) starts.push(...new Set(items.flatMap(item => item.deliveries)));
    starts.sort((a, b) => a - b);
    const preferred = !fixedOnly && !starts.includes(Number(delivery.value))
      ? starts.find(start => items.every(item => item.fixed ||
        (item.deliveries.includes(start) && rowsFor(item, start).some(([day]) => day >= first && day <= end))))
      : undefined;
    options(delivery, starts.map(start => [start, monthLabel(start)]), preferred);
    delivery.disabled = starts.length < 2;
    const start = Number(delivery.value);
    const asOf = book.closeDays.findLast(day => day <= end);
    const active = items.filter(item => item.deliveries.includes(start) || (!fixedOnly && item.fixed && item.deliveries.length));
    const pivot = pivotFor(active, asOf);
    const tradeDay = Math.floor(Date.now() / dayMs);
    const cutoff = (tradeDay + 1 - Number(windowField.value)) * dayMs;
    const bucket = interval.value;
    const cacheKey = (legs, outrights, isPivot = false) => JSON.stringify([tradeDay, bucket, legs, outrights, isPivot]);
    const candidates = active.map(({ strategy, market, index, fixed, deliveries }) => {
      const anchor = fixed ? deliveries[0] : start;
      const label = fixed ? `${strategy.name} · ${monthLabel(anchor)}` : strategy.name;
      const { legs, outrights } = getTarget(strategy, market, anchor);
      return { id: `compare-${index % 10}`, strategyKey: strategy.key, label,
        legs, outrights, key: cacheKey(legs, outrights),
        implied: legs.some(order => order[1] === 'out') && strategy.legs.some(leg => leg.family !== 'out') };
    });
    const pivotLegs = pivot.key ? [[pivot.id, 'out', pivot.start, 0, 1]] : undefined;
    const pivotItem = pivotLegs && { key: cacheKey(pivotLegs, undefined, true), legs: pivotLegs, pivot: true };
    const entries = [...new Map([...candidates, ...(pivotItem ? [pivotItem] : [])].map(item => [item.key, item])).values()];
    ensureTrades(entries, bucket, tradeDay, force);
    const signature = JSON.stringify([today, revision, cutoff, scope, product.value, start, bucket, pivotField.value,
      pivot.key, pivot.message, Boolean(pending), selectedStrategy]);
    if (signature === rendered) return;
    rendered = signature;
    refresh.disabled = Boolean(pending) || !entries.length;
    const recordFor = item => tradeCache.get(item?.key);
    const within = record => new Map([...(record?.rows ?? [])].filter(([stamp]) => stamp >= cutoff));
    for (const line of candidates) {
      const record = recordFor(line);
      line.rows = within(record);
      line.implied = record?.implied;
    }
    const selected = candidates.find(line => line.strategyKey === selectedStrategy && line.rows.size)
      ?? candidates.find(line => line.rows.size);
    const stamps = selected ? [...selected.rows.keys()].sort((a, b) => a - b) : [];
    const label = selected ? `${selected.label}${selected.implied ? ' · outright-implied' : ''}` : 'Strategy';
    const warnings = [...new Set(candidates.flatMap(line => recordFor(line)?.warnings ?? []))];
    const resolution = bucket === '1h' ? 'Hourly' : '10-minute';
    const count = candidates.filter(line => line.rows.size).length;
    const detail = [`${resolution} trades · ${dateText(cutoff / dayMs)} – ${dateText(tradeDay)} UTC`,
      `${count} of ${items.length} strategies with candles`, pending ? 'Loading QuantHub trades…' : '', ...warnings].filter(Boolean).join(' · ');
    if (status.textContent !== detail) status.textContent = detail;
    const formatTime = stamp => `${timeLabel.format(stamp)} UTC`;
    const chartOptions = { connectGaps: true, describe: formatTime, tickLabel: stamp => tickDate.format(stamp) };
    const candleInterval = bucket === '1h' ? 3_600_000 : 600_000;
    strategyTitle.textContent = `${label} · OHLC`;
    showChart(plot, {
      ...chartOptions, starts: stamps, unit: 'bp', label: `${label} intraday candlesticks`,
      candleInterval, xRange: stamps.length ? [stamps[0] - candleInterval / 2, stamps.at(-1) + candleInterval / 2] : undefined,
      series: selected ? [{ id: selected.id, label, points: stamps.map(stamp => selected.rows.get(stamp)) }] : [],
      empty: pending ? 'Loading QuantHub strategy candles…' : 'No matching QuantHub trades for these strategies and delivery.',
    });
    pivotPanel.hidden = pivotField.value === 'off';
    if (!pivotPanel.hidden) {
      const record = recordFor(pivotItem);
      const rows = within(record);
      const times = [...rows.keys()].sort((a, b) => a - b);
      pivotTitle.textContent = pivot.label || 'Pivot outright';
      pivotStatus.textContent = [pivot.message, ...(record?.warnings ?? [])].filter(Boolean).join(' · ');
      showChart(pivotPlot, {
        ...chartOptions, starts: times, unit: 'price', label: `${pivotTitle.textContent} intraday trade prices`,
        series: [{ id: 'pivot', label: pivotTitle.textContent, points: times.map(stamp => rows.get(stamp)) }],
        empty: pivot.key && pending ? 'Loading QuantHub outright trades…' :
          pivot.key ? 'No QuantHub trades for this contract in the selected window.' : 'Choose a pivot outright in the toolbar.',
      });
    }
    const markup = candidates.map(line => `<button type="button" data-trend-line="${escape(line.strategyKey)}" aria-pressed="${line === selected}"${line.rows.size ? '' : ' disabled title="No candles in this window"'}>
      ${escape(line.label)}${line.implied ? ' · outright-implied' : ''}</button>`).join('');
    if (legend.dataset.entries !== markup) {
      const focused = document.activeElement?.dataset.trendLine;
      legend.innerHTML = markup;
      legend.dataset.entries = markup;
      if (focused) legend.querySelector(`[data-trend-line="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    }
  }

  for (const control of [market, product, delivery, windowField, interval, pivotField]) control.addEventListener('change', () => {
    if (control === market || control === product) selectedStrategy = undefined;
    if (control === market) {
      delivery.selectedIndex = -1;
      delete delivery.dataset.options;
    }
    update();
  });
  refresh.addEventListener('click', () => update(true));
  legend.addEventListener('click', event => {
    const key = event.target.closest('[data-trend-line]')?.dataset.trendLine;
    if (!key) return;
    selectedStrategy = key;
    update();
  });
  update();
  main.scrollTop = 0;
  return {
    update,
    invalidate() { strategies = scoped = rendered = undefined; update(); },
    dispose() { disposed = true; pending?.controller.abort(); },
  };
}

export function matchPackageLots(leftBpv, rightBpv, maxLots, tolerance) {
  if (!Number.isFinite(leftBpv) || leftBpv <= 0 || !Number.isFinite(rightBpv) || rightBpv <= 0) return null;
  let closest = null;
  for (let total = 2; total <= maxLots * 2; total += 1) {
    let withinTolerance = null;
    for (let left = Math.max(1, total - maxLots); left <= Math.min(maxLots, total - 1); left += 1) {
      const right = total - left;
      const leftUsd = leftBpv * left, rightUsd = rightBpv * right;
      const residual = leftUsd - rightUsd;
      const mismatch = Math.abs(residual) / (leftUsd / 2 + rightUsd / 2);
      const match = { left, right, leftUsd, rightUsd, residual, mismatch };
      if (!closest || mismatch < closest.mismatch - 1e-12) closest = match;
      if (mismatch <= tolerance + 1e-12 && (!withinTolerance || mismatch < withinTolerance.mismatch)) withinTolerance = match;
    }
    if (withinTolerance) return { ...withinTolerance, withinTolerance: true };
  }
  return { ...closest, withinTolerance: false };
}

function buildMatchedRow(history, left, right, family, tenor, start, factor, today, window) {
  const outrightBasis = { source: 'Implied' };
  const rightCloses = new Map(history.packageRows(right, family, start, tenor, outrightBasis));
  const rows = history.packageRows(left, family, start, tenor, outrightBasis).flatMap(([day, leftClose]) => {
    const rightClose = rightCloses.get(day);
    return Number.isFinite(rightClose) ? [[day, leftClose - factor * rightClose]] : [];
  }).sort(([a], [b]) => a - b);
  const latest = rows.at(-1);
  const inWindow = rows.filter(([day]) => day >= today - window);
  return {
    family, tenor, deliveries: packageDeliveries(family, start, tenor), latest,
    ranges: closingRanges(rows, today), liveMoments: closeMoments(inWindow),
    closeMoments: closeMoments(latest && latest[0] >= today - window ? inWindow.slice(0, -1) : inWindow),
  };
}

function legLots(family, lots) {
  return (family === 'spread' ? [1, -1] : [1, -2, 1]).map(weight => {
    const quantity = weight * lots;
    return quantity > 0 ? `+${quantity}` : `−${Math.abs(quantity)}`;
  }).join(' / ');
}

export function mountUsdMatchedStructures(main, { getBook, getFeed, pairs }) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(matchSettingsKey) ?? '{}') ?? {}; }
  catch { /* Use the defaults when saved settings are unavailable. */ }
  main.innerHTML = `<div class="comparison-heading"><h1>USD-matched structures</h1></div>
    <form class="toolbar usd-match-filters">
      <label class="input-label">Start delivery <select name="delivery"></select></label>
      <label class="input-label">Z-score lookback <select name="window">
        ${strategyRangeWindows.map(days => option(days, `${days} days`)).join('')}
      </select></label>
      <label class="input-label">EUR/USD <input type="number" name="eur" min="0.000001" max="100" step="any" placeholder="USD per EUR"></label>
      <label class="input-label">GBP/USD <input type="number" name="gbp" min="0.000001" max="100" step="any" placeholder="USD per GBP"></label>
      <label class="input-label">Max lots per package side <input type="number" name="cap" min="1" max="50" step="1" required></label>
      <label class="input-label">Match tolerance (%) <input type="number" name="tolerance" min="0" max="100" step="any" required></label>
      <button class="button small" type="submit">Apply sizing</button>
    </form>
    <p class="usd-match-note">Enter your FX quotes to size whole lots. Signed quantities are buys (+) and sells (−) in contract order. For sized rows, the level and shared QuantHub close history use the same ratio, expressed in bp of the first package.</p>
    <div class="usd-match-tables"></div>`;
  const form = main.querySelector('form');
  const tables = main.querySelector('.usd-match-tables');
  const fields = form.elements;
  const defaultWindow = 60;
  fields.window.value = strategyRangeWindows.includes(saved.window) ? saved.window : defaultWindow;
  fields.eur.value = positiveNumber(saved.eur) ?? '';
  fields.gbp.value = positiveNumber(saved.gbp) ?? '';
  fields.cap.value = Number.isInteger(saved.cap) && saved.cap >= 1 && saved.cap <= 50 ? saved.cap : 12;
  fields.tolerance.value = Number.isFinite(saved.tolerance) && saved.tolerance >= 0 && saved.tolerance <= 100 ? saved.tolerance : 1;
  let settings, book, today, history, historySelection, selectedRows, rendered;

  function saveSizing() {
    try { localStorage.setItem(matchSettingsKey, JSON.stringify(settings)); }
    catch { /* Sizing still applies to the open tab. */ }
    update();
  }

  function applySizing() {
    settings = {
      eur: positiveNumber(fields.eur.value), gbp: positiveNumber(fields.gbp.value),
      cap: fields.cap.valueAsNumber, tolerance: fields.tolerance.valueAsNumber, window: Number(fields.window.value),
    };
    saveSizing();
  }

  function update() {
    const catalog = getBook();
    const date = londonDay();
    if (book !== catalog || today !== date) {
      book = catalog;
      today = date;
      history = historicalPercentiles(book, today, strategyRangeWindows.at(-1));
      historySelection = undefined;
      const starts = [...new Set(markets.flatMap(({ id }) => [...book.delivery.get(id)]))]
        .filter(start => start >= currentMonth() && isQuarter(start) && pairs.some(([left, right]) =>
          [left, right].every(id => packageDeliveries('spread', start, 3).every(delivery => book.delivery.get(id).has(delivery)))))
        .sort((a, b) => a - b);
      const complete = starts.find(start => markets.every(({ id }) =>
        packageDeliveries('fly', start, 6).every(delivery => book.delivery.get(id).has(delivery))));
      syncSelect(fields.delivery, starts.map(start => [start, monthLabel(start)]), complete ?? starts[0]);
    }
    if (fields.delivery.disabled) {
      tables.innerHTML = '<p class="empty">No shared upcoming quarterly deliveries in the outright catalogue.</p>';
      rendered = undefined;
      return;
    }
    const start = Number(fields.delivery.value);
    const selection = JSON.stringify([start, settings]);
    if (selection !== historySelection) {
      historySelection = selection;
      const fx = { USD: 1, EUR: settings.eur, GBP: settings.gbp };
      const bpv = Object.fromEntries(markets.map(({ id, currency }) => [id, fx[currency] ? fx[currency] * 25 : null]));
      selectedRows = pairs.map(([left, right, label]) => {
        const match = matchPackageLots(bpv[left], bpv[right], settings.cap, settings.tolerance / 100);
        const factor = match ? match.rightUsd / match.leftUsd : 1;
        return {
          left, right, label, match, factor,
          rows: matchProducts.map(([family, tenor]) => buildMatchedRow(history, left, right, family, tenor, start, factor, today, settings.window)),
        };
      });
    }
    const feed = getFeed();
    const live = feed.state === 'connected' ? marketReader(book, 'live', feed.quotes, false) : null;
    const markup = selectedRows.map(({ left, right, label, match, factor, rows }) => {
      const leftName = markets.find(market => market.id === left).name;
      const rightName = markets.find(market => market.id === right).name;
      const basis = match
        ? `${match.left}:${match.right} packages · ${usd.format(match.leftUsd)} vs ${usd.format(match.rightUsd)} per bp · ${(match.mismatch * 100).toFixed(2)}% mismatch${match.withinTolerance ? '' : ' · Above tolerance'}`
        : '1:1 comparison in bp · Enter the required FX quotes for USD lot sizing';
      return `<section class="panel">
        <div class="panel-head wrap"><h2>${escape(label)}</h2><span class="usd-match-basis">${basis}</span></div>
        <div class="table-scroll" tabindex="0" aria-label="${escape(label)} structures"><table class="usd-match-table" aria-label="${escape(label)} structures">
          <thead><tr><th scope="col">Structure</th><th scope="col">Contracts</th><th scope="col">Level (bp)</th>
          <th scope="col">${settings.window}D z-score</th>
          ${strategyRangeWindows.map(days => `<th scope="col">${days}D low / high</th>`).join('')}
          <th scope="col">Outright lots</th><th scope="col">Residual $/bp</th></tr></thead>
          <tbody>${rows.map(row => {
            const { family, tenor, deliveries, latest, ranges, liveMoments } = row;
            const leftLive = live ? packageValue(family, deliveries.map(delivery => live(left, 'out', delivery)?.value)) : null;
            const rightLive = live ? packageValue(family, deliveries.map(delivery => live(right, 'out', delivery)?.value)) : null;
            const complete = Number.isFinite(leftLive) && Number.isFinite(rightLive);
            const level = complete ? leftLive - factor * rightLive : latest?.[1];
            const moments = complete ? liveMoments : row.closeMoments;
            const score = closeZScore(level, moments);
            const source = complete ? 'Live outright VWAP' : latest ? `Close · ${dateText(latest[0])}` : 'No shared marks';
            const lots = match && [left, right].every(id => deliveries.every(delivery => book.delivery.get(id).has(delivery)))
              ? `<span>${leftName} ${legLots(family, match.left)}</span><span>${rightName} ${legLots(family, -match.right)}</span>` : '—';
            return `<tr><th scope="row">${typeLabel(family, tenor)}</th><td>${deliveries.map(monthLabel).join(' / ')}</td>
              <td class="as-num">${formatValue(level, 'bp')}<small>${source}</small></td>
              <td class="as-num" title="${moments.count} prior observations">${score === null ? '—' : `${formatValue(score, 'bp', true)}σ`}</td>
              ${ranges.map(({ low, high, count }) => `<td class="as-num" title="${count} shared closes">${count >= minimumPercentileDays
                ? `${formatValue(low, 'bp')} / ${formatValue(high, 'bp')}` : '—'}</td>`).join('')}
              <td class="usd-match-lots as-num">${lots}</td>
              <td class="as-num" title="First package minus second package USD value for a common 1 bp move">${match && lots !== '—' ? signedUsd.format(match.residual) : '—'}</td></tr>`;
          }).join('')}</tbody>
        </table></div></section>`;
    }).join('');
    if (markup !== rendered) {
      const currentTables = [...tables.querySelectorAll('.table-scroll')];
      const offsets = currentTables.map(table => table.scrollLeft);
      const focused = currentTables.indexOf(document.activeElement);
      tables.innerHTML = markup;
      tables.querySelectorAll('.table-scroll').forEach((table, index) => { table.scrollLeft = offsets[index] ?? 0; });
      if (focused >= 0) tables.querySelectorAll('.table-scroll')[focused]?.focus({ preventScroll: true });
      rendered = markup;
    }
  }

  form.addEventListener('submit', event => { event.preventDefault(); applySizing(); });
  fields.delivery.addEventListener('change', update);
  fields.window.addEventListener('change', () => {
    settings.window = Number(fields.window.value);
    saveSizing();
  });
  applySizing();
  return { update };
}

function savedSelection() {
  try { return JSON.parse(localStorage.getItem(storageKey)) ?? {}; }
  catch { return {}; }
}

function syncSelect(element, options, prefer = '') {
  const values = options.map(([value]) => String(value));
  const selected = values.includes(element.value) ? element.value : String(prefer);
  const markup = options.map(([value, label]) => option(value, label)).join('');
  if (element.innerHTML !== markup) element.innerHTML = markup;
  if (values.includes(selected)) element.value = selected;
  element.disabled = !options.length;
}

function readingsTable(lines, starts, delivery) {
  const index = starts.indexOf(delivery);
  if (index < 0 || !lines.length) return '';
  return `<div class="table-scroll comparison-readings"><table aria-label="${monthLabel(delivery)} price readings">
    <thead><tr><th scope="col">${monthLabel(delivery)}</th><th scope="col">Live</th><th scope="col">Close</th><th scope="col">Δ bp</th></tr></thead>
    <tbody>${lines.map(line => {
      const live = line.points[index]?.value, close = line.closes[index]?.value;
      const delta = Number.isFinite(live) && Number.isFinite(close) ? live - close : null;
      return `<tr><th scope="row"><i class="legend-line ${line.id}" aria-hidden="true"></i>${escape(line.label)}</th>
        <td>${formatValue(live, 'bp')}</td><td>${formatValue(close, 'bp')}</td>
        <td class="${delta > 0 ? 'delta-positive' : delta < 0 ? 'delta-negative' : ''}">${formatValue(delta, 'bp', true)}</td></tr>`;
    }).join('')}</tbody></table></div>`;
}

export function mountIntermarketComparison(main, { getBook, getFeed, getGroups, formulaFor }) {
  const stored = savedSelection();
  const enabledMarkets = new Set(Array.isArray(stored.markets) ? stored.markets : markets.map(market => market.id));
  const enabledStrategies = new Set(Array.isArray(stored.strategies) ? stored.strategies : ['spread/3', 'fly/6']);
  const overlaySelections = new Map(Object.entries(stored.overlaySelections ?? {}));
  const hiddenOverlay = new Set(Array.isArray(stored.hiddenOverlay) ? stored.hiddenOverlay : []);
  const cards = new Map();
  const overlayControls = new Map();
  const hiddenLines = new WeakMap();
  let catalogKey, groups;
  main.innerHTML = `<div class="comparison-heading"><h1>Intermarket Compare</h1><span class="comparison-status" role="status"></span></div>
    <div class="comparison-layout">
      <aside class="panel comparison-selection" aria-label="Curve selection">
        <fieldset><legend>Markets</legend><div class="comparison-markets">${markets.map(market =>
          `<label><input type="checkbox" data-market="${market.id}"${enabledMarkets.has(market.id) ? ' checked' : ''}>
            <i class="legend-line ${market.id}" aria-hidden="true"></i>${market.name}</label>`).join('')}</div></fieldset>
        <fieldset><legend>Strategies</legend><button type="button" class="button small comparison-clear">Clear selection</button>
          <div class="comparison-strategies"></div></fieldset>
      </aside>
      <div class="comparison-workspace">
        <section class="panel comparison-controls" aria-label="Comparison settings">
          <label>View<select data-control="view"><option value="levels">Market levels</option><option value="differences">Market differences</option></select></label>
          <label>Deliveries<select data-control="count"><option value="12">12 starts</option><option value="24">24 starts</option><option value="all">All starts</option></select></label>
          <label>Compare with<select data-control="period"><option value="previous">Previous available close</option><option value="custom">Custom date</option><option value="none">No close</option></select></label>
          <label hidden>Close date<input type="date" data-control="date"></label>
          <label>Inspect delivery<select data-control="delivery"></select></label>
          <label>Price line (bp)<input type="number" step="any" placeholder="Optional" data-control="price"></label>
          <label class="check"><input type="checkbox" data-control="live" checked>Live lines</label>
          <label class="check"><input type="checkbox" data-control="close" checked>Close lines</label>
        </section>
        <div class="comparison-cards"></div>
        <section class="panel comparison-card comparison-overlay">
          <div class="panel-head"><div><h2>Strategy overlay</h2><p>Choose a market or market pair for each strategy.</p></div></div>
          <div class="comparison-overlay-controls" role="group" aria-label="Overlay strategies" hidden></div>
          <div class="chart-shell comparison-plot"></div><div class="chart-legend comparison-legend"></div>
          <div class="comparison-values"></div>
        </section>
      </div>
    </div>`;
  const container = main.querySelector('.comparison-layout');
  const controls = Object.fromEntries([...container.querySelectorAll('[data-control]')].map(field => [field.dataset.control, field]));
  const strategyList = container.querySelector('.comparison-strategies');
  const cardGrid = container.querySelector('.comparison-cards');
  const overlay = container.querySelector('.comparison-overlay');
  const overlaySettings = overlay.querySelector('.comparison-overlay-controls');
  const status = main.querySelector('.comparison-status');

  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify({ markets: [...enabledMarkets], strategies: [...enabledStrategies],
      overlaySelections: Object.fromEntries(overlaySelections), hiddenOverlay: [...hiddenOverlay] })); }
    catch { /* Selections are still available in this tab. */ }
  }

  function overlayChoice(item, index, choices, available, fixed) {
    let row = overlayControls.get(item.key);
    if (!row) {
      row = document.createElement('div');
      row.className = 'comparison-overlay-row';
      row.innerHTML = '<label><input type="checkbox" data-overlay-visible><span></span></label><select data-overlay-market></select>';
      row.querySelector('input').dataset.overlayVisible = item.key;
      overlayControls.set(item.key, row);
    }
    if (overlaySettings.children[index] !== row) overlaySettings.insertBefore(row, overlaySettings.children[index] ?? null);
    const toggle = row.querySelector('input');
    toggle.checked = !hiddenOverlay.has(item.key);
    toggle.setAttribute('aria-label', `Show ${item.name} on overlay`);
    row.querySelector('span').textContent = item.name;
    const select = row.querySelector('select');
    const selectionKey = `${controls.view.value}/${item.key}`;
    select.dataset.overlayMarket = selectionKey;
    select.setAttribute('aria-label', `${item.name} overlay ${fixed || controls.view.value === 'levels' ? 'market' : 'market pair'}`);
    const savedMarket = overlaySelections.get(selectionKey);
    const selected = choices.find(({ key }) => key === savedMarket)?.key ?? available[0]?.key ?? '';
    const availableKeys = new Set(available.map(({ key }) => key));
    const menu = choices.filter(({ key }) => availableKeys.has(key) || key === selected).map(({ key, label }) =>
      [key, availableKeys.has(key) ? label : `${label} (off)`]);
    syncSelect(select, menu.length ? menu : [['', fixed ? 'Markets off' : 'No markets enabled']]);
    select.value = selected;
    select.disabled = fixed || !available.length;
    return toggle.checked ? selected : '';
  }

  function drawCard(card, label, starts, lines, delivery, empty) {
    const hidden = hiddenLines.get(card) ?? new Set();
    const candidates = lines.flatMap(line => [
      ...(controls.live.checked ? [{ ...line, label: `${line.label} · Live`, toggleKey: `${line.key}/live` }] : []),
      ...(controls.period.value !== 'none' && controls.close.checked ? [
        { ...line, points: line.closes, dashed: true, label: `${line.label} · Close`, toggleKey: `${line.key}/close` },
      ] : []),
    ]);
    const visible = candidates.filter(line => !hidden.has(line.toggleKey));
    const price = controls.price.valueAsNumber;
    showChart(card.querySelector('.comparison-plot'), {
      label, starts, series: visible, unit: 'bp', selectedStart: delivery,
      onSelectStart(start) { controls.delivery.value = String(start); update(); },
      reference: Number.isFinite(price) ? { label: 'Marked price', value: price } : null,
      empty: !visible.length && lines.length ? 'Enable a live or close line to show its curve.' : empty,
    });
    const legend = card.querySelector('.comparison-legend');
    const legendMarkup = candidates.map(line => `<button type="button" data-compare-line="${escape(line.toggleKey)}" aria-pressed="${!hidden.has(line.toggleKey)}">` +
      `<i class="legend-line ${line.id}${line.dashed ? ' dashed' : ''}" aria-hidden="true"></i>${escape(line.label)}</button>`).join('') +
      (Number.isFinite(price) ? `<span>Marked price ${formatValue(price, 'bp')} bp</span>` : '');
    if (legend.innerHTML !== legendMarkup) {
      const focused = legend.contains(document.activeElement) ? document.activeElement.dataset.compareLine : null;
      legend.innerHTML = legendMarkup;
      if (focused) legend.querySelector(`[data-compare-line="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    }
    const table = card.querySelector('.comparison-values');
    const markup = readingsTable(lines, starts, delivery);
    if (table.innerHTML !== markup) table.innerHTML = markup;
  }

  function update() {
    const latestGroups = getGroups();
    const newKey = JSON.stringify(latestGroups);
    if (newKey !== catalogKey) {
      catalogKey = newKey;
      groups = latestGroups;
      strategyList.innerHTML = groups.filter(([, items]) => items.length).map(([label, items]) =>
        `<fieldset><legend>${escape(label)}</legend>${items.map(item =>
          `<label title="${escape(formulaFor(item))}"><input type="checkbox" data-strategy="${escape(item.key)}"${enabledStrategies.has(item.key) ? ' checked' : ''}>${escape(item.name)}</label>`).join('')}</fieldset>`).join('');
    }
    const book = getBook(), feed = getFeed();
    const today = londonDay();
    const previous = book.closeDays.findLast(day => day < today);
    const custom = controls.period.value === 'custom';
    controls.date.closest('label').hidden = !custom;
    controls.date.min = book.closeDays.length ? iso(book.closeDays[0]) : '';
    controls.date.max = iso(today - 1);
    if (custom && !controls.date.value && previous != null) controls.date.value = iso(previous);
    const chosenDay = custom ? controls.date.valueAsNumber / dayMs : previous;
    const compareDay = controls.period.value !== 'none' && chosenDay < today ? chosenDay : null;
    controls.close.disabled = controls.period.value === 'none';
    const liveReader = liveBoardReader(book, feed.quotes);
    const closeReader = compareDay == null ? null : historicalCloseReader(book, compareDay, liveReader);
    const items = groups.flatMap(([, strategies]) => strategies).filter(item => enabledStrategies.has(item.key));
    const liveMarkets = marketChoices.filter(({ key }) => enabledMarkets.has(key));
    const differences = controls.view.value === 'differences';
    const pairs = marketPairs.filter(pair => enabledMarkets.has(pair.left) && enabledMarkets.has(pair.right));
    const deliveriesByStrategy = items.map(item => strategyStarts(book, item, { cadence: 'quarterly' }));
    const starts = [...new Set(deliveriesByStrategy.flat())].sort((a, b) => a - b).slice(0, controls.count.value === 'all' ? undefined : Number(controls.count.value));
    syncSelect(controls.delivery, starts.map(start => [start, monthLabel(start)]));
    const delivery = controls.delivery.value === '' ? null : Number(controls.delivery.value);
    const liveStatus = feed.state === 'connected' ? 'Live VWAP' : 'Live feed offline';
    const closeStatus = compareDay != null ? `QuantHub close ${dateText(compareDay)}` : controls.period.value === 'none' ? '' : 'No close selected';
    const statusText = [liveStatus, closeStatus].filter(Boolean).join(' · ');
    if (status.textContent !== statusText) status.textContent = statusText;
    const overlayLines = [];
    const selectedKeys = new Set(items.map(item => item.key));
    for (const [key, card] of cards) {
      if (selectedKeys.has(key)) continue;
      card.remove();
      cards.delete(key);
      overlayControls.get(key)?.remove();
      overlayControls.delete(key);
    }
    overlaySettings.hidden = !items.length;
    items.forEach((item, index) => {
      const available = new Set(deliveriesByStrategy[index]);
      const read = (reader, market, start) => reader && available.has(start) ? readStrategy(item, market, start, reader) : null;
      const value = (reader, series, start) => {
        if (!series.left) return read(reader, series.key, start);
        const left = read(reader, series.left, start), right = read(reader, series.right, start);
        return left && right ? { value: left.value - right.value } : null;
      };
      const fixed = strategySeries(item)[0].id === 'intermarket';
      const lines = fixed ? (item.legs.every(leg => enabledMarkets.has(leg.market)) ? [fixedChoice] : [])
        : differences ? pairs : liveMarkets;
      const data = lines.map(line => ({ ...line, points: starts.map(start => value(liveReader, line, start)),
        closes: starts.map(start => value(closeReader, line, start)) }));
      const selection = overlayChoice(item, index, fixed ? [fixedChoice] : differences ? marketPairs : marketChoices, lines, fixed);
      const strategyLine = data.find(line => line.key === selection);
      if (strategyLine) overlayLines.push({ ...strategyLine, key: `${item.key}/${selection}`,
        label: `${strategyLine.label} · ${item.name}`, id: `compare-${index % 10}` });
      let card = cards.get(item.key);
      if (!card) {
        card = document.createElement('section');
        card.className = 'panel comparison-card';
        card.innerHTML = '<div class="panel-head"><div><h2></h2><p></p></div></div><div class="chart-shell comparison-plot"></div><div class="chart-legend comparison-legend"></div><div class="comparison-values"></div>';
        cards.set(item.key, card);
      }
      if (cardGrid.children[index] !== card) cardGrid.insertBefore(card, cardGrid.children[index] ?? null);
      card.querySelector('h2').textContent = item.name;
      card.querySelector('.panel-head p').textContent = formulaFor(item);
      const empty = lines.length ? 'No prices for the selected deliveries.' : fixed ? 'Enable the markets used by this strategy.' :
        differences ? 'Enable at least two markets to see a difference.' : 'Enable a market to see its curve.';
      drawCard(card, `${item.name} ${differences && !fixed ? 'market differences' : 'market curves'}`, starts, data, delivery, empty);
    });
    drawCard(overlay, 'Strategy overlay', starts, overlayLines, delivery,
      !items.length ? 'Enable strategies to compare their curves.' : !overlayLines.length ?
        'Enable an overlay strategy and its market.' : 'No prices for the selected overlay strategies.');
  }

  container.addEventListener('change', event => {
    const field = event.target;
    const { market, strategy, overlayMarket, overlayVisible } = field.dataset;
    if (market || strategy) {
      const set = market ? enabledMarkets : enabledStrategies;
      if (field.checked) set.add(market ?? strategy);
      else set.delete(market ?? strategy);
      save();
    }
    if (overlayMarket) {
      overlaySelections.set(overlayMarket, field.value);
      save();
    }
    if (overlayVisible) {
      if (field.checked) hiddenOverlay.delete(overlayVisible);
      else hiddenOverlay.add(overlayVisible);
      save();
    }
    update();
  });
  container.querySelector('.comparison-clear').addEventListener('click', () => {
    enabledStrategies.clear();
    for (const checkbox of strategyList.querySelectorAll('input')) checkbox.checked = false;
    save();
    update();
  });
  container.addEventListener('click', event => {
    const button = event.target.closest('[data-compare-line]');
    if (!button) return;
    const card = button.closest('.comparison-card');
    const hidden = hiddenLines.get(card) ?? new Set();
    const key = button.dataset.compareLine;
    if (!hidden.delete(key)) hidden.add(key);
    hiddenLines.set(card, hidden);
    update();
  });
  update();
  return { update };
}
