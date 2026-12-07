import { formatValue } from './chart.mjs';
import { monthLabel } from './curve-engine.mjs';

const storageKey = 'intermarket-wishlist-v1';
const stampLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' });
const unitLabel = unit => unit === 'price' ? 'price points' : 'bp';
const priceLabel = (value, unit) => Number.isFinite(value) ? `${formatValue(value, unit)} ${unitLabel(unit)}` : '—';

export function createWishlist(escape) {
  const notices = document.createElement('aside');
  notices.className = 'wishlist-messages';
  notices.setAttribute('aria-label', 'Wishlist messages');
  document.body.append(notices);
  let panel, entries = [], initialized = false, importing = true, pending;
  const rows = new Map();
  const knownHits = new Set();

  function load() {
    try {
      const items = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
      return Array.isArray(items) ? items : [];
    } catch { return []; }
  }

  function message(text) {
    const notice = document.createElement('div');
    notice.className = 'panel wishlist-message';
    notice.innerHTML = '<p role="status"></p><div class="control-group"><a class="button small" href="#wishlist">Open wishlist</a><button class="button small" type="button">Dismiss</button></div>';
    notice.querySelector('p').textContent = text;
    notice.querySelector('button').addEventListener('click', () => notice.remove());
    notices.prepend(notice);
    while (notices.children.length > 5) notices.lastElementChild.remove();
  }

  async function request(payload) {
    const response = await fetch('/api/wishlist', {
      signal: AbortSignal.timeout(5000),
      ...(payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
        : { cache: 'no-store' }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Wishlist unavailable.');
    return data;
  }

  async function sync(payload) {
    while (pending) await pending.catch(() => {});
    const work = (async () => {
      if (importing) {
        const saved = load();
        if (saved.length) {
          accept(await request({ action: 'import', items: saved }));
          try { localStorage.removeItem(storageKey); } catch { /* Imported entries are already saved. */ }
        }
        importing = false;
      }
      const data = await request(payload);
      accept(data);
      return data;
    })();
    pending = work;
    try { return await work; }
    finally { if (pending === work) pending = undefined; }
  }

  async function add({ label, unit, legs, rank = 0, calendar }) {
    if (!legs?.length) return false;
    try {
      const data = await sync({ action: 'add', item: { label, unit, legs, rank, calendar } });
      message(data.duplicate ? `${label} is already on your wishlist.` : `Added ${label}. Set its target price in the wishlist.`);
      return true;
    } catch (error) {
      message(error.message);
      return false;
    }
  }

  function render() {
    rows.clear();
    if (!panel?.isConnected) return;
    panel.innerHTML = entries.length ? `<div class="table-scroll"><table aria-label="Wishlist">
      <thead><tr><th scope="col">Structure</th><th scope="col">Live VWAP</th><th scope="col">Target &amp; trigger</th><th scope="col">Alert status</th><th scope="col">Actions</th></tr></thead>
      <tbody>${entries.map((item, index) => `<tr data-wish-index="${index}">
        <th scope="row">${escape(item.label)}<small data-wish-delivery></small></th>
        <td><strong data-wish-price>—</strong></td>
        <td><form class="control-group">
          <input name="target" type="number" step="any" required value="${escape(item.target ?? '')}" placeholder="${unitLabel(item.unit)}" aria-label="Target price for ${escape(item.label)}">
          <select name="mode" aria-label="Trigger for ${escape(item.label)}">${[['auto', 'On touch'], ['above', 'At or above'], ['below', 'At or below']].map(([value, label]) =>
            `<option value="${value}"${value === item.mode ? ' selected' : ''}>${label}</option>`).join('')}</select>
          <button class="button small" type="submit">Set alert</button>
        </form></td>
        <td data-wish-status></td>
        <td><button class="button small" type="button" aria-label="Remove ${escape(item.label)}">Remove</button></td>
      </tr>`).join('')}</tbody></table></div>` : '<p class="empty">Add a structure from its chart, then set a target here.</p>';
    for (const row of panel.querySelectorAll('[data-wish-index]')) {
      const item = entries[Number(row.dataset.wishIndex)];
      rows.set(item.key, ['delivery', 'price', 'status'].map(field => row.querySelector(`[data-wish-${field}]`)));
      row.querySelector('form').addEventListener('submit', async event => {
        event.preventDefault();
        const { target, mode } = event.currentTarget.elements;
        if (!Number.isFinite(target.valueAsNumber)) return;
        try { await sync({ action: 'arm', key: item.key, target: target.valueAsNumber, mode: mode.value }); }
        catch (error) { message(error.message); }
      });
      row.querySelector('td:last-child button').addEventListener('click', async () => {
        try { await sync({ action: 'remove', key: item.key }); }
        catch (error) { message(error.message); }
      });
    }
  }

  function accept({ items }) {
    const config = list => JSON.stringify(list.map(({ key, target, mode }) => [key, target, mode]));
    const changed = config(entries) !== config(items);
    entries = items;
    if (changed || !initialized) render();
    paintRows();
    for (const item of entries) {
      if (!item.hit) continue;
      const key = `${item.key}/${item.hit.at}`;
      if (initialized && !knownHits.has(key) && item.hit.desktop !== 'previous') {
        message(`Wishlist alert · ${item.label} reached ${priceLabel(item.hit.value, item.unit)} (target ${priceLabel(item.target, item.unit)}).`);
      }
      knownHits.add(key);
    }
    initialized = true;
  }

  function paintRows() {
    for (const item of entries) {
      const row = rows.get(item.key);
      if (!panel?.isConnected || !row) continue;
      const [deliveryCell, priceCell, statusCell] = row;
      const { anchor, value } = item.quote ?? {};
      const info = !item.rank ? 'Fixed delivery' : Number.isInteger(anchor) ? `Current delivery ${monthLabel(anchor)}` : '';
      const price = priceLabel(value, item.unit);
      const desktopState = { pending: 'Desktop notification pending', sent: 'Desktop notification sent', failed: 'Desktop notification unavailable' };
      const status = item.hit ? [`Triggered at ${priceLabel(item.hit.value, item.unit)} · ${stampLabel.format(item.hit.at)} London`,
        desktopState[item.hit.desktop]].filter(Boolean).join(' · ')
        : !Number.isFinite(item.target) ? 'Set a target price'
        : !Number.isFinite(value) || !item.direction ? 'Waiting for live quote'
        : `Armed · ${item.direction === 'above' ? 'at or above' : 'at or below'} ${priceLabel(item.target, item.unit)}`;
      if (deliveryCell.textContent !== info) deliveryCell.textContent = info;
      if (priceCell.textContent !== price) priceCell.textContent = price;
      if (statusCell.textContent !== status) statusCell.textContent = status;
      statusCell.toggleAttribute('data-triggered', Boolean(item.hit));
    }
  }

  function update() {
    if (!pending) sync().catch(() => {});
  }
  window.addEventListener('hashchange', () => {
    if (location.hash === '#wishlist') notices.replaceChildren();
  });
  return { add, update, mount(container) { panel = container; render(); paintRows(); update(); } };
}
