import { candleSigma, canvasContext, clamp, drawSigma, formatValue, mountSigmaToggle, redrawCharts, showChart, sigmaBounds, tickStep } from './chart.mjs';
import { contractLabel, markets, minimumPercentileDays, monthLabel, packageDeliveries, packageValue, readStrategy, spreadLotBreakdown, strategyLegArgs, strategyRangeWindows, strategySeries, typeLabel } from './curve-engine.mjs';

const hour = 3_600_000;
const firstDay = '2021-01-01';
const dateLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' });
const axisLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: '2-digit' });
const clockLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const describe = value => `${dateLabel.format(value * hour)} UTC`;
const argsKey = args => args.join('/');
const dayMs = 86_400_000;
const pivotHistoryCache = new Map();
const pivotIntervals = { '10m': 600_000, '1h': hour, '1d': dayMs };
const signedLots = new Intl.NumberFormat('en-GB', { maximumSignificantDigits: 14, signDisplay: 'always' });

export function netSpreadLotItems(orders) {
  const terms = spreadLotBreakdown(orders);
  if (!terms.length) return '<li>All contracts offset. No net lots remain.</li>';
  return terms.map(({ market, front, back, lots }) => {
    const family = back === undefined ? 'out' : 'spread';
    const tenor = back === undefined ? 0 : back - front;
    const name = markets.find(item => item.id === market)?.name;
    const marketLabel = market === 'SR3' ? `SR3 · ${name}` : name;
    return `<li><strong class="${lots > 0 ? 'net-lots-long' : 'net-lots-short'}">${signedLots.format(lots)} ${Math.abs(lots) === 1 ? 'lot' : 'lots'}</strong>
      <span>${marketLabel} · ${typeLabel(family, tenor)} · ${contractLabel(family, front, tenor)}</span></li>`;
  }).join('');
}

export function comparePivotCloses(rows, pivotCloses, interval, unit, pivotUnit = 'price') {
  const matched = rows.flatMap(([stamp, close]) => {
    const pivot = pivotCloses.get(stamp);
    return Number.isFinite(close) && Number.isFinite(pivot) ? [[stamp, close, pivot]] : [];
  });
  let count = 0, meanX = 0, meanY = 0, xx = 0, yy = 0, xy = 0;
  const scale = unit === 'price' ? 100 : 1;
  const pivotScale = pivotUnit === 'price' ? 100 : 1;
  for (let index = 1; index < matched.length; index++) {
    const [stamp, a, b] = matched[index];
    const [prior, lastA, lastB] = matched[index - 1];
    // Intraday observations must be consecutive buckets. Daily changes use successive shared closes.
    if (interval !== '1d' && stamp - prior !== pivotIntervals[interval]) continue;
    const x = (a - lastA) * scale, y = (b - lastB) * pivotScale;
    const dx = x - meanX, dy = y - meanY;
    meanX += dx / ++count;
    meanY += dy / count;
    xx += dx * (x - meanX);
    yy += dy * (y - meanY);
    xy += dx * (y - meanY);
  }
  const correlation = count >= 5 && xx > 1e-12 && yy > 1e-12 ? clamp(xy / Math.sqrt(xx * yy), -1, 1) : null;
  return { matched, correlation, count };
}

export function drawPivotOverlay(ctx, palette, { right, top, bottom, x }, points, unit = 'price') {
  if (!points.length || bottom <= top) return;
  let min = Infinity, max = -Infinity;
  for (const [, price] of points) { min = Math.min(min, price); max = Math.max(max, price); }
  const padding = Math.max(unit === 'bp' ? 0.05 : 0.0005, (max - min) * 0.08);
  const low = min - padding, high = max + padding;
  const y = price => bottom - (price - low) / (high - low) * (bottom - top);
  const step = tickStep((high - low) * Math.max(1, 145 / (bottom - top)));
  ctx.save();
  ctx.fillStyle = ctx.strokeStyle = palette.getPropertyValue(unit === 'bp' ? '--plot-pivot-spread' : '--plot-pivot').trim();
  ctx.lineWidth = 1.7;
  ctx.setLineDash([]);
  ctx.beginPath();
  for (let i = 0; i < points.length; i++) {
    const [index, price] = points[i];
    if (i === 0) ctx.moveTo(x(index), y(price));
    else ctx.lineTo(x(index), y(price));
  }
  ctx.stroke();
  const [last, close] = points.at(-1);
  ctx.beginPath(); ctx.arc(x(last), y(close), 2.5, 0, Math.PI * 2); ctx.fill();
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(right, top); ctx.lineTo(right, bottom); ctx.stroke();
  ctx.textAlign = 'left';
  ctx.font = '11px "Segoe UI", sans-serif';
  ctx.fillText(unit === 'bp' ? 'Pivot gap (bp)' : 'Pivot price', right + 6, top + 7);
  for (let tick = Math.ceil(low / step); tick <= Math.floor(high / step); tick++) {
    const price = tick * step, at = y(price);
    if (at < top + 20) continue;
    ctx.beginPath(); ctx.moveTo(right, at); ctx.lineTo(right + 4, at); ctx.stroke();
    ctx.fillText(formatValue(price, unit), right + 7, at + 4);
  }
  ctx.restore();
}

