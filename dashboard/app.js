/* News Desk: a client for the read-only news API (see API.md).
 *
 * Speed comes from doing less, not from cleverness:
 *   - grade, type, language, source and dates are filtered by the API, so only
 *     matching rows cross the wire; free-text search runs over loaded rows only;
 *   - responses are cached for a minute, and identical in-flight requests are
 *     shared, so flipping a filter back and forth costs nothing;
 *   - time windows are rounded to the minute so their URLs (cache keys) repeat;
 *   - no X-API-Key header unless one is configured: a custom header forces a
 *     CORS preflight round trip on every request;
 *   - an article's full text is prefetched when the pointer rests on its row,
 *     so expanding it is usually instant;
 *   - rows are built from <template> clones into one fragment per page, and
 *     search hides rows rather than re-rendering them.
 *
 * Demo mode (the GitHub Pages copy, or "demo" as the base URL) answers the
 * same calls from demo/data.json, a published snapshot written by
 * scripts/export_demo.py, filtered here with the API's own rules. Its clock is
 * the snapshot's, so "last 24 h" still means something as the snapshot ages.
 *
 * All API text goes in through textContent, never innerHTML.
 */
"use strict";

const PAGE_SIZE = 100;
const CACHE_TTL = 60_000;
const SEARCH_AUTOLOAD_PAGES = 10;   // while searching, stop auto-paging after this many
const STATS_MAX_HOURS = 24 * 90;    // the API's ceiling for /stats
const GRADES = ["A", "B", "C", "D", "E", "F"];
const RANGES = { "24h": 24, "7d": 24 * 7, "30d": 24 * 30 };
const FALLBACK_CATEGORIES = ["news", "economic", "govt", "disaster", "social", "sports", "entertainment"];
const LANG_NAMES = { ne: "Nepali", en: "English" };

const $ = (sel, root = document) => root.querySelector(sel);

/* --- persistence ---------------------------------------------------------- */

const store = {
  get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch { /* private mode or blocked storage: settings last for this visit */ }
  },
};

const DEMO = "demo";

function defaultBase() {
  const { protocol, hostname } = location;
  // A public copy (GitHub Pages) can never reach a LAN API: open on the snapshot.
  if (hostname.endsWith(".github.io")) return DEMO;
  return protocol.startsWith("http") && hostname ? `${protocol}//${hostname}:8000` : "http://localhost:8000";
}

const config = {
  base: store.get("newsdesk.base") || defaultBase(),
  key: store.get("newsdesk.key") || "",
};

/* --- API client ----------------------------------------------------------- */

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const cache = new Map();   // url -> { at, promise, signal }

function apiUrl(path, params = {}) {
  let url;
  try {
    url = new URL(path, config.base.replace(/\/+$/, "") + "/");
  } catch {
    throw new ApiError(`"${config.base}" is not a valid API address. Fix it in API settings.`, 400);
  }
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  }
  return url.href;
}

function api(path, params, { signal, ttl = CACHE_TTL } = {}) {
  if (isDemo()) return demoApi(path, params);
  const url = apiUrl(path, params);
  const hit = cache.get(url);
  // A request whose caller has since aborted is about to reject: never hand it
  // to the next caller, who asked for the same URL after the abort.
  if (hit && !hit.signal?.aborted && Date.now() - hit.at < ttl) return hit.promise;

  const headers = config.key ? { "X-API-Key": config.key } : undefined;
  const promise = fetch(url, { headers, signal })
    .catch((err) => {
      if (err.name === "AbortError") throw err;
      throw new ApiError(`Can't reach the API at ${config.base}.`, 0);
    })
    .then(async (res) => {
      if (res.ok) return res.json();
      let message = `The API answered ${res.status}.`;
      try { message = (await res.json()).error || message; } catch { /* not JSON */ }
      throw new ApiError(message, res.status);
    });

  const entry = { at: Date.now(), promise, signal };
  cache.set(url, entry);
  promise.catch(() => {   // never cache a failure or an abort
    if (cache.get(url) === entry) cache.delete(url);
  });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return promise;
}

/* --- demo snapshot, served as if it were the API ---------------------------- */

const isDemo = () => config.base === DEMO;
let demoLoad = null;   // promise of the parsed snapshot
let demoAt = null;     // the snapshot's "now", in ms
let demoCount = 0;
let demoDays = 0;     // the window the snapshot covers, 0 if the file does not say

