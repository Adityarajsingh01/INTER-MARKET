"""Calculate structure candles from synchronized traded leg closes."""

import hashlib
import json
import math
import threading
import time
from datetime import date, timedelta

from hourly_history import CACHE, FAMILIES, FIRST_DAY, HOUR, MARKETS, TENORS, candle_preview, generic_delivery, month_index, package_code, read_cache, today_utc, utc_stamp, windows, write_cache

INTERVALS = {
    "10m": (600_000, "5M", 7),
    "1h": (3_600_000, "5M", 7),
    "1d": (86_400_000, "1H", 90),
}


DAY_MS = 86_400_000
PREVIEW_DAYS = 21
WARM_BLOCK_DAYS = 90
WARM_HISTORY_BATCH = 40


def require(params, key):
    values = params.get(key, ())
    if len(values) != 1:
        raise ValueError(f"Choose a valid {key}.")
    return values[0]


def request_parameters(params):
    interval = require(params, "interval")
    today = today_utc()
    start = date.fromisoformat(require(params, "from"))
    through = date.fromisoformat(require(params, "through"))
    if interval not in INTERVALS or not FIRST_DAY <= start <= through <= today:
        raise ValueError("Choose a supported interval and a date range from January 2021 through today (UTC).")
    legs, codes = parse_legs(require(params, "legs"), today)
    preview = candle_preview(params, start, through, interval == "1d")
    return interval, start, through + timedelta(days=1), legs, codes, preview


def parse_legs(payload, today, *, earliest=FIRST_DAY):
    sets = json.loads(payload)
    if not isinstance(sets, list) or not 1 <= len(sets) <= len(MARKETS):
        raise ValueError("Choose up to three market series.")
    legs = []
    for orders in sets:
        if not isinstance(orders, list) or not orders:
            raise ValueError("Add at least one leg per market series.")
        weights = {}
        for order in orders:
            if not isinstance(order, list) or len(order) != 5:
                raise ValueError("Each leg needs a market, product, delivery month and weight.")
            market, family, delivery, tenor, weight = order
            if (not isinstance(market, str) or market not in MARKETS or not isinstance(family, str)
                    or type(tenor) is not int or type(delivery) is not int
                    or not month_index(earliest) <= delivery <= month_index(today) + 180
                    or type(weight) not in (int, float) or not 0 < abs(weight) <= 1e12
                    or not ((family == "out" and tenor == 0) or (family in FAMILIES and tenor in (*TENORS, 9, 24)))):
                raise ValueError("Choose valid delivery months, products and nonzero weights for the legs.")
            code = package_code(market, family, tenor, delivery)
            weights[code] = weights.get(code, 0) + weight * (100 if family == "out" else 1)
        legs.append(weights)
    codes = set().union(*legs)
    if len(codes) > 50:
        raise ValueError("QuantHub supports at most 50 distinct contracts per request.")
    return legs, codes


def rolling_structure_chunks(history, params):
    today = today_utc()
    start = date.fromisoformat(require(params, "from"))
    through = date.fromisoformat(require(params, "through"))
    interval = require(params, "interval")
    rank = int(require(params, "generic"))
    recipes = json.loads(require(params, "legs"))
    if interval not in {"1h", "1d"} or not FIRST_DAY <= start <= through <= today or not 0 <= rank <= 60:
        raise ValueError("Choose a valid generic, interval, and date range.")
    if (not isinstance(recipes, list) or not 1 <= len(recipes) <= 50
            or any(not isinstance(leg, list) or len(leg) != 5 or type(leg[2]) is not int for leg in recipes)):
        raise ValueError("Choose a structure with up to 50 legs.")

    def relative(delivery):
        return abs(delivery) <= 120 and delivery % 3 == 0

    if bool(rank) != any(relative(leg[2]) for leg in recipes):
        raise ValueError("Choose a generic only for structures with delivery offsets.")

    def resolve(anchor):
        return [[market, family, anchor + delivery if relative(delivery) else delivery, tenor, weight]
                for market, family, delivery, tenor, weight in recipes]

    end = through + timedelta(days=1)
    rolls = []
    recipe_markets = {leg[0] for leg in recipes if isinstance(leg[0], str)}
    calendar = next(iter(recipe_markets)) if len(recipe_markets) == 1 and rank else (
        "I" if rank and "I" in recipe_markets else None)
    for front, first, last in windows(start, end, market=calendar, imm=bool(rank)):
        anchor = generic_delivery(front, rank) if rank else None
        orders = resolve(anchor)
        legs, codes = parse_legs(json.dumps([orders]), today, earliest=date(2011, 1, 1))
        rolls.append((anchor, first, last, orders, legs, codes))
    return (rolling_structure_window(history, interval, today, start, end, *roll) for roll in reversed(rolls))


