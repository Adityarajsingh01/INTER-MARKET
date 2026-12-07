import { showChart } from './chart.mjs';

const dayMs = 86_400_000;
const compactDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const fullDate = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
const compareMarketNames = { SR3: "SOFR", SO3: "SONIA", I: "Euribor", ER3: "€STR" };
const signedPercent = new Intl.NumberFormat("en-GB", { style: "percent", minimumFractionDigits: 2,
  maximumFractionDigits: 2, signDisplay: "exceptZero" });

export function mountOpenInterest(main) {
  const controller = new AbortController();
  const root = document.createElement("section");
  root.className = "open-interest";
  root.innerHTML = '<p class="empty" role="status">Loading Open Interest…</p>';
  main.replaceChildren(root);
  main.scrollTop = 0;
  fetch("/open-interest.html", { signal: controller.signal }).then(async response => {
    if (!response.ok) throw new Error("Open Interest could not be loaded.");
    const html = await response.text();
    if (controller.signal.aborted) return;
    root.innerHTML = html;
    mountScreen(root, controller.signal);
  }).catch(error => {
    if (!controller.signal.aborted) root.textContent = error.message;
  });
  return { dispose() { controller.abort(); } };
}

function mountScreen(root, signal) {
  const find = id => root.querySelector("#" + id);
  const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const fmtPx = x => x == null ? "—" : String(+x.toFixed(5));
  const ymAdd = (y, m, k) => { const t = y * 12 + (m - 1) + k; return [Math.floor(t / 12), (t % 12) + 1]; };
  const yy2 = y => String(y % 100).padStart(2, "0");
  const lab = (y, m) => `${MONTHS[m - 1]}${yy2(y)}`;
  const esc = x => String(x).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const QL = { 3: "M", 6: "J", 9: "S", 12: "D" };
  const ML = "FGHJKMNQUVXZ";
  const letter = m => QL[m] || ML[m - 1];
  const ymsAt = (y, m, offs) => offs.map(o => ymAdd(y, m, o));
  const STRUCT = {
    sp3:  { offs: [0, 3], w: [1, -1], floor: 1,
            name: (y, m) => ymsAt(y, m, [0, 3]).map(([, mm]) => letter(mm)).join("") },
    sp6:  { offs: [0, 6], w: [1, -1], floor: 2,
            name: (y, m) => ymsAt(y, m, [0, 6]).map(([, mm]) => letter(mm)).join("") },
    fly3: { offs: [0, 3, 6], w: [1, -2, 1], floor: 1,
            name: (y, m) => ymsAt(y, m, [0, 3, 6]).map(([, mm]) => letter(mm)).join("") },
    fly6: { offs: [0, 6, 12], w: [1, -2, 1], floor: 1,
            name: (y, m) => ymsAt(y, m, [0, 6, 12]).map(([, mm]) => letter(mm)).join("") },
    fly12: { offs: [0, 12, 24], w: [1, -2, 1], floor: 2,
            name: (y, m) => ymsAt(y, m, [0, 12, 24]).map(([, mm]) => letter(mm)).join("") },
    // 6MF − 2×3MF with the same front leg: (Q0 − 2Q6 + Q12) − 2(Q0 − 2Q3 + Q6) = −Q0 + 4Q3 − 4Q6 + Q12
    cust: { offs: [0, 3, 6, 12], w: [-1, 4, -4, 1], floor: 0.5,
            name: (y, m) => { const L = ymsAt(y, m, [0, 3, 6, 12]).map(([, mm]) => letter(mm));
                              return `${L[0]}${L[2]}${L[3]}−2${L[0]}${L[1]}${L[2]}`; } },
  };
  const legsText = (offs, w, y = 2026, m = 12) => ymsAt(y, m, offs).map(([yy, mm], i) =>
    `${w[i] < 0 ? (i ? " − " : "−") : i ? " + " : ""}${Math.abs(w[i]) === 1 ? "" : +Math.abs(w[i]).toFixed(4) + "×"}${lab(yy, mm)}`).join("");
  const BUILTIN_GROUPS = [
    { key: "fly6", title: "6M fly (bifurcating)", short: "6MF" }, { key: "sp3", title: "3M spread", short: "3MS" },
    { key: "sp6", title: "6M spread", short: "6MS" }, { key: "fly3", title: "3M fly", short: "3MF" },
    { key: "fly12", title: "1Y fly", short: "1YF" },
    { key: "cust", title: "6MF − 2×3MF", short: "6MF−2×3MF", custom: true },
  ];
  const DD = { offs: [0, 12], w: [1, -1], floor: 2 };
  function niceTicks(lo, hi, n) {
    const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map(f => f * mag).find(s => s >= raw);
    const out = [];
    for (let v = Math.floor(lo / step) * step; out.length < 30; v += step) {
      out.push(Math.round(v * 1e6) / 1e6);
      if (v >= hi - 1e-9) break;
    }
    return out;
  }

  // ---------- Open interest tab ----------
  // /api/oi: every outright's recorded daily [day, oi, close, volume]. Flows pair the OI change with the price change.
  const OI_TAGS = {
    LB:   { name: "Long build-up",       col: "46, 125, 50",  cls: "build",  side: 1,  tip: "price ↑ OI ↑: new buyers" },
    SB:   { name: "Short build-up",      col: "198, 40, 40",  cls: "build",  side: -1, tip: "price ↓ OI ↑: new sellers" },
    SC:   { name: "Short covering",      col: "0, 150, 199",  cls: "unwind", side: 1,  tip: "price ↑ OI ↓: shorts leaving" },
    LL:   { name: "Long liquidation",    col: "230, 120, 0",  cls: "unwind", side: -1, tip: "price ↓ OI ↓: longs leaving" },
    B0:   { name: "OI up, price flat",   col: "126, 87, 194", cls: "build",  side: 0,  tip: "new positions both ways" },
    U0:   { name: "OI down, price flat", col: "120, 130, 145", cls: "unwind", side: 0, tip: "positions closed both ways" },
    flat: { name: "Stagnant",            col: null,           cls: "flat",   side: 0,  tip: "OI change within normal noise" },
  };
  const OI_Z_WIN = 20, OI_Z_MIN = 5, OI_PX_FLAT = 0.25, OI_EXP_DAYS = 30, OI_RISK_Z = 1.5;
  const OIS = { mk: null, days: 20, cell: "doi", per: 1, flat: 0.35, strat: "dd", pos: 1, zv: 2,
    compareMonths: {}, compareScope: "market", compareDelivery: "", compareZero: false, compareBase: "",
    compareUnits: "contracts", compareHiddenMarkets: [] };
  try {
    const s = JSON.parse(localStorage.getItem("oiView") || "{}");
    if (s.zv !== 2) delete s.flat;                    // saved under the old z (mean removed): take the new default
    Object.assign(OIS, s, { zv: 2 });
  } catch (e) {}
  const saveOIS = () => { try { localStorage.setItem("oiView", JSON.stringify(OIS)); } catch (e) {} };
  const OI = { an: null, at: 0, loading: false, err: null, sig: "", sel: null, day: null, selectedDay: null };
  if (!OIS.compareMonths || typeof OIS.compareMonths !== "object" || Array.isArray(OIS.compareMonths)) OIS.compareMonths = {};
  const comparison = find("oiCompare");
  const compareMonths = find("oiCompareMonths");
  const comparePlot = find("oiCompareChart");
  const compareLegend = find("oiCompareLegend");
  const compareScope = find("oiCompareScope"), compareDelivery = find("oiCompareDelivery");
  const compareZero = find("oiCompareZero"), compareBase = find("oiCompareBase"), compareUnits = find("oiCompareUnits");
  const hiddenMarkets = new Set(Array.isArray(OIS.compareHiddenMarkets) ? OIS.compareHiddenMarkets : []);
  let comparisonSignature;

  function selectedMonths(market) {
    const setting = OIS.compareMonths[market.key];
    if (setting === "all") return new Set(market.cs.map(contract => contract.code));
    return new Set(Array.isArray(setting) ? setting : market.cs.slice(0, 3).map(contract => contract.code));
  }

  function monthSwatch(index) {
    return `<i class="oi-month-swatch${index >= 10 ? " dashed" : ""}" data-oi-color="${index % 10}" aria-hidden="true"></i>`;
  }

  function setCompareOptions(select, options, selected) {
    const signature = JSON.stringify(options);
    if (select.dataset.options !== signature) {
      select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
      select.dataset.options = signature;
    }
    select.value = options.some(([value]) => value === selected) ? selected : options[0]?.[0] ?? "";
    select.disabled = options.length < 2;
  }

  function renderOIComparison(market) {
    if (!market) return;
    const across = OIS.compareScope === "delivery";
    const selected = selectedMonths(market);
    const count = market.cs.filter(contract => selected.has(contract.code)).length;
    const allMarkets = OI.an.keys.map(key => OI.an.mk[key]);
    const sharedDeliveries = across ? allMarkets[0].cs.filter(({ y, m }) =>
      allMarkets.every(other => other.byYM.has(`${y}-${m}`))) : [];
    setCompareOptions(compareDelivery, sharedDeliveries.map(({ y, m, label }) => [`${y}-${m}`, label]), OIS.compareDelivery);
    const deliveryName = compareDelivery.selectedOptions[0]?.textContent;
    find("oiCompareCount").textContent = across
      ? `· ${allMarkets.filter(other => !hiddenMarkets.has(other.key)).length} of ${allMarkets.length} markets${deliveryName ? ` · ${deliveryName}` : ""}`
      : `· ${market.key} · ${count} of ${market.cs.length} selected`;
    if (!comparison.open) return;
    const zero = OIS.compareZero === true;
    const percentage = zero && OIS.compareUnits === "percent";
    const signature = JSON.stringify([OI.at, market.key, OIS.days, across, compareDelivery.value, zero, percentage, OIS.compareBase,
      across ? [...hiddenMarkets] : [...selected]]);
    if (signature === comparisonSignature) return;
    comparisonSignature = signature;
    compareScope.value = across ? "delivery" : "market";
    compareZero.checked = zero;
    find("oiCompareBaseControl").hidden = !zero;
    find("oiCompareUnitsControl").hidden = !zero;
    if (zero) compareUnits.value = percentage ? "percent" : "contracts";
    find("oiCompareDeliveryControl").hidden = !across;
    find("oiCompareMonthActions").hidden = across;
    compareMonths.hidden = across;
    if (!across) {
      const options = JSON.stringify(market.cs.map(contract => contract.code));
      if (options !== compareMonths.dataset.options) {
        compareMonths.innerHTML = "<legend>Contract months</legend>" + market.cs.map((contract, index) =>
          `<label><input type="checkbox" data-compare-month="${esc(contract.code)}">${monthSwatch(index)}${esc(contract.label)}</label>`).join("");
        compareMonths.dataset.options = options;
      }
      for (const input of compareMonths.querySelectorAll("input")) input.checked = selected.has(input.dataset.compareMonth);
      find("oiCompareAll").disabled = count === market.cs.length;
      find("oiCompareClear").disabled = count === 0;
    }

    const contracts = across ? allMarkets.flatMap((other, index) => {
      const contract = other.byYM.get(compareDelivery.value);
      return contract ? [{ contract, index, marketKey: other.key, label: compareMarketNames[other.key] ?? other.key }] : [];
    }) : market.cs.flatMap((contract, index) =>
      selected.has(contract.code) ? [{ contract, index, label: contract.label }] : []);
    const available = across
      ? [...new Set(contracts.flatMap(({ contract }) => contract.recs.map(row => row.day)))].sort()
      : market.days;
    const window = OIS.days ? available.slice(-OIS.days) : available;
    const common = contracts.length ? window.filter(day => contracts.every(({ contract }) => contract.idx.has(day))) : [];
    setCompareOptions(compareBase, [["", "First common session"], ...common.map(day =>
      [day, fullDate.format(Date.parse(day))])], OIS.compareBase);
    const base = zero ? compareBase.value || common[0] : across ? common[0] : window[0];
    const days = zero ? window.filter(day => base && day >= base) : window;
    const latest = across ? common.at(-1) : window.at(-1);
    const ranking = contracts.map(({ contract, index, marketKey, label }) => {
      const read = day => contract.recs[contract.idx.get(day)]?.oi;
      const open = read(base), current = read(latest);
      const usableBase = Number.isFinite(open) && (!percentage || open > 0);
      const changeFromBase = value => {
        if (!usableBase || !Number.isFinite(value)) return undefined;
        return percentage ? (value - open) / open * 100 : value - open;
      };
      const points = days.map(day => ({ value: zero ? changeFromBase(read(day)) : read(day) }));
      return { id: `compare-${index % 10}`, label, marketKey, index, dashed: index >= 10, points, current,
        change: changeFromBase(current), usableBase };
    });
    const visible = across ? ranking.filter(line => !hiddenMarkets.has(line.marketKey)) : ranking;
    const title = across ? `${deliveryName ?? "Shared delivery"} open interest across markets` : `${market.key} open interest by contract month`;
    const empty = !contracts.length ? (across ? "No delivery is listed in all four markets." : "Select contract months to compare.")
      : !visible.length ? "Turn on a market to show its open interest."
      : zero && !base ? "No common OI session for the selected contracts."
      : percentage && visible.every(line => !line.usableBase) ? "Percentage change needs positive OI on the base date."
      : "No OI recorded for the selected months.";
    showChart(comparePlot, {
      starts: days.map(day => Date.parse(day) / dayMs),
      series: visible, label: zero ? `${title} rebased to zero` : title,
      axisTitle: percentage ? "OI change from base (%)" : zero ? "OI change from base (contracts)" : "Open interest (contracts)",
      unit: percentage ? "%" : "contracts", tickLabel: day => compactDate.format(day * dayMs), describe: day => fullDate.format(day * dayMs),
      sigmaPreference: { enabled: false }, empty,
    });
    const note = find("oiCompareNote");
    const baseNote = zero && base ? `Zero base · ${fullDate.format(Date.parse(base))}` : "";
    const commonNote = across && latest ? `Table uses the latest shared session · ${fullDate.format(Date.parse(latest))}` : "";
    const missingBase = percentage && base ? visible.filter(line => !line.usableBase).map(line => line.label) : [];
    note.textContent = [baseNote, commonNote, missingBase.length ? `No positive base OI for ${missingBase.join(", ")}` : ""].filter(Boolean).join(" · ");
    note.hidden = !note.textContent;
    compareLegend.hidden = !across || !ranking.length;
    const legend = across ? ranking.map(({ index, label, marketKey }) =>
      `<button type="button" data-oi-market-line="${esc(marketKey)}">${monthSwatch(index)}${esc(label)}</button>`).join("") : "";
    if (compareLegend.dataset.buttons !== legend) {
      compareLegend.innerHTML = legend;
      compareLegend.dataset.buttons = legend;
    }
    for (const button of compareLegend.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(!hiddenMarkets.has(button.dataset.oiMarketLine)));
    }
    find("oiCompareRowName").textContent = across ? "Market" : "Contract";
    find("oiCompareAsOf").textContent = latest ? `OI · ${dayLab(latest)}` : "Latest OI";
    find("oiCompareChange").textContent = base ? `${percentage ? "%" : "Δ"} since ${dayLab(base)}` : "Window ΔOI";
    const rankValue = line => (percentage ? line.change : line.current) ?? -Infinity;
    find("oiCompareRanking").innerHTML = [...visible].sort((left, right) => rankValue(right) - rankValue(left)).map(line =>
      `<tr><th scope="row">${monthSwatch(line.index)}${esc(line.label)}</th><td>${fmtN(line.current)}</td>
        <td class="${line.change > 0 ? "up" : line.change < 0 ? "down" : ""}">${percentage
          ? (Number.isFinite(line.change) ? signedPercent.format(line.change / 100) : "—")
          : `${line.change > 0 ? "+" : ""}${fmtN(line.change)}`}</td></tr>`).join("")
      || `<tr><td colspan="3">${empty}</td></tr>`;
    for (const swatch of comparison.querySelectorAll("[data-oi-color]")) {
      swatch.style.borderColor = `var(--plot-compare-${swatch.dataset.oiColor})`;
    }
  }

  function setCompareMonths(selection) {
    const market = OI.an?.mk[OIS.mk];
    if (!market) return;
    OIS.compareMonths[market.key] = selection;
    saveOIS();
    renderOIComparison(market);
  }

  comparison.addEventListener("toggle", () => {
    comparisonSignature = undefined;
    renderOIComparison(OI.an?.mk[OIS.mk]);
  });
  compareLegend.addEventListener("click", event => {
    const id = event.target.closest("[data-oi-market-line]")?.dataset.oiMarketLine;
    if (!id) return;
    if (!hiddenMarkets.delete(id)) hiddenMarkets.add(id);
    OIS.compareHiddenMarkets = [...hiddenMarkets];
    saveOIS();
    renderOIComparison(OI.an?.mk[OIS.mk]);
  });
  for (const [input, key] of [[compareScope, "compareScope"], [compareDelivery, "compareDelivery"],
    [compareZero, "compareZero"], [compareBase, "compareBase"], [compareUnits, "compareUnits"]]) {
    input.addEventListener("change", () => {
      OIS[key] = input === compareZero ? input.checked : input.value;
      saveOIS();
      renderOIComparison(OI.an?.mk[OIS.mk]);
    });
  }
  find("oiCompareAll").addEventListener("click", () => setCompareMonths("all"));
  find("oiCompareClear").addEventListener("click", () => setCompareMonths([]));
  compareMonths.addEventListener("change", event => {
    const input = event.target.closest("[data-compare-month]");
    const market = OI.an?.mk[OIS.mk];
    if (!input || !market) return;
    const selected = selectedMonths(market);
    if (input.checked) selected.add(input.dataset.compareMonth);
    else selected.delete(input.dataset.compareMonth);
    setCompareMonths([...selected]);
  });

  const fmtK = x => x == null ? "—" : (x > 0 ? "+" : x < 0 ? "−" : "") +
    (Math.abs(x) >= 1000 ? (Math.abs(x) / 1000).toFixed(1) + "k" : String(Math.round(Math.abs(x))));
  const fmtN = x => x == null ? "—" : Math.round(x).toLocaleString("en-US");
  const fmt1 = (x, signed = true) => x == null ? "—" : (signed && x > 0 ? "+" : "") + x.toFixed(1).replace("-", "−");
  const dayLab = d => `${+d.slice(8)} ${MONTHS[+d.slice(5, 7) - 1]}`;
  const cLab = c => `${letter(c.m)}${c.y % 10}`;
  const tagHtml = (t, z) => { const T = OI_TAGS[t]; if (!T) return "—";
    return T.col ? `<span class="tag" data-oi-fill="rgba(${T.col}, ${oiAlpha(z)})" title="${T.tip}">${T.name}</span>`
                 : `<span class="tag flat" title="${T.tip}">${T.name}</span>`; };
  const oiAlpha = z => (z == null ? 0.3 : 0.16 + 0.54 * Math.min(Math.abs(z) / 3, 1)).toFixed(3);

  async function loadOI(force) {
    const st = OI.an && OI.an.status, ttl = st && st.busy ? 15000 : 60000;
    if (OI.loading || (!force && OI.an && Date.now() - OI.at < ttl)) return;
    OI.loading = true;
    try {
      const r = await fetch("/api/oi", { cache: "no-store", signal });
      const b = await r.json();
      if (!r.ok || b.error) throw new Error(b.error || `HTTP ${r.status}`);
      if (!signal.aborted) { OI.an = oiAnalyse(b); OI.err = null; }
    } catch (e) { OI.err = e.message; }
    finally { OI.at = Date.now(); OI.loading = false; OI.sig = ""; if (!signal.aborted) refresh(); }
  }

  function oiAnalyse(b) {
    const mk = {};
    for (const m of b.markets) {
      const days = new Set();
      const cs = m.contracts.map(c => {
        const recs = c.rows.filter(r => r[1] != null && r[2] != null).map(([day, oi, px, vol]) => (days.add(day), { day, oi, px, vol }));
        return { ...c, recs, idx: new Map(recs.map((r, i) => [r.day, i])) };
      });
      const dl = [...days].sort();
      const total = new Map(dl.map(d => [d, cs.reduce((s, c) => { const i = c.idx.get(d); return i == null ? s : s + c.recs[i].oi; }, 0)]));
      mk[m.key] = { key: m.key, name: m.name, bp: m.bp, days: dl, cs, total, byYM: new Map(cs.map(c => [`${c.y}-${c.m}`, c])) };
    }
    return { mk, status: b.status, keys: b.markets.map(m => m.key) };
  }

  // The contract's current OI run: consecutive recorded days (ending at its latest) of OI rising (dir 1), falling (−1)
  // or stagnant (0, the daily change within noise), with the OI and price change over the run.
  function oiRun(c, bp, i = c.recs.length - 1) {
    const f = oiFlow(c, bp, i);
    if (!f) return null;
    const dirOf = g => g.tag === "flat" ? 0 : Math.sign(g.doi), dir = dirOf(f);
    let k = 1;
    while (i - k >= 1 && dirOf(oiFlow(c, bp, i - k)) === dir) k++;
    const a = c.recs[i - k], r = c.recs[i];
    return { dir, k, day: r.day, doi: r.oi - a.oi, dpx: Math.round((r.px - a.px) * bp * 100) / 100,
             prev: dir === 0 ? oiRun(c, bp, i - k) : null };   // while stagnant: the run before it
  }

  // Top strip (every tab): contracts with the strongest OI build-up on their market's latest recorded day, ranked by z,
  // scrolling. Rebuilt only when the OI copy changes, so the scroll doesn't restart on every live tick.
  const OI_TICK_N = 15;
  function renderOITick() {
    loadOI();                                           // no-op while the copy is fresh
    const box = find("oiTick"), an = OI.an;
    if (!an) { box.hidden = true; return; }
    const sig = String(OI.at);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    const items = [], days = new Set();
    for (const k of an.keys) {
      const m = an.mk[k], last = m.days[m.days.length - 1];
      if (!last) continue;
      m.cs.forEach(c => {
        const i = c.idx.get(last), f = i != null ? oiFlow(c, m.bp, i) : null;
        if (!f || f.doi <= 0 || f.tag === "flat") return;
        const run = oiRun(c, m.bp, i);
        // too little history for z: ranked after the rest
        items.push({ m, c, f, s: f.z != null ? f.z : -1e6 + (f.pct || 0), k: run && run.dir > 0 ? run.k : 1 });
        days.add(last);
      });
    }
    items.sort((a, b) => b.s - a.s);
    // the strongest by z, then shown per market (board order) in contract order, front first
    const mo = new Map(an.keys.map((k, i) => [k, i]));
    const top = items.slice(0, OI_TICK_N)
      .sort((a, b) => mo.get(a.m.key) - mo.get(b.m.key) || a.c.y - b.c.y || a.c.m - b.c.m);
    box.hidden = !top.length;
    if (!top.length) return;
    find("oiTickH").textContent = `OI build-up · ${[...days].sort().map(dayLab).join(" / ")}`;
    const one = top.map(({ m, c, f, k }) => {
      const T = OI_TAGS[f.tag];
      return `<button type="button" class="oitk-i" data-tkmk="${m.key}" data-tkcode="${esc(c.code)}" title="${esc(oiTip(c, f, m))}${k > 1 ? `\nBuilding for ${k} days` : ""}">` +
        `<b>${m.key} ${esc(c.label)}</b><span class="up">${fmtK(f.doi)}</span>` +
        `<span class="tag" data-oi-fill="rgba(${T.col}, ${oiAlpha(f.z)})">${f.tag}</span>` +
        (f.z != null ? `<span class="z">z ${fmt1(f.z, false)}</span>` : "") +
        (k > 1 ? `<span class="z">${k}d</span>` : "") + `</button>`;
    }).join("");
    const r = find("oiTickR"), v = r.parentElement;
    r.classList.remove("run"); r.innerHTML = one;
    const w = r.scrollWidth;
    if (w > v.clientWidth) {                            // doubled content, scrolled by half its width: seamless loop
      r.innerHTML = one + one;
      r.style.setProperty("--dur", `${Math.max(20, w / 40)}s`);
      r.classList.add("run");
    }
  }
  find("oiTick").addEventListener("click", e => {
    const t = e.target.closest("[data-tkcode]");
    if (!t) return;
    OIS.mk = t.dataset.tkmk; saveOIS();
    OI.sel = t.dataset.tkcode; OI.selectedDay = null; OI.sig = "";
    setTab("oi");
    setTimeout(() => { const d = find("oiDrill"); if (d) d.scrollIntoView({ behavior: "smooth", block: "nearest" }); }, 0);
  });

  // index of the contract's last record on or before `day`
  function oiIdx(c, day) {
    if (c.idx.has(day)) return c.idx.get(day);
    let i = -1; for (let j = 0; j < c.recs.length && c.recs[j].day <= day; j++) i = j;
    return i < 0 ? null : i;
  }

  // The flow over n records ending at record i: OI and price change, z = the OI change in units of the contract's typical
  // daily change (RMS of the 20 daily changes before it, mean not removed, so a steady build-up keeps counting as one), tag.
  function oiFlow(c, bp, i, n = 1) {
    if (i == null || i - n < 0) return null;
    const a = c.recs[i - n], r = c.recs[i];
    const doi = r.oi - a.oi, dpx = Math.round((r.px - a.px) * bp * 100) / 100;
    const prior = [];
    for (let j = Math.max(1, i - n + 1 - OI_Z_WIN); j <= i - n; j++) prior.push(c.recs[j].oi - c.recs[j - 1].oi);
    let z = null;
    if (prior.length >= OI_Z_MIN) {
      const rms = Math.sqrt(prior.reduce((s, x) => s + x * x, 0) / prior.length);
      if (rms > 0) z = doi / (rms * Math.sqrt(n));
    }
    const pct = a.oi ? doi / a.oi : null;
    const sig = doi !== 0 && (z != null ? Math.abs(z) >= OIS.flat : pct != null && Math.abs(pct) >= 0.01);
    const tag = !sig ? "flat" : Math.abs(dpx) < OI_PX_FLAT ? (doi > 0 ? "B0" : "U0")
      : doi > 0 ? (dpx > 0 ? "LB" : "SB") : (dpx > 0 ? "SC" : "LL");
    const days = c.expiry ? (Date.parse(c.expiry) - Date.parse(r.day)) / 864e5 : null;
    return { day: r.day, from: a.day, oi: r.oi, px: r.px, vol: r.vol, doi, dpx, z, pct, tag,
             ratio: n === 1 && r.vol ? doi / r.vol : null, exp: days != null && days < OI_EXP_DAYS };
  }

  // consecutive days (ending at i) with the same 1-day flow
  function oiStreak(c, bp, i) {
    const f = oiFlow(c, bp, i); if (!f || f.tag === "flat") return 0;
    let k = 1; while (i - k >= 1 && oiFlow(c, bp, i - k).tag === f.tag) k++;
    return k;
  }

  // New OI in the recorded history up to i: average price of the OI added, which side pushed it, and that side's profit (bp).
  function oiBasis(c, bp, i) {
    let add = 0, sum = 0, lb = 0, sb = 0;
    for (let j = 1; j <= i; j++) {
      const f = oiFlow(c, bp, j);
      if (f.doi > 0) { add += f.doi; sum += f.doi * f.px; }
      if (f.tag === "LB") lb += f.doi; else if (f.tag === "SB") sb += f.doi;
    }
    if (!add) return null;
    const basis = sum / add, side = lb > sb ? 1 : sb > lb ? -1 : 0;
    return { basis, side, add, pnl: side ? side * (c.recs[i].px - basis) * bp : null };
  }

  // a neighbouring contract with a similar OI change the same day (possible calendar-spread flow)
  function oiSpreadMate(m, k, day) {
    const f = oiFlow(m.cs[k], m.bp, m.cs[k].idx.get(day));
    if (!f || f.tag === "flat") return null;
    for (const j of [k - 1, k + 1]) {
      const c = m.cs[j]; if (!c) continue;
      const g = oiFlow(c, m.bp, c.idx.get(day));
      if (!g || g.tag === "flat" || Math.sign(g.doi) !== Math.sign(f.doi)) continue;
      const r = g.doi / f.doi;
      if (r >= 0.6 && r <= 1 / 0.6) return { c, f: g };
    }
    return null;
  }

  function oiTip(c, f, m) {
    const T = OI_TAGS[f.tag];
    let t = `${m.key} ${c.label} · ${dayLab(f.day)}${f.from ? ` (vs ${dayLab(f.from)})` : ""}\n${T.name}: ${T.tip}\n` +
            `OI ${fmtN(f.oi)}  (${fmtK(f.doi)}${f.pct != null ? `, ${fmt1(f.pct * 100)}%` : ""})\n` +
            `z ${f.z == null ? "— (under 5 days of history)" : fmt1(f.z)}\nClose ${fmtPx(f.px)}  (${fmt1(f.dpx)} bp)`;
    if (f.vol != null) t += `\nVolume ${fmtN(f.vol)}${f.ratio != null ? ` · OI change = ${fmt1(f.ratio * 100)}% of volume` : ""}`;
    if (f.exp) t += `\nWithin ${OI_EXP_DAYS} days of expiry (${c.expiry})`;
    return t;
  }

  function renderOI() {
    loadOI();
    const st = find("oiStatus"), an = OI.an, s = an && an.status;
    const status = OI.err ? `OI unavailable · ${OI.err}`
      : !s ? "Loading…"
      : s.busy && !s.todo ? "Finding quarterly contracts…"
      : s.busy ? `QuantHub backfill · ${s.done}/${s.todo} checked${s.current ? ` · ${s.current}` : ""}`
      : s.error ? `QuantHub · ${s.error}` : "Refresh complete";
    if (st.textContent !== status) st.textContent = status;
    st.style.color = OI.err || (s && s.error && !s.busy) ? "var(--bad)" : "";
    if (!an) return;
    const keys = an.keys;
    if (!keys.includes(OIS.mk)) OIS.mk = keys[0];
    const m = an.mk[OIS.mk];
    OI.day = m.days.includes(OI.selectedDay) ? OI.selectedDay : m.days.at(-1) ?? null;
    const sig = JSON.stringify([OI.at, OIS, OI.sel, OI.day]);
    if (sig === OI.sig) return;
    OI.sig = sig;
    find("oiMkTabs").innerHTML = keys.map(k =>
      `<button role="tab" data-oimk="${k}" aria-selected="${k === OIS.mk}">${k}</button>`).join("");
    find("oiLegend").innerHTML = Object.entries(OI_TAGS).map(([t]) => tagHtml(t, 2)).join("") +
      `<span class="meta">price ↑ = rates priced lower · strength = |z| of the OI change</span>`;
    const reporting = m.cs.filter(c => c.idx.has(OI.day)).length;
    const date = OI.day ? dayLab(OI.day) : "Awaiting data";
    find("oiSummary").innerHTML = `<span><span class="meta">Published session</span><b>${date}</b></span>
      <span><span class="meta">Reported OI</span><b>${fmtN(m.total.get(OI.day))}</b></span>
      <span><span class="meta">Contracts reporting</span><b>${reporting} / ${m.cs.length}</b></span>`;
    renderOIComparison(m);
    renderOITable(m);
    renderOIDrill(m);
    renderOICurve(an);
    renderOIStrat(an);
  }

  function matchedTotal(m, day, previous) {
    let count = 0, change = 0, base = 0;
    for (const contract of m.cs) {
      const first = contract.idx.get(previous), last = contract.idx.get(day);
      if (first == null || last == null) continue;
      base += contract.recs[first].oi;
      change += contract.recs[last].oi - contract.recs[first].oi;
      count++;
    }
    return { count, change: count ? change : null, base };
  }

  function renderOITable(m) {
    const tbl = find("oiTable");
    if (!m.days.length) {
      tbl.innerHTML = `<tbody><tr><td class="err">No OI recorded yet for ${m.key}. The server fetches it in the background (see status above).</td></tr></tbody>`;
      return;
    }
    const n = OIS.per, days = (OIS.days ? m.days.slice(-OIS.days) : [...m.days]).reverse();
    const per = n === 1 ? "1d" : `${n}d`;
    let h = `<thead><tr><th>Contract</th><th>OI</th><th title="Share of ${m.key}'s reporting contracts">Share</th>` +
            `<th>ΔOI ${per}</th><th>%</th><th>Δpx ${per} (bp)</th><th>z</th><th>Flow ${per}</th>` +
            `<th title="Days in a row with the same daily flow">Streak</th>` +
          `<th title="Average closing price weighted by positive changes in open interest">Est. new OI avg</th>` +
          `<th title="Estimated side and its profit in bp at the selected day">Est. side · P/L</th>` +
            days.map((d, i) => `<th class="day${d === OI.day ? " on" : ""}${i ? "" : " gap"}"><button class="oi-table-button" type="button" data-oiday="${d}" aria-pressed="${d === OI.day}" title="Show this session">${dayLab(d)}</button></th>`).join("") +
            `</tr></thead><tbody>`;
    const tot = m.total.get(OI.day) || 0;
    m.cs.forEach((c, k) => {
      const i = c.idx.get(OI.day);
      const f = i != null ? oiFlow(c, m.bp, i, n) : null;
      const b = i != null ? oiBasis(c, m.bp, i) : null;
      const strk = i != null ? oiStreak(c, m.bp, i) : 0;
      const sgn = x => (x > 0 ? "up" : x < 0 ? "down" : "");
      h += `<tr${OI.sel === c.code ? ' class="sel"' : ""}><th class="row" scope="row"><button class="oi-table-button" type="button" data-oicode="${c.code}" aria-expanded="${OI.sel === c.code}" title="Show ${c.label} price and open interest">${c.label}</button></th>` +
           `<td>${i != null ? fmtN(c.recs[i].oi) : "—"}</td><td>${i != null && tot ? fmt1(100 * c.recs[i].oi / tot, false) + "%" : "—"}</td>` +
           (f ? `<td class="${sgn(f.doi)}">${fmtK(f.doi)}</td><td>${f.pct != null ? fmt1(f.pct * 100) : "—"}</td>` +
                `<td class="${sgn(f.dpx)}">${fmt1(f.dpx)}</td><td>${f.z == null ? "—" : fmt1(f.z)}</td><td class="tl">${tagHtml(f.tag, f.z)}</td>`
              : `<td>—</td><td>—</td><td>—</td><td>—</td><td class="tl">—</td>`) +
           `<td>${strk ? `${strk}d` : "—"}</td>` +
           `<td>${b ? fmtPx(Math.round(b.basis * 1e4) / 1e4) : "—"}</td>` +
           `<td class="${b && b.pnl != null ? sgn(b.pnl) : ""}">${b && b.side ? `${b.side > 0 ? "longs" : "shorts"} ${fmt1(b.pnl)}` : "—"}</td>`;
      days.forEach((d, j) => {
        const g = oiFlow(c, m.bp, c.idx.get(d));
        const gap = j ? "" : " gap";
        if (!g) { h += `<td class="hm${gap}"></td>`; return; }
        const T = OI_TAGS[g.tag], mate = g.tag !== "flat" ? oiSpreadMate(m, k, d) : null;
        const txt = OIS.cell === "dpx" ? fmt1(g.dpx) : OIS.cell === "z" ? (g.z == null ? "—" : fmt1(g.z)) : fmtK(g.doi);
        const cls = `hm${gap}${g.tag === "flat" ? " flat" : ""}${g.exp ? " exp" : ""}${mate ? " spr" : ""}${d === OI.day ? " on" : ""}`;
        const tip = oiTip(c, g, m) + (mate ? `\nSimilar OI change in ${mate.c.label} (${fmtK(mate.f.doi)}): may be calendar-spread flow` : "");
        h += `<td class="${cls}" data-oi-fill="${T.col ? `rgba(${T.col}, ${oiAlpha(g.z)})` : ""}" title="${esc(tip)}">${txt}</td>`;
      });
      h += `</tr>`;
    });
    // market total
    const ti = m.days.indexOf(OI.day);
    const { count, change: dT, base } = matchedTotal(m, OI.day, m.days[ti - n]);
    h += `<tr class="tot"><th class="row">Reported total</th><td>${fmtN(tot)}</td><td></td>` +
         `<td class="${dT > 0 ? "up" : dT < 0 ? "down" : ""}">${fmtK(dT)}</td><td>${base ? fmt1(100 * dT / base) : "—"}</td>` +
         `<td colspan="6" class="tl meta">${count ? `Change across ${count} contracts reporting on both dates` : ""}</td>`;
    days.forEach((d, j) => {
      const di = m.days.indexOf(d), v = matchedTotal(m, d, m.days[di - 1]).change;
      h += `<td class="hm${j ? "" : " gap"} ${v > 0 ? "up" : v < 0 ? "down" : ""}">${fmtK(v)}</td>`;
    });
    tbl.innerHTML = h + `</tr></tbody>`;
  }

  // price (line) and OI (line, right scale) on top, daily OI change bars coloured by flow below
  function renderOIDrill(m) {
    const host = find("oiDrill");
    const c = OI.sel && m.cs.find(x => x.code === OI.sel);
    if (!c || c.recs.length < 2) { host.innerHTML = ""; return; }
    const W = Math.max(360, host.clientWidth || find("tab-oi").clientWidth - 60), H = 300;
    const L = 60, R = 70, T = 10, PH = 160, BT = 196, BH = 80, recs = c.recs;
    const xs = i => L + (recs.length === 1 ? 0 : i * (W - L - R) / (recs.length - 1));
    const pxs = recs.map(r => r.px), ois = recs.map(r => r.oi);
    const b = oiBasis(c, m.bp, recs.length - 1);
    const pLo = Math.min(...pxs, b ? b.basis : Infinity), pHi = Math.max(...pxs, b ? b.basis : -Infinity);
    const pad = (pHi - pLo) * 0.08 || 0.01, p0 = pLo - pad, p1 = pHi + pad;
    const oLo = Math.min(...ois), oHi = Math.max(...ois), oPad = (oHi - oLo) * 0.08 || 1;
    const yP = v => T + PH - (v - p0) / (p1 - p0) * PH, yO = v => T + PH - (v - oLo + oPad) / (oHi - oLo + 2 * oPad) * PH;
    const fl = recs.map((_, i) => (i ? oiFlow(c, m.bp, i) : null));
    const dMax = Math.max(1, ...fl.filter(Boolean).map(f => Math.abs(f.doi)));
    const yB = v => BT + BH / 2 - v / dMax * BH / 2, bw = Math.max(3, Math.min(22, (W - L - R) / recs.length * 0.7));
    let s = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${c.label} price and open interest">`;
    for (const v of niceTicks(p0, p1, 4)) if (v >= p0 && v <= p1)
      s += `<line x1="${L}" x2="${W - R}" y1="${yP(v)}" y2="${yP(v)}" stroke="var(--grid)"/><text x="${L - 6}" y="${yP(v) + 4}" text-anchor="end" font-size="10" fill="var(--tick)">${+v.toFixed(4)}</text>`;
    s += `<text x="${W - R + 6}" y="${T + 10}" font-size="10" fill="var(--s2)">OI ${fmtK(oHi).replace("+", "")}</text>` +
         `<text x="${W - R + 6}" y="${T + PH}" font-size="10" fill="var(--s2)">${fmtK(oLo).replace("+", "")}</text>`;
    if (b) s += `<line x1="${L}" x2="${W - R}" y1="${yP(b.basis)}" y2="${yP(b.basis)}" stroke="var(--ink2)" stroke-dasharray="4 4"/>` +
                `<text x="${L + 4}" y="${yP(b.basis) - 4}" font-size="10" fill="var(--ink2)">new OI avg ${fmtPx(Math.round(b.basis * 1e4) / 1e4)}</text>`;
    s += `<polyline fill="none" stroke="var(--s2)" stroke-width="1.5" stroke-dasharray="3 2" points="${recs.map((r, i) => `${xs(i)},${yO(r.oi)}`).join(" ")}"/>`;
    s += `<polyline fill="none" stroke="var(--s1)" stroke-width="2" points="${recs.map((r, i) => `${xs(i)},${yP(r.px)}`).join(" ")}"/>`;
    s += `<line x1="${L}" x2="${W - R}" y1="${yB(0)}" y2="${yB(0)}" stroke="var(--axis)"/>` +
         `<text x="${L - 6}" y="${BT + 8}" text-anchor="end" font-size="10" fill="var(--tick)">${fmtK(dMax)}</text>` +
         `<text x="${L - 6}" y="${BT + BH}" text-anchor="end" font-size="10" fill="var(--tick)">${fmtK(-dMax)}</text>`;
    fl.forEach((f, i) => {
      if (!f) return;
      const T2 = OI_TAGS[f.tag], y0 = yB(0), y1 = yB(f.doi);
      s += `<rect x="${xs(i) - bw / 2}" y="${Math.min(y0, y1)}" width="${bw}" height="${Math.max(1, Math.abs(y1 - y0))}" ` +
           `fill="${T2.col ? `rgb(${T2.col})` : "var(--axis)"}" opacity="${T2.col ? 0.85 : 0.6}"><title>${esc(oiTip(c, f, m))}</title></rect>`;
    });
    const every = Math.ceil(recs.length / Math.max(2, Math.floor((W - L - R) / 60)));
    recs.forEach((r, i) => { if (i % every === 0 || i === recs.length - 1)
      s += `<text x="${xs(i)}" y="${H - 4}" text-anchor="middle" font-size="10" fill="var(--tick)">${dayLab(r.day)}</text>`; });
    s += `</svg>`;
    host.innerHTML = `<div class="oi-drill"><div class="bar"><h2>${m.key} ${c.label} <span class="meta">${c.code} · expires ${esc(c.expiry || "—")}</span></h2>` +
      `<span class="meta"><span class="oi-close-key">━ close</span> · <span class="oi-level-key">┅ OI (right)</span> · bars = daily OI change by flow</span>` +
      `<button class="cp-x" data-oiclose title="Close">×</button></div>${s}</div>`;
  }

  // every market's contracts: OI change over the period ending on the selected day (or that market's last day before it)
  function renderOICurve(an) {
    const host = find("oiCurve"), n = OIS.per;
    find("oiCurveMeta").textContent = OI.day ? `${n === 1 ? "1-day" : `${n}-day`} OI change to ${dayLab(OI.day)} · bar colour = flow · faded = near expiry` : "";
    OI.cg = {}; OI.hov = null;
    host.innerHTML = an.keys.map(k => {
      const m = an.mk[k];
      const fs = m.cs.map(c => ({ c, f: OI.day ? oiFlow(c, m.bp, oiIdx(c, OI.day), n) : null }));
      const ok = fs.filter(x => x.f);
      if (!ok.length) return `<div class="oi-curve"><h3>${k}<small>${esc(m.name)}</small></h3><p class="meta">No OI recorded yet.</p></div>`;
      const W = 440, H = 200, L = 44, R = 8, T = 10, B = 30, mx = Math.max(1, ...ok.map(x => Math.abs(x.f.doi)));
      const y = v => T + (H - T - B) / 2 - v / mx * (H - T - B) / 2, step = (W - L - R) / fs.length, bw = Math.max(3, step * 0.7);
      OI.cg[k] = { W, H, L, R, T, B, mx, step, fs, m, n };
      let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${k} OI change along the curve" data-oicg="${k}">` +
              `<line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="var(--axis)"/>` +
              `<text x="${L - 4}" y="${T + 8}" text-anchor="end" font-size="10" fill="var(--tick)">${fmtK(mx)}</text>` +
              `<text x="${L - 4}" y="${H - B}" text-anchor="end" font-size="10" fill="var(--tick)">${fmtK(-mx)}</text>`;
      fs.forEach(({ c, f }, i) => {
        const x = L + step * i + step / 2;
        if (f) {
          const Tg = OI_TAGS[f.tag], y0 = y(0), y1 = y(f.doi);
          s += `<rect x="${x - bw / 2}" y="${Math.min(y0, y1)}" width="${bw}" height="${Math.max(1, Math.abs(y1 - y0))}" ` +
               `fill="${Tg.col ? `rgb(${Tg.col})` : "var(--axis)"}" opacity="${f.exp ? 0.35 : Tg.col ? 0.85 : 0.6}" data-oicode="${c.code}" data-oimkc="${k}"/>`;
        }
        if (fs.length <= 16 || i % 2 === 0)
          s += `<text x="${x}" y="${H - B + 14}" text-anchor="middle" font-size="10" fill="var(--tick)">${cLab(c)}</text>`;
      });
      // crosshair layer (filled on hover by oiCurveHover), last so it draws on top; never takes the pointer
      s += `<g data-xh pointer-events="none"></g>`;
      return `<div class="oi-curve"><h3>${k}<small>${esc(m.name)}</small></h3><div class="plot">${s}</svg><div class="oi-tip"></div></div></div>`;
    }).join("");
  }

  // Hover card for one contract on the curve chart: this period's flow, the current OI run (build-up / flush / stagnant,
  // how many days and how much OI and price over it), streak, totals over the recorded history, who added the OI and
  // whether they are in profit, volume, possible spread flow and expiry.
  function oiDetail(m, c, day, n) {
    const i = oiIdx(c, day);
    if (i == null) return `<b class="h">${m.key} ${c.label}</b><div class="note">No OI recorded up to ${dayLab(day)}.</div>`;
    const rec = c.recs[i], f = oiFlow(c, m.bp, i, n), r = oiRun(c, m.bp, i), b = oiBasis(c, m.bp, i);
    const sg = x => (x > 0 ? "up" : x < 0 ? "down" : ""), row = (a, v) => `<div class="r"><span>${a}</span><span>${v}</span></div>`;
    const pct = (x, base) => (base ? ` (${fmt1(100 * x / base)}%)` : "");
    const per = n === 1 ? "1-day" : `${n}-day`;
    let h = `<b class="h">${m.key} ${c.label} <span class="meta">${c.code} · ${dayLab(rec.day)}${rec.day !== day ? ` (last record before ${dayLab(day)})` : ""}</span></b>`;
    h += row("OI", `${fmtN(rec.oi)}`);
    const tot = m.total.get(rec.day);
    if (tot) h += row("Share of " + m.key, `${fmt1(100 * rec.oi / tot, false)}%`);
    h += row("Close", fmtPx(rec.px));
    if (f) {
      h += row(`Flow ${per}`, tagHtml(f.tag, f.z));
      h += row(`ΔOI ${per}`, `<span class="${sg(f.doi)}">${fmtK(f.doi)}</span>${f.pct != null ? ` (${fmt1(f.pct * 100)}%)` : ""} · z ${f.z == null ? "—" : fmt1(f.z)}`);
      h += row(`Δpx ${per}`, `<span class="${sg(f.dpx)}">${fmt1(f.dpx)} bp</span>`);
    }
    if (r) {
      const a = c.recs[i - r.k], word = r.dir > 0 ? "Build-up" : r.dir < 0 ? "Flush" : "Stagnant";
      const flat = Math.abs(r.dpx) < OI_PX_FLAT;
      const who = r.dir > 0 ? (flat ? "both sides adding" : r.dpx > 0 ? "longs adding" : "shorts adding")
                : r.dir < 0 ? (flat ? "both sides closing" : r.dpx > 0 ? "shorts covering" : "longs exiting") : "";
      h += row(`${word} run`, `<b>${r.k} day${r.k > 1 ? "s" : ""}</b> since ${dayLab(a.day)}`);
      h += row(`Total ΔOI (run)`, `<span class="${sg(r.doi)}">${fmtK(r.doi)}</span>${pct(r.doi, a.oi)}`);
      h += row(`Δpx (run)`, `<span class="${sg(r.dpx)}">${fmt1(r.dpx)} bp</span>${who ? ` · ${who}` : ""}`);
      const pv = r.prev && r.prev.dir ? r.prev : null;
      if (pv) h += row("Before that", `${pv.k}-day ${pv.dir > 0 ? "build-up" : "flush"}: OI ${fmtK(pv.doi)}, ${fmt1(pv.dpx)} bp`);
    }
    const strk = oiStreak(c, m.bp, i);
    if (strk > 1) h += row("Same flow", `${strk} days in a row (${OI_TAGS[oiFlow(c, m.bp, i).tag].name.toLowerCase()})`);
    const r0 = c.recs[0];
    if (i > 0) h += row(`Since ${dayLab(r0.day)}`, `OI <span class="${sg(rec.oi - r0.oi)}">${fmtK(rec.oi - r0.oi)}</span>${pct(rec.oi - r0.oi, r0.oi)} · ` +
                       `<span class="${sg(rec.px - r0.px)}">${fmt1(Math.round((rec.px - r0.px) * m.bp * 100) / 100)} bp</span>`);
    if (b) {
      h += row("New OI avg", `${fmtPx(Math.round(b.basis * 1e4) / 1e4)} (${fmtK(b.add)} added)`);
      if (b.side) h += row("Who added", `${b.side > 0 ? "longs" : "shorts"} · P/L <span class="${sg(b.pnl)}">${fmt1(b.pnl)} bp</span>`);
    }
    if (rec.vol != null) h += row("Volume", `${fmtN(rec.vol)}${f && f.ratio != null ? ` · ΔOI = ${fmt1(f.ratio * 100)}% of it` : ""}`);
    const k = m.cs.indexOf(c), mate = k >= 0 ? oiSpreadMate(m, k, rec.day) : null;
    if (mate) h += `<div class="note">Similar OI change in ${mate.c.label} (${fmtK(mate.f.doi)}): may be calendar-spread flow.</div>`;
    if (f && f.exp) h += `<div class="note">Within ${OI_EXP_DAYS} days of expiry (${esc(c.expiry)}).</div>`;
    return h;
  }

  // crosshair on a curve chart: vertical line on the hovered contract's slot, horizontal line at the cursor with its
  // ΔOI on the left axis, the contract boxed on the bottom axis, and the detail card beside the cursor
  function oiCurveHover(svg, e) {
    const g = OI.cg && OI.cg[svg.dataset.oicg], xh = svg.querySelector("[data-xh]"), tip = svg.parentNode.querySelector(".oi-tip");
    if (!g || !xh) return;
    const box = svg.getBoundingClientRect(), sx = g.W / box.width;
    const vx = (e.clientX - box.left) * sx, vy = (e.clientY - box.top) * (g.H / box.height);
    const i = Math.floor((vx - g.L) / g.step), top = g.T, bot = g.H - g.B;
    if (e.type === "pointerleave" || i < 0 || i >= g.fs.length || vy < top - 4 || vy > bot + 18) {
      xh.innerHTML = ""; tip.style.display = "none"; delete svg.dataset.oicode; delete svg.dataset.oimkc; svg.style.cursor = "";
      OI.hov = null;
      return;
    }
    const { c } = g.fs[i], x = g.L + g.step * i + g.step / 2, yc = Math.max(top, Math.min(bot, vy));
    const v = ((top + bot) / 2 - yc) / ((bot - top) / 2) * g.mx;
    svg.dataset.oicode = c.code; svg.dataset.oimkc = svg.dataset.oicg;   // a click anywhere in the slot opens its chart
    svg.style.cursor = "pointer";
    const lab = cLab(c), lw = lab.length * 6 + 8, vt = fmtK(v);
    xh.innerHTML =
      `<rect x="${x - g.step / 2}" y="${top}" width="${g.step}" height="${bot - top}" fill="var(--ink)" opacity="0.05"/>` +
      `<line x1="${x}" x2="${x}" y1="${top}" y2="${bot}" stroke="var(--ink2)" stroke-dasharray="2 3"/>` +
      `<line x1="${g.L}" x2="${g.W - g.R}" y1="${yc}" y2="${yc}" stroke="var(--ink2)" stroke-dasharray="2 3"/>` +
      `<rect x="0" y="${yc - 8}" width="${g.L - 2}" height="16" rx="3" fill="var(--ink)"/>` +
      `<text x="${g.L - 6}" y="${yc + 4}" text-anchor="end" font-size="10" fill="var(--card)">${vt}</text>` +
      `<rect x="${x - lw / 2}" y="${bot + 3}" width="${lw}" height="15" rx="3" fill="var(--ink)"/>` +
      `<text x="${x}" y="${bot + 14}" text-anchor="middle" font-size="10" fill="var(--card)">${lab}</text>`;
    const key = `${svg.dataset.oicg}|${c.code}|${OI.day}|${g.n}`;
    if (OI.hov !== key) { tip.innerHTML = oiDetail(g.m, c, OI.day, g.n); OI.hov = key; }
    tip.style.display = "block";
    // beside the cursor, flipped to the left near the right edge, kept inside the viewport vertically
    const host = svg.parentNode.getBoundingClientRect(), tw = tip.offsetWidth, th = tip.offsetHeight;
    let lx = e.clientX - host.left + 14;
    if (e.clientX + 14 + tw > window.innerWidth - 8) lx = e.clientX - host.left - 14 - tw;
    let ly = e.clientY - host.top + 12;
    if (e.clientY + 12 + th > window.innerHeight - 8) ly = Math.max(e.clientY - host.top - th - 12, -host.top + 8);
    tip.style.left = `${lx}px`; tip.style.top = `${ly}px`;
  }

  // Strategy recipes supplied with the open-interest screen.
  function oiStructs() {
    return [{ key: "dd", title: "12M spread", st: { ...DD, name: (y, m) => `${letter(m)}${letter(m)}` } },
      ...BUILTIN_GROUPS.map(g => ({ key: g.key, title: g.title, st: STRUCT[g.key] }))];
  }

  function renderOIStrat(an) {
    const list = oiStructs(), sel = find("oiStrat");
    const opts = list.map(x => `<option value="${x.key}">${esc(x.title)}</option>`).join("");
    if (sel.dataset.sig !== opts) { sel.innerHTML = opts; sel.dataset.sig = opts; }
    if (!list.some(x => x.key === OIS.strat)) OIS.strat = "dd";
    sel.value = OIS.strat;
    find("oiPos").value = String(OIS.pos);
    const { st, title } = list.find(x => x.key === OIS.strat);
    const n = OIS.per, pos = OIS.pos, tbl = find("oiStTable");
    const fm = an.mk[OIS.mk];
    const reference = fm?.cs[0];
    find("oiStratMeta").textContent = `${OIS.mk} · ${n === 1 ? "1-day" : `${n}-day`} move to ${OI.day ? dayLab(OI.day) : "—"}` +
      (reference ? ` · ${legsText(st.offs, st.w, reference.y, reference.m)}` : "");
    if (!fm || !fm.cs.length || !OI.day) { tbl.innerHTML = `<tbody><tr><td class="err">No OI recorded yet.</td></tr></tbody>`; return; }
    let h = `<thead><tr><th>Front</th><th>Δ (bp)</th><th>Verdict</th><th>Biggest leg</th><th>Legs: flow · share of move</th>` +
            `<th>Risk legs if ${pos > 0 ? "long" : "short"} ${esc(title)}</th></tr></thead><tbody>`;
    let rows = 0;
    for (const front of fm.cs) {
      if (rows >= 16) break;
      const fl = st.offs.map((offset, index) => {
        const [y, m] = ymAdd(front.y, front.m, offset);
        const c = fm.byYM.get(`${y}-${m}`);
        const end = c?.idx.get(OI.day);
        return end == null ? null : { c, f: oiFlow(c, fm.bp, end, n), b: oiBasis(c, fm.bp, end), w: st.w[index] };
      });
      if (fl.some(l => !l?.f || l.f.from !== fl[0]?.f?.from)) continue;
      rows++;
      const contrib = fl.map(l => l.w * l.f.dpx), tot = contrib.reduce((s, x) => s + x, 0), abs = contrib.reduce((s, x) => s + Math.abs(x), 0);
      const share = cls => abs ? fl.reduce((s, l, i) => s + (OI_TAGS[l.f.tag].cls === cls ? Math.abs(contrib[i]) : 0), 0) / abs : 0;
      const verdict = Math.abs(tot) < OI_PX_FLAT ? ["Flat", ""] : share("build") >= 0.6 ? ["New money", "up"]
        : share("unwind") >= 0.6 ? ["Unwind", "down"] : share("flat") >= 0.6 ? ["Low OI conviction", ""] : ["Mixed", ""];
      const big = contrib.reduce((bi, x, i) => (Math.abs(x) > Math.abs(contrib[bi]) ? i : bi), 0);
      const nm = OIS.strat === "dd" ? `${lab(front.y, front.m)}–${lab(front.y + 1, front.m)}` : `${st.name(front.y, front.m)}${yy2(front.y)}`;
      const legName = l => l.c.label;
      // risk legs: the contract side you hold on this leg is s (+1 long the contract)
      const risks = [];
      fl.forEach(l => {
        const s = Math.sign(l.w) * pos, f = l.f, T = OI_TAGS[f.tag];
        if (l.b && l.b.side === s && l.b.pnl != null && l.b.pnl < 0)
          risks.push({ hi: l.b.pnl < -2, t: `${legName(l)}: new ${s > 0 ? "longs" : "shorts"} (your side) down ${fmt1(-l.b.pnl, false)} bp: a ${s > 0 ? "liquidation" : "short squeeze"} would push it against you` });
        if (T.side === -s && f.z != null && Math.abs(f.z) >= OI_RISK_Z)
          risks.push({ hi: Math.abs(f.z) >= 2.5, t: `${legName(l)}: ${T.name.toLowerCase()} (z ${fmt1(f.z)}) against your ${s > 0 ? "long" : "short"} leg` });
      });
      h += `<tr><th class="row">${nm}</th><td class="n ${tot > 0 ? "up" : tot < 0 ? "down" : ""}">${fmt1(tot)}</td>` +
           `<td><span class="verdict ${verdict[1]}">${verdict[0]}</span></td>` +
           `<td>${abs ? `${legName(fl[big])} ${tagHtml(fl[big].f.tag, fl[big].f.z)}` : "—"}</td>` +
           `<td>${fl.map((l, i) => `<span title="${esc(oiTip(l.c, l.f, fm))}">${l.w > 0 ? "+" : "−"}${Math.abs(l.w) === 1 ? "" : Math.abs(l.w) + "×"}${legName(l)} ` +
              `${tagHtml(l.f.tag, l.f.z)} <span class="meta">${abs ? Math.round(100 * Math.abs(contrib[i]) / abs) : 0}%</span></span>`).join(" ")}</td>` +
           `<td>${risks.length ? risks.map(r => `<span class="risk${r.hi ? " hi" : ""}">${esc(r.t)}</span>`).join("") : '<span class="meta">none flagged</span>'}</td></tr>`;
    }
    tbl.innerHTML = rows ? h + `</tbody>` : `<tbody><tr><td class="err">No front has ${n} day${n > 1 ? "s" : ""} of OI history on every leg up to ${dayLab(OI.day)}.</td></tr></tbody>`;
  }

  (() => {
    const tab = find("tab-oi");
    const set = (k, v) => { OIS[k] = v; saveOIS(); OI.sig = ""; refresh(); };
    for (const [id, k, num] of [["oiDays", "days", 1], ["oiCell", "cell", 0], ["oiPer", "per", 1], ["oiStrat", "strat", 0], ["oiPos", "pos", 1]]) {
      const el = find(id);
      if (id !== "oiStrat") el.value = String(OIS[k]);
      el.addEventListener("change", () => set(k, num ? +el.value : el.value));
    }
    const fl = find("oiFlat");
    fl.value = String(OIS.flat);
    fl.addEventListener("input", () => { const v = parseFloat(fl.value); if (isFinite(v) && v >= 0) set("flat", v); });
    tab.addEventListener("click", e => {
      const t = e.target.closest("[data-oimk],[data-oiday],[data-oicode],[data-oiclose]");
      if (!t) return;
      if (t.dataset.oimk) { OIS.mk = t.dataset.oimk; OI.selectedDay = OI.sel = null; saveOIS(); }
      else if (t.dataset.oiday) OI.selectedDay = t.dataset.oiday;
      else if (t.dataset.oicode) {
        if (t.dataset.oimkc) { OIS.mk = t.dataset.oimkc; saveOIS(); }
        OI.sel = OI.sel === t.dataset.oicode && !t.dataset.oimkc ? null : t.dataset.oicode;
        if (OI.sel) setTimeout(() => find("oiDrill")?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 0);
      }
      else if ("oiclose" in t.dataset) OI.sel = null;
      OI.sig = ""; refresh();
    });
    window.addEventListener("resize", () => { if (OI.sel) { OI.sig = ""; refresh(); } }, { signal });
    const cv = find("oiCurve");
    cv.addEventListener("pointermove", e => { const svg = e.target.closest("svg[data-oicg]"); if (svg) oiCurveHover(svg, e); });
    cv.addEventListener("pointerleave", e => { if (e.target.matches && e.target.matches("svg[data-oicg]")) oiCurveHover(e.target, e); }, true);
  })();


  // ---------- page glue (this page has only the OI view) ----------
  function refresh() {
    renderOITick();
    renderOI();
    for (const element of root.querySelectorAll("[data-oi-fill]")) {
      element.style.backgroundColor = element.dataset.oiFill;
      delete element.dataset.oiFill;
    }
  }
  find("oiReload").addEventListener("click", () => loadOI(true));
  refresh();
  const poll = setInterval(refresh, 5000);
  signal.addEventListener("abort", () => clearInterval(poll), { once: true });
}