function loadDemo() {
  demoLoad ??= fetch("demo/data.json")
    .then((res) => {
      if (!res.ok) throw new ApiError("The demo snapshot (demo/data.json) is missing.", res.status);
      return res.json();
    })
    .then((data) => {
      data.byId = new Map(data.items.map((a) => [a.id, a]));
      data.items.sort((a, b) => b.id - a.id);
      demoAt = Date.parse(data.generated_at);
      demoCount = data.items.length;
      demoDays = Number(data.window_days) || 0;
      return data;
    })
    .catch((err) => {
      demoLoad = null;
      throw err instanceof ApiError ? err : new ApiError("Couldn't load the demo snapshot.", 0);
    });
  return demoLoad;
}

function nowMs() {
  return isDemo() && demoAt ? demoAt : Date.now();
}

const csvSet = (raw, upper = false) =>
  raw ? new Set(String(raw).split(",").map((v) => (upper ? v.trim().toUpperCase() : v.trim())).filter(Boolean)) : null;

async function demoApi(path, p = {}) {
  const data = await loadDemo();
  if (path === "/healthz") return { status: "ok", database: "ok" };
  if (path === "/api/v1/sources") return { count: data.sources.length, items: data.sources };

  const one = path.match(/^\/api\/v1\/articles\/(\d+)$/);
  if (one) {
    const a = data.byId.get(Number(one[1]));
    if (!a) throw new ApiError(`no article with id ${one[1]}`, 404);
    return a;
  }

  if (path === "/api/v1/stats") {
    const since = demoAt - Number(p.hours || 24) * 3_600_000;
    const rows = data.items.filter((a) => Date.parse(a.published_at) >= since);
    const byGrade = {};
    const bySource = new Map();
    for (const a of rows) {
      const g = a.criticality?.grade;
      if (g) byGrade[g] = (byGrade[g] || 0) + 1;
      bySource.set(a.source_id, (bySource.get(a.source_id) || 0) + 1);
    }
    return {
      window_hours: Number(p.hours || 24),
      since: new Date(since).toISOString(),
      articles: rows.length,
      stories: new Set(rows.map((a) => a.story_id).filter((s) => s != null)).size,
      by_grade: byGrade,
      by_source: [...bySource].sort((x, y) => y[1] - x[1]).map(([source_id, articles]) => ({ source_id, articles })),
    };
  }

  if (path === "/api/v1/articles") {
    const grades = csvSet(p.grade, true);
    const sources = csvSet(p.source);
    const langs = csvSet(p.lang);
    const categories = csvSet(p.category);
    const since = p.since ? Date.parse(p.since) : null;
    const until = p.until ? Date.parse(p.until) : null;
    const before = p.before ? Number(p.before) : null;
    const limit = Number(p.limit || 50);
    const items = [];
    for (const a of data.items) {   // newest id first, like the API
      if (before && a.id >= before) continue;
      const t = Date.parse(a.published_at);
      if (since !== null && t < since) continue;
      if (until !== null && t >= until) continue;
      if (grades && !grades.has(a.criticality?.grade)) continue;
      if (sources && !sources.has(a.source_id)) continue;
      if (langs && !langs.has(a.lang)) continue;
      if (categories && !categories.has(a.category)) continue;
      items.push(a);
      if (items.length === limit) break;
    }
    return { count: items.length, next_cursor: items.length === limit ? items[items.length - 1].id : null, items };
  }

  throw new ApiError(`The demo snapshot has no ${path}.`, 404);
}

/* --- formatting ----------------------------------------------------------- */

const fmtShort = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kathmandu", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const fmtLong = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kathmandu", weekday: "short", day: "numeric", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const fmtNum = new Intl.NumberFormat("en-US");

function safeHttpUrl(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

function npDateToUtc(dateStr, addDays = 0) {
  // A calendar date picked in the form means midnight in Nepal, not UTC.
  const d = new Date(`${dateStr}T00:00:00+05:45`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + addDays);
  return d;
}

/* --- filter state, mirrored in the URL hash -------------------------------- */

const DEFAULT_STATE = { range: "7d", from: "", to: "", grades: [], category: "", lang: "", source: "", q: "" };
let state = readHash();

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const range = p.get("range");
  return {
    range: range && (range in RANGES || range === "all" || range === "custom") ? range : DEFAULT_STATE.range,
    from: p.get("from") || "",
    to: p.get("to") || "",
    grades: (p.get("grade") || "").split(",").map((g) => g.trim().toUpperCase()).filter((g) => GRADES.includes(g)),
    category: p.get("type") || "",
    lang: p.get("lang") || "",
    source: p.get("source") || "",
    q: p.get("q") || "",
  };
}

