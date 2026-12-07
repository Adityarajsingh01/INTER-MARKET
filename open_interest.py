"""QuantHub daily open interest for the dashboard's quarterly STIR contracts."""

import math
import sqlite3
import threading
import time
from contextlib import closing
from datetime import date, datetime, timedelta, timezone

from hourly_history import CACHE, MONTH_CODES, read_cache, write_cache
from refresh_history import DEFAULT_ENV_FILE, ROOT, QuantHub, QuantHubAuthorizationError


MARKETS = (
    ("SR3", "SOFR 3M · CME", "SRA"),
    ("SO3", "SONIA 3M · ICE", "SON"),
    ("I", "Euribor 3M · ICE", "ER"),
    ("ER3", "€STR 3M · ICE", "FER"),
)
LAST_YEAR = 2030
BACKFILL_DAYS = 31
DAILY_ENDPOINT = "common/dailymarketdata/"


def trading_date():
    return datetime.now(timezone.utc).date()


def prior_weekday(today):
    day = today - timedelta(days=1)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return day.isoformat()


def number(value):
    try:
        value = float(value)
        return value if math.isfinite(value) else None
    except (ValueError, TypeError):
        return None


class OpenInterest:
    def __init__(self, database=CACHE / "oi-history.sqlite3"):
        self.database = database
        self.instrument_cache = database.with_name("oi-instruments.json.gz")
        self.lock = threading.Lock()
        self.stop_event = threading.Event()
        self.status = {"busy": True, "done": 0, "todo": 0, "current": None, "error": None, "last_cycle": None}
        self.contracts = []

    def connect(self):
        self.database.parent.mkdir(parents=True, exist_ok=True)
        return sqlite3.connect(self.database, timeout=10)

    def start(self):
        threading.Thread(target=self.run, name="open-interest", daemon=True).start()

    def set_status(self, **fields):
        with self.lock:
            self.status.update(fields)

    def discover(self, client, today):
        cached, _ = read_cache(self.instrument_cache)
        available = [contract for contract in (cached or {}).get("contracts", []) if contract["expiry"] >= today.isoformat()]
        if available and cached["day"] == today.isoformat():
            return available, None
        candidates = {
            f"{product}{MONTH_CODES[month - 1]}{year % 100:02d}": (market, year, month)
            for market, _, product in MARKETS for year in range(today.year, LAST_YEAR + 1) for month in (3, 6, 9, 12)
        }
        codes = list(candidates)
        rows = []
        try:
            for index in range(0, len(codes), 50):
                rows.extend(client.get("common/instruments/", {"qh_codes": ",".join(codes[index:index + 50]), "limit": 100},
                                       result_key="results"))
        except RuntimeError:
            if available:
                return available, "QuantHub instrument lookup unavailable. Using the saved contract list."
            raise
        contracts = []
        for row in rows:
            code, expiry = row.get("quant_code"), row.get("expiry_date")
            if code not in candidates or not isinstance(expiry, str) or expiry[:10] < today.isoformat():
                continue
            market, year, month = candidates[code]
            label = f"{date(year, month, 1):%b}{year % 100:02d}"
            contracts.append(dict(code=code, label=label, market=market, y=year, m=month, expiry=expiry[:10]))
        contracts.sort(key=lambda contract: (contract["y"], contract["m"], contract["market"]))
        if contracts:
            write_cache(self.instrument_cache, {"day": today.isoformat(), "contracts": contracts})
        return contracts, None

    def due(self, db, contracts, today):
        latest = dict(db.execute("SELECT code, MAX(day) FROM oi WHERE oi IS NOT NULL GROUP BY code"))
        attempted = dict(db.execute("SELECT code, at FROM fetched"))
        target = prior_weekday(today)
        now = time.time()
        due = [(leg["code"], latest.get(leg["code"])) for leg in contracts
               if latest.get(leg["code"], "") < target and now - attempted.get(leg["code"], 0) >= 3600]
        return sorted(due, key=lambda entry: entry[1] is not None)

    def fetch(self, client, db, code, latest, today):
        first = today - timedelta(days=BACKFILL_DAYS) if latest is None else date.fromisoformat(latest) - timedelta(days=6)
        try:
            rows = client.get(DAILY_ENDPOINT, dict(qhcode=code, start=first.isoformat(), end=today.isoformat(), limit=100),
                              protected=True, result_key="results")
        except RuntimeError as error:
            if str(error) != f"QuantHub returned HTTP 404 for {DAILY_ENDPOINT}.":
                raise
            rows = []
        recs = []
        for row in rows:
            if row.get("qhcode") not in (None, code):
                continue
            try:
                day = date.fromisoformat(str(row.get("datetime", ""))[:10])
            except ValueError:
                continue
            if not first <= day <= today:
                continue
            recs.append((code, day.isoformat(), number(row.get("oi")), number(row.get("close")), number(row.get("volume"))))
        with db:
            db.executemany("""INSERT INTO oi VALUES (?, ?, ?, ?, ?) ON CONFLICT(code, day) DO UPDATE SET
                oi=COALESCE(excluded.oi, oi.oi), close=COALESCE(excluded.close, oi.close),
                volume=COALESCE(excluded.volume, oi.volume)""", recs)
            db.execute("INSERT OR REPLACE INTO fetched VALUES (?, ?)", (code, time.time()))

    def run(self):
        client, catalogue_day = None, None
        while not self.stop_event.is_set():
            today = trading_date()
            try:
                with closing(self.connect()) as db:
                    db.execute("CREATE TABLE IF NOT EXISTS oi (code TEXT, day TEXT, oi REAL, close REAL, volume REAL, PRIMARY KEY (code, day))")
                    db.execute("CREATE TABLE IF NOT EXISTS fetched (code TEXT PRIMARY KEY, at REAL)")
                    if client is None:
                        env = ROOT / ".env"
                        client = QuantHub(env if env.is_file() else DEFAULT_ENV_FILE, ohlc_spacing=9)
                    if catalogue_day != today:
                        contracts, warning = self.discover(client, today)
                        with self.lock:
                            self.contracts = contracts
                            self.status["error"] = warning
                        catalogue_day = today if contracts and not warning else None
                    due = self.due(db, self.contracts, today)
                    self.set_status(busy=bool(due), done=0, todo=len(due), current=None)
                    for index, (code, latest) in enumerate(due, 1):
                        if self.stop_event.is_set():
                            return
                        self.set_status(current=code)
                        self.fetch(client, db, code, latest, today)
                        self.set_status(done=index)
                    self.set_status(busy=False, current=None, last_cycle=datetime.now(timezone.utc).isoformat(timespec="seconds"))
            except (RuntimeError, OSError, sqlite3.Error, ValueError) as error:
                if isinstance(error, QuantHubAuthorizationError):
                    client = None
                self.set_status(busy=False, current=None, error=str(error) if isinstance(error, RuntimeError)
                                else "Open-interest data could not be saved or read.")
            self.stop_event.wait(600)

    def snapshot(self):
        with self.lock:
            contracts, status = self.contracts.copy(), self.status.copy()
        by_code = {}
        if contracts:
            try:
                with closing(self.connect()) as db:
                    for code, day, oi, close, volume in db.execute("SELECT code, day, oi, close, volume FROM oi ORDER BY day"):
                        by_code.setdefault(code, []).append([day, oi, close, volume])
            except sqlite3.Error:
                status["error"] = "Saved open interest could not be read."
        return {"status": status, "markets": [
            {"key": key, "name": name, "bp": 100, "contracts": [
                {**item, "rows": by_code.get(item["code"], [])} for item in contracts if item["market"] == key
            ]} for key, name, _ in MARKETS
        ]}
