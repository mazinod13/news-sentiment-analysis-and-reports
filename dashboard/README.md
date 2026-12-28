# News Desk

A browser dashboard over the read-only API ([API.md](../API.md)). Plain HTML, CSS
and JavaScript: no build step, no dependencies, nothing to install.

## Run it

The quickest way: `serve.py` serves the page and passes API calls through to
the real API, so page and API share one origin and the API needs no CORS
change.

```bash
python dashboard/serve.py --api http://192.168.1.220:8000 --port 6789
```

Open `http://127.0.0.1:6789` and, under **API settings**, set the base URL to
that same address, `http://127.0.0.1:6789`. Add `--bind 0.0.0.0` to let other
machines open it.

### Without the proxy

Serve this folder over HTTP (opening `index.html` from disk will not work: the
browser then sends `Origin: null`, which the API will not allow).

```bash
python -m http.server 8080 -d dashboard
```

Then tell the API to accept that origin, in `.env`, and restart the `api` service:

```bash
API_CORS_ORIGINS=http://192.168.1.20:8080
```

Open `http://192.168.1.20:8080`. By default the page looks for the API on port
8000 of the host it was loaded from; change that, or enter an API key, under
**API settings**. Both are stored in that browser only, never in the files.

## Public demo

[https://mazinod13.github.io/news-sentiment-analysis-and-reports/](https://mazinod13.github.io/news-sentiment-analysis-and-reports/) serves this folder from GitHub Pages
(`.github/workflows/pages.yml`, run on every push to `main` that touches
`dashboard/`). An HTTPS page cannot call an `http://` API on the LAN, so on
`*.github.io` the page uses demo mode: it loads `demo/data.json` and answers
the API calls it would make (articles, filters, paging, stats, sources) in the
browser. The clock is the time the snapshot was taken, so "24 h" means the
24 hours before it.

Demo mode can be switched on anywhere under **API settings**, and switched off
there to point a github.io copy at a real HTTPS API.

The page never calls an API there: the committed `demo/data.json` is its only
data. That file holds a rolling **7 days** of articles (titles, feed summaries
cut to 280 characters, grades, keywords, images and links, but no scraped
article text), about 3,700 articles and 6 MB (1 MB compressed in transit).

### How the snapshot stays current

The same workflow refreshes it every 6 hours, using only this repository's own
code on GitHub's runner, with no connection to your network:

1. start a throwaway MySQL 8 container and load the database saved by the
   previous run (from the Actions cache), or start empty;
2. `python -m app.main ingest --due`, then `analyse --missing` and `cluster`:
   the normal pipeline, fetching only what is new;
3. delete articles older than 10 days and save the database for the next run;
4. serve the API on the runner and run `scripts/export_demo.py` against it,
   which merges the last 7 days into `demo/data.json` and drops older articles;
5. commit the file to `main` as `github-actions[bot]` and redeploy.

Actions → Pages → **Run workflow** refreshes it now. The first run, or any run
after the cache has expired (7 days without a run), starts from an empty
database and takes longer. Outlets that refuse requests from GitHub's servers
are skipped with a warning; the rest still refresh.

The file is written one article per line, so each refresh is a small diff.

To refresh it from a running API by hand instead:

```bash
python scripts/export_demo.py --api http://192.168.1.220:8000
```

**One-time setup:** in the GitHub repository, open Settings → Pages and set
Source to **GitHub Actions**.

## What it does

- **Filters**: published window (24 h, 7 days, 30 days, all, or a date range in
  Nepal time), grade (A–F, any combination), type, language and source. These
  run on the API, and the URL keeps them, so a filtered view can be bookmarked
  or sent to someone.
- **Search** matches headlines, summaries, outlets and keywords in the articles
  already loaded. While a search is active, it pages back automatically for
  up to ten pages.
- **Expand a row** for the lead image, the opening of the article text the
  scraper took from the source page, the terms behind the grade, and a link
  to the original.
- The header line counts articles by grade for the window; click a grade to
  filter to it.

Keyboard: `/` jumps to search, `Esc` closes an expanded row.

## Notes

- The snippet comes from the API (`/api/v1/articles/{id}`), not from the news
  site. Browsers block a page from reading other sites, so the text shown is
  what was collected. Where the scraper got no body, the feed summary is shown
  and labelled as such.
- Lead images load straight from the outlets. A few block hot-linking; those
  images are hidden rather than shown broken.
- `/stats` covers at most 90 days, so "All" shows counts for the last 90 days.