function writeHash() {
  const p = new URLSearchParams();
  if (state.range !== DEFAULT_STATE.range) p.set("range", state.range);
  if (state.range === "custom") {
    if (state.from) p.set("from", state.from);
    if (state.to) p.set("to", state.to);
  }
  if (state.grades.length) p.set("grade", state.grades.join(","));
  if (state.category) p.set("type", state.category);
  if (state.lang) p.set("lang", state.lang);
  if (state.source) p.set("source", state.source);
  if (state.q) p.set("q", state.q);
  const hash = p.toString();
  history.replaceState(null, "", hash ? `#${hash}` : location.pathname + location.search);
}

function timeWindow() {
  // Rounded to the minute so repeated queries share a URL, and so a cache key.
  const now = Math.floor(nowMs() / 60_000) * 60_000;
  if (state.range in RANGES) return { since: new Date(now - RANGES[state.range] * 3_600_000), until: null };
  if (state.range === "custom") {
    return {
      since: state.from ? npDateToUtc(state.from) : null,
      until: state.to ? npDateToUtc(state.to, 1) : null,   // "to" is inclusive of that whole day
    };
  }
  return { since: null, until: null };
}

function articleParams() {
  const { since, until } = timeWindow();
  return {
    limit: PAGE_SIZE,
    since: since?.toISOString(),
    until: until?.toISOString(),
    grade: state.grades.join(","),
    category: state.category,
    lang: state.lang,
    source: state.source,
  };
}

function activeFilterCount() {
  return (state.range !== DEFAULT_STATE.range) + (state.grades.length > 0) + !!state.category + !!state.lang + !!state.source;
}

/* --- DOM handles ---------------------------------------------------------- */

const el = {
  form: $("#filters"),
  q: $("#q"),
  rows: $("#rows"),
  rowTpl: $("#row-tpl"),
  detailTpl: $("#detail-tpl"),
  stats: $("#stats"),
  conn: $("#conn"),
  count: $("#result-count"),
  notice: $("#notice"),
  noticeMsg: $("#notice-msg"),
  noticeAction: $("#notice-action"),
  empty: $("#empty"),
  emptyHint: $("#empty-hint"),
  footStatus: $("#foot-status"),
  more: $("#more"),
  sentinel: $("#sentinel"),
  category: $("#category"),
  source: $("#source"),
  gradeBoxes: $("#grade-boxes"),
  rangeCustom: $("#range-custom"),
  filterCount: $("#filter-count"),
  toggleFilters: $("#toggle-filters"),
  settings: $("#settings"),
  settingsForm: $("#settings-form"),
  toolbar: $("#filters"),
  wire: $("#wire"),
  demoNote: $("#demo-note"),
};

/* --- list state ----------------------------------------------------------- */

// One run per filter combination; reload() replaces it, and a response that
// arrives for a replaced run is dropped.
let list = newList();
const articlesById = new Map();   // id -> list item
const haystacks = new Map();      // id -> lowercased searchable text

function newList() {
  return { cursor: null, done: false, loading: false, ctrl: new AbortController(), loaded: 0, autoPages: 0 };
}

/* --- rows ----------------------------------------------------------------- */

function buildRow(a) {
  const tr = el.rowTpl.content.firstElementChild.cloneNode(true);
  const grade = a.criticality?.grade || null;
  tr.dataset.id = a.id;
  if (grade) tr.dataset.grade = grade;
  if (!grade || grade === "F") tr.classList.add("is-quiet");

  const toggle = tr.querySelector(".toggle");
  toggle.setAttribute("aria-controls", `detail-${a.id}`);
  toggle.firstElementChild.textContent = `Show details: ${a.title || "untitled"}`;

  const g = tr.querySelector(".grade");
  g.textContent = grade || "–";
  g.title = grade ? `Grade ${grade} · score ${a.criticality.score}` : "Not graded yet";

  const link = tr.querySelector(".headline");
  link.textContent = a.title || "(untitled)";
  const href = safeHttpUrl(a.url);
  if (href) link.href = href;
  else link.removeAttribute("href");

  tr.querySelector(".dek").textContent = a.summary || "";

  const src = tr.querySelector(".c-source");
  src.textContent = a.source_id || "";
  src.title = a.source_id || "";

  tr.querySelector(".c-type").textContent = a.category || "";

  const time = tr.querySelector("time");
  if (a.published_at) {
    const d = new Date(a.published_at);
    time.dateTime = a.published_at;
    time.textContent = fmtShort.format(d);
    time.title = fmtLong.format(d) + (a.published_estimated ? " (estimated: first seen)" : "");
    if (a.published_estimated) {
      time.classList.add("est");
      time.textContent = `~${time.textContent}`;
    }
  }
  return tr;
}

