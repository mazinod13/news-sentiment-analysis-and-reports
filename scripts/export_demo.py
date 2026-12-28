#!/usr/bin/env python
"""Update the dashboard's public demo snapshot from a running API.

    python scripts/export_demo.py --api http://127.0.0.1:8000
    python scripts/export_demo.py --api http://127.0.0.1:8000 --days 3

The GitHub Pages copy of the dashboard never calls an API: it reads only the
committed file dashboard/demo/data.json. The Pages workflow keeps that file
current by itself: every 6 hours it scrapes the sources into a throwaway MySQL
on the runner, serves this project's API there, runs this script against it
and commits the result (.github/workflows/pages.yml). It also works by hand
against any running API.

The file holds a rolling window, the last 7 days by default. Each run adds the
articles published in that window, keeps the ones already stored that are
still inside it, and drops anything older. Run it as often or as rarely as you
like; the demo shows whatever window the file covers.

The snapshot is published, so it carries headlines, feed summaries cut to a
teaser, links, grades and image URLs -- never the scraped article bodies.
Standard library only; reads the API and writes that one file.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "dashboard" / "demo" / "data.json"
PAGE = 200            # the API's default API_MAX_LIMIT
DAYS = 7              # the rolling window the file keeps
SUMMARY_CHARS = 280   # a teaser, not a reprint
KEYWORDS = 6
MATCHED_TERMS = 10

ARTICLE_FIELDS = (
    "id", "source_id", "url", "title", "author", "lang", "category", "image_url",
    "published_at", "published_estimated", "fetched_at", "story_id",
)
SOURCE_FIELDS = ("id", "name", "homepage", "method", "lang", "category", "active", "section_of")


def get(api: str, path: str, key: str | None, **params) -> dict:
    query = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    request = urllib.request.Request(f"{api}{path}{'?' + query if query else ''}")
    if key:
        request.add_header("X-API-Key", key)
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def teaser(text: str | None) -> str:
    text = " ".join((text or "").split())
    if len(text) <= SUMMARY_CHARS:
        return text
    cut = text[:SUMMARY_CHARS]
    return cut[: cut.rfind(" ")].rstrip(" ,;:-") + " …" if " " in cut else cut + " …"


def slim(article: dict) -> dict:
    out = {field: article.get(field) for field in ARTICLE_FIELDS}
    out["summary"] = teaser(article.get("summary"))
    if criticality := article.get("criticality"):
        out["criticality"] = {
            "grade": criticality["grade"],
            "score": criticality["score"],
            "dampened": criticality.get("dampened", False),
            "keywords": (criticality.get("keywords") or [])[:KEYWORDS],
            "matched_terms": (criticality.get("matched_terms") or [])[:MATCHED_TERMS],
        }
    else:
        out["criticality"] = None
    return out


def stamp(article: dict) -> datetime | None:
    """When the article was published (or, failing that, collected), in UTC."""
    value = article.get("published_at") or article.get("fetched_at")
    if not value:
        return None
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def stored(path: Path) -> list[dict]:
    """Articles already in the snapshot file, or none if there is no usable file."""
    try:
        return json.loads(path.read_text(encoding="utf-8"))["items"]
    except (OSError, ValueError, KeyError, TypeError):
        return []


def dump(snapshot: dict) -> str:
    """Compact JSON with one article per line, so git stores each refresh as a
    small delta and a diff shows which articles came and went."""
    one = {"ensure_ascii": False, "separators": (",", ":")}
    items = ",\n".join(json.dumps(a, **one) for a in snapshot["items"])
    head = json.dumps({**snapshot, "items": "\0"}, **one)
    return head.replace('"\\u0000"', "[\n" + items + "\n]", 1) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--api", required=True, help="API base URL, e.g. http://192.168.1.220:8000")
    parser.add_argument("--days", type=float, default=DAYS,
                        help=f"rolling window to keep, in days (default {DAYS})")
    parser.add_argument("--key", default=os.environ.get("DEMO_API_KEY") or None,
                        help="X-API-Key, if the API requires one (default: $DEMO_API_KEY)")
    parser.add_argument("--out", type=Path, default=OUT)
    args = parser.parse_args()
    api = args.api.rstrip("/")

    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(days=args.days)

    fresh: list[dict] = []
    before = None
    while True:
        page = get(api, "/api/v1/articles", args.key, limit=PAGE, before=before,
                   since=cutoff.isoformat(timespec="seconds"))
        fresh.extend(slim(a) for a in page["items"])
        before = page.get("next_cursor")
        if before is None:
            break

    if not fresh:
        print("the API returned no articles for the window; file left as it was",
              file=sys.stderr)
        return 1

    # New copies win (grades and story ids can change); older stored ones stay
    # while they are inside the window. Matched by URL, because ids belong to
    # the database they came from: if that database is rebuilt (the Pages
    # workflow's cache expiring), ids restart, and a stored article whose id
    # now names a different one is dropped rather than shown twice.
    old = stored(args.out)
    fresh_urls = {a["url"] for a in fresh}
    fresh_ids = {a["id"] for a in fresh}
    carried = [a for a in old if a["url"] not in fresh_urls and a["id"] not in fresh_ids]
    merged = carried + fresh
    items = sorted((a for a in merged if (t := stamp(a)) and t >= cutoff),
                   key=lambda a: a["id"], reverse=True)
    kept_before = len(old)
    dropped = len(merged) - len(items)

    sources = [{f: s.get(f) for f in SOURCE_FIELDS}
               for s in get(api, "/api/v1/sources", args.key)["items"]]

    snapshot = {
        "generated_at": now.isoformat(timespec="seconds"),
        "window_days": args.days,
        "note": "Public demo: headlines, summaries and links only, no article text.",
        "count": len(items),
        "items": items,
        "sources": sources,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(dump(snapshot), encoding="utf-8", newline="\n")
    size = args.out.stat().st_size / 1024
    print(f"{len(fresh)} from the API, {kept_before} already stored, {dropped} older than "
          f"{args.days:g} days dropped: wrote {len(items)} articles, {size:.0f} KB -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
