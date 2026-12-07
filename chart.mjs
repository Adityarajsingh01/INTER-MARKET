import { closeMoments, minimumPercentileDays, monthLabel } from './curve-engine.mjs';

const charts = new WeakMap();
export const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function canvasContext(canvas) {
  const { width, height } = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  if (width < 1 || height < 1) return null;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const context = canvas.getContext('2d');
  context.scale(dpr, dpr);
  return { context, width, height };
}

function rounded(value, precision) {
  return Math.abs(value) < 0.5 * 10 ** -precision ? 0 : value;
}

const wholeNumber = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 });

export function formatValue(value, unit, plus = false) {
  if (!Number.isFinite(value)) return '—';
  if (unit === '%') return `${rounded(value, 1).toFixed(1)}%`;
  if (unit === 'contracts') return `${plus && value > 0 ? '+' : ''}${wholeNumber.format(value)}`;
  const precision = unit === 'bp' ? 2 : 4;
  const number = rounded(value, precision);
  return `${plus && number > 0 ? '+' : ''}${number.toFixed(precision)}`;
}

export function sigmaMoments(values, minimum = minimumPercentileDays) {
  const stats = closeMoments(values.filter(Number.isFinite).map(value => [0, value]));
  return stats.count >= minimum && stats.standardDeviation > 1e-8 ? stats : null;
}

const candleStats = new WeakMap();
export function candleSigma(bars) {
  if (!candleStats.has(bars)) candleStats.set(bars, sigmaMoments(bars.map(bar => bar[4])));
  return candleStats.get(bars);
}

export function sigmaLabel(price, stats) {
  return stats && Number.isFinite(price) ? `${formatValue((price - stats.mean) / stats.standardDeviation, 'bp', true)}σ` : '';
}

export function sigmaBounds(low, high, stats) {
  return stats ? [
    Math.min(low, stats.mean - 2.1 * stats.standardDeviation),
    Math.max(high, stats.mean + 2.1 * stats.standardDeviation),
  ] : [low, high];
}

export function mountSigmaToggle(container, redraw, preference = { enabled: true }) {
  const controls = document.createElement('div');
  controls.className = 'chart-sigma-controls';
  controls.innerHTML = '<select hidden aria-label="Sigma series"></select><output></output><button class="button small" type="button" aria-pressed="true">σ Bands</button>';
  container.append(controls);
  const button = controls.querySelector('button'), select = controls.querySelector('select'), output = controls.querySelector('output');
  const control = {
    get enabled() { return preference.enabled; },
    select,
    update(stats, price, basis) {
      const label = sigmaLabel(price, stats);
      button.setAttribute('aria-pressed', String(control.enabled));
      const text = !control.enabled ? '' : stats ? label || 'σ bands' : 'σ unavailable';
      if (output.textContent !== text) output.textContent = text;
      const description = stats ? `Sample σ from ${stats.count} ${basis}` : `Insufficient variation or observations in ${basis}`;
      output.title = description;
      button.title = description;
    },
  };
  button.addEventListener('click', () => {
    preference.enabled = !preference.enabled;
    redraw();
  });
  return control;
}

export function drawSigma(ctx, palette, { left, right, top, bottom, y }, stats, unit) {
  if (!stats) return;
  const { mean, standardDeviation: sd } = stats;
  const color = palette.getPropertyValue('--plot-sigma').trim();
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, right - left, bottom - top);
  ctx.clip();
  ctx.fillStyle = color;
  for (const width of [2, 1]) {
    ctx.globalAlpha = width === 2 ? .07 : .12;
    ctx.fillRect(left, y(mean + width * sd), right - left, y(mean - width * sd) - y(mean + width * sd));
  }
  ctx.globalAlpha = 1;
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.textAlign = 'left';
  ctx.font = '11px "Segoe UI", sans-serif';
  ctx.lineWidth = 1;
  const labels = Math.abs(y(mean + sd) - y(mean)) >= 15;
  for (const step of [-2, -1, 0, 1, 2]) {
    const price = mean + step * sd, pos = y(price);
    if (pos < top || pos > bottom) continue;
    ctx.setLineDash(step === 0 ? [] : Math.abs(step) === 1 ? [6, 4] : [2, 4]);
    ctx.beginPath();
    ctx.moveTo(left, pos);
    ctx.lineTo(right, pos);
    ctx.stroke();
    if (labels || step === 0) {
      const title = step === 0 ? 'Mean' : `${step > 0 ? '+' : '−'}${Math.abs(step)}σ`;
      ctx.fillText(`${title} · ${formatValue(price, unit)}`, left + 5, clamp(pos - 4, top + 11, bottom - 3));
    }
  }
  ctx.restore();
}

