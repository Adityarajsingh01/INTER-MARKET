"""Persist and evaluate wishlist targets independently of the browser."""

import base64
import math
import os
import subprocess
import threading
import time
from copy import deepcopy
from datetime import timedelta
from uuid import uuid4

from hourly_history import MARKETS, read_cache, today_utc, windows, write_cache

MODES = {"auto", "above", "below"}
TOAST_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))
$body = [Security.SecurityElement]::Escape($text)
$xml = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]::new()
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>Intermarket wishlist alert</text><text>' + $body + '</text></binding></visual></toast>')
$id = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$null = [Windows.UI.Notifications.NotificationSetting, Windows.UI.Notifications, ContentType=WindowsRuntime]
$notifier = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]::CreateToastNotifier($id)
$setting = $notifier.Setting
if ($null -ne $setting -and $setting.ToString() -ne 'Enabled') { throw 'Windows notifications are disabled for this sender.' }
$toast = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($xml)
$notifier.Show($toast)
"""


def desktop_message(text):
    if os.name != "nt":
        return False
    powershell = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"),
                              r"System32\WindowsPowerShell\v1.0\powershell.exe")
    try:
        result = subprocess.run(
            [powershell, "-NoProfile", "-NonInteractive", "-Command", TOAST_SCRIPT],
            input=base64.b64encode(text.encode("utf-8")), capture_output=True,
            timeout=12, creationflags=subprocess.CREATE_NO_WINDOW,
        )
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def price_text(value, unit):
    return f"{value:.4f} price points" if unit == "price" else f"{value:.2f} bp"


def valid_recipe(item):
    if not isinstance(item, dict):
        raise ValueError("Choose a structure to add.")
    label, unit, legs, rank, calendar = (item.get(name) for name in ("label", "unit", "legs", "rank", "calendar"))
    if (not isinstance(label, str) or not label.strip() or len(label) > 500
            or unit not in ("bp", "price") or type(rank) is not int or not 0 <= rank <= 60
            or rank and calendar not in ("SR3", "SO3", "I", "forward")
            or not isinstance(legs, list) or not 1 <= len(legs) <= 50):
        raise ValueError("Choose a valid wishlist structure.")
    for leg in legs:
        if not isinstance(leg, list) or len(leg) != 5:
            raise ValueError("Choose valid wishlist legs.")
        market, family, delivery, tenor, weight = leg
        if (not isinstance(market, str) or market not in MARKETS or type(delivery) is not int
                or not (24000 <= delivery <= 26000 or rank and abs(delivery) <= 120 and delivery % 3 == 0)
                or type(tenor) is not int or not finite(weight) or not 0 < abs(weight) <= 1e12
                or not (family == "out" and tenor == 0 or family in ("spread", "fly") and tenor in (3, 6, 9, 12, 24))):
            raise ValueError("Choose valid wishlist legs.")
    return {"label": label, "unit": unit, "legs": legs, "rank": rank, "calendar": calendar if rank else None}


class Wishlist:
    def __init__(self, path, catalogue, notify=desktop_message):
        self.path = path
        self.catalogue = {(row["market"], row["family"], row["start"], row.get("tenor", 0)): row for row in catalogue}
        self.lock = threading.Lock()
        stored, _ = read_cache(path)
        self.items = {item["key"]: item for item in stored} if isinstance(stored, list) else {}
        self.quotes = {}
        self.notify = notify

    def _save(self):
        write_cache(self.path, list(self.items.values()))

    def snapshot(self):
        with self.lock:
            return self._snapshot()

    def _snapshot(self):
        return {"items": [dict(deepcopy(item), quote=self.quotes.get(key)) for key, item in self.items.items()]}

    def change(self, payload):
        if not isinstance(payload, dict):
            raise ValueError("Choose a wishlist action.")
        action = payload.get("action")
        with self.lock:
            before = deepcopy(self.items)
            try:
                duplicate = False
                if action == "import":
                    incoming = payload.get("items")
                    if not isinstance(incoming, list):
                        raise ValueError("Choose saved wishlist entries.")
                    for raw in incoming:
                        self._add(raw, migrate=True)
                elif action == "add":
                    duplicate = not self._add(payload.get("item"))
                else:
                    key = payload.get("key")
                    item = self.items.get(key) if isinstance(key, str) else None
                    if not item:
                        raise ValueError("This wishlist entry is no longer available.")
                    if action == "remove":
                        del self.items[key]
                    elif action == "arm":
                        target, mode = payload.get("target"), payload.get("mode")
                        if not finite(target) or abs(target) > 1e12 or mode not in ("auto", "above", "below"):
                            raise ValueError("Enter a valid target and trigger.")
                        item.update(target=self._rounded(item, target), mode=mode, hit=None,
                                    direction=None if mode == "auto" else mode)
                    else:
                        raise ValueError("Choose a wishlist action.")
                if before != self.items:
                    self._save()
            except (OSError, ValueError):
                self.items = before
                raise
            if action == "remove":
                self.quotes.pop(key, None)
            return dict(self._snapshot(), duplicate=duplicate)

    def _add(self, raw, migrate=False):
        item = valid_recipe(raw)
        identity = sorted(item["legs"])
        if any((old["unit"], old["rank"], old["calendar"], sorted(old["legs"])) ==
               (item["unit"], item["rank"], item["calendar"], identity) for old in self.items.values()):
            return False
        item.update(key=uuid4().hex, mode="auto", target=None, hit=None, direction=None)
        if migrate and finite(raw.get("target")) and raw.get("mode") in ("auto", "above", "below"):
            item.update(target=self._rounded(item, raw["target"]), mode=raw["mode"])
            direction = raw.get("direction")
            item["direction"] = direction if direction in ("above", "below") else None
            hit = raw.get("hit")
            if isinstance(hit, dict) and finite(hit.get("value")) and finite(hit.get("at")) and 0 < hit["at"] < 1e14:
                item["hit"] = {"at": hit["at"], "value": hit["value"], "desktop": "previous"}
        self.items[item["key"]] = item
        return True

    @staticmethod
    def _rounded(item, value):
        return float(f"{value:.4f}" if item["unit"] == "price" else f"{value:.2f}")

    def _live(self, quotes, market, family, delivery, tenor):
        row = self.catalogue.get((market, family, delivery, tenor), {})
        value = quotes.get(row.get("id"))
        if not finite(value):
            value = None
        if family == "out":
            mark = row.get("mark")
            return None if value is not None and finite(mark) and mark >= 50 and not mark / 10 <= value <= mark * 10 else value
        if value is not None and market != "SR3":
            value *= 100
        if value is not None and abs(value) < 250:
            return value
        legs = [self._live(quotes, market, "out", delivery + offset * tenor, 0)
                for offset in range(2 if family == "spread" else 3)]
        implied = None
        if all(leg is not None for leg in legs):
            implied = ((legs[0] - legs[1]) if family == "spread" else
                       ((legs[0] - legs[1]) - (legs[1] - legs[2]))) * 100
        settle = row.get("settle")
        if settle is None and row.get("markSource") == "Export settle":
            settle = row.get("mark")
        if finite(settle) and market != "SR3":
            settle *= 100
        references = [abs(mark) for mark in (implied, settle) if finite(mark)]
        if value is None or references and abs(value) > 10 * max(references):
            return implied
        return value

    def evaluate(self, feed, day=None):
        day = day or today_utc()
        quotes = feed["quotes"] if feed["state"] == "connected" else {}
        pending = []
        with self.lock:
            before = deepcopy(self.items)
            fronts = {}
            for key, item in self.items.items():
                anchor = None
                if item["rank"]:
                    calendar = item["calendar"]
                    if calendar not in fronts:
                        fronts[calendar] = next(windows(day, day + timedelta(days=1),
                                                       market=None if calendar == "forward" else calendar, imm=True))[0]
                    anchor = fronts[calendar] + (item["rank"] - 1) * 3
                amounts = []
                if quotes:
                    for market, family, delivery, tenor, weight in item["legs"]:
                        contract = anchor + delivery if anchor is not None and abs(delivery) <= 120 else delivery
                        value = self._live(quotes, market, family, contract, tenor)
                        if value is None:
                            break
                        amounts.append(weight * value * (100 if family == "out" else 1))
                value = self._rounded(item, sum(amounts) / (100 if item["unit"] == "price" else 1)) if len(amounts) == len(item["legs"]) else None
                self.quotes[key] = {"value": value, "anchor": anchor}
                target = item["target"]
                if target is not None and not item["hit"] and value is not None:
                    if item["direction"] is None:
                        item["direction"] = "above" if value <= target else "below"
                    if (value >= target if item["direction"] == "above" else value <= target):
                        item["hit"] = {"at": time.time_ns() // 1_000_000, "value": value, "desktop": "pending"}
                hit = item["hit"]
                if hit and hit["desktop"] == "pending":
                    pending.append((key, hit, f'{item["label"]} reached {price_text(hit["value"], item["unit"])}. '
                                              f'Target {price_text(target, item["unit"])}.'))
            if before != self.items:
                try:
                    self._save()
                except OSError:
                    self.items = before
                    return
        for key, hit, text in pending:
            sent = self.notify(text)
            with self.lock:
                if self.items.get(key, {}).get("hit") is hit:
                    hit["desktop"] = "sent" if sent else "failed"
                    try:
                        self._save()
                    except OSError:
                        pass

    def monitor(self, feed, stop):
        while not stop.is_set():
            self.evaluate(feed.snapshot())
            stop.wait(.75)