function appendRows(items) {
  const frag = document.createDocumentFragment();
  const q = state.q.toLowerCase();
  for (const a of items) {
    if (articlesById.has(a.id)) continue;   // a new article arriving between pages can shift one over
    articlesById.set(a.id, a);
    haystacks.set(a.id, [
      a.title, a.summary, a.source_id, a.author,
      ...(a.criticality?.keywords || []).map((k) => k.text),
    ].filter(Boolean).join(" \u0000 ").toLowerCase());
    const tr = buildRow(a);
    if (q && !haystacks.get(a.id).includes(q)) tr.hidden = true;
    frag.append(tr);
  }
  el.rows.append(frag);
}

function showSkeleton() {
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 8; i++) {
    const tr = document.createElement("tr");
    tr.className = "row is-skeleton";
    tr.setAttribute("aria-hidden", "true");
    for (const w of [0, 14, 60 + ((i * 37) % 30), 70, 50, 60]) {
      const td = document.createElement("td");
      if (w) {
        const bar = document.createElement("span");
        bar.className = "bar";
        bar.style.width = `${w}%`;
        td.append(bar);
      }
      tr.append(td);
    }
    frag.append(tr);
  }
  el.rows.replaceChildren(frag);
}

function applySearch() {
  const q = state.q.toLowerCase();
  for (const tr of el.rows.children) {
    if (!tr.classList.contains("row")) continue;
    const match = !q || haystacks.get(Number(tr.dataset.id))?.includes(q);
    tr.hidden = !match;
    const detail = tr.nextElementSibling;
    if (detail?.classList.contains("detail")) detail.hidden = !match;
  }
  updateStatus();
}

/* --- loading -------------------------------------------------------------- */

async function reload() {
  list.ctrl.abort();
  list = newList();
  articlesById.clear();
  haystacks.clear();
  hideNotice();
  showSkeleton();
  updateStatus();
  if (isDemo()) {
    // The time window is relative to the snapshot, so its clock must be known first.
    const run = list;
    try {
      await loadDemo();
    } catch (err) {
      if (run === list) {
        el.rows.replaceChildren();
        showError(err);
      }
      return;
    }
    if (run !== list) return;
    showDemoNote();
  } else {
    el.demoNote.hidden = true;
  }
  loadStats();
  await loadMore();
}

const fmtDay = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kathmandu", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function showDemoNote() {
  const count = document.createElement("b");
  count.textContent = fmtNum.format(demoCount);
  el.demoNote.replaceChildren(
    "Demo snapshot: ", count,
    (demoDays ? ` articles from the ${demoDays} days to ` : " articles, taken ")
    + `${fmtDay.format(demoAt)} NPT. Headlines and summaries only; follow a headline for the full story.`,
  );
  el.demoNote.hidden = false;
}

async function loadMore() {
  if (list.loading || list.done) return;
  const run = list;
  run.loading = true;
  updateStatus();
  try {
    const data = await api("/api/v1/articles", { ...articleParams(), before: run.cursor }, { signal: run.ctrl.signal });
    if (run !== list) return;
    if (run.loaded === 0) el.rows.replaceChildren();
    appendRows(data.items || []);
    run.loaded += (data.items || []).length;
    run.cursor = data.next_cursor ?? null;
    run.done = run.cursor === null;
    setConn(true);
  } catch (err) {
    if (err.name === "AbortError" || run !== list) return;
    if (run.loaded === 0) el.rows.replaceChildren();
    showError(err);
  } finally {
    if (run === list) {
      run.loading = false;
      updateStatus();
      requestAnimationFrame(continueIfVisible);
    }
  }
}

function continueIfVisible() {
  // The observer only fires on changes; after a short page the sentinel can sit
  // in view without firing again, so check by hand.
  if (list.done || list.loading || !el.notice.hidden) return;
  const rect = el.sentinel.getBoundingClientRect();
  if (rect.top > window.innerHeight + 800) return;
  if (state.q) {
    if (list.autoPages >= SEARCH_AUTOLOAD_PAGES) return;
    list.autoPages += 1;
  }
  loadMore();
}

new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting)) continueIfVisible();
}, { rootMargin: "800px 0px" }).observe(el.sentinel);