function quantile(sorted, percentile) {
  const index = (sorted.length - 1) * percentile;
  const floor = Math.floor(index);
  return sorted[floor] + (sorted[Math.ceil(index)] - sorted[floor]) * (index - floor);
}

export function tickStep(span) {
  const required = span / 6;
  const order = 10 ** Math.floor(Math.log10(required));
  return [1, 2, 2.5, 5, 10].find(mult => mult * order >= required) * order;
}

function bounds(values, unit, focused = false) {
  const minimumSpan = unit === 'bp' ? .02 : .0004;
  let fitted = values;
  if (focused && values.length >= 8) {
    const sorted = [...values].sort((a, b) => a - b);
    const q1 = quantile(sorted, .25), q3 = quantile(sorted, .75);
    const fence = Math.max((q3 - q1) * 4, minimumSpan * 8);
    fitted = sorted.filter(value => value >= q1 - fence && value <= q3 + fence);
  }
  const minimum = Math.min(...fitted), maximum = Math.max(...fitted);
  const span = maximum - minimum;
  const pad = Math.max(span * .07, (minimumSpan - span) / 2);
  const low = minimum > 0 ? Math.max(minimum - pad, minimum * .5) : minimum - pad;
  const high = maximum < 0 ? Math.min(maximum + pad, maximum * .5) : maximum + pad;
  return { low, high, clipped: values.filter(value => value < low || value > high).length };
}

function zoomAxis(domain, base, anchor, factor, minimumSpan) {
  const baseSpan = base[1] - base[0];
  if (!baseSpan) return base;
  const span = clamp((domain[1] - domain[0]) * factor, Math.min(baseSpan, minimumSpan), baseSpan);
  const low = clamp(domain[0] + anchor * (domain[1] - domain[0] - span), base[0], base[1] - span);
  return [low, low + span];
}

function zoomChart(canvas, xAnchor, yAnchor, factor) {
  const model = charts.get(canvas);
  const { base, viewport } = model;
  const minSpan = model.candleInterval ? model.candleInterval * 5 : 1;
  const x = zoomAxis(viewport.x, base.x, xAnchor, factor, Math.min(minSpan, (base.x[1] - base.x[0]) / 2));
  const y = zoomAxis(viewport.y, base.y, yAnchor, factor, (base.y[1] - base.y[0]) / 200);
  const atBase = [x, y].every(([low, high], index) => {
    const [baseLow, baseHigh] = index === 0 ? base.x : base.y;
    return Math.abs(low - baseLow) < 1e-9 && Math.abs(high - baseHigh) < 1e-9;
  });
  model.zoom = atBase ? null : { x, y };
  model.hover = model.cursorY = null;
  draw(canvas);
}

function resetZoom(canvas) {
  const model = charts.get(canvas);
  if (!model.zoom) return;
  model.zoom = null;
  model.hover = null;
  model.cursorY = null;
  draw(canvas);
}

export function adjustChartView(container, action) {
  const canvas = container.querySelector('canvas');
  if (!charts.get(canvas)?.plot) return;
  if (action === 'reset') resetZoom(canvas);
  else zoomChart(canvas, .5, .5, action === 'in' ? .65 : 1.55);
}

export function updateChartReference(container, reference) {
  const canvas = container.querySelector('canvas');
  const model = charts.get(canvas);
  if (!model || (model.reference?.value === reference?.value && model.reference?.label === reference?.label)) return;
  model.reference = reference;
  draw(canvas);
}

function panChart(canvas, domain, horizontal, vertical = 0) {
  const model = charts.get(canvas);
  if (!model.zoom) return;
  function shift(axis, fraction) {
    const [low, high] = domain[axis];
    const span = high - low;
    const [first, last] = model.base[axis];
    const start = clamp(low + fraction * span, first, Math.max(first, last - span));
    return [start, start + span];
  }
  model.zoom = { x: shift('x', horizontal), y: shift('y', vertical) };
  model.hover = model.cursorY = null;
  draw(canvas);
}

