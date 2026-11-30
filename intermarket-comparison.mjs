import { historicalCloseReader, liveBoardReader, londonDay, markets, monthLabel, readStrategy, strategySeries, strategyStarts } from './curve-engine.mjs';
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