function updateStatus() {
  const loaded = articlesById.size;
  let visible = loaded;
  if (state.q) {
    visible = 0;
    for (const tr of el.rows.children) if (tr.classList.contains("row") && !tr.hidden) visible += 1;
  }

  const firstLoad = list.loading && loaded === 0;
  el.count.textContent = firstLoad
    ? "Loading articles…"
    : state.q
      ? `${fmtNum.format(visible)} of ${fmtNum.format(loaded)} loaded articles match “${state.q}”`
      // The API pages by id, i.e. in the order articles were collected, which
      // is close to but not exactly publish order.
      : `${fmtNum.format(loaded)} article${loaded === 1 ? "" : "s"}${list.done ? "" : " loaded"}, latest collected first`;

  const failed = !el.notice.hidden;
  el.empty.hidden = firstLoad || failed || visible > 0 || list.loading || (!list.done && !state.q);
  if (!el.empty.hidden) {
    el.emptyHint.textContent = state.q && !list.done
      ? `Search only covers loaded articles (${fmtNum.format(loaded)} so far). Load more to search further back.`
      : activeFilterCount() || state.q ? "Try a wider date range or fewer filters." : "Nothing has been collected yet.";
  }

  el.more.hidden = list.done || failed || firstLoad;
  el.more.disabled = list.loading;
  el.more.textContent = list.loading ? "Loading…" : `Load ${PAGE_SIZE} more`;
  el.footStatus.textContent = !failed && list.done && loaded ? "End of results." : "";

  const n = activeFilterCount();
  el.filterCount.textContent = n ? ` · ${n}` : "";
}

/* --- header stats ---------------------------------------------------------- */

async function loadStats() {
  const { since, until } = timeWindow();
  const run = list;
  if (until) {
    el.stats.textContent = "Counts are not available for a closed date range.";
    return;
  }
  const hours = since
    ? Math.min(STATS_MAX_HOURS, Math.max(1, Math.ceil((nowMs() - since.getTime()) / 3_600_000)))
    : STATS_MAX_HOURS;
  try {
    const s = await api("/api/v1/stats", { hours }, { signal: run.ctrl.signal });
    if (run !== list) return;
    renderStats(s, since ? null : "last 90 days");
  } catch (err) {
    if (err.name !== "AbortError" && run === list) el.stats.textContent = "";
  }
}

function renderStats(s, label) {
  const frag = document.createDocumentFragment();
  const b = document.createElement("b");
  b.textContent = fmtNum.format(s.articles ?? 0);
  frag.append(b, ` articles · ${fmtNum.format(s.stories ?? 0)} stories · ${fmtNum.format((s.by_source || []).length)} sources`);
  frag.append(label ? ` · ${label}` : " in this window");
  frag.append("  —  ");
  let graded = 0;
  GRADES.forEach((g, i) => {
    const n = s.by_grade?.[g] ?? 0;
    graded += n;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "stat-grade";
    btn.dataset.grade = g;
    btn.textContent = `${g} ${fmtNum.format(n)}`;
    btn.title = `Show only grade ${g}`;
    frag.append(i ? " " : "", btn);
  });
  const ungraded = (s.articles ?? 0) - graded;
  if (ungraded > 0) frag.append(` · ${fmtNum.format(ungraded)} not yet graded`);
  el.stats.replaceChildren(frag);
}

/* --- details (the expanded row) -------------------------------------------- */

const prefetchTimers = new WeakMap();

function getArticle(id) {
  return api(`/api/v1/articles/${id}`, {}, { ttl: 10 * 60_000 });
}

function snippetParagraphs(body, max = 700) {
  const paras = body.split(/\n{2,}|\r\n\r\n/).map((p) => p.trim()).filter(Boolean);
  const out = [];
  let used = 0;
  for (const p of paras) {
    if (used >= max) break;
    const room = max - used;
    if (p.length > room) {
      const cut = p.slice(0, room);
      out.push(cut.slice(0, Math.max(cut.lastIndexOf(" "), room * 0.6)).trimEnd() + " …");
      used = max;
      break;
    }
    out.push(p);
    used += p.length;
  }
  return { paras: out, truncated: used >= max };
}

function metaRow(dl, label, value) {
  if (value === null || value === undefined || value === "") return;
  const dt = document.createElement("dt");
  dt.textContent = label;
  const dd = document.createElement("dd");
  if (value instanceof Node) dd.append(value);
  else dd.textContent = value;
  dl.append(dt, dd);
}