def rolling_structure_window(history, interval, today, start, end, anchor, first, last, orders, legs, codes):
    lower, upper = utc_stamp(max(first, start)) * 1000, utc_stamp(min(last, end)) * 1000
    if last <= today:
        recipe = json.dumps(orders, separators=(",", ":"))
        key = hashlib.sha256(recipe.encode()).hexdigest()[:24]
        cache_path = CACHE / "generic-structures-v2" / f"{interval}-{first}-{last}-{key}.json.gz"
        cached, _ = read_cache(cache_path)
        if cached is not None:
            return {"candles": [[*bar, anchor] for bar in cached if lower <= bar[0] < upper], "warnings": []}
    else:
        cache_path = None

    # Use the same 90-day hourly leg cache as daily structure charts.
    duration = INTERVALS[interval][0]
    epoch = FIRST_DAY.toordinal()
    first_block = max(first, start).toordinal()
    first_block -= (first_block - epoch) % WARM_BLOCK_DAYS
    warnings = set()

    def read_blocks(weights, instruments):
        for index in range(first_block, min(last, end).toordinal(), WARM_BLOCK_DAYS):
            left, right = date.fromordinal(index), date.fromordinal(index + WARM_BLOCK_DAYS)
            series, errors = calculate_block(history, left, right, duration, "1H", weights, instruments)
            warnings.update(errors)
            yield from (bar for bar in series[0] if lower <= bar[0] < upper)

    bars = list(read_blocks(legs, codes))
    if not bars and any(order[1] != "out" for order in orders) and not warnings:
        outright = {}
        for market, family, delivery, tenor, weight in orders:
            factors = {"out": (1,), "spread": (1, -1), "fly": (1, -2, 1)}[family]
            for step, factor in enumerate(factors):
                code = package_code(market, "out", 0, delivery + step * tenor)
                outright[code] = outright.get(code, 0) + 100 * weight * factor
        outright = {code: weight for code, weight in outright.items() if weight}
        if 0 < len(outright) <= 50:
            bars = list(read_blocks([outright], set(outright)))
    if cache_path and bars and first >= start and last <= end and not warnings:
        try:
            write_cache(cache_path, bars)
        except OSError:
            pass
    return {"candles": [[*bar, anchor] for bar in bars], "warnings": sorted(warnings)}


def rolling_structure_bars(history, params):
    chunks = list(rolling_structure_chunks(history, params))
    return {"candles": [bar for chunk in reversed(chunks) for bar in chunk["candles"]],
            "missingWindows": sum(not chunk["candles"] for chunk in chunks),
            "warnings": sorted({warning for chunk in chunks for warning in chunk["warnings"]})}


def code_key(codes):
    return hashlib.sha256(",".join(sorted(codes)).encode()).hexdigest()[:24]


def source_block_key(source, first, last):
    return f"structure-{source}-{(last - first).days}-{first}"


def warmup_codes(payload):
    orders = json.loads(payload)
    if not isinstance(orders, list) or not 1 <= len(orders) <= 1500:
        raise ValueError("Choose the chart legs from Live Prices.")
    today = today_utc()
    codes = set()
    for index in range(0, len(orders), 50):
        _, batch = parse_legs(json.dumps([orders[index:index + 50]]), today)
        codes.update(batch)
    return codes


