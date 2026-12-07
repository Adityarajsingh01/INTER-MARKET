import { adjustChartView, formatValue, redrawCharts, showChart, updateChartReference } from './chart.mjs';
import { genericFront, liveBoardReader, monthLabel, readStrategy, strategySeries, strategyStarts } from './curve-engine.mjs';

const firstDay = '2021-01-01';
const hour = 3_600_000;
const day = 24 * hour;
const axisDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: '2-digit' });
const hourlyDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' });

async function* historyChunks(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('QuantHub history stopped before the full date range loaded.');
      const lines = (pending + value).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const chunk = JSON.parse(line);
        if (chunk.complete) return;
        yield chunk;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function mountGenericStructures(main, book, groups, formulaFor, getFeed, addToWishlist) {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  main.innerHTML = `<div class="page-header"><div class="page-title"><h1>Generic Structures</h1>
      <p data-roll-rule>Chart the same delivery position across quarterly rolls.</p></div></div>
    <section class="panel quarterly-trends">
      <form class="toolbar">
        <label class="input-label">Structure <select name="structure"></select></label>
        <label class="input-label">Market <select name="market"></select></label>
        <label class="input-label">Generic <select name="rank"></select></label>
        <label class="input-label">Interval <select name="interval"><option value="1d">1 day</option><option value="1h">1 hour</option></select></label>
        <label class="input-label">From <input type="date" name="from" min="${firstDay}" max="${today}" value="${firstDay}" required></label>
        <label class="input-label">Through <input type="date" name="through" min="${firstDay}" max="${today}" value="${today}" required></label>
        <button class="button" type="submit">Load chart</button>
        <button class="button small" type="button" data-all-history>Since 2021</button>
      </form>
      <div class="panel-head"><div><h2 data-chart-title>Generic structure history</h2><p data-formula></p></div>
        <div class="generic-chart-quotes">
          <div><span data-live-label>Live VWAP</span><strong data-live-price>—</strong><small data-live-detail></small></div>
          <div><span>Latest chart close</span><strong data-latest>—</strong><small data-close-date></small></div>
          <button class="button small" type="button" data-generic-wishlist>Add to wishlist</button>
        </div>
      </div>
      <p class="notice" role="status">Choose a structure and load its chart.</p>
      <div data-generic-chart-tools hidden>
        <form class="price-level-tools" aria-label="Chart tools">
          <div class="control-group" role="group" aria-label="Zoom">
            <button class="button small" type="button" data-chart-view="in" aria-label="Zoom in">+</button>
            <button class="button small" type="button" data-chart-view="out" aria-label="Zoom out">−</button>
            <button class="button small" type="button" data-chart-view="reset">Reset view</button>
          </div>
          <button class="button small" type="button" data-live-line aria-pressed="true">Live VWAP line</button>
          <label class="input-label"><span data-price-label>Price level</span> <input name="price" type="number" step="any" required></label>
          <button class="button small" type="submit">Mark price</button>
        </form>
        <p class="price-level-hint">Zoom in, then drag to move the chart. Hover to see the cursor price and click its + to mark it.</p>
        <div class="price-level-list" aria-label="Marked prices" hidden></div>
        <div class="chart-shell generic-price-chart"></div>
      </div>
    </section>`;
  const form = main.querySelector('form');
  const fields = form.elements;
  const chart = main.querySelector('.chart-shell');
  const tools = main.querySelector('[data-generic-chart-tools]');
  const priceForm = tools.querySelector('form');
  const liveLine = tools.querySelector('[data-live-line]');
  const levelList = tools.querySelector('.price-level-list');
  const status = main.querySelector('[role="status"]');
  const title = main.querySelector('[data-chart-title]');
  const formula = main.querySelector('[data-formula]');
  const rollRule = main.querySelector('[data-roll-rule]');
  const latest = main.querySelector('[data-latest]');
  const closeDate = main.querySelector('[data-close-date]');
  const liveLabel = main.querySelector('[data-live-label]');
  const livePrice = main.querySelector('[data-live-price]');
  const liveDetail = main.querySelector('[data-live-detail]');
  const strategies = new Map();
  const wishButton = main.querySelector('[data-generic-wishlist]');
  let request, levelBook, liveSelection, liveReference, wishTarget;
  wishButton.addEventListener('click', async () => {
    const target = wishTarget;
    if (target && await addToWishlist(target) && target === wishTarget) wishButton.textContent = 'Added to wishlist';
  });
  const visibleReference = () => liveLine.getAttribute('aria-pressed') === 'true' ? liveReference : undefined;

  liveLine.addEventListener('click', () => {
    liveLine.setAttribute('aria-pressed', String(liveLine.getAttribute('aria-pressed') !== 'true'));
    updateChartReference(chart, visibleReference());
  });

  function write(element, value) {
    if (element.textContent !== value) element.textContent = value;
  }

  function structureCalendar(strategy, market) {
    const markets = new Set(strategy.legs.map(leg => leg.market === 'same' ? market : leg.market));
    const sameMarket = markets.size === 1;
    return { sameMarket, calendar: sameMarket ? markets.values().next().value : markets.has('I') ? 'I' : 'forward' };
  }

  function updateCurrent() {
    if (!liveSelection) return;
    const { strategy, market, rank, calendar, unit, scale, unitLabel } = liveSelection;
    const start = rank ? genericFront(calendar) + (rank - 1) * 3 : undefined;
    const delivery = rank ? (strategy.describe ?? monthLabel)(start) : 'Fixed deliveries';
    const feed = getFeed();
    const quote = feed.state === 'connected' ? readStrategy(strategy, market, start, liveBoardReader(book, feed.quotes)) : null;
    const available = Number.isFinite(quote?.value);
    const label = available && quote.source !== 'VWAP legs' ? 'Implied live VWAP' : 'Live VWAP';
    const value = available ? quote.value / scale : undefined;
    liveReference = available ? { value, label } : undefined;
    write(liveLabel, label);
    write(livePrice, available ? `${formatValue(value, unit)} ${unitLabel}` : '—');
    const availability = available ? '' : feed.state === 'connected' ? 'Quote unavailable' : 'Feed disconnected';
    write(liveDetail, [delivery, availability].filter(Boolean).join(' · '));
    if (!tools.hidden) updateChartReference(chart, visibleReference());
  }

  function showLevels() {
    const { levels, unit } = levelBook;
    levelList.replaceChildren(...levels.map(price => {
      const level = document.createElement('span');
      level.className = 'price-level-tag';
      const label = `${formatValue(price, unit)} ${unit === 'bp' ? 'bp' : 'price points'}`;
      level.textContent = label;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Remove marked price ${label}`);
      remove.addEventListener('click', () => {
        levels.splice(levels.indexOf(price), 1);
        saveLevels();
        priceForm.elements.price.focus();
      });
      level.append(remove);
      return level;
    }));
    levelList.hidden = !levels.length;
  }

  function saveLevels() {
    const { key, levels } = levelBook;
    try { localStorage.setItem(key, JSON.stringify(levels)); } catch { /* Keep the current marks visible. */ }
    showLevels();
    redrawCharts(tools);
  }

  function markPrice(value) {
    if (!levelBook || tools.hidden || !Number.isFinite(value)) return;
    const price = Number(formatValue(value, levelBook.unit));
    if (levelBook.levels.includes(price)) return;
    levelBook.levels.push(price);
    saveLevels();
  }

  priceForm.addEventListener('submit', event => {
    event.preventDefault();
    markPrice(priceForm.elements.price.valueAsNumber);
    priceForm.reset();
  });
  priceForm.addEventListener('click', event => {
    const action = event.target.closest('[data-chart-view]')?.dataset.chartView;
    if (action) adjustChartView(chart, action);
  });

  for (const [name, items] of groups) {
    if (!items.length) continue;
    const group = document.createElement('optgroup');
    group.label = name;
    for (const strategy of items) {
      strategies.set(strategy.key, strategy);
      group.append(new Option(strategy.name, strategy.key));
    }
    fields.structure.append(group);
  }
  fields.structure.value = 'quarterly/3MS vs 6MF · Q+1 · Adjacent-quarter diff';
  if (!fields.structure.value) fields.structure.selectedIndex = 0;

  function refreshOptions(refreshMarket = false) {
    const strategy = strategies.get(fields.structure.value);
    if (refreshMarket) {
      const market = fields.market.value;
      fields.market.replaceChildren(...strategySeries(strategy).map(({ id, name }) => new Option(name, id)));
      if (Array.from(fields.market.options).some(option => option.value === market)) fields.market.value = market;
    }
    const selected = fields.rank.value;
    const rolling = strategy.legs.some(leg => leg.delivery == null);
    const { calendar, sameMarket } = structureCalendar(strategy, fields.market.value);
    const front = genericFront(calendar, new Date());
    rollRule.textContent = !rolling ? 'This structure uses fixed deliveries.' : sameMarket
      ? 'G1 is the nearest unexpired quarterly contract. The chart rolls on the UTC date after the last trading day.'
      : 'Both markets use the same forward quarter. The chart rolls after the earlier last trading day.';
    const ranks = rolling ? [...new Set(strategyStarts(book, strategy, { cadence: 'quarterly', now: front }, fields.market.value)
      .map(start => 1 + (start - front) / 3).filter(rank => rank >= 1 && rank <= 60))].sort((a, b) => a - b) : [];
    const options = rolling ? (ranks.length ? ranks : [1]).map(rank => new Option(`G${rank} · ${monthLabel(front + (rank - 1) * 3)}`, rank))
      : [new Option('Fixed deliveries', 0)];
    fields.rank.replaceChildren(...options);
    if (options.some(option => option.value === selected)) fields.rank.value = selected;
    fields.rank.disabled = !rolling;
    formula.textContent = formulaFor(strategy);
  }

  async function load(event) {
    event?.preventDefault();
    request?.abort();
    const current = request = new AbortController();
    tools.hidden = true;
    latest.textContent = '—';
    closeDate.textContent = '';
    const { from, through, interval, market, structure, rank } = fields;
    if (!from.value || !through.value || from.value > through.value) {
      status.textContent = 'Choose a valid date range.';
      return;
    }
    const strategy = strategies.get(structure.value);
    const label = [strategy.name, market.value !== 'intermarket' && market.selectedOptions[0].text,
      Number(rank.value) ? `G${rank.value}` : 'Fixed deliveries'].filter(Boolean).join(' · ');
    title.textContent = label;
    status.textContent = 'Loading QuantHub structure candles…';
    const legs = strategy.legs.map(leg => [leg.market === 'same' ? market.value : leg.market, leg.family,
      leg.delivery ?? Number(leg.offset) * 3, leg.tenor, Number(leg.weight)]);
    const marketId = market.value;
    const isHourly = interval.value === '1h';
    const generic = rank.value;
    const query = new URLSearchParams({ from: from.value, through: through.value, interval: interval.value,
      generic, legs: JSON.stringify(legs) });
    const warnings = new Set();
    let bars = [], missing = 0, frame;
    const outright = legs.length === 1 && legs[0][1] === 'out' && legs[0][4] === 1;
    const unit = outright ? 'price' : 'bp';
    const scale = outright ? 100 : 1;
    const unitLabel = outright ? 'price points' : 'bp';
    const { calendar } = structureCalendar(strategy, marketId);
    liveSelection = { strategy, market: marketId, rank: Number(generic), calendar, unit, scale, unitLabel };
    const watchLabel = [strategy.name, marketId !== 'intermarket' && market.selectedOptions[0].text,
      Number(generic) ? `G${generic}` : formulaFor(strategy)].filter(Boolean).join(' · ');
    wishTarget = { label: watchLabel, unit, legs, rank: Number(generic), calendar: Number(generic) ? calendar : undefined };
    wishButton.textContent = 'Add to wishlist';
    updateCurrent();
    const displayDate = isHourly ? hourlyDate : axisDate;
    const zoomKey = query.toString();
    const levelKey = `intermarket-generic-price-levels-v1:${JSON.stringify([strategy.key, marketId, generic, legs])}`;
    let levels;
    try { levels = JSON.parse(localStorage.getItem(levelKey) ?? '[]'); } catch { levels = []; }
    levelBook = { levels: Array.isArray(levels) ? levels.filter(Number.isFinite) : [], key: levelKey, unit };
    priceForm.reset();
    priceForm.querySelector('[data-price-label]').textContent = `Price level (${outright ? 'price points' : 'bp'})`;
    showLevels();

    function render(loading) {
      if (current.signal.aborted) return;
      const gaps = missing && Number(generic) ? `${missing} roll windows without matched data` : '';
      const progress = loading ? 'Loading earlier roll windows…' : '';
      if (!bars.length) {
        status.textContent = [progress || 'No synchronized QuantHub trades for this date range.', gaps, ...warnings].filter(Boolean).join(' · ');
        return;
      }
      const starts = bars.map(([stamp]) => stamp);
      const deliveries = new Map(bars.map(bar => [bar[0], bar[6]]));
      tools.hidden = false;
      showChart(chart, {
        label, starts, unit, zoomKey, candleInterval: isHourly ? hour : day, sigmaBasis: 'candle closes',
        referenceAxis: true, reference: visibleReference(),
        priceTools: { levels: levelBook.levels, onMark: markPrice },
        xRange: starts[0] === starts.at(-1) ? undefined : [starts[0], starts.at(-1)],
        tickLabel: stamp => axisDate.format(stamp),
        describe: stamp => [displayDate.format(stamp), deliveries.get(stamp) == null ? '' : monthLabel(deliveries.get(stamp))].filter(Boolean).join(' · '),
        series: [{ id: marketId, label, points: bars.map(([, open, high, low, close]) =>
          ({ open: open / scale, high: high / scale, low: low / scale, value: close / scale })) }],
      });
      const last = bars.at(-1);
      latest.textContent = `${formatValue(last[4] / scale, unit)} ${unitLabel}`;
      closeDate.textContent = `${displayDate.format(last[0])} UTC`;
      status.textContent = [`${bars.length.toLocaleString()} candles · QuantHub hourly closes · UTC`, progress, gaps, ...warnings].filter(Boolean).join(' · ');
    }
    try {
      const response = await fetch(`/api/generic-structure-bars?${query}`, {
        signal: current.signal, headers: { Accept: 'application/x-ndjson' },
      });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'QuantHub history could not be loaded.');
      }
      for await (const chunk of historyChunks(response)) {
        if (current.signal.aborted) return;
        if (chunk.candles.length) bars = chunk.candles.concat(bars);
        else missing++;
        chunk.warnings.forEach(warning => warnings.add(warning));
        frame ??= requestAnimationFrame(() => { frame = undefined; render(true); });
      }
      cancelAnimationFrame(frame);
      render(false);
    } catch (error) {
      cancelAnimationFrame(frame);
      if (!current.signal.aborted) {
        warnings.add(error.message || 'QuantHub history could not be loaded.');
        render(false);
      }
    }
  }

  form.addEventListener('submit', load);
  form.addEventListener('change', event => {
    if (event.target === fields.structure || event.target === fields.market) refreshOptions(event.target === fields.structure);
  });
  form.querySelector('[data-all-history]').addEventListener('click', () => {
    fields.from.value = firstDay;
    form.requestSubmit();
  });
  refreshOptions(true);
  load();
  return { updateCurrent, dispose: () => request?.abort() };
}
