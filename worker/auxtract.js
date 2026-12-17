// Auxtract, served at /auxtract while it's being tried out on spawnbook.com (it moves to auxtract.com later).
// The game page lives in public/auxtract/. Songs are scored in the player's browser by Auxtract's answer key
// and formula (public/auxtract/machine.json), so nothing here calls an AI. This file answers:
//
//   GET  /auxtract/api/deezer?t=<title>&a=<artist>
//        The song's 30-second Deezer preview, album cover and Deezer link, or null.
//        Nothing is stored; the browser plays the preview straight from Deezer.
//   POST /auxtract/api/report   {prompt, promptId, song, artist, kind, note}
//        "We missed a song?" from the home page. Kept in the AuxReports Durable Object.
//   /admin/auxtract (in index.js, behind the admin password) lists the reports.

// ---------- a simple per-visitor limit (per Worker instance) ----------
const hits = new Map();
function limited(request, bucket, max, windowMs) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = bucket + ":" + ip, now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) for (const k of hits.keys()) { hits.delete(k); if (hits.size < 2500) break; }
  return false;
}

const reply = (data, status, cache) => new Response(JSON.stringify(data), { status: status || 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cache || "no-store" } });
const str = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max) : "");

export async function auxtractApi(request, env, url, path, ctx) {
  if (path === "/auxtract/api/deezer") return deezer(request, url, ctx);
  if (path === "/auxtract/api/report") return report(request, env);
  return reply({ error: "not_found" }, 404);
}

// ---------- "We missed a song?" ----------
const KINDS = new Set(["higher", "missing", "lower"]);
async function report(request, env) {
  if (request.method !== "POST") return reply({ error: "method" }, 405);
  if (limited(request, "report", 10, 10 * 60 * 1000)) return reply({ error: "rate_limited" }, 429);
  let b;
  try {
    const raw = await request.text();
    if (raw.length > 2000) return reply({ error: "too_big" }, 413);
    b = JSON.parse(raw);
  } catch (e) { return reply({ error: "bad_request" }, 400); }
  const r = {
    prompt: str(b && b.prompt, 200),
    prompt_id: Number.isInteger(b && b.promptId) && b.promptId >= -1 && b.promptId < 10000 ? b.promptId : -1,
    song: str(b && b.song, 80),
    artist: str(b && b.artist, 60),
    kind: KINDS.has(b && b.kind) ? b.kind : "higher",
    note: str(b && b.note, 200),
  };
  if (!r.song) return reply({ error: "bad_request" }, 400);
  if (!env.AUX_REPORTS) return reply({ error: "unavailable" }, 503);
  const stub = env.AUX_REPORTS.get(env.AUX_REPORTS.idFromName("reports"));
  const res = await stub.fetch("https://aux/add", { method: "POST", body: JSON.stringify(r) });
  return res.ok ? reply({ ok: true }) : reply({ error: "failed" }, 500);
}

export async function auxtractReports(env, limit = 500) {
  if (!env.AUX_REPORTS) return [];
  const stub = env.AUX_REPORTS.get(env.AUX_REPORTS.idFromName("reports"));
  const res = await stub.fetch("https://aux/list?limit=" + limit);
  return res.ok ? res.json() : [];
}

export async function auxtractReportDone(env, id) {
  if (!env.AUX_REPORTS) return;
  const stub = env.AUX_REPORTS.get(env.AUX_REPORTS.idFromName("reports"));
  await stub.fetch("https://aux/done", { method: "POST", body: JSON.stringify({ id }) });
}

export class AuxReports {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, prompt TEXT NOT NULL, prompt_id INTEGER NOT NULL, song TEXT NOT NULL, artist TEXT NOT NULL, kind TEXT NOT NULL, note TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)");
  }
  async fetch(request) {
    const u = new URL(request.url);
    if (u.pathname === "/add") {
      const r = await request.json();
      // keep the inbox bounded: at most 20,000 open reports
      const n = this.sql.exec("SELECT COUNT(*) AS n FROM reports WHERE done = 0").one().n;
      if (n >= 20000) return new Response("full", { status: 507 });
      this.sql.exec("INSERT INTO reports (at, prompt, prompt_id, song, artist, kind, note) VALUES (?, ?, ?, ?, ?, ?, ?)", Date.now(), r.prompt, r.prompt_id, r.song, r.artist, r.kind, r.note);
      return new Response("ok");
    }
    if (u.pathname === "/list") {
      const limit = Math.min(2000, Math.max(1, Number(u.searchParams.get("limit")) || 500));
      return Response.json(this.sql.exec("SELECT * FROM reports ORDER BY done ASC, id DESC LIMIT ?", limit).toArray());
    }
    if (u.pathname === "/done") {
      const { id } = await request.json();
      this.sql.exec("UPDATE reports SET done = 1 WHERE id = ?", Number(id) || 0);
      return new Response("ok");
    }
    return new Response("not found", { status: 404 });
  }
}

// ---------- Deezer ----------
const norm = (s) => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " and ").replace(/['\u2019`]/g, "").replace(/\s*[\(\[].*?[\)\]]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
async function deezer(request, url, ctx) {
  if (request.method !== "GET") return reply({ error: "method" }, 405);
  const t = str(url.searchParams.get("t"), 80), a = str(url.searchParams.get("a"), 60);
  if (!t) return reply(null);
  const cacheKey = new Request(`https://spawnbook.com/auxtract/api/deezer?t=${encodeURIComponent(t.toLowerCase())}&a=${encodeURIComponent(a.toLowerCase())}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  if (limited(request, "deezer", 200, 10 * 60 * 1000)) return reply({ error: "rate_limited" }, 429);
  const queries = a ? [`artist:"${a.replace(/"/g, "")}" track:"${t.replace(/"/g, "")}"`, `${t} ${a}`] : [t];
  let best = null;
  for (const q of queries) {
    let data;
    try {
      const r = await fetch("https://api.deezer.com/search?limit=8&q=" + encodeURIComponent(q), { signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      data = await r.json();
    } catch (e) { continue; }
    const list = Array.isArray(data && data.data) ? data.data.filter((x) => x && x.title && x.preview) : [];
    if (!list.length) continue;
    const nt = norm(t), na = norm(a);
    const score = (x) => (norm(x.title) === nt ? 4 : norm(x.title).startsWith(nt) ? 2 : 0) + (na && norm(x.artist && x.artist.name).includes(na.split(" ")[0]) ? 3 : 0) + (x.rank || 0) / 1e7;
    best = list.slice().sort((p, q) => score(q) - score(p))[0];
    if (best) break;
  }
  const out = best ? {
    title: best.title_short || best.title,
    artist: (best.artist && best.artist.name) || "",
    preview: best.preview,
    cover: (best.album && (best.album.cover_big || best.album.cover_medium)) || null,
    link: best.link || null,
  } : null;
  // Deezer's preview links carry an expiry, so keep answers for 20 minutes at most.
  const res = reply(out, 200, "public, max-age=1200");
  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}
