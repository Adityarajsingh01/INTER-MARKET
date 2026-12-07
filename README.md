# Intermarket Rates Dashboard

Open the dashboard at [127.0.0.1:8765](http://127.0.0.1:8765/). On this Windows account, the **Intermarket Dashboard** scheduled task starts it in the background at sign-in, including the Wishlist monitor. Where that task is absent, run `start-dashboard.cmd` and keep the launcher open. The launcher uses this folder’s virtual environment if present, then checks the existing inter-market environment and installed Python.

On first use, the dashboard starts in **Export snapshot** mode. Click **Connect live**, enter your Hertshten work email, and complete Microsoft device sign-in if prompted. The board switches to **Live VWAP** when the first L1 VWAP arrives. On Windows, the dashboard encrypts the successful sign-in cache under the current Windows profile and reconnects silently after a restart while Microsoft allows it. **Disconnect** clears the saved dashboard session. The server runs on loopback and uses the same Microsoft app and L1 subscription settings as the supplied examples.

If live dependencies are missing, open PowerShell in this folder and run the following with a Python 3.10+ installation. Use `python` in place of `py -3` if needed.

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\start-dashboard.cmd
```

## Screens

| Screen | What you can do |
| --- | --- |
| VWAP Board | View SR3, Euribor, and SONIA outrights and 3M, 6M, 12M, or 24M spreads and flies side by side. Select **All deliveries** for serial months or **Earlier contracts** for older starts. |
| Live Prices | View the live price in basis points above the selected percentile for quarterly spreads, flies, and saved strategies. Choose a 30-, 60-, 90-, 240-, 365-, or 540-calendar-day lookback. **Level** and **Change** from the supplied settlement are also available. Select a price to open its QuantHub candlestick chart, which starts with daily candles from 1 January 2021 through today. |
| Hourly History | View QuantHub one-hour candlesticks for listed 3M, 6M, and 12M spreads and flies in SR3, Euribor, or SONIA. Choose any listed quarterly spread position (S1 onward) or a fly position (G1–G3) to see available history from January 2021. Fixed packages are also available. |
| Open Interest | Compare daily open interest, flow, price change and strategy leg contributions across SOFR, SONIA, Euribor and €STR quarterlies through Dec 2030. The dashboard backfills about one month of QuantHub OI in the background and keeps it in a local SQLite cache. |
| Strategies | Add weighted legs by market and product. Set an exact **Delivery month** for a fixed leg or use a quarterly offset to compare dates along the curve. Choose a delivery month for every leg to open the hourly strategy chart. **Same market (each)** lets you choose SR3, Euribor, or SONIA for that chart. |
| Generic Structures | Chart rolling structures from January 2021, pick a market and generic rank, and track its live VWAP. |
| Intermarket Compare | Compare strategies across markets and overlay selected curves. |

Saved strategies persist in the browser profile used to open the dashboard, at the launch address above.

Use **Dark mode** in the dashboard header to switch themes. The dashboard saves the selection in the browser profile.

On any chart, scroll over the plot to zoom around the pointer. Double-click to reset the zoom. With the chart focused, use **+**, **−**, or **0** for the same controls.

Hourly History uses the existing local QuantHub configuration and company network. It caches requested candles under `.hourly-history/`. Run `python hourly_history.py` to prefetch S1–S3 and G1–G3. Higher spread ranks use the current catalogue of listed quarterly packages and fetch history when first selected. S1 and G1 use the nearest unexpired quarterly delivery for the selected market and roll on the UTC date after its last trading day. Charts display listed trade candles in basis points, with no price adjustment at the roll. Coverage depends on the trades available in QuantHub.

Generic Structures builds candles from the weighted sum of synchronized hourly closes. Intermarket differences use samples common to both structures. The Wishlist server monitors live prices while the dashboard process is running, including when the browser is closed.

## Pricing conventions

- Outrights are futures price points. Spreads and flies are basis points. SR3 package quotes are already in basis points. Euribor and SONIA package quotes are multiplied by 100 for display. These conventions were checked against live outright and spread VWAPs.
- A spread is front price minus back price. A fly is front minus twice the middle plus the back, with equally spaced legs. A 24M fly has a 24-month gap between adjacent legs.
- An **L1 VWAP** badge identifies the feed’s VWAP for the listed instrument. An **Implied** badge identifies a package calculated from the selected source’s outright prices. Turn off **Include implied** to see only direct package prices on the board and curves.
- Live Prices compares listed VWAPs to listed export settlements and implied prices to implied settlements. A strategy change compares the same legs and weights on both sides. The export is a fixed reference, so the colour can represent a change over more than one trading session.
- Percentiles rank the displayed live package VWAP against traded QuantHub daily closes in the selected calendar-day window. Today's session is excluded. A percentile needs at least five observations and values tied with the live level count at half weight. When using implied history, the dashboard uses only dates with traded closes for every constituent outright.
- The live strategy preview and saved strategies use dates common to every leg and apply the same weights and delivery offsets. Listed live legs use listed closes. Implied live legs use closes from the corresponding outright legs. Hover over a rank for the window, counts below and tied, and historical range.
- A corner marker flags a listed Live Prices VWAP whose magnitude is at least 250 bp and more than ten times every available like-for-like reference. The board uses the implied value if available.
- Live outright values whose scale differs from their exported price by a factor of ten or more are flagged and excluded from calculations.
- The simulator uses outright-implied spreads for blank inputs. In 3M mode it chains quarterly spreads from the front outright anchor. A 6M strip has two alternating chains. The front 3M bridge joins them using the selected baseline or the input you enter. Where legs are connected, spreads and flies can be calculated without an absolute anchor. Unavailable values stay blank.
- **Market baseline** in a comparison uses the selected source’s listed prices where available, with implied values as a fallback. It can differ from an unedited scenario because the scenario is calculated from outrights. A strategy’s outright leg is converted to basis points before its weight is applied.

## Refresh the instrument catalogue

The current catalogue contains 614 IDs from the six SR3, Euribor, and SONIA exports and 58 historical IDs verified through the NextGen RTD instrument lookup. Refresh it with updated instrument export files, keeping the original filenames. The importer also reads `nextgen-instrument-ids.json` and keeps export prices when a contract and its NextGen ID agree.

```powershell
py -3 import_catalog.py 'C:\path\to\instrument-exports'
```

Restart the dashboard after refreshing the catalogue. The importer uses contract names, IDs, and last/settlement prices from the exports.

Windows Task Scheduler runs **Intermarket Dashboard - QuantHub History** daily at 07:00 UTC (12:30 India time) under the signed-in user's profile. It catches up after a missed start and retries failed runs hourly. It needs the existing QuantHub configuration and access to the company network. View recent runs in `history-refresh.log`.

Live Prices shows the last successful QuantHub refresh in London time and checks for updated history every two minutes while visible. A failed attempt shows a stale-history warning and preserves the last successful timestamp and closes. The warning clears after the next success. To run an on-demand refresh, start the scheduled task or run `python refresh_history.py`. Use `--full` to reload the complete lookback after changing the instrument catalogue.