function installPriceTools(canvas, container) {
  container.insertAdjacentHTML('beforeend', '<div class="price-cursor-mark chart-price-mark" hidden><button type="button" aria-label="Mark cursor price">+</button><span></span></div>');
  const marker = container.querySelector('.chart-price-mark');
  let drag;
  marker.querySelector('button').addEventListener('click', () => {
    const model = charts.get(canvas);
    if (!marker.hidden) model.priceTools.onMark(model.cursorPrice);
  });
  marker.addEventListener('pointerleave', event => {
    if (event.relatedTarget === canvas) return;
    const model = charts.get(canvas);
    model.hover = model.cursorY = null;
    draw(canvas);
  });
  canvas.addEventListener('pointerdown', event => {
    const model = charts.get(canvas);
    const plot = model.plot;
    if (!model.zoom || event.button !== 0 || !plot || event.offsetX < plot.left || event.offsetX > plot.right
        || event.offsetY < plot.top || event.offsetY > plot.bottom) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, domain: model.viewport };
    canvas.setPointerCapture(event.pointerId);
    canvas.classList.add('is-panning');
  });
  canvas.addEventListener('pointermove', event => {
    const model = charts.get(canvas);
    if (drag?.id === event.pointerId && model.plot) {
      const { left, right, top, bottom } = model.plot;
      panChart(canvas, drag.domain, (drag.x - event.clientX) / (right - left), (event.clientY - drag.y) / (bottom - top));
      return;
    }
    const plot = model.plot;
    model.cursorY = plot && event.offsetX >= plot.left && event.offsetX <= plot.right &&
      event.offsetY >= plot.top && event.offsetY <= plot.bottom ? event.offsetY : null;
    model.hover = model.cursorY == null ? null : model.nearest?.(event.offsetX);
    draw(canvas);
  });
  canvas.addEventListener('lostpointercapture', () => {
    drag = undefined;
    canvas.classList.remove('is-panning');
  });
  canvas.addEventListener('keydown', event => {
    const model = charts.get(canvas);
    if (event.key === 'Enter' && !marker.hidden) {
      event.preventDefault();
      model.priceTools.onMark(model.cursorPrice);
    } else if (model.zoom && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.preventDefault();
      panChart(canvas, model.viewport, event.key === 'ArrowLeft' ? -.25 : .25);
    }
  });
  return marker;
}

