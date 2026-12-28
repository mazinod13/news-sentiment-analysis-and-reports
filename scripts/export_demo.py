#!/usr/bin/env python
"""Write the dashboard's public demo snapshot from a running API.

    python scripts/export_demo.py --api http://192.168.1.220:8000
    python scripts/export_demo.py --api http://192.168.1.220:8000 --count 800

The GitHub Pages copy of the dashboard cannot reach a LAN API (an HTTPS page
may not call a plain-http private address), so it reads this file instead:
dashboard/demo/data.json, the most recently collected articles.

The snapshot is published, so it carries headlines, feed summaries cut to a
teaser, links, grades and image URLs -- never the scraped article bodies.
Standard library only; reads the API, touches nothing else.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "dashboard" / "demo" / "data.json"
PAGE = 200            # the API's default API_MAX_LIMIT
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


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--api", required=True, help="API base URL, e.g. http://192.168.1.220:8000")
    parser.add_argument("--count", type=int, default=500, help="articles to include (default 500)")
    parser.add_argument("--key", help="X-API-Key, if the API requires one")
    parser.add_argument("--out", type=Path, default=OUT)
    args = parser.parse_args()
    api = args.api.rstrip("/")

    items: list[dict] = []
    before = None
    while len(items) < args.count:
        page = get(api, "/api/v1/articles", args.key,
                   limit=min(PAGE, args.count - len(items)), before=before)
        items.extend(slim(a) for a in page["items"])
        before = page.get("next_cursor")
        if before is None:
            break

    sources = [{f: s.get(f) for f in SOURCE_FIELDS}
               for s in get(api, "/api/v1/sources", args.key)["items"]]

    snapshot = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "note": "Public demo: headlines, summaries and links only, no article text.",
        "count": len(items),
        "items": items,
        "sources": sources,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")),
                        encoding="utf-8")
    size = args.out.stat().st_size / 1024
    print(f"wrote {len(items)} articles, {len(sources)} sources, {size:.0f} KB -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