function fillDetail(detail, a, full) {
  const fig = detail.querySelector(".detail__fig");
  const img = fig.querySelector("img");
  const imgUrl = safeHttpUrl(a.image_url);
  if (imgUrl && !img.src) {
    img.addEventListener("error", () => { fig.hidden = true; }, { once: true });
    img.src = imgUrl;
    fig.hidden = false;
  }

  const snippet = detail.querySelector(".snippet");
  snippet.removeAttribute("aria-busy");
  const body = (full?.body || "").trim();
  const text = body || (a.summary || "").trim();
  if (full === undefined) {
    // still loading; keep the placeholder
  } else if (text) {
    const { paras } = snippetParagraphs(text);
    snippet.replaceChildren(...paras.map((t) => {
      const p = document.createElement("p");
      p.textContent = t;
      return p;
    }));
    if (!body) {
      const note = document.createElement("p");
      note.className = "snippet__none";
      note.textContent = isDemo()
        ? "The public demo carries summaries only; the link below has the full story."
        : "No article text was extracted; this is the feed summary.";
      snippet.append(note);
    }
  } else {
    const p = document.createElement("p");
    p.className = "snippet__none";
    p.textContent = "No article text was extracted for this story.";
    snippet.replaceChildren(p);
  }

  const read = detail.querySelector(".readlink");
  const href = safeHttpUrl(a.url);
  if (href) {
    read.href = href;
    read.textContent = `Read the full article at ${hostOf(href)} ↗`;
  } else {
    read.hidden = true;
  }

  const dl = detail.querySelector(".detail__meta");
  dl.replaceChildren();
  const c = (full || a).criticality;
  if (c) {
    const g = document.createElement("span");
    g.className = "grade";
    g.dataset.grade = c.grade;
    g.textContent = c.grade;
    const wrap = document.createElement("span");
    wrap.append(g, ` · score ${c.score}${c.dampened ? " · dampened (prevention/awareness)" : ""}`);
    metaRow(dl, "Grade", wrap);
    if (c.matched_terms?.length) {
      const ul = document.createElement("ul");
      ul.className = "terms";
      for (const t of c.matched_terms) {
        const li = document.createElement("li");
        const tier = document.createElement("span");
        tier.className = "tier";
        tier.textContent = ` ${t.tier} +${t.points}`;
        li.append(`${t.term} ×${t.count}`, tier);
        ul.append(li);
      }
      metaRow(dl, "Matched", ul);
    }
    if (c.keywords?.length) metaRow(dl, "Keywords", c.keywords.slice(0, 8).map((k) => k.text).join(", "));
  } else {
    metaRow(dl, "Grade", "Not graded yet");
  }
  metaRow(dl, "Source", a.source_id);
  metaRow(dl, "Author", a.author);
  metaRow(dl, "Language", LANG_NAMES[a.lang] || a.lang);
  metaRow(dl, "Type", a.category);
  if (a.published_at) {
    metaRow(dl, "Published", fmtLong.format(new Date(a.published_at)) + (a.published_estimated ? " (estimated)" : ""));
  }
  if (a.fetched_at) metaRow(dl, "Collected", fmtLong.format(new Date(a.fetched_at)));
  if (a.story_id != null) metaRow(dl, "Story", `#${a.story_id}`);
}

async function toggleRow(tr, focusToggle = false) {
  const id = Number(tr.dataset.id);
  const a = articlesById.get(id);
  const toggle = tr.querySelector(".toggle");
  const open = toggle.getAttribute("aria-expanded") === "true";
  const next = tr.nextElementSibling;

  if (open) {
    toggle.setAttribute("aria-expanded", "false");
    toggle.firstElementChild.textContent = `Show details: ${a.title || "untitled"}`;
    tr.classList.remove("is-open");
    if (next?.classList.contains("detail")) next.remove();
    if (focusToggle) toggle.focus();
    return;
  }

  toggle.setAttribute("aria-expanded", "true");
  toggle.firstElementChild.textContent = `Hide details: ${a.title || "untitled"}`;
  tr.classList.add("is-open");
  const detail = el.detailTpl.content.firstElementChild.cloneNode(true);
  detail.id = `detail-${id}`;
  tr.after(detail);
  fillDetail(detail, a, undefined);

  try {
    const full = await getArticle(id);
    if (detail.isConnected) fillDetail(detail, a, full);
  } catch (err) {
    if (!detail.isConnected) return;
    fillDetail(detail, a, null);
    const p = document.createElement("p");
    p.className = "snippet__none";
    p.textContent = `Couldn't load the full text: ${err.message}`;
    detail.querySelector(".snippet").append(p);
  }
}

/* --- notices and connection ------------------------------------------------ */

function setConn(ok, text) {
  el.conn.dataset.state = ok ? (isDemo() ? "demo" : "ok") : "down";
  el.conn.textContent = text || (ok ? (isDemo() ? "Demo snapshot" : hostOf(config.base) || "Connected") : "Offline");
  el.conn.title = isDemo() ? "Reading demo/data.json, not a live API" : config.base;
}

function showNotice(message, actionLabel, action) {
  el.noticeMsg.replaceChildren(...[].concat(message));
  el.noticeAction.textContent = actionLabel;
  el.noticeAction.onclick = action;
  el.notice.hidden = false;
}

function hideNotice() {
  el.notice.hidden = true;
}

function code(text) {
  const c = document.createElement("code");
  c.textContent = text;
  return c;
}