function draw(canvas) {
  const model = charts.get(canvas);
  const area = canvasContext(canvas);
  if (!model || !area) return;
  const { context: ctx, width, height } = area;
  const { starts, series, unit, hover, tooltip, describe, xRange, tickLabel = monthLabel, reference, secondary } = model;
  const palette = getComputedStyle(canvas);
  const axisColor = palette.getPropertyValue('--muted').trim();
  const gridColor = palette.getPropertyValue('--plot-grid').trim();
  const originColor = palette.getPropertyValue('--plot-origin').trim();
  const selected = model.sigma.select.value === '' ? 0 : Number(model.sigma.select.value);
  const moments = model.moments[selected];
  const mark = reference?.value ?? series[selected]?.points.findLast(point => Number.isFinite(point?.value))?.value;
  model.sigma.update(moments, mark, model.sigmaBasis ?? 'plotted observations');
  const bands = model.sigma.enabled ? moments : null;
  tooltip.hidden = true;
  if (model.priceMarker) model.priceMarker.hidden = true;
  if (model.referenceTag) model.referenceTag.hidden = true;
  model.nearest = null;
  model.clipped = 0;
  model.plot = null;
  ctx.font = '12px "Segoe UI", sans-serif';
  const prices = series.flatMap(line => line.points.flatMap(point => model.candleInterval
    ? [point?.low, point?.high] : [point?.value])).filter(Number.isFinite);
  const secondaryPrices = secondary?.points.map(point => point?.value).filter(Number.isFinite) ?? [];
  const hasPrimary = prices.length > 0;
  const hasSecondary = secondaryPrices.length > 0;
  if (!hasPrimary && !hasSecondary) {
    ctx.fillStyle = axisColor;
    ctx.textAlign = 'center';
    ctx.fillText(model.empty, width / 2, height / 2, Math.max(80, width - 30));
    return;
  }
  if (reference) prices.push(reference.value);
  for (const price of model.priceTools?.levels ?? []) prices.push(price);

  const fitted = bounds(hasPrimary ? prices : secondaryPrices, unit, hasPrimary && model.focused);
  const yRange = model.yRange ?? sigmaBounds(fitted.low, fitted.high, bands);
  const base = { x: xRange ?? [starts[0], starts.at(-1)], y: yRange };
  const viewport = model.zoom ?? base;
  const [first, last] = viewport.x, [low, high] = viewport.y;
  const left = unit === 'contracts' ? 78 : width < 430 ? 53 : 66;
  const right = width - (hasSecondary || model.referenceTag ? 66 : 22), top = 27, bottom = height - 39;
  if (right <= left || bottom <= top) return;
  Object.assign(model, { base, viewport, clipped: fitted.clipped, plot: { left, right, top, bottom } });
  canvas.dataset.zoomed = String(Boolean(model.zoom));
  const step = tickStep(high - low);
  const digits = Math.max(0, Math.min(6, Math.ceil(-Math.log10(step)) + Number(step / 10 ** Math.floor(Math.log10(step)) === 2.5)));
  const x = key => last === first ? (left + right) / 2 : left + (key - first) / (last - first) * (right - left);
  const y = value => bottom - (value - low) / (high - low) * (bottom - top);
  const visible = starts.flatMap((start, index) => start >= first && start <= last ? [index] : []);
  let secondaryY;
  if (hasSecondary) {
    const values = visible.map(index => secondary.points[index]?.value).filter(Number.isFinite);
    const fit = bounds(values.length ? values : secondaryPrices, secondary.unit ?? unit);
    secondaryY = value => bottom - (value - fit.low) / (fit.high - fit.low) * (bottom - top);
    const tickSize = tickStep(fit.high - fit.low);
    const color = palette.getPropertyValue(`--plot-${secondary.id}`).trim() || secondary.color;
    ctx.fillStyle = ctx.strokeStyle = color;
    ctx.textAlign = 'left';
    ctx.fillText(secondary.axisTitle, right + 6, top + 8);
    ctx.beginPath(); ctx.moveTo(right, top); ctx.lineTo(right, bottom); ctx.stroke();
    for (let tick = Math.ceil(fit.low / tickSize); tick <= Math.floor(fit.high / tickSize); tick++) {
      const value = tick * tickSize, at = secondaryY(value);
      if (at < top + 22) continue;
      ctx.beginPath(); ctx.moveTo(right, at); ctx.lineTo(right + 4, at); ctx.stroke();
      ctx.fillText(formatValue(value, secondary.unit ?? unit), right + 7, at + 4);
    }
  }
  if (hasPrimary) {
    drawSigma(ctx, palette, { left, right, top, bottom, y }, bands, unit);
    ctx.fillStyle = axisColor;
    ctx.textAlign = 'left';
    ctx.fillText(model.axisTitle ?? (unit === 'bp' ? 'Basis points' : 'Price'), 9, 15);

    const firstTick = Math.ceil(low / step - 1e-9);
    const lastTick = Math.floor(high / step + 1e-9);
    for (let i = firstTick; i <= lastTick; i++) {
      const tick = step * i;
      const graphY = y(tick);
      ctx.strokeStyle = Math.abs(tick) < step / 100 ? originColor : gridColor;
      ctx.beginPath();
      ctx.moveTo(left, graphY);
      ctx.lineTo(right, graphY);
      ctx.stroke();
      ctx.fillStyle = axisColor;
      ctx.textAlign = 'right';
      ctx.fillText(unit === 'contracts' ? wholeNumber.format(tick) : rounded(tick, digits).toFixed(digits), left - 8, graphY + 4);
    }
  }
  const labelCapacity = Math.max(2, Math.floor((right - left) / 80));
  const labels = xRange
    ? Array.from({ length: labelCapacity }, (_, i) =>
      Math.ceil(first) + Math.round(i * (Math.floor(last) - Math.ceil(first)) / (labelCapacity - 1)))
      .filter((start, i, dates) => i === 0 || start !== dates[i - 1])
    : visible.map(index => starts[index]);
  const labelStep = Math.max(1, Math.ceil(labels.length / labelCapacity));
  let lastLabelX = -Infinity;
  labels.forEach((start, index) => {
    const pos = x(start);
    const isLast = index === labels.length - 1;
    if (!isLast && index % labelStep !== 0) return;
    if (!isLast && index > 0 && x(labels.at(-1)) - pos < 47) return;
    if (pos - lastLabelX < 43 && !isLast) return;
    lastLabelX = pos;
    ctx.fillStyle = axisColor;
    ctx.textAlign = 'center';
    ctx.fillText(tickLabel(start), pos, bottom + 21);
  });

  ctx.save();
  ctx.beginPath();
  ctx.rect(left - 3, top - 3, right - left + 6, bottom - top + 6);
  ctx.clip();
  const lines = hasSecondary ? [...series, secondary] : series;
  for (const line of lines) {
    const isSecondary = line === secondary;
    if (!isSecondary && model.candleInterval) {
      const slot = x(first + model.candleInterval) - x(first);
      const body = clamp(slot * .7, 1, 13);
      for (const index of visible) {
        const bar = line.points[index];
        if (!bar || !Number.isFinite(bar.value)) continue;
        const px = x(starts[index]), opening = y(bar.open), closing = y(bar.value);
        const color = palette.getPropertyValue(bar.value >= bar.open ? '--positive' : '--negative').trim();
        ctx.strokeStyle = ctx.fillStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px, y(bar.high));
        ctx.lineTo(px, y(bar.low));
        ctx.stroke();
        ctx.fillRect(px - body / 2, Math.min(opening, closing), body, Math.max(1, Math.abs(opening - closing)));
      }
      continue;
    }
    const toY = isSecondary ? secondaryY : y;
    const color = palette.getPropertyValue(`--plot-${line.id}`).trim()
      || (line.id === 'intermarket' ? palette.getPropertyValue('--plot-SR3').trim() : line.color);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash(line.dashed ? [5, 4] : []);
    ctx.beginPath();
    let joined = false;
    starts.forEach((start, index) => {
      const value = line.points[index]?.value;
      if (!Number.isFinite(value) || (!isSecondary && model.focused && (value < fitted.low || value > fitted.high))) {
        if (!model.connectGaps) joined = false;
        return;
      }
      const px = x(start), py = toY(value);
      if (joined) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
      joined = true;
    });
    ctx.stroke();
    ctx.setLineDash([]);
    visible.forEach(index => {
      const start = starts[index];
      const value = line.points[index]?.value;
      if (!Number.isFinite(value)) return;
      ctx.beginPath();
      if (!isSecondary && !model.zoom && (value < low || value > high)) {
        const direction = value > high ? 1 : -1;
        const edge = value > high ? top : bottom;
        const px = x(start);
        ctx.moveTo(px, edge);
        ctx.lineTo(px + 4, edge + direction * 7);
        ctx.lineTo(px - 4, edge + direction * 7);
        ctx.closePath();
      } else if (isSecondary || value >= low && value <= high) {
        ctx.arc(x(start), toY(value), starts.length > 25 ? 2 : 2.75, 0, 2 * Math.PI);
      }
      ctx.fill();
    });
  }
  if (reference && reference.value >= low && reference.value <= high) {
    const levelY = y(reference.value);
    ctx.strokeStyle = palette.getPropertyValue('--plot-reference').trim();
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(left, levelY);
    ctx.lineTo(right, levelY);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  for (const price of model.priceTools?.levels ?? []) {
    if (price < low || price > high) continue;
    const at = y(price);
    ctx.strokeStyle = ctx.fillStyle = palette.getPropertyValue('--blue').trim();
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(left, at);
    ctx.lineTo(right, at);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.textAlign = 'right';
    ctx.fillText(formatValue(price, unit), right - 5, clamp(at - 4, top + 11, bottom - 4));
  }
  ctx.restore();
  if (model.referenceTag && reference && reference.value >= low && reference.value <= high) {
    const at = y(reference.value);
    const tag = model.referenceTag;
    ctx.strokeStyle = palette.getPropertyValue('--plot-reference').trim();
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(right, at);
    ctx.lineTo(right + 5, at);
    ctx.stroke();
    tag.style.left = `${right + 5}px`;
    tag.style.top = `${at}px`;
    tag.textContent = formatValue(reference.value, unit);
    tag.title = reference.label;
    tag.hidden = false;
  }

  model.nearest = pointer => {
    if (!visible.length || pointer < left - 15 || pointer > right + 15) return null;
    return visible.reduce((best, index) =>
      Math.abs(x(starts[index]) - pointer) < Math.abs(x(starts[best]) - pointer) ? index : best);
  };
  const pinned = visible.find(index => starts[index] === model.selectedStart);
  if (pinned != null) {
    ctx.strokeStyle = palette.getPropertyValue('--plot-reference').trim();
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x(starts[pinned]), top);
    ctx.lineTo(x(starts[pinned]), bottom);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (model.priceMarker && model.cursorY != null && model.cursorY >= top && model.cursorY <= bottom) {
    const at = model.cursorY;
    model.cursorPrice = high - (at - top) / (bottom - top) * (high - low);
    ctx.strokeStyle = palette.getPropertyValue('--plot-crosshair').trim();
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(left, at);
    ctx.lineTo(right, at);
    ctx.stroke();
    ctx.setLineDash([]);
    model.priceMarker.style.top = `${at}px`;
    model.priceMarker.querySelector('span').textContent = formatValue(model.cursorPrice, unit);
    model.priceMarker.hidden = false;
  }
  if (!visible.includes(hover)) return;
  const hoverX = x(starts[hover]);
  ctx.strokeStyle = palette.getPropertyValue('--plot-crosshair').trim();
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(hoverX, top);
  ctx.lineTo(hoverX, bottom);
  ctx.stroke();

  const heading = document.createElement('strong');
  heading.textContent = describe(starts[hover]);
  const levels = model.candleInterval ? series.flatMap(line => {
    const bar = line.points[hover];
    return bar ? [
      { label: 'Open', value: bar.open }, { label: 'High', value: bar.high },
      { label: 'Low', value: bar.low }, { label: 'Close', value: bar.value },
    ] : [];
  }) : series.map((line, index) => ({ label: line.label, value: line.points[hover]?.value, moments: model.moments[index] }));
  if (hasSecondary) levels.push({ label: secondary.label, value: secondary.points[hover]?.value, unit: secondary.unit });
  if (reference) levels.push({ ...reference, moments });
  const details = levels.map(level => {
    const row = document.createElement('div');
    const title = document.createElement('span'), price = document.createElement('span');
    title.textContent = level.label;
    const sigma = model.sigma.enabled ? sigmaLabel(level.value, level.moments) : '';
    price.textContent = `${formatValue(level.value, level.unit ?? unit)}${sigma ? ` · ${sigma}` : ''}`;
    row.append(title, price);
    return row;
  });
  tooltip.replaceChildren(heading, ...details);
  tooltip.hidden = false;
  const tipWidth = tooltip.offsetWidth;
  tooltip.style.left = `${Math.max(0, Math.min(hoverX + 12, width - tipWidth - 6))}px`;
  tooltip.style.top = '30px';
}