export function mountPivotOutrightComparison(controls, panel, getChoices, redrawOhlc) {
  controls.innerHTML = '<label class="input-label">Pivot outright <select><option value="">Off</option></select></label><span data-pivot-status role="status"></span>';
  if (redrawOhlc) controls.querySelector('[data-pivot-status]').insertAdjacentHTML('beforebegin',
    '<label class="check pivot-ohlc-toggle"><input type="checkbox" checked disabled> Show pivot line on chart</label>');
  panel.innerHTML = '<div class="pivot-comparison-legend"><span><i class="legend-line SR3"></i><span data-pivot-structure></span></span><span><i class="legend-line pivot"></i><span data-pivot-label></span></span></div><div class="chart-shell pivot-comparison-plot"></div>';
  const select = controls.querySelector('select');
  const lineToggle = controls.querySelector('.pivot-ohlc-toggle input');
  const status = controls.querySelector('[data-pivot-status]');
  status.title = 'Pearson correlation of matched close-to-close changes. Both lines start at zero at the first shared close.';
  const plot = panel.querySelector('.chart-shell');
  const structureLabel = panel.querySelector('[data-pivot-structure]');
  const pivotLabel = panel.querySelector('[data-pivot-label]');
  const resize = new ResizeObserver(() => redrawCharts(plot));
  resize.observe(plot);
  let choices = [], source, chartWindow, request, pivotCloses, warning, loading = false, lastQuery, overlayFrame;
  panel.hidden = true;
  const currentChoice = () => choices.find(choice => choice.key === select.value);

  function populateChoices() {
    if (choices.length) return;
    choices = getChoices();
    select.replaceChildren(new Option('Off', ''), ...choices.map(choice => new Option(choice.label, choice.key)));
    select.disabled = choices.length === 0;
    if (!choices.length) status.textContent = 'Live quotes are needed to identify pivot outright contracts.';
  }

  function paint() {
    const selected = currentChoice();
    panel.hidden = true;
    if (!selected) { if (choices.length) status.textContent = ''; return; }
    if (!source?.rows.length) { status.textContent = 'Load the structure chart to compare closes.'; return; }
    const { rows, interval, unit, label } = source;
    const visible = rows.filter(([stamp]) => !chartWindow || stamp >= chartWindow[0] && stamp <= chartWindow[1]);
    const pivotUnit = selected.unit ?? 'price';
    const { matched, correlation, count } = comparePivotCloses(visible, pivotCloses ?? new Map(), interval, unit, pivotUnit);
    if (matched.length < 2) {
      status.textContent = loading ? 'Loading pivot history…' : warning || 'Fewer than two matched closes in this chart window.';
      return;
    }
    const [, firstStructure, firstPivot] = matched[0];
    const [, lastStructure, lastPivot] = matched.at(-1);
    const factor = unit === 'price' ? 100 : 1;
    const pivotFactor = pivotUnit === 'price' ? 100 : 1;
    const pivotLine = pivotUnit === 'bp' ? 'pivot-spread' : 'pivot';
    const cadence = interval === '1d' ? 'daily' : interval === '1h' ? 'hourly' : '10-minute';
    const score = correlation === null ? 'Correlation unavailable' : `Correlation ${formatValue(correlation, 'bp', true)}`;
    status.textContent = [
      `${score} · ${count} matched ${cadence} changes`,
      `Structure ${formatValue((lastStructure - firstStructure) * factor, 'bp', true)} bp · ${pivotUnit === 'bp' ? 'Pivot gap' : 'Pivot'} ${formatValue((lastPivot - firstPivot) * pivotFactor, 'bp', true)} bp`,
      loading ? 'Loading more history…' : warning,
    ].filter(Boolean).join(' · ');
    panel.hidden = false;
    structureLabel.textContent = label;
    pivotLabel.textContent = selected.label;
    pivotLabel.previousElementSibling.className = `legend-line ${pivotLine}`;
    const stamps = matched.map(([stamp]) => stamp / hour);
    const stampFormat = interval === '1d' ? axisLabel : dateLabel;
    showChart(plot, {
      label: `${label} vs ${selected.label}`, unit: 'bp', axisTitle: 'Move from first shared close (bp)',
      starts: stamps, describe: stamp => `${stampFormat.format(stamp * hour)} UTC`,
      tickLabel: stamp => (matched.at(-1)[0] - matched[0][0] < dayMs ? dateLabel.format(stamp * hour).slice(-5) : axisLabel.format(stamp * hour)),
      series: [
        { id: 'intermarket', label, points: matched.map(([, close]) => ({ value: (close - firstStructure) * factor })) },
        { id: pivotLine, label: selected.label, points: matched.map(([, , close]) => ({ value: (close - firstPivot) * pivotFactor })) },
      ],
      sigmaBasis: 'matched closes',
    });
  }

  function updateOverlay() {
    if (!lineToggle) return;
    lineToggle.disabled = !select.value;
    lineToggle.closest('label').classList.toggle('pivot-spread-toggle', currentChoice()?.unit === 'bp');
    if (overlayFrame !== undefined) return;
    overlayFrame = requestAnimationFrame(() => {
      overlayFrame = undefined;
      redrawOhlc();
    });
  }

  async function loadPivot() {
    const selected = currentChoice();
    if (!selected || !source?.rows.length) {
      request?.abort();
      lastQuery = undefined;
      pivotCloses = undefined;
      paint();
      updateOverlay();
      return;
    }
    const { interval, rows } = source;
    const from = new Date(rows[0][0]).toISOString().slice(0, 10);
    const through = new Date(rows.at(-1)[0]).toISOString().slice(0, 10);
    const params = new URLSearchParams({ from, through });
    const spread = selected.unit === 'bp';
    const dailySpread = spread && interval === '1d';
    const synthetic = interval === '10m' || spread;
    if (synthetic) {
      if (!dailySpread) params.set('interval', interval);
      params.set('legs', JSON.stringify([selected.legs ?? [[selected.id, 'out', selected.start, 0, 1]]]));
    } else {
      for (const [key, val] of Object.entries({ market: selected.id, family: 'out', tenor: 0, contract: selected.start, interval: interval === '1d' ? '1D' : '1H' })) {
        params.set(key, val);
      }
    }
    const url = `/api/${dailySpread ? 'structure-closes' : synthetic ? 'structure-bars' : 'hourly'}?${params}`;
    if (url === lastQuery) { paint(); return; }
    lastQuery = url;
    request?.abort();
    const current = request = new AbortController();
    const cached = pivotHistoryCache.get(url);
    const published = interval === '1d' ? selected.closes?.map(([day, close]) => [day * dayMs, close]) ?? [] : [];
    pivotCloses = new Map([...published, ...(cached?.rows ?? [])]);
    warning = '';
    loading = !cached || Date.now() - cached.fetchedAt >= 120_000;
    paint();
    updateOverlay();
    if (!loading) return;
    try {
      const response = await fetch(url, { signal: current.signal });
      const data = await response.json();
      if (current.signal.aborted) return;
      if (!response.ok) throw new Error(data.error || data.warnings?.[0] || 'Pivot history unavailable.');
      const pivotRows = dailySpread ? data.closes[0].map(([day, close]) => [day * dayMs, close])
        : (synthetic ? data.series[0] : data.candles).map(bar => [bar[0], synthetic && !spread ? bar[4] / 100 : bar[4]]);
      pivotCloses = new Map([...published, ...pivotRows]);
      if (!data.warnings.length) {
        if (pivotHistoryCache.size >= 24) pivotHistoryCache.delete(pivotHistoryCache.keys().next().value);
        pivotHistoryCache.set(url, { fetchedAt: Date.now(), rows: pivotRows });
      } else warning = data.warnings[0];
    } catch (error) {
      if (!current.signal.aborted) warning = error.message;
    } finally {
      if (!current.signal.aborted) { loading = false; paint(); updateOverlay(); }
    }
  }

  function clear(reset = false) {
    request?.abort();
    source = pivotCloses = lastQuery = undefined;
    if (reset) { select.value = ''; choices = []; status.textContent = ''; }
    paint();
    updateOverlay();
  }

  select.addEventListener('change', loadPivot);
  lineToggle?.addEventListener('change', updateOverlay);
  return {
    setSeries(rows, interval, unit, label) {
      populateChoices();
      source = { rows: [...rows].sort(([a], [b]) => a - b), interval, unit, label };
      chartWindow = undefined;
      loadPivot();
    },
    setWindow(first, last) {
      if (!select.value || chartWindow?.[0] === first && chartWindow[1] === last) return;
      chartWindow = [first, last];
      paint();
    },
    overlayPoints(bars, first = 0, end = bars.length) {
      const points = [];
      if (!lineToggle?.checked || !pivotCloses?.size || !select.value) return points;
      for (let i = first; i < end; i++) {
        const price = pivotCloses.get(bars[i][0]);
        if (Number.isFinite(price)) points.push([i, price]);
      }
      return points;
    },
    overlayUnit() {
      return currentChoice()?.unit ?? 'price';
    },
    overlayReading(stamp) {
      const price = lineToggle?.checked && select.value ? pivotCloses?.get(stamp) : undefined;
      if (!Number.isFinite(price)) return '';
      return currentChoice()?.unit === 'bp' ? ` · Pivot gap ${formatValue(price, 'bp')} bp` : ` · Pivot ${formatValue(price, 'price')}`;
    },
    clear,
    dispose() {
      clear();
      if (overlayFrame !== undefined) cancelAnimationFrame(overlayFrame);
      resize.disconnect();
    },
  };
}