function showError(err) {
  if (err.status === 401) {
    setConn(false, "Key required");
    showNotice("This API requires a key. Add one in API settings.", "Open settings", openSettings);
  } else if (err.status === 0 && location.protocol === "https:" && /^http:/i.test(config.base)) {
    // Mixed content: the browser refuses before any request leaves.
    setConn(false);
    showNotice([
      "This page is served over HTTPS, so the browser blocks calls to an ", code("http://"),
      " API such as ", code(config.base), ". Use the demo snapshot here, or run the dashboard "
      + "on your network with ", code("dashboard/serve.py"), ".",
    ], "Use demo snapshot", () => useBase(DEMO));
  } else if (err.status === 0 && isDemo()) {
    setConn(false);
    showNotice(err.message, "Retry", () => reload());
  } else if (err.status === 0) {
    setConn(false);
    showNotice([
      `${err.message} Check that it is running and that `, code("API_CORS_ORIGINS"),
      " includes ", code(location.origin === "null" ? "the page's origin (serve this folder over http, not file://)" : location.origin), ".",
    ], "Retry", () => { cache.clear(); reload(); });
  } else {
    showNotice(err.message, "Retry", () => { cache.clear(); reload(); });
  }
  updateStatus();
}

async function checkHealth() {
  try {
    const h = await api("/healthz", {}, { ttl: 0 });
    setConn(h.status === "ok", h.status === "ok" ? undefined : "Database down");
  } catch (err) {
    if (err.status === 503) setConn(false, "Database down");
    else if (err.status !== undefined) setConn(false);
  }
}

/* --- filter options -------------------------------------------------------- */

function buildGradeBoxes() {
  const frag = document.createDocumentFragment();
  for (const g of GRADES) {
    const label = document.createElement("label");
    label.dataset.grade = g;
    label.title = `Grade ${g}`;
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = "grade";
    input.value = g;
    input.setAttribute("aria-label", `Grade ${g}`);
    const span = document.createElement("span");
    span.textContent = g;
    label.append(input, span);
    frag.append(label);
  }
  el.gradeBoxes.replaceChildren(frag);
}

function fillSelect(select, options, keepFirst = true) {
  const first = keepFirst ? select.firstElementChild : null;
  const frag = document.createDocumentFragment();
  if (first) frag.append(first);
  for (const { value, label } of options) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    frag.append(opt);
  }
  select.replaceChildren(frag);
}

async function loadSources() {
  let categories = FALLBACK_CATEGORIES;
  try {
    const data = await api("/api/v1/sources", {}, { ttl: 10 * 60_000 });
    const sources = (data.items || []).slice().sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
    fillSelect(el.source, sources.map((s) => ({
      value: s.id,
      label: `${s.name || s.id}${s.active === false ? " (inactive)" : ""}`,
    })));
    const seen = [...new Set(sources.map((s) => s.category).filter(Boolean))];
    if (seen.length) categories = seen.sort();
  } catch {
    /* the list endpoint will report the failure; keep the fallback types */
  }
  fillSelect(el.category, categories.map((c) => ({ value: c, label: c[0].toUpperCase() + c.slice(1) })));
  if (state.category && !categories.includes(state.category)) {
    fillSelect(el.category, [...categories, state.category].map((c) => ({ value: c, label: c })));
  }
  syncForm();
}

/* --- form <-> state -------------------------------------------------------- */

function syncForm() {
  const f = el.form.elements;
  for (const r of el.form.querySelectorAll('input[name="range"]')) r.checked = r.value === state.range;
  el.rangeCustom.hidden = state.range !== "custom";
  f.from.value = state.from;
  f.to.value = state.to;
  for (const box of el.form.querySelectorAll('input[name="grade"]')) box.checked = state.grades.includes(box.value);
  if (state.source && ![...el.source.options].some((o) => o.value === state.source)) {
    el.source.append(new Option(state.source, state.source));
  }
  f.category.value = state.category;
  f.lang.value = state.lang;
  f.source.value = state.source;
  el.q.value = state.q;
}

function readForm() {
  const f = el.form.elements;
  return {
    range: el.form.querySelector('input[name="range"]:checked')?.value || DEFAULT_STATE.range,
    from: f.from.value,
    to: f.to.value,
    grades: [...el.form.querySelectorAll('input[name="grade"]:checked')].map((b) => b.value),
    category: f.category.value,
    lang: f.lang.value,
    source: f.source.value,
    q: el.q.value.trim(),
  };
}

function onFiltersChanged() {
  const prev = state;
  state = readForm();
  el.rangeCustom.hidden = state.range !== "custom";
  writeHash();
  const serverSide = ["range", "from", "to", "category", "lang", "source"].some((k) => prev[k] !== state[k])
    || prev.grades.join() !== state.grades.join();
  if (state.range === "custom" && state.from && state.to && state.from > state.to) {
    showNotice("The start date is after the end date.", "Swap them", () => {
      [el.form.elements.from.value, el.form.elements.to.value] = [state.to, state.from];
      onFiltersChanged();
    });
    return;
  }
  if (serverSide) reload();
}