export function showChart(container, data) {
  let canvas = container.querySelector('canvas');
  if (!canvas) {
    container.innerHTML = '<canvas data-curve role="img" tabindex="0" aria-description="Scroll or press plus or minus to zoom. Double-click or press zero to reset."></canvas><div class="chart-tip" hidden></div>';
    canvas = container.querySelector('canvas');
    canvas.addEventListener('pointermove', event => {
      const model = charts.get(canvas);
      if (model.priceTools) return;
      const index = model.nearest?.(event.offsetX) ?? null;
      if (index !== model.hover) {
        model.hover = index;
        draw(canvas);
      }
    });
    canvas.addEventListener('pointerleave', event => {
      const model = charts.get(canvas);
      if (model.priceMarker?.contains(event.relatedTarget)) return;
      model.hover = model.cursorY = null;
      draw(canvas);
    });
    canvas.addEventListener('click', event => {
      const model = charts.get(canvas);
      if (!model.onSelectStart || !model.plot || event.offsetY < model.plot.top || event.offsetY > model.plot.bottom) return;
      const index = model.nearest?.(event.offsetX);
      if (index != null) model.onSelectStart(model.starts[index]);
    });
    canvas.addEventListener('wheel', event => {
      const model = charts.get(canvas);
      if (!model.plot || !event.deltaY || (event.deltaY > 0 && !model.zoom)) return;
      const { left, right, top, bottom } = model.plot;
      const x = (event.offsetX - left) / (right - left);
      const y = (bottom - event.offsetY) / (bottom - top);
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      event.preventDefault();
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 160 : 1);
      zoomChart(canvas, x, y, Math.exp(clamp(pixels * .0025, -.7, .7)));
    }, { passive: false });
    canvas.addEventListener('dblclick', () => resetZoom(canvas));
    canvas.addEventListener('keydown', event => {
      if (!charts.get(canvas).plot || !['+', '=', '-', '0'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === '0') resetZoom(canvas);
      else zoomChart(canvas, .5, .5, event.key === '-' ? 1.28 : .78);
    });
  }
  const previous = charts.get(canvas);
  let referenceTag = previous?.referenceTag;
  if (data.referenceAxis && !referenceTag) {
    referenceTag = document.createElement('span');
    referenceTag.className = 'chart-reference-tag';
    referenceTag.hidden = true;
    container.append(referenceTag);
  }
  const priceMarker = data.priceTools ? previous?.priceMarker ?? installPriceTools(canvas, container) : undefined;
  if (priceMarker) canvas.setAttribute('aria-description', 'Scroll to zoom. Drag or use the arrow keys to pan after zooming. Hover to inspect prices or press Enter to mark the cursor price. Press zero to reset.');
  const view = JSON.stringify([data.label, data.focused, data.unit, data.candleInterval, data.series.map(line => line.label), data.zoomKey ?? data.starts]);
  const keepView = previous?.view === view;
  const sigma = previous?.sigma ?? mountSigmaToggle(container, () => {
    const current = charts.get(canvas);
    current.zoom = null;
    draw(canvas);
  }, data.sigmaPreference);
  const seriesKey = JSON.stringify(data.series.map(line => line.label));
  if (previous?.seriesKey !== seriesKey) {
    const label = sigma.select.selectedOptions[0]?.textContent;
    sigma.select.replaceChildren(...data.series.map((line, index) => new Option(line.label, index)));
    const index = data.series.findIndex(line => line.label === label);
    sigma.select.value = String(Math.max(0, index));
  }
  sigma.select.hidden = data.series.length < 2;
  if (!previous) sigma.select.addEventListener('change', () => {
    charts.get(canvas).zoom = null;
    draw(canvas);
  });
  const model = {
    ...data, view, hover: keepView ? previous.hover : null, zoom: keepView ? previous.zoom : null,
    priceMarker, referenceTag, cursorY: keepView ? previous.cursorY : null,
    tooltip: container.querySelector('.chart-tip'),
    sigma, seriesKey,
    moments: data.series.map(line => sigmaMoments(line.points.map(point => point?.value), data.sigmaBasis ? minimumPercentileDays : 2)),
  };
  charts.set(canvas, model);
  draw(canvas);
  canvas.setAttribute('aria-label', [data.label, data.secondary ? `${data.secondary.label} on the right axis` : '',
    model.clipped ? `${model.clipped} points outside the visible scale` : ''].filter(Boolean).join(', '));
  return model.clipped ?? 0;
}

export function sparkline(canvas, values, market) {
  const area = canvasContext(canvas);
  const prices = values.filter(Number.isFinite);
  if (!area || prices.length < 2) return;
  const { context: ctx, width, height } = area;
  const { low, high } = bounds(prices, 'price');
  let previous = false;
  ctx.strokeStyle = getComputedStyle(canvas).getPropertyValue(`--plot-${market.id}`).trim() || market.color;
  ctx.lineWidth = 1.7;
  ctx.beginPath();
  values.forEach((price, index) => {
    if (!Number.isFinite(price)) {
      previous = false;
      return;
    }
    const x = 3 + index * (width - 6) / (values.length - 1);
    const y = height - 5 - (price - low) / (high - low) * (height - 10);
    if (previous) ctx.lineTo(x, y);
    else ctx.moveTo(x, y);
    previous = true;
  });
  ctx.stroke();
}

export function redrawCharts(root = document) {
  root.querySelectorAll('canvas[data-curve]').forEach(draw);
}

window.addEventListener('resize', () => redrawCharts());