export function mountStrategyHistory(panel, marketNames, getPivots, addToWishlist) {
  const today = new Date().toISOString().slice(0, 10);
  panel.innerHTML = `<div class="panel-head"><div><h2>Hourly strategy history</h2>
    <p>Weighted closes in basis points for hours when every leg traded.</p></div></div>
    <form class="toolbar" id="strategy-history-form">
      <label class="input-label" hidden>Market <select name="market"></select></label>
      <label class="input-label">From <input type="date" name="from" min="${firstDay}" max="${today}" value="${firstDay}" required></label>
      <label class="input-label">Through <input type="date" name="through" min="${firstDay}" max="${today}" value="${today}" required></label>
      <button type="submit" class="button primary small">Load hourly chart</button>
      <button type="button" class="button small" data-strategy-wishlist>Add to wishlist</button>
    </form>
    <p class="notice strategy-hourly-status" role="status"></p>
    <div class="chart-shell strategy-history-plot" hidden></div>
    <div class="pivot-comparison-controls" data-pivot-controls hidden></div>
    <div data-pivot-plot></div>`;

  const form = panel.querySelector('form');
  const market = form.elements.market;
  const submit = form.querySelector('button');
  const status = panel.querySelector('[role="status"]');
  const chart = panel.querySelector('.strategy-history-plot');
  const pivotControls = panel.querySelector('[data-pivot-controls]');
  let pivotMarkets = [];
  const pivot = mountPivotOutrightComparison(pivotControls, panel.querySelector('[data-pivot-plot]'), () => getPivots(pivotMarkets));
  let strategy, signature, activeRequest;
  const wishButton = form.querySelector('[data-strategy-wishlist]');
  wishButton.addEventListener('click', async () => {
    if (!strategy) return;
    const legs = strategy.legs.map(leg => [...strategyLegArgs(leg, market.value), Number(leg.weight)]);
    const label = `${strategy.name || 'Custom strategy'} · ${marketNames[market.value] ?? 'Intermarket'} · ${[...new Set(legs.map(leg => monthLabel(leg[2])))].join(' / ')}`;
    if (await addToWishlist({ label, unit: 'bp', legs })) wishButton.textContent = 'Added to wishlist';
  });
  market.addEventListener('change', () => { wishButton.textContent = 'Add to wishlist'; });

  function report(message, warning = false) {
    status.textContent = message;
    status.classList.toggle('warning', warning);
  }

  function clearChart() {
    activeRequest?.abort();
    activeRequest = undefined;
    chart.hidden = true;
    chart.replaceChildren();
    pivotControls.hidden = true;
    pivot.clear();
    submit.disabled = false;
  }

  function update(draft, valid) {
    const anyFixed = draft.legs.some(leg => leg.delivery != null);
    const allFixed = valid && draft.legs.every(leg => leg.delivery != null);
    panel.hidden = !anyFixed;
    const nextSignature = JSON.stringify([valid, draft.legs]);
    if (signature === nextSignature) return;
    signature = nextSignature;
    clearChart();
    pivot.clear(true);
    const before = market.value;
    const scope = strategySeries(draft);
    market.replaceChildren(...scope.map(({ id, name }) => new Option(marketNames[id] ?? name, id)));
    if (scope.some(({ id }) => id === before)) market.value = before;
    market.parentElement.hidden = scope.length < 2;
    strategy = allFixed ? structuredClone(draft) : undefined;
    wishButton.textContent = 'Add to wishlist';
    form.hidden = !strategy;
    report(!allFixed ? 'Choose a delivery month and a nonzero weight for every leg to plot hourly history.'
      : 'Choose the date range and load the chart.');
  }

  async function load(event) {
    event.preventDefault();
    if (!strategy) return;
    const from = form.elements.from.value;
    const through = form.elements.through.value;
    if (from > through) {
      report('The From date must be on or before the Through date.', true);
      return;
    }
    clearChart();
    const request = activeRequest = new AbortController();
    submit.disabled = true;
    const snapshot = strategy;
    const scope = strategySeries(snapshot).find(line => line.id === market.value);
    const implied = new Map();
    const legs = new Map(snapshot.legs.flatMap(leg => {
      const args = strategyLegArgs(leg, scope.id);
      if (leg.tenor !== 9) return [[argsKey(args), args]];
      const [id, family, delivery, tenor] = args;
      const inputs = packageDeliveries(family, delivery, tenor).map(month => [id, 'out', month, 0]);
      implied.set(argsKey(args), inputs.map(argsKey));
      return inputs.map(input => [argsKey(input), input]);
    }));
    report('Loading traded hourly closes for the selected legs…');
    try {
      const histories = new Map(await Promise.all([...legs].map(async ([key, [id, family, delivery, tenor]]) => {
        const params = new URLSearchParams({ market: id, family, tenor, contract: delivery, from, through });
        const response = await fetch(`/api/hourly?${params}`, { signal: request.signal });
        const data = await response.json();
        const warnings = data.warnings ?? [];
        if (!response.ok) throw new Error(data.error || warnings.join(' ') || 'Hourly history could not be loaded.');
        return [key, { closes: new Map(data.candles.map(bar => [bar[0], bar[4]])), warnings }];
      })));
      if (request.signal.aborted) return;
      const warnings = new Set([...histories.values()].flatMap(history => history.warnings));
      const [shortest] = [...histories.values()].sort((a, b) => a.closes.size - b.closes.size);
      const starts = [], points = [];
      for (const stamp of shortest.closes.keys()) {
        const point = readStrategy(snapshot, scope.id, undefined, (...args) => {
          const key = argsKey(args);
          const inputs = implied.get(key);
          return { value: inputs ? packageValue(args[1], inputs.map(input => histories.get(input)?.closes.get(stamp)))
            : histories.get(key)?.closes.get(stamp), source: 'Hourly close' };
        });
        if (!point) continue;
        starts.push(stamp / hour);
        points.push(point);
      }
      if (!points.length) {
        report(['QuantHub has no matching traded hours across these legs in this range.', ...warnings].join(' '), true);
        return;
      }
      const first = starts[0], last = starts.at(-1);
      chart.hidden = false;
      showChart(chart, {
        sigmaBasis: 'hourly closes',
        label: 'Fixed-delivery strategy hourly closes', unit: 'bp', starts, describe,
        tickLabel: value => axisLabel.format(value * hour), xRange: [first, last === first ? first + 1 : last],
        series: [{ ...scope, label: marketNames[scope.id] ?? 'Strategy', points }],
      });
      pivotMarkets = snapshot.legs.map(leg => strategyLegArgs(leg, scope.id)[0]);
      pivotControls.hidden = false;
      pivot.setSeries(starts.map((stamp, index) => [stamp * hour, points[index].value]), '1h', 'bp', snapshot.name || 'Structure');
      report([`${points.length.toLocaleString('en-GB')} matching hours · ${describe(first)} to ${describe(last)} · Latest ${formatValue(points.at(-1).value, 'bp')} bp`,
        ...(implied.size ? ['9M legs use matched outright closes.'] : []),
        ...warnings].join(' '), warnings.size > 0);
    } catch (error) {
      if (!request.signal.aborted) report(error.message || 'Hourly history could not be loaded.', true);
    } finally {
      if (activeRequest === request) {
        activeRequest = undefined;
        submit.disabled = false;
      }
    }
  }

  market.addEventListener('change', () => {
    clearChart();
    pivot.clear(true);
    report('Load the hourly chart for the selected market.');
  });
  form.addEventListener('submit', load);
  return { update, dispose() { activeRequest?.abort(); pivot.dispose(); } };
}

const priceCandleCache = new Map();
const priceChartLimit = 4;
const panelArrowStep = { ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowUp: [0, -24], ArrowDown: [0, 24] };
let nextPriceChartId = 0;

function bindPanelHandle(handle, panel, adjust) {
  let gesture;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || panel.classList.contains('is-maximized')) return;
    gesture = { x: event.clientX, y: event.clientY, box: panel.getBoundingClientRect() };
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (gesture) adjust(gesture.box, event.clientX - gesture.x, event.clientY - gesture.y);
  });
  handle.addEventListener('lostpointercapture', () => { gesture = undefined; });
  handle.addEventListener('keydown', event => {
    if (!Object.hasOwn(panelArrowStep, event.key) || panel.classList.contains('is-maximized')) return;
    event.preventDefault();
    adjust(panel.getBoundingClientRect(), ...panelArrowStep[event.key]);
  });
}

export function createPriceOhlcWorkspace(controls, { defaultFrom = firstDay, addToWishlist } = {}) {
  const panels = new Map();
  const count = controls.querySelector('output');
  const tile = controls.querySelector('[data-tile-charts]');
  const visibility = controls.querySelector('[data-show-charts]');
  let hidden = false;
  let layoutPending = false;
  let layer = 20;

  function updateControls(message) {
    controls.hidden = !panels.size;
    count.textContent = message ?? `${panels.size}/${priceChartLimit} charts`;
    tile.disabled = hidden || (panels.size < 2 && !panels.values().next().value?.resized);
    tile.textContent = panels.size === 1 ? 'Reset chart size' : 'Tile charts';
    visibility.textContent = hidden ? 'Show charts' : 'Hide charts';
  }

  function raise(panel) {
    panel.style.zIndex = ++layer;
  }

  function position(panel, x, y) {
    const { width, height } = panel.getBoundingClientRect();
    panel.style.left = `${clamp(x, 8, Math.max(8, document.documentElement.clientWidth - width - 8))}px`;
    panel.style.top = `${clamp(y, 8, Math.max(8, window.innerHeight - height - 8))}px`;
  }

  function setPanelSize(panel, width, height, compact) {
    panel.classList.toggle('price-ohlc-compact', compact);
    panel.style.width = `${width}px`;
    panel.style.height = `${height}px`;
    panel.style.setProperty('--price-chart-height', `${Math.max(120, height - 178)}px`);
  }

  function arrange({ resetSizes = false } = {}) {
    layoutPending = hidden;
    if (hidden || !panels.size) return;
    const width = document.documentElement.clientWidth;
    const height = window.innerHeight;
    const top = Math.min(112, Math.round(height / 5));
    const narrow = width < 900 || height < 690;
    const columns = panels.size === 1 || narrow ? 1 : 2;
    const rows = narrow ? 1 : Math.ceil(panels.size / columns);
    const available = width - 24;
    const panelWidth = columns === 1
      ? Math.min(1000, available - (narrow ? (panels.size - 1) * 8 : Math.min(180, Math.round(width / 6))))
      : (available - 10) / columns;
    const panelHeight = (height - top - 12 - (rows - 1) * 10) / rows;
    [...panels.values()].forEach((panel, index) => {
      const { element } = panel;
      if (element.classList.contains('is-maximized')) return;
      if (panel.resized && !resetSizes) {
        const { left, top, width: panelWidth, height: panelHeight } = element.getBoundingClientRect();
        setPanelSize(element, panelWidth, panelHeight, true);
        position(element, left, top);
        return;
      }
      panel.resized = false;
      const offset = narrow ? index * 24 : 0;
      const column = index % columns;
      setPanelSize(element, panelWidth, panelHeight - offset, panels.size > 1);
      const left = width - 12 - columns * panelWidth - (columns - 1) * 10;
      const cascadeInset = narrow ? (panels.size - 1 - index) * 8 : 0;
      position(element, left + column * (panelWidth + 10) - cascadeInset,
        top + Math.floor(index / columns) * (panelHeight + 10) + offset);
    });
  }

  function setHidden(value) {
    hidden = value;
    for (const { element } of panels.values()) element.hidden = hidden;
    if (!hidden && layoutPending) arrange();
    updateControls();
  }

  tile.addEventListener('click', () => {
    arrange({ resetSizes: true });
    updateControls();
  });
  visibility.addEventListener('click', () => setHidden(!hidden));
  window.addEventListener('resize', arrange);

  return {
    open(selection, focus, key, ...details) {
      if (panels.has(key)) {
        setHidden(false);
        const { element } = panels.get(key);
        raise(element);
        element.querySelector('h2').focus({ preventScroll: true });
        return;
      }
      if (panels.size >= priceChartLimit) {
        updateControls(`Chart limit reached (${priceChartLimit}). Close a chart to open another.`);
        return;
      }
      const panel = createPriceOhlc(() => {
        panels.delete(key);
        updateControls();
        focus();
      }, defaultFrom, addToWishlist);
      const { element } = panel;
      element.addEventListener('pointerdown', () => raise(element));
      element.addEventListener('focusin', () => raise(element));
      bindPanelHandle(element.querySelector('.price-chart-drag'), element, ({ left, top }, dx, dy) => {
        position(element, left + dx, top + dy);
      });
      bindPanelHandle(element.querySelector('.price-chart-resize'), element, ({ left, top, width, height }, dx, dy) => {
        const maxWidth = document.documentElement.clientWidth - left - 8;
        const maxHeight = window.innerHeight - top - 8;
        panel.resized = true;
        setPanelSize(element, clamp(width + dx, Math.min(340, width), Math.max(width, maxWidth)),
          clamp(height + dy, Math.min(290, height), Math.max(height, maxHeight)), true);
        updateControls();
      });
      panels.set(key, panel);
      setHidden(false);
      panel.open(selection, key, ...details);
      arrange();
    },
    dispose() {
      window.removeEventListener('resize', arrange);
      for (const panel of panels.values()) panel.dispose();
      panels.clear();
    },
    updateLivePrice() {
      for (const panel of panels.values()) panel.updateLivePrice();
    },
  };
}