let searchTimer = 0;
el.q.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = el.q.value.trim();
    list.autoPages = 0;
    writeHash();
    applySearch();
    requestAnimationFrame(continueIfVisible);
  }, 120);
});

el.form.addEventListener("change", (e) => {
  if (e.target === el.q) return;
  onFiltersChanged();
});
el.form.addEventListener("submit", (e) => e.preventDefault());
el.form.addEventListener("reset", (e) => {
  e.preventDefault();
  resetFilters();
});

function resetFilters() {
  state = { ...DEFAULT_STATE, grades: [] };
  syncForm();
  writeHash();
  reload();
}

el.stats.addEventListener("click", (e) => {
  const btn = e.target.closest(".stat-grade");
  if (!btn) return;
  state.grades = [btn.dataset.grade];
  syncForm();
  writeHash();
  reload();
});

$("#empty-reset").addEventListener("click", resetFilters);
el.more.addEventListener("click", () => {
  list.autoPages = 0;
  loadMore();
});

el.toggleFilters.addEventListener("click", () => {
  const open = !el.toolbar.hasAttribute("data-open");
  el.toolbar.toggleAttribute("data-open", open);
  el.toggleFilters.setAttribute("aria-expanded", String(open));
  measureToolbar();
});

/* --- row interaction ------------------------------------------------------- */

el.rows.addEventListener("click", (e) => {
  const tr = e.target.closest("tr.row:not(.is-skeleton)");
  if (!tr) return;
  if (e.target.closest("a")) return;   // the headline opens the article itself
  if (!e.target.closest(".toggle") && getSelection().toString()) return;   // let people select text
  toggleRow(tr);
});

el.rows.addEventListener("pointerover", (e) => {
  const tr = e.target.closest("tr.row:not(.is-skeleton)");
  if (!tr || prefetchTimers.has(tr)) return;
  prefetchTimers.set(tr, setTimeout(() => getArticle(Number(tr.dataset.id)).catch(() => {}), 150));
});
el.rows.addEventListener("pointerout", (e) => {
  const tr = e.target.closest("tr.row");
  if (!tr || tr.contains(e.relatedTarget)) return;
  clearTimeout(prefetchTimers.get(tr));
  prefetchTimers.delete(tr);
});
el.rows.addEventListener("focusin", (e) => {
  const tr = e.target.closest("tr.row:not(.is-skeleton)");
  if (tr) getArticle(Number(tr.dataset.id)).catch(() => {});
});

el.rows.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const detail = e.target.closest("tr.detail");
  const tr = detail ? detail.previousElementSibling : e.target.closest("tr.row");
  if (tr?.classList.contains("is-open")) toggleRow(tr, true);
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return;
  e.preventDefault();
  el.q.focus();
  el.q.select();
});

/* --- settings dialog ------------------------------------------------------- */

function syncDemoBox() {
  const f = el.settingsForm.elements;
  f.base.disabled = f.demo.checked;
  f.key.disabled = f.demo.checked;
}

function openSettings() {
  const f = el.settingsForm.elements;
  f.demo.checked = isDemo();
  f.base.value = isDemo() ? "" : config.base;
  f.key.value = config.key;
  syncDemoBox();
  $("#settings-origin").textContent = location.origin === "null" ? "(serve this page over http first)" : location.origin;
  $("#settings-https").hidden = location.protocol !== "https:";
  el.settings.showModal();
}

$("#open-settings").addEventListener("click", openSettings);
el.settingsForm.elements.demo.addEventListener("change", syncDemoBox);

function useBase(base) {
  config.base = base;
  store.set("newsdesk.base", base === defaultBase() ? "" : base);
  cache.clear();
  checkHealth();
  loadSources();
  reload();
}

el.settings.addEventListener("close", () => {
  if (el.settings.returnValue !== "save") return;
  const f = el.settingsForm.elements;
  config.key = f.key.value.trim();
  store.set("newsdesk.key", config.key);
  useBase(f.demo.checked ? DEMO : f.base.value.trim().replace(/\/+$/, "") || defaultBase());
});

/* --- layout: keep the table header under the sticky toolbar ----------------- */

function measureToolbar() {
  document.documentElement.style.setProperty("--toolbar-h", `${el.toolbar.offsetHeight}px`);
}
new ResizeObserver(measureToolbar).observe(el.toolbar);

window.addEventListener("hashchange", () => {
  state = readHash();
  syncForm();
  reload();
});

/* --- start ----------------------------------------------------------------- */

buildGradeBoxes();
syncForm();
checkHealth();
loadSources();
reload();