class StructureWarmup:
    """Warm shared hourly leg history once per dashboard session, newest data first."""

    def __init__(self, history):
        self.history = history
        self.lock = threading.Lock()
        self.codes = set()
        self.completed = set()
        self.running = False
        self.warning = None
        self.retry_at = 0
        self.day = None
        self.blocks = []

    def submit(self, codes):
        with self.lock:
            today = today_utc()
            if today != self.day and not self.running:
                self.day = today
                self.completed.clear()
                end = today + timedelta(days=1)
                first = FIRST_DAY + timedelta(days=(today - FIRST_DAY).days // WARM_BLOCK_DAYS * WARM_BLOCK_DAYS)
                self.blocks = [(end - timedelta(days=PREVIEW_DAYS), end, 24)]
                self.blocks.extend((date.fromordinal(index), date.fromordinal(index + WARM_BLOCK_DAYS), WARM_HISTORY_BATCH)
                                   for index in range(first.toordinal(), FIRST_DAY.toordinal() - 1, -WARM_BLOCK_DAYS))
            self.codes.update(codes)
            if not self.running and len(self.completed) < len(self.codes) * len(self.blocks) and time.monotonic() >= self.retry_at:
                self.running = True
                self.warning = None
                threading.Thread(target=self.run, daemon=True, name="structure-history-warmup").start()
            return self.status_locked()

    def status_locked(self):
        recent = self.blocks[0][:2] if self.blocks else None
        return {"running": self.running, "legs": len(self.codes),
                "recentReady": sum((first, last) == recent for first, last, _ in self.completed),
                "blocksReady": len(self.completed), "blocksTotal": len(self.codes) * len(self.blocks),
                "warning": self.warning}

    def status(self):
        with self.lock:
            return self.status_locked()

    def run(self):
        while True:
            with self.lock:
                for first, last, size in self.blocks:
                    pending = sorted(code for code in self.codes if (first, last, code) not in self.completed)[:size]
                    if pending:
                        break
                else:
                    self.running = False
                    return
            try:
                _, warning = self.history.cached_bars(source_block_key("1H", first, last), set(pending),
                                                      first, last, "1H", shared=True)
            except (OSError, RuntimeError) as error:
                warning = str(error)
            with self.lock:
                if warning:
                    self.warning = warning
                    self.retry_at = time.monotonic() + 120
                    self.running = False
                    return
                self.completed.update((first, last, code) for code in pending)
            # Release the fetch lock between batches so a chart click can get through.
            time.sleep(.15)


def weighted_path(weights, samples):
    shortest = min((samples[code] for code in weights), key=len)
    for stamp in shortest:
        if all(stamp in samples[code] for code in weights):
            value = sum(weight * samples[code][stamp] for code, weight in weights.items())
            if math.isfinite(value):
                yield stamp, value


def previous_closes(history, params):
    today = today_utc()
    legs, codes = parse_legs(require(params, "legs"), today)
    # Recent daily bars cover weekends and market holidays. Today's bar can still be forming.
    first = today - timedelta(days=14)
    data, warning = history.cached_bars(f"structure-1D-{today}-{code_key(codes)}", codes, first, today, "1D")
    through = utc_stamp(today) * 1000
    samples = {code: {bar[0] // DAY_MS: bar[4] for bar in data.get(code, ()) if bar[0] < through} for code in codes}
    closes = []
    for weights in legs:
        latest = max(weighted_path(weights, samples), default=None)
        closes.append(None if latest is None else {
            "date": (date(1970, 1, 1) + timedelta(days=latest[0])).isoformat(), "value": latest[1],
        })
    return {"closes": closes, "warning": warning}


def structure_daily_closes(history, params):
    today = today_utc()
    first = date.fromisoformat(require(params, "from"))
    through = date.fromisoformat(require(params, "through"))
    if not FIRST_DAY <= first <= through <= today:
        raise ValueError("Choose a date range from January 2021 through today (UTC).")
    legs, codes = parse_legs(require(params, "legs"), today)
    end = min(today, through + timedelta(days=1))
    lower, upper = utc_stamp(first) * 1000, utc_stamp(end) * 1000
    paths = [[] for _ in legs]
    warnings = set()
    ordered = sorted(codes)
    for year in range(first.year, (end - timedelta(days=1)).year + 1):
        start, stop = date(year, 1, 1), date(year + 1, 1, 1)
        samples = {}
        for index in range(0, len(ordered), 24):
            batch = set(ordered[index:index + 24])
            bars, warning = history.cached_bars(f"structure-daily-close-v1-{year}", batch, start, stop, "1D", shared=True)
            if warning:
                warnings.add(warning)
            for code in batch:
                samples[code] = {bar[0] // DAY_MS: bar[4] for bar in bars.get(code, ()) if lower <= bar[0] < upper}
        for points, weights in zip(paths, legs):
            points.extend(sorted(weighted_path(weights, samples)))
    return {"closes": paths, "warnings": sorted(warnings)}


def candles(path, duration):
    bars = []
    for stamp, value in path:
        stamp = stamp // duration * duration
        if bars and bars[-1][0] == stamp:
            bar = bars[-1]
            bar[2] = max(bar[2], value)
            bar[3] = min(bar[3], value)
            bar[4] = value
            bar[5] += 1
        else:
            bars.append([stamp, value, value, value, value, 1])
    return bars


def calculate_block(history, first, last, duration, source, legs, codes, *, cache_only=False):
    lower, upper = utc_stamp(first) * 1000, utc_stamp(last) * 1000
    warnings = set()
    data = {}
    ordered = sorted(codes)
    # Bound each QuantHub response and reuse instrument blocks between strategies.
    for i in range(0, len(ordered), 8):
        chunk, error = history.cached_bars(source_block_key(source, first, last), set(ordered[i:i + 8]),
                                           first, last, source, shared=True, cache_only=cache_only)
        data.update(chunk)
        if error:
            warnings.add(error)
    samples = {code: {bar[0]: bar[4] for bar in data.get(code, ()) if lower <= bar[0] < upper} for code in codes}
    paths = [dict(weighted_path(weights, samples)) for weights in legs]
    primary = paths[0]
    differences = [{stamp: value - other[stamp] for stamp, value in primary.items() if stamp in other} for other in paths[1:]]
    return [candles(sorted(path.items()), duration) for path in (*paths, *differences)], warnings


def structure_bars(history, interval, start, end, legs, codes, preview=False, *, cache_only=False):
    duration, source, chunk_size = INTERVALS[interval]
    if preview:
        series, _ = calculate_block(history, start, end, duration, source, legs, codes, cache_only=True)
        if any(series):
            return {"series": series, "sample": source, "warnings": []}
        local = structure_bars(history, interval, start, end, legs, codes, cache_only=True)
        if any(local["series"]):
            return local
        series, warnings = calculate_block(history, start, end, duration, source, legs, codes)
        return {"series": series, "sample": source, "warnings": sorted(warnings)}
    # The block boundaries are midnight UTC, shared by all supported candle intervals.
    epoch = FIRST_DAY.toordinal()
    first_index = start.toordinal() - (start.toordinal() - epoch) % chunk_size
    last_index = first_index + (end.toordinal() - 1 - first_index) // chunk_size * chunk_size
    recipe = json.dumps([sorted(weights.items()) for weights in legs], separators=(",", ":"))
    recipe_key = hashlib.sha256(recipe.encode()).hexdigest()[:24]
    lower, upper = utc_stamp(start) * 1000, utc_stamp(end) * 1000
    warnings = set()
    blocks = []
    for index in range(last_index, first_index - 1, -chunk_size):
        first, last = date.fromordinal(index), date.fromordinal(index + chunk_size)
        cache_path = CACHE / "daily-strategies-v1" / f"{first}-{recipe_key}.json.gz" if interval == "1d" else None
        block, saved = read_cache(cache_path) if cache_path else (None, 0)
        if block is None or (not cache_only and saved < utc_stamp(last) + HOUR and time.time() - saved >= 300):
            block, errors = calculate_block(history, first, last, duration, source, legs, codes, cache_only=cache_only)
            warnings.update(errors)
            if cache_path and not cache_only and not errors:
                try:
                    write_cache(cache_path, block)
                except OSError:
                    pass  # The chart can still use the candles computed for this request.
        blocks.append(block)
    series = [[] for _ in range(2 * len(legs) - 1)]
    for block in reversed(blocks):
        for result, bars in zip(series, block):
            result.extend(bar for bar in bars if lower <= bar[0] < upper)
    return {"series": series, "sample": source, "warnings": sorted(warnings)}
