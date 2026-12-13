"""The moon hub, as served: its first line names the next full and new moon, and its table starts there.

The hub's heading asks "when is the next full moon?". The page is static build output and must not
depend on the day it was built, so the build (app/scripts/build-moon-pages.mjs) leaves an empty slot
under the heading and writes hub-answers.json: per language, the finished sentence for every stretch
between two lunations. Serving the page fills the slot with the sentence for the current stretch and
drops the table rows of lunations that have already happened, so a search engine (and a visitor
without JavaScript) reads the answer itself instead of a list that opens with last month.
"""
import re
from datetime import datetime, timezone
from typing import Mapping, Optional

_ROW = re.compile(r'\n[ \t]*<tr data-utc="([^"]+)">.*?</tr>', re.S)


def _utc_stamp(now: datetime) -> str:
    return now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def current_answer(manifest: Mapping, locale: str, now: datetime) -> Optional[str]:
    """The answer sentence (HTML from the build) for the stretch that contains `now`, if the table reaches that far."""
    stamp = _utc_stamp(now)
    for entry in manifest.get("answers", {}).get(locale, ()):
        if entry["until"] > stamp:
            return entry["html"]
    return None


def render_hub(html: str, locale: str, manifest: Optional[Mapping], now: datetime) -> str:
    """Fill the answer slot and start the lunation table at the next lunation. Without a manifest the page stays as built."""
    if not manifest:
        return html
    answer = current_answer(manifest, locale, now)
    slot = manifest.get("slot")
    if answer and slot and slot in html:
        html = html.replace(slot, slot.replace(" hidden>", f">{answer}"), 1)
    stamp = _utc_stamp(now)
    if any(utc > stamp for utc in _ROW.findall(html)):
        html = _ROW.sub(lambda row: row.group(0) if row.group(1) > stamp else "", html)
    return html
