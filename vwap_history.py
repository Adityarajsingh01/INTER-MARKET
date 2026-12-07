"""Local history of the Lightstreamer VWAP snapshots used by Live Prices."""

import json
import sqlite3
import time
import zlib
from contextlib import closing
from datetime import date


DAY = 86_400_000
RETENTION_DAYS = 30
INTERVALS = {"10m": 600_000, "1h": 3_600_000, "1d": DAY}


class VwapHistory:
    def __init__(self, path):
        self.path = path
        self.warning = ""

    def record_feed(self, feed, stop):
        previous = None
        prune_day = None
        while not stop.is_set():
            feed_state = feed.snapshot()
            received = feed_state["received"]
            if feed_state["state"] == "connected" and received is not None and received != previous and feed_state["quotes"]:
                stamp = int(received * 1000)
                day = int(time.time() * 1000) // DAY
                try:
                    self.path.parent.mkdir(parents=True, exist_ok=True)
                    with closing(sqlite3.connect(self.path)) as db, db:
                        db.execute("CREATE TABLE IF NOT EXISTS snapshots (minute INTEGER PRIMARY KEY, stamp INTEGER, quotes BLOB)")
                        db.execute("""INSERT INTO snapshots VALUES (?, ?, ?) ON CONFLICT(minute)
                                      DO UPDATE SET stamp = excluded.stamp, quotes = excluded.quotes
                                      WHERE excluded.stamp > snapshots.stamp""", (
                            stamp // 60_000, stamp, zlib.compress(json.dumps(feed_state["quotes"], separators=(",", ":")).encode()),
                        ))
                        if prune_day != day:
                            db.execute("DELETE FROM snapshots WHERE minute < ?", ((day - RETENTION_DAYS + 1) * DAY // 60_000,))
                    previous, prune_day = received, day
                    self.warning = ""
                except (sqlite3.Error, OSError):
                    self.warning = "Lightstreamer history could not be saved to the local disk."
            stop.wait(5)

    def read(self, params, known_ids):
        def field(name):
            values = params.get(name, ())
            if len(values) != 1:
                raise ValueError(f"Choose a valid {name}.")
            return values[0]

        interval = field("interval")
        first = date.fromisoformat(field("from"))
        through = date.fromisoformat(field("through"))
        epoch = date(1970, 1, 1)
        lower, upper = (first - epoch).days * DAY, ((through - epoch).days + 1) * DAY
        now = int(time.time() * 1000)
        today = now // DAY * DAY
        if interval not in INTERVALS or not today - (RETENTION_DAYS - 1) * DAY <= lower < upper <= today + DAY:
            raise ValueError("Choose a VWAP date range within the last 30 UTC calendar days.")
        ids = json.loads(field("ids"))
        if (not isinstance(ids, list) or not 1 <= len(ids) <= 100
                or any(not isinstance(code, str) or code not in known_ids for code in ids)):
            raise ValueError("Choose known Lightstreamer instruments for the VWAP chart.")
        if not self.path.exists():
            return {"rows": [], "warning": self.warning}
        try:
            with closing(sqlite3.connect(self.path)) as db:
                if not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'snapshots'").fetchone():
                    return {"rows": [], "warning": self.warning}
                # Choose the last actual update recorded inside each requested chart interval.
                found = db.execute("""SELECT s.stamp, s.quotes FROM snapshots s JOIN (
                    SELECT MAX(minute) AS minute FROM snapshots WHERE minute >= ? AND minute < ?
                    GROUP BY minute / ?
                ) buckets ON s.minute = buckets.minute ORDER BY s.minute""",
                    (lower // 60_000, upper // 60_000, INTERVALS[interval] // 60_000))
                rows = []
                for stamp, packed in found:
                    quotes = json.loads(zlib.decompress(packed))
                    if any(code in quotes for code in ids):
                        rows.append([stamp, [quotes.get(code) for code in ids]])
        except (sqlite3.Error, OSError, ValueError, zlib.error):
            return {"rows": [], "warning": "Saved Lightstreamer history could not be read."}
        return {"rows": rows, "warning": self.warning}