function createPriceOhlc(onClose, defaultFrom, addToWishlist) {
  const levelStyles = {
    price: { label: 'Price level', color: 'blue', dash: [3, 3] },
    support: { label: 'Support', color: 'positive', dash: [7, 4] },
    resistance: { label: 'Resistance', color: 'negative', dash: [7, 4] },
  };
  const dialog = document.createElement('dialog');
  dialog.className = 'price-ohlc-dialog';
  const titleId = `price-ohlc-title-${++nextPriceChartId}`;
  dialog.setAttribute('aria-labelledby', titleId);
  const today = new Date().toISOString().slice(0, 10);
  dialog.innerHTML = `<div class="dialog-head"><div class="price-chart-drag" tabindex="0" aria-description="Drag or use the arrow keys to move this chart."><h2 id="${titleId}" tabindex="-1" autofocus></h2><p data-price-chart-type>QuantHub OHLC</p></div>
    <div class="price-chart-window-actions">
      <button class="icon-button" type="button" data-fullscreen-chart aria-label="Full screen" aria-pressed="false" title="Full screen">⛶</button>
      <button class="icon-button" type="button" data-close-chart aria-label="Close OHLC chart">×</button>
    </div></div>
    <div class="price-chart-scroll">
    <form class="toolbar price-ohlc-filters">
      <label class="input-label">Chart <select name="chart"><option value="ohlc">Candlesticks</option><option value="vwap">VWAP line</option></select></label>
      <label class="input-label">Interval <select name="interval"><option value="10m">10 minutes</option><option value="1h">1 hour</option><option value="1d" selected>1 day</option></select></label>
      <label class="input-label">From <input type="date" name="from" min="${firstDay}" max="${today}" required></label>
      <label class="input-label">Through <input type="date" name="through" min="${firstDay}" max="${today}" required></label>
      <button class="button small" type="submit">Load candles</button>
      ${addToWishlist ? '<button class="button small" type="button" data-chart-wishlist>Add to wishlist</button>' : ''}
      ${defaultFrom !== firstDay ? `<div class="control-group" role="group" aria-label="Quick chart date ranges" data-chart-ranges>
        ${[[1, '1 month'], [3, '3 months'], [6, '6 months'], [12, '1 year'], ['all', 'Daily since 2021']].map(([months, label]) =>
          `<button class="button small" type="button" data-chart-range="${months}">${label}</button>`).join('')}
      </div>` : ''}
    </form>
    <details class="price-curve-lots price-chart-lots" data-net-spread-lots open hidden>
      <summary>Net spread lots</summary>
      <ul></ul>
      <p>Per +1 unit of the structure. Positive spread lots buy the near contract and sell the far contract.</p>
    </details>
    <div class="pivot-comparison-controls" data-pivot-controls></div>
    <p class="notice" role="status"></p>
    <figure class="price-close-preview" hidden>
      <figcaption>QuantHub daily closes</figcaption><div class="chart-shell"></div>
    </figure>
    <figure class="price-vwap-chart" hidden><div class="chart-shell"></div></figure>
    <div class="price-ohlc-content" hidden>
      <div class="structure-chart-info"><div class="control-group" aria-label="Chart zoom and pan">
        ${[['left', 'Pan left', '←'], ['out', 'Zoom out', '−'], ['in', 'Zoom in', '+'], ['right', 'Pan right', '→'], ['reset', 'Reset zoom', 'Reset zoom'], ['all', 'All candles', 'All']].map(([action, label, icon]) =>
          `<button type="button" class="button small" data-ohlc-action="${action}" aria-label="${label}">${icon}</button>`).join('')}
      </div><span class="price-ohlc-count"></span></div>
      <div class="chart-shell price-ohlc-plot">
        <canvas role="img" aria-label="QuantHub OHLC candlestick chart" tabindex="0"
          aria-description="Hover to inspect price and date. Scroll to zoom, drag to pan, or press Enter to mark the cursor price."></canvas>
        <div class="price-cursor-tip" hidden aria-hidden="true"><strong></strong><span></span></div>
        <div class="price-cursor-mark" hidden>
          <button type="button" aria-label="Mark cursor price" title="Mark cursor price">+</button><span></span>
        </div>
      </div>
      <div class="structure-chart-readout as-num"></div>
      <form class="price-level-tools">
        <label class="input-label">Line type <select name="kind">
          ${Object.entries(levelStyles).map(([kind, style]) => `<option value="${kind}">${style.label}</option>`).join('')}
        </select></label>
        <label class="input-label"><span data-level-unit>Level (bp)</span> <input type="number" name="price" step="0.01" required></label>
        <button class="button small" type="submit">Add line</button>
        <button class="button small" type="button" data-pick-level aria-pressed="false">Pick on chart</button>
        <button class="button small" type="button" data-mark-live>Mark live price</button>
      </form>
      <p class="price-level-hint" hidden>Click a level on the chart. Press Esc to cancel.</p>
      <div class="price-level-tools auto-range-tools">
        <label class="input-label">Historical levels <select data-history-levels>
          ${strategyRangeWindows.map(days => `<option value="${days}">${days}-day range</option>`).join('')}
          <option value="0">Off</option>
        </select></label>
        <span class="auto-range-status" aria-live="polite"></span>
      </div>
      <div class="price-level-list" aria-label="Marked price levels" hidden></div>
      <div class="table-scroll price-ohlc-table"><table aria-label="QuantHub OHLC values in basis points">
        <thead><tr><th>Time (UTC)</th><th>Open</th><th>High</th><th>Low</th><th>Close</th></tr></thead><tbody></tbody></table></div>
    </div><div data-pivot-plot></div></div>
    <button type="button" class="price-chart-resize" title="Drag to resize chart panel" aria-label="Resize chart panel"
      aria-description="Drag or use the arrow keys to resize this chart panel."></button>`;
  document.body.append(dialog);
  const form = dialog.querySelector('.price-ohlc-filters');
  const status = dialog.querySelector('p[role="status"]');
  const netLots = dialog.querySelector('[data-net-spread-lots]');
  const content = dialog.querySelector('.price-ohlc-content');
  const closePreview = dialog.querySelector('.price-close-preview');
  const vwapChart = dialog.querySelector('.price-vwap-chart');
  const vwapPlot = vwapChart.querySelector('.chart-shell');
  const pivotControls = dialog.querySelector('[data-pivot-controls]');
  const pivotPlot = dialog.querySelector('[data-pivot-plot]');
  const canvas = dialog.querySelector('canvas');
  const plotHost = canvas.parentElement;
  const cursorTip = plotHost.querySelector('.price-cursor-tip');
  const cursorMark = plotHost.querySelector('.price-cursor-mark');
  const cursorButton = cursorMark.querySelector('button');
  const fullscreen = dialog.querySelector('[data-fullscreen-chart]');
  const sigmaPreference = { enabled: true };
  const sigma = mountSigmaToggle(canvas.parentElement, draw, sigmaPreference);
  const readout = dialog.querySelector('.structure-chart-readout');
  const count = dialog.querySelector('.price-ohlc-count');
  const table = dialog.querySelector('tbody');
  const actions = [...content.querySelectorAll('[data-ohlc-action]')];
  const levelForm = content.querySelector('.price-level-tools');
  const pickLevel = levelForm.querySelector('[data-pick-level]');
  const markLive = levelForm.querySelector('[data-mark-live]');
  const levelHint = content.querySelector('.price-level-hint');
  const levelList = content.querySelector('.price-level-list');
  const rangeControl = content.querySelector('[data-history-levels]');
  const rangeStatus = content.querySelector('.auto-range-status');
  const observer = new ResizeObserver(draw);
  observer.observe(canvas);
  const previewObserver = new ResizeObserver(() => redrawCharts(closePreview));
  previewObserver.observe(closePreview.querySelector('.chart-shell'));
  const vwapObserver = new ResizeObserver(() => redrawCharts(vwapChart));
  vwapObserver.observe(vwapPlot);
  let target, request, readOutrightCloses, publishedCloses = [], bars = [], start = 0, size = 0, initialSize = 0, hover, cursorY, cursorLevel, drag, plot;
  let annotationKey, readLive, picking = false, levels = [];
  let ranges = [], automaticLevels = [];
  let liveMark;
  const pivot = mountPivotOutrightComparison(pivotControls, pivotPlot, () => target.pivots?.() ?? [], draw);
  let ohlcFilters, vwapFilters, vwapState;
  const unit = () => target?.unit ?? 'bp';
  const units = () => unit() === 'price' ? 'price points' : 'bp';
  const value = price => formatValue(price, unit());
  const time = stamp => `${dateLabel.format(stamp)} UTC`;
  const wishButton = form.querySelector('[data-chart-wishlist]');
  wishButton?.addEventListener('click', async () => {
    if (await addToWishlist({ label: target.label, unit: unit(), legs: target.wishlistLegs })) wishButton.textContent = 'Added to wishlist';
  });

  function report(message, warning = false) {
    status.textContent = message;
    status.classList.toggle('warning', warning);
  }

  function paintLevels() {
    levelList.hidden = levels.length === 0;
    levelList.innerHTML = levels.map(({ kind, price }, index) => `
      <span class="price-level-tag ${kind}">${levelStyles[kind].label} ${value(price)} ${units()}
        <button type="button" data-remove-level="${index}" aria-label="Remove ${levelStyles[kind].label.toLowerCase()} at ${value(price)} ${units()}">×</button>
      </span>`).join('');
  }

  function saveLevels() {
    try { localStorage.setItem(annotationKey, JSON.stringify(levels)); }
    catch { /* Marks remain available while the chart is open. */ }
    paintLevels();
    draw();
  }

  function setPicking(active) {
    picking = active;
    pickLevel.setAttribute('aria-pressed', String(active));
    canvas.classList.toggle('picking-level', active);
    levelHint.hidden = !active;
  }

  function addLevel(kind, price) {
    if (!Number.isFinite(price)) return;
    const rounded = Number(value(price));
    if (!levels.some(level => level.kind === kind && level.price === rounded)) {
      levels.push({ kind, price: rounded });
      saveLevels();
    }
    setPicking(false);
  }

  function updateLivePrice() {
    if (!dialog.open) return;
    updateVwapNow();
    const price = readLive?.();
    markLive.disabled = !Number.isFinite(price);
    if (liveMark === price) return;
    liveMark = price;
    if (!dialog.hidden) draw();
  }

  function updateHistoricalLevels() {
    const days = Number(rangeControl.value);
    const range = ranges.find(item => item.days === days);
    automaticLevels = [];
    rangeStatus.replaceChildren();
    if (range?.count >= minimumPercentileDays) {
      automaticLevels = range.low === range.high
        ? [{ kind: 'price', price: range.low, label: `${days}D low/high` }]
        : [{ kind: 'support', price: range.low, label: `${days}D support` },
           { kind: 'resistance', price: range.high, label: `${days}D resistance` }];
      for (const { kind, price, label } of automaticLevels) {
        const tag = document.createElement('span');
        tag.className = `price-level-tag ${kind}`;
        tag.textContent = `${label} ${value(price)} ${units()}`;
        rangeStatus.append(tag);
      }
    } else if (days) {
      rangeStatus.textContent = `Need ${minimumPercentileDays} daily closes for this window · ${range?.count ?? 0} available`;
    }
    draw();
  }

  function clearCursor() {
    hover = cursorY = cursorLevel = undefined;
    cursorTip.hidden = cursorMark.hidden = true;
  }

  function trackCursor(x, y) {
    const { left, right, top, bottom, stepX } = plot;
    if (x < left || x >= right || y < top || y > bottom) {
      clearCursor();
    } else {
      hover = clamp(start + Math.floor((x - left) / stepX), start, start + size - 1);
      cursorY = y;
    }
    draw();
  }

  function markCursor() {
    if (!Number.isFinite(cursorLevel)) return;
    levelForm.elements.price.value = value(cursorLevel);
    addLevel(levelForm.elements.kind.value, cursorLevel);
  }

  function draw() {
    if (content.hidden || !size) return;
    const area = canvasContext(canvas);
    if (!area) return;
    const { context: ctx, width, height } = area;
    const overlay = pivot.overlayPoints(bars, start, start + size);
    const left = 59, right = width - (overlay.length ? 74 : 12), top = 26, bottom = height - 32;
    if (right <= left || bottom <= top) return;
    const stepX = (right - left) / size;
    const x = index => left + (index - start + 0.5) * stepX;
    const style = getComputedStyle(canvas);
    const color = name => style.getPropertyValue(`--${name}`).trim();
    const stats = candleSigma(bars);
    const bands = sigma.enabled ? stats : null;
    sigma.update(stats, liveMark ?? bars.at(-1)?.[4], 'loaded candle closes');
    let low = Infinity, high = -Infinity;
    for (let i = start; i < start + size; i++) {
      low = Math.min(low, bars[i][3]); high = Math.max(high, bars[i][2]);
    }
    const padding = Math.max(unit() === 'price' ? 0.0004 : 0.04, (high - low) * 0.08);
    low -= padding; high += padding;
    [low, high] = sigmaBounds(low, high, bands);
    plot = { left, right, top, bottom, low, high, stepX };
    const y = price => bottom - (price - low) * (bottom - top) / (high - low);
    drawSigma(ctx, style, { left, right, top, bottom, y }, bands, unit());
    const gridStep = tickStep(high - low);
    ctx.font = '12px "Segoe UI", sans-serif';
    ctx.fillStyle = color('muted');
    ctx.textAlign = 'right';
    for (let tick = Math.ceil(low / gridStep); tick <= Math.floor(high / gridStep); tick++) {
      const price = tick * gridStep, at = y(price);
      ctx.strokeStyle = color(tick === 0 ? 'plot-origin' : 'plot-grid');
      ctx.beginPath(); ctx.moveTo(left, at); ctx.lineTo(right, at); ctx.stroke();
      ctx.fillText(value(price), left - 7, at + 4);
    }
    const group = Math.max(1, Math.ceil(1 / stepX));
    const body = Math.max(1, Math.min(14, stepX * group * 0.65));
    const up = color('positive'), down = color('negative');
    for (let i = start; i < start + size; i += group) {
      const end = Math.min(i + group, start + size);
      const open = bars[i][1], close = bars[end - 1][4];
      let maximum = bars[i][2], minimum = bars[i][3];
      for (let j = i + 1; j < end; j++) { maximum = Math.max(maximum, bars[j][2]); minimum = Math.min(minimum, bars[j][3]); }
      const at = x((i + end - 1) / 2);
      ctx.strokeStyle = ctx.fillStyle = close >= open ? up : down;
      ctx.beginPath(); ctx.moveTo(at, y(maximum)); ctx.lineTo(at, y(minimum)); ctx.stroke();
      ctx.fillRect(at - body / 2, y(Math.max(open, close)), body, Math.max(1, Math.abs(y(close) - y(open))));
    }
    drawPivotOverlay(ctx, style, { right, top, bottom, x }, overlay, pivot.overlayUnit());
    const ticks = Math.min(size, Math.max(1, Math.floor((right - left) / 110)));
    const withinDay = bars[start + size - 1][0] - bars[start][0] < 86_400_000;
    ctx.fillStyle = color('muted');
    ctx.textAlign = 'center';
    for (let i = 0; i < ticks; i++) {
      const index = start + Math.floor((i + 0.5) * size / ticks);
      const date = bars[index][0];
      ctx.fillText(withinDay ? dateLabel.format(date).slice(-5) : axisLabel.format(date), x(index), height - 10);
    }
    const index = hover ?? (start + size - 1);
    const [stamp, open, maximum, minimum, close] = bars[index];
    if (hover !== undefined && cursorY !== undefined) {
      const cursorX = x(index);
      const at = clamp(cursorY, top, bottom);
      cursorLevel = low + (bottom - at) / (bottom - top) * (high - low);
      ctx.save();
      ctx.strokeStyle = color('plot-crosshair');
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(cursorX, top); ctx.lineTo(cursorX, bottom);
      ctx.moveTo(left, at); ctx.lineTo(right, at);
      ctx.stroke();
      ctx.restore();
      cursorMark.style.right = `${width - right + 4}px`;
      cursorMark.style.top = `${clamp(at, top + 12, bottom - 12)}px`;
      cursorMark.querySelector('span').textContent = `${value(cursorLevel)} ${units()}`;
      cursorMark.hidden = false;
      cursorTip.style.left = `${clamp(cursorX + 12, left, Math.max(left, right - 147))}px`;
      cursorTip.style.top = `${at - top > 68 ? at - 64 : Math.min(at + 14, Math.max(top, bottom - 57))}px`;
      cursorTip.querySelector('strong').textContent = time(stamp);
      cursorTip.querySelector('span').textContent = `O ${value(open)} · H ${value(maximum)} · L ${value(minimum)} · C ${value(close)}`;
      cursorTip.hidden = false;
    }
    ctx.textAlign = 'right';
    for (const { kind, price, label: caption } of [...automaticLevels, ...levels]) {
      if (price < low || price > high) continue;
      const line = levelStyles[kind], at = y(price);
      ctx.strokeStyle = color(line.color);
      ctx.setLineDash(line.dash);
      ctx.beginPath(); ctx.moveTo(left, at); ctx.lineTo(right, at); ctx.stroke();
      const label = `${caption ?? line.label} ${value(price)} ${units()}`;
      const labelY = clamp(at - 4, top + 12, bottom - 3);
      const labelWidth = ctx.measureText(label).width + 8;
      ctx.fillStyle = color('panel');
      ctx.fillRect(right - labelWidth, labelY - 11, labelWidth, 14);
      ctx.fillStyle = color(line.color);
      ctx.fillText(label, right - 4, labelY);
    }
    if (bands && start + size === bars.length && liveMark >= low && liveMark <= high) {
      const at = y(liveMark);
      ctx.fillStyle = color('plot-reference');
      ctx.beginPath(); ctx.arc(right - 3, at, 3, 0, Math.PI * 2); ctx.fill();
      ctx.fillText(`Live ${value(liveMark)} ${units()}`, right - 10, clamp(at - 4, top + 12, bottom - 3));
    }
    readout.textContent = `${time(stamp)} · O ${value(open)}   H ${value(maximum)}   L ${value(minimum)}   C ${value(close)} ${units()}`
      + pivot.overlayReading(stamp);
  }

  function move(first, length, updateTable = true) {
    size = clamp(Math.round(length), Math.min(6, bars.length), bars.length);
    start = clamp(Math.round(first), 0, bars.length - size);
    clearCursor();
    draw();
    if (!updateTable) return;
    pivot.setWindow(bars[start]?.[0], bars[start + size - 1]?.[0]);
    count.textContent = `${size.toLocaleString()} of ${bars.length.toLocaleString()} candles`;
    for (const button of actions) {
      const action = button.dataset.ohlcAction;
      button.disabled = (action === 'in' && size <= 6) || (action === 'out' && size === bars.length)
        || (action === 'left' && start === 0) || (action === 'right' && start + size === bars.length);
    }
    table.innerHTML = bars.slice(Math.max(start, start + size - 60), start + size).reverse().map(([stamp, ...levels]) =>
      `<tr><th scope="row">${dateLabel.format(stamp)}</th>${levels.slice(0, 4).map(price => `<td>${value(price)}</td>`).join('')}</tr>`).join('');
  }

  function zoom(factor, anchor = 0.5) {
    const next = clamp(Math.round(size * factor), Math.min(6, bars.length), bars.length);
    move(start + (size - next) * anchor, next);
  }

  function action(name) {
    if (name === 'in' || name === 'out') zoom(name === 'in' ? 0.65 : 1.55);
    else if (name === 'all') move(0, bars.length);
    else if (name === 'reset') move(bars.length - initialSize, initialSize);
    else move(start + Math.max(1, Math.round(size / 4)) * (name === 'left' ? -1 : 1), size);
  }

  function showCandles(data, native, interval, preview = false, outright = false) {
    const factor = native ? native[4] * (native[1] === 'out' && unit() === 'bp' ? 100 : 1) : unit() === 'price' ? 0.01 : 1;
    const next = scaleCandles(native ? data.candles : data.series[0], factor);
    if (!next.length) {
      if (!preview) report(['No matching traded candles for this date range.', ...data.warnings].join(' '), true);
      return;
    }
    const keepViewport = !content.hidden && (start !== 0 || size !== bars.length);
    const firstVisible = bars[start]?.[0];
    const method = native ? 'Listed QuantHub OHLC' : `${outright ? 'Outright-leg fallback' : 'Strategy OHLC'} from matched ${data.sample === '5M' ? '5-minute' : 'hourly'} QuantHub leg closes`;
    report([method, 'UTC', unit() === 'price' ? 'Price points' : 'Basis points', preview ? 'Loading older candles…' : '', ...data.warnings].filter(Boolean).join(' · '),
      data.warnings.length > 0);
    bars = next;
    pivot.setSeries(bars.map(bar => [bar[0], bar[4]]), interval, unit(), target.label);
    closePreview.hidden = true;
    content.hidden = false;
    initialSize = interval === '1d' ? bars.length : Math.min(100, bars.length);
    if (keepViewport) move(Math.max(0, bars.findIndex(bar => bar[0] >= firstVisible)), size);
    else action('reset');
  }

  function cachedCandles(url) {
    const cached = priceCandleCache.get(url);
    return cached && Date.now() - cached.time < 120_000 ? cached.data : null;
  }

  async function fetchCandles(url, signal) {
    const cached = cachedCandles(url);
    if (cached) return cached;
    const response = await fetch(url, { signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || data.warnings?.join(' ') || 'QuantHub candles could not be loaded.');
    if (!data.warnings.length && !signal.aborted) {
      priceCandleCache.delete(url);
      if (priceCandleCache.size >= 32) priceCandleCache.delete(priceCandleCache.keys().next().value);
      priceCandleCache.set(url, { time: Date.now(), data });
    }
    return data;
  }

  function showCloseLine(rows, basis, message, warnings = []) {
    if (!rows.length) return false;
    content.hidden = true;
    closePreview.hidden = false;
    closePreview.querySelector('figcaption').textContent = basis;
    pivot.setSeries(rows.map(([day, close]) => [day * dayMs, close]), '1d', unit(), target.label);
    showChart(closePreview.querySelector('.chart-shell'), {
      sigmaBasis: 'daily closes', sigmaPreference,
      label: `${target.label} daily close line`, unit: unit(), starts: rows.map(([day]) => day),
      tickLabel: day => axisLabel.format(day * 86_400_000), describe: day => axisLabel.format(day * 86_400_000),
      series: [{ id: 'SR3', label: 'Daily close', points: rows.map(([, value]) => ({ value })) }],
      reference: Number.isFinite(liveMark) ? { label: 'Live price', value: liveMark } : undefined,
    });
    report([message, ...warnings].filter(Boolean).join(' · '), warnings.length > 0);
    return true;
  }

  async function loadFallback(primary, native, interval, from, through, minimum, signal) {
    const primaryCount = (native ? primary.candles : primary.series[0]).length;
    const hasAlternative = target.outrights.length > 0 && target.outrights.length <= 50 && (target.legs.some(([, family]) => family !== 'out') ||
      target.legs.length !== target.outrights.length);
    const sets = hasAlternative ? [target.legs, target.outrights] : [target.legs];
    const lower = Date.parse(from) / 86_400_000, upper = Date.parse(through) / 86_400_000;
    const inWindow = rows => rows.filter(([day]) => day >= lower && day <= upper).sort(([a], [b]) => a - b);
    const local = [inWindow(publishedCloses), ...(hasAlternative ? [inWindow(readOutrightCloses?.() ?? [])] : [])];
    const basis = index => index || target.legs.every(([, family]) => family === 'out')
      ? 'QuantHub outright daily closes' : 'QuantHub daily closes';
    const choose = candidates => candidates.map((rows, index) => ({ rows, index }))
      .reduce((best, candidate) => candidate.rows.length >= best.rows.length ? candidate : best);
    const preview = choose(local);
    const warning = new Set(primary.warnings);
    const shown = showCloseLine(preview.rows, basis(preview.index), 'Too few matched candles · checking fallback history…');
    if (!shown) report('Too few matched candles · checking fallback history…');

    let alternate;
    if (hasAlternative) {
      const query = new URLSearchParams({ interval, from, through, legs: JSON.stringify([target.outrights]) });
      try {
        alternate = await fetchCandles(`/api/structure-bars?${query}`, signal);
        if (signal.aborted) return;
        if (alternate.series[0].length >= minimum) {
          showCandles(alternate, null, interval, false, true);
          return;
        }
        alternate.warnings.forEach(message => warning.add(message));
      } catch (error) {
        if (signal.aborted) return;
        warning.add(error.message);
      }
    }
    let close = preview;
    // Use a second daily-close request if the combined recipes exceed QuantHub's instrument limit.
    const distinctLegs = new Set(sets.flatMap(legs => legs.map(order => order.slice(0, 4).join('/'))));
    try {
      const queries = distinctLegs.size > 50 ? sets.map(legs => [legs]) : [sets];
      const remote = [];
      for (const legs of queries) {
        const query = new URLSearchParams({ from, through, legs: JSON.stringify(legs) });
        const data = await fetchCandles(`/api/structure-closes?${query}`, signal);
        if (signal.aborted) return;
        data.warnings.forEach(message => warning.add(message));
        remote.push(...(unit() === 'price' ? data.closes.map(rows => rows.map(([day, close]) => [day, close / 100])) : data.closes));
      }
      close = choose(local.map((rows, index) => inWindow([...new Map([...rows, ...(remote[index] ?? [])])])));
    } catch (error) {
      if (signal.aborted) return;
      warning.add(error.message);
    }
    if (showCloseLine(close.rows, basis(close.index), 'Daily-close fallback · Too few synchronized trades for a candlestick chart', [...warning])) return;
    if (alternate?.series[0].length > primaryCount) showCandles(alternate, null, interval, false, true);
    else if (primaryCount) showCandles(primary, native, interval);
    else report(['No matching trades or daily closes for this date range.', ...warning].join(' · '), true);
  }

  function drawLiveVwap() {
    const { rows, step, warning, tail, from, through } = vwapState;
    const points = [];
    const recent = tail[0]?.[0] ?? Infinity;
    const history = [...rows.values()].filter(reading => reading.stamp < recent).map(reading => [reading.stamp, reading.value]);
    for (const [stamp, reading] of [...history, ...tail].sort(([left], [right]) => left - right)) {
      if (points.length && stamp - points.at(-1)[0] > 2 * step) points.push([points.at(-1)[0] + step, null]);
      points.push([stamp, reading]);
    }
    const current = vwapState.recipe.current();
    const label = 'Lightstreamer VWAP';
    vwapChart.hidden = false;
    showChart(vwapPlot, {
      sigmaBasis: 'recorded VWAP readings', starts: points.map(([stamp]) => stamp), unit: unit(),
      zoomKey: [from, through, step],
      describe: step === dayMs ? stamp => axisLabel.format(stamp) : time,
      tickLabel: stamp => (step < dayMs && points.at(-1)?.[0] - points[0]?.[0] < dayMs ? clockLabel : axisLabel).format(stamp),
      label: `${target.label} Lightstreamer VWAP line`,
      series: [{ id: 'SR3', label, points: points.map(([, value]) => ({ value })) }],
      empty: 'No Lightstreamer VWAP recorded for this selection yet.',
    });
    const saved = [...rows.values()].find(reading => reading.recordedAt !== undefined);
    const coverage = saved ? `Recorded from ${time(saved.recordedAt)}` : 'No saved VWAP for this selection yet';
    const live = vwapState.follow && Number.isFinite(current?.[1]) ? `Live ${value(current[1] / vwapState.factor)} ${units()}` : '';
    report([coverage, live, warning].filter(Boolean).join(' · '), Boolean(warning));
  }

  function updateVwapNow() {
    if (!vwapState?.follow || form.elements.chart.value !== 'vwap' || dialog.hidden) return;
    const current = vwapState.recipe.current();
    const connected = Number.isFinite(current?.[1]);
    const connectionChanged = connected !== vwapState.connected;
    vwapState.connected = connected;
    if (!connected) {
      if (connectionChanged) drawLiveVwap();
      return;
    }
    if (!current || current[0] === vwapState.latest) return;
    const [stamp, price] = current;
    vwapState.latest = stamp;
    if (!Number.isFinite(price)) return;
    const bucket = Math.floor(stamp / vwapState.step) * vwapState.step;
    const display = price / vwapState.factor;
    const prior = vwapState.rows.get(bucket);
    if (prior?.value === display) {
      if (connectionChanged) drawLiveVwap();
      return;
    }
    vwapState.rows.set(bucket, { stamp, value: display, recordedAt: prior?.recordedAt });
    vwapState.tail.push([stamp, display]);
    vwapState.tail = vwapState.tail.filter(([time]) => time >= stamp - 300_000);
    drawLiveVwap();
  }

  async function loadVwap(interval, from, through, signal) {
    const recipe = target.vwap?.();
    if (!recipe?.ids.length) { report('No Lightstreamer instruments are available for this chart.', true); return; }
    const params = new URLSearchParams({ interval, from, through, ids: JSON.stringify(recipe.ids) });
    const step = pivotIntervals[interval], factor = unit() === 'price' ? 100 : 1;
    report('Loading recorded Lightstreamer VWAP…');
    try {
      const response = await fetch(`/api/live-vwap?${params}`, { signal });
      const data = await response.json();
      if (signal.aborted) return;
      if (!response.ok) throw new Error(data.error || 'Recorded Lightstreamer VWAP could not be loaded.');
      const rows = new Map();
      for (const [stamp, values] of data.rows) {
        const snapshot = Object.fromEntries(recipe.ids.flatMap((id, index) =>
          Number.isFinite(values[index]) ? [[id, values[index]]] : []));
        const reading = recipe.read(snapshot);
        if (Number.isFinite(reading)) rows.set(Math.floor(stamp / step) * step, { stamp, value: reading / factor, recordedAt: stamp });
      }
      vwapState = { recipe, rows, step, factor, tail: [], from, through,
        follow: through === new Date().toISOString().slice(0, 10), warning: data.warning };
      updateVwapNow();
      drawLiveVwap();
    } catch (error) {
      if (!signal.aborted) report(error.message || 'Recorded Lightstreamer VWAP could not be loaded.', true);
    }
  }

  async function load(event) {
    event?.preventDefault();
    request?.abort();
    pivot.clear();
    const current = request = new AbortController();
    const { chart, interval, from, through } = Object.fromEntries(new FormData(form));
    content.hidden = true;
    closePreview.hidden = true;
    vwapChart.hidden = true;
    vwapState = null;
    clearCursor();
    setPicking(false);
    plot = undefined;
    if (!from || !through || from > through) { report('Choose a valid date range.', true); return; }
    if (chart === 'vwap') {
      await loadVwap(interval, from, through, current.signal);
      return;
    }
    report('Loading QuantHub candles…');
    const native = interval !== '10m' && target.native;
    const params = new URLSearchParams({ from, through });
    if (native) {
      const [market, family, contract, tenor] = native;
      for (const [key, val] of Object.entries({ market, family, contract, tenor })) params.set(key, val);
      if (interval === '1d') params.set('interval', '1D');
    } else {
      params.set('interval', interval);
      params.set('legs', JSON.stringify([target.legs]));
    }
    const endpoint = `/api/${native ? 'hourly' : 'structure-bars'}?`;
    const url = endpoint + params;
    const full = cachedCandles(url);
    const minimum = interval === '1d' && Date.parse(through) - Date.parse(from) >= 20 * 86_400_000 ? minimumPercentileDays : 1;
    const count = data => (native ? data.candles : data.series[0]).length;
    if (full && count(full) >= minimum) {
      showCandles(full, native, interval);
      return;
    }
    if (interval === '1d') {
      const first = Date.parse(from) / 86_400_000, last = Date.parse(through) / 86_400_000;
      const rows = publishedCloses.filter(([day]) => day >= first && day <= last);
      showCloseLine(rows, 'QuantHub daily close preview', 'Showing published daily closes while QuantHub candlesticks load…');
    }
    let fullFinished = false;
    try {
      if (interval === '1d' && !full) {
        const previewStart = new Date(Date.parse(through) - 20 * 86_400_000).toISOString().slice(0, 10);
        if (from < previewStart) {
          const preview = new URLSearchParams(params);
          preview.set('from', previewStart);
          preview.set('preview', '1');
          const recent = fetchCandles(endpoint + preview, current.signal).then(data => {
            if (!current.signal.aborted && !fullFinished) showCandles(data, native, interval, true);
          }).catch(() => {});
          // Give the small request a head start without blocking a cache hit for the full chart.
          await Promise.race([recent, new Promise(resolve => setTimeout(resolve, 150))]);
          if (current.signal.aborted) return;
        }
      }
      const data = full ?? await fetchCandles(url, current.signal);
      if (current.signal.aborted) return;
      fullFinished = true;
      if (count(data) < minimum) await loadFallback(data, native, interval, from, through, minimum, current.signal);
      else showCandles(data, native, interval);
    } catch (error) {
      if (!current.signal.aborted) {
        const fallback = closePreview.hidden ? 'Recent candles shown' : 'Published daily closes shown';
        report(content.hidden && closePreview.hidden ? error.message : `${fallback} · ${error.message}`, true);
      }
    } finally {
      fullFinished = true;
    }
  }

  form.addEventListener('submit', load);
  const chartRanges = form.querySelector('[data-chart-ranges]');
  chartRanges?.addEventListener('click', event => {
    const button = event.target.closest('[data-chart-range]');
    if (!button) return;
    const { interval, from, through } = form.elements;
    const range = button.dataset.chartRange;
    if (range === 'all') {
      interval.value = '1d';
      from.value = firstDay;
    } else {
      through.value = through.max;
      const end = new Date(through.value);
      const month = end.getUTCMonth() - Number(range);
      const lastDay = new Date(Date.UTC(end.getUTCFullYear(), month + 1, 0)).getUTCDate();
      end.setUTCMonth(month, Math.min(end.getUTCDate(), lastDay));
      const start = end.toISOString().slice(0, 10);
      from.value = start < from.min ? from.min : start;
    }
    form.requestSubmit();
  });
  form.elements.chart.addEventListener('change', () => {
    const { chart, interval, from, through } = form.elements;
    const vwap = chart.value === 'vwap';
    if (chartRanges) chartRanges.hidden = vwap;
    const last = { interval: interval.value, from: from.value, through: through.value };
    if (vwap) ohlcFilters = last;
    else vwapFilters = last;
    const minimum = new Date(Date.parse(through.max) - 29 * dayMs).toISOString().slice(0, 10);
    const next = vwap ? vwapFilters ?? { interval: '10m', through: through.max, from: minimum } : ohlcFilters;
    from.min = through.min = vwap ? minimum : firstDay;
    interval.value = next.interval;
    from.value = next.from;
    through.value = next.through;
    pivotControls.hidden = vwap;
    pivotPlot.hidden = vwap;
    dialog.querySelector('[data-price-chart-type]').textContent = vwap ? 'Lightstreamer VWAP' : 'QuantHub OHLC';
    form.querySelector('button[type="submit"]').textContent = vwap ? 'Load VWAP' : 'Load candles';
    load();
  });
  levelForm.addEventListener('submit', event => {
    event.preventDefault();
    addLevel(levelForm.elements.kind.value, levelForm.elements.price.valueAsNumber);
  });
  pickLevel.addEventListener('click', () => setPicking(!picking));
  markLive.addEventListener('click', () => addLevel('price', readLive?.()));
  rangeControl.addEventListener('change', updateHistoricalLevels);
  levelList.addEventListener('click', event => {
    const button = event.target.closest('[data-remove-level]');
    if (!button) return;
    levels.splice(Number(button.dataset.removeLevel), 1);
    saveLevels();
    levelForm.elements.kind.focus();
  });
  form.elements.interval.addEventListener('change', () => {
    const { interval, from, through } = form.elements;
    if (interval.value !== '1d' && (from.value === defaultFrom || from.value === firstDay) && through.value === through.max) {
      from.value = new Date(Date.parse(through.value) - 6 * 86_400_000).toISOString().slice(0, 10);
    }
    load();
  });
  content.addEventListener('click', event => {
    const button = event.target.closest('[data-ohlc-action]');
    if (button) action(button.dataset.ohlcAction);
  });
  canvas.addEventListener('pointerdown', event => {
    if (!plot || event.button !== 0) return;
    if (picking) {
      const { left, right, top, bottom, low, high } = plot;
      const { offsetX: x, offsetY: y } = event;
      if (x >= left && x <= right && y >= top && y <= bottom) {
        const price = low + (bottom - y) / (bottom - top) * (high - low);
        levelForm.elements.price.value = value(price);
        addLevel(levelForm.elements.kind.value, price);
      }
      return;
    }
    canvas.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, y: event.clientY, offsetX: event.offsetX, offsetY: event.offsetY, start, moved: false };
  });
  canvas.addEventListener('pointermove', event => {
    if (!plot) return;
    if (drag) {
      if (drag.moved || Math.hypot(drag.x - event.clientX, drag.y - event.clientY) > 3) {
        drag.moved = true;
        move(drag.start + (drag.x - event.clientX) / plot.stepX, size, false);
      }
    } else {
      trackCursor(event.offsetX, event.offsetY);
    }
  });
  canvas.addEventListener('lostpointercapture', () => {
    const tapped = drag && !drag.moved ? drag : null;
    drag = undefined;
    move(start, size);
    if (tapped && plot) trackCursor(tapped.offsetX, tapped.offsetY);
  });
  plotHost.addEventListener('pointerleave', () => {
    if (!drag && !plotHost.contains(document.activeElement)) { clearCursor(); draw(); }
  });
  plotHost.addEventListener('focusout', event => {
    if (!plotHost.contains(event.relatedTarget) && !plotHost.matches(':hover')) { clearCursor(); draw(); }
  });
  canvas.addEventListener('focus', () => {
    if (!plot || hover !== undefined) return;
    const { right, top, bottom, high, low } = plot;
    const close = clamp(bars[start + size - 1][4], low, high);
    trackCursor(right - 0.5, bottom - (close - low) / (high - low) * (bottom - top));
  });
  cursorButton.addEventListener('click', markCursor);
  canvas.addEventListener('wheel', event => {
    if (!plot || !event.deltaY || (event.deltaY > 0 && size === bars.length)) return;
    event.preventDefault();
    zoom(event.deltaY < 0 ? 0.8 : 1.25, clamp((event.offsetX - plot.left) / (plot.right - plot.left), 0, 1));
  }, { passive: false });
  canvas.addEventListener('dblclick', () => action('reset'));
  canvas.addEventListener('keydown', event => {
    if (event.key === 'Enter' && Number.isFinite(cursorLevel)) { event.preventDefault(); markCursor(); return; }
    const name = { '+': 'in', '=': 'in', '-': 'out', '0': 'reset', ArrowLeft: 'left', ArrowRight: 'right' }[event.key];
    if (name) { event.preventDefault(); action(name); }
  });
  function dispose() {
    request?.abort();
    pivot.dispose();
    observer.disconnect();
    previewObserver.disconnect();
    vwapObserver.disconnect();
    dialog.remove();
  }
  function close() {
    dispose();
    onClose();
  }
  function setFullscreen(active) {
    dialog.classList.toggle('is-maximized', active);
    const text = active ? 'Restore chart size' : 'Full screen';
    fullscreen.setAttribute('aria-label', text);
    fullscreen.setAttribute('aria-pressed', String(active));
    fullscreen.title = text;
    fullscreen.textContent = active ? '❐' : '⛶';
    clearCursor();
    if (!active) {
      const box = dialog.getBoundingClientRect();
      dialog.style.left = `${clamp(box.left, 8, Math.max(8, document.documentElement.clientWidth - box.width - 8))}px`;
      dialog.style.top = `${clamp(box.top, 8, Math.max(8, window.innerHeight - box.height - 8))}px`;
    }
    draw();
  }
  fullscreen.addEventListener('click', () => setFullscreen(!dialog.classList.contains('is-maximized')));
  dialog.querySelector('[data-close-chart]').addEventListener('click', close);
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (picking) { setPicking(false); pickLevel.focus(); }
    else if (dialog.classList.contains('is-maximized')) { setFullscreen(false); fullscreen.focus(); }
    else close();
  });

  return {
    element: dialog,
    open(selection, key, livePrice, historicalRanges = [], closeRows = [], outrightCloses) {
      target = selection;
      netLots.hidden = !selection.netLotOrders?.length;
      if (!netLots.hidden) netLots.querySelector('ul').innerHTML = netSpreadLotItems(selection.netLotOrders);
      levelForm.querySelector('[data-level-unit]').textContent = `Level (${units()})`;
      levelForm.elements.price.step = unit() === 'price' ? '0.0001' : '0.01';
      table.closest('table').setAttribute('aria-label', `QuantHub OHLC values in ${units()}`);
      readLive = livePrice;
      readOutrightCloses = outrightCloses;
      publishedCloses = [...closeRows].sort(([first], [second]) => first - second);
      annotationKey = `intermarket-ohlc-levels-v1:${key}`;
      try {
        const stored = JSON.parse(localStorage.getItem(annotationKey) ?? '[]');
        levels = Array.isArray(stored) ? stored.filter(level => level && Object.hasOwn(levelStyles, level.kind) && Number.isFinite(level.price)) : [];
      } catch { levels = []; }
      levelForm.reset();
      paintLevels();
      ranges = historicalRanges;
      rangeControl.value = '60';
      updateHistoricalLevels();
      dialog.querySelector('h2').textContent = selection.label;
      const end = new Date().toISOString().slice(0, 10);
      form.elements.through.max = form.elements.from.max = end;
      form.elements.through.value = end;
      form.elements.from.value = defaultFrom <= end ? defaultFrom : firstDay;
      form.elements.interval.value = '1d';
      dialog.show();
      updateLivePrice();
      load();
    },
    dispose,
    updateLivePrice,
  };
}

function scaleCandles(bars, factor) {
  if (factor === 1) return bars;
  return bars.map(([stamp, open, high, low, close]) => [stamp, open * factor,
    (factor >= 0 ? high : low) * factor, (factor >= 0 ? low : high) * factor, close * factor]);
}
