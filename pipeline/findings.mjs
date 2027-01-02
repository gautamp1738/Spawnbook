// What happened to every fast-growing young game we've followed, for the home page.
//
//   node pipeline/findings.mjs            reads pipeline/state, writes public/findings.js
//
// Each Monday the collector logs every game that passed the filters (under four months old, 500 to
// 15,000 players, rated 85% or better): the ones on the board and the ones that scored too low. It
// reads them again for eight weeks. Here each game counts once, from the first Monday it was logged,
// so a game that stayed on the board for a month doesn't count four times.
//
// A game with no reading at a checkpoint (deleted or made private) is left out of that checkpoint's
// median and counted in "gone".
import fs from "node:fs";

const root = new URL("../", import.meta.url);
const read = (p) => JSON.parse(fs.readFileSync(new URL(p, root), "utf8"));
const track = read("pipeline/state/track/track.json");
const index = read("pipeline/state/index/index.json");

const CHECKS = [7, 14, 28, 56];
const quantile = (xs, p) => { const s = xs.slice().sort((a, b) => a - b), i = p * (s.length - 1), lo = Math.floor(i); return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo); };
const r1 = (x) => Math.round(x * 10) / 10;

const first = new Map(); // uid -> the first batch that logged it
for (const b of track.batches) {
  const uids = b.picks.map((p) => p.uid).concat(b.pool || []);
  // The board took games up to six months old from January 2027. These numbers stay with games under
  // four months, so every Monday counts the same kind of game.
  const old = (u) => b.model === 2 && index[u] && index[u].cr && (Date.parse(b.d) - Date.parse(index[u].cr)) / 864e5 > 120.5;
  for (const u of uids) if (!old(u) && !first.has(String(u)) && b.at0[u] && b.at0[u][1] > 0) first.set(String(u), b);
}

const at = {}; // checkpoint -> { n, gone, kept: median % of players left, low, high, half, doubled }
const ratios = {};
for (const k of CHECKS) {
  const list = [];
  let gone = 0;
  for (const [u, b] of first) {
    if (!b.cp[k]) continue;
    const r = b.cp[k].r[u];
    if (!r || r[1] == null) { gone++; continue; }
    list.push({ u, kept: (r[1] / b.at0[u][1]) * 100, from: b.at0[u][1], to: r[1] });
  }
  if (list.length < 30) continue;
  const v = list.map((x) => x.kept);
  ratios[k] = list;
  at[k] = { n: v.length, gone, kept: r1(quantile(v, 0.5)), low: r1(quantile(v, 0.25)), high: r1(quantile(v, 0.75)),
    half: Math.round((v.filter((x) => x < 50).length / v.length) * 100), grew: v.filter((x) => x >= 100).length, doubled: v.filter((x) => x >= 200).length };
}

// Our picks against the market: games on our board the first Monday they were logged, and games that
// passed the same filters that day but scored too low. The first batch logged no others, so it's out.
// The score changed in January 2027, so each score has its own comparison: vs for the first one and
// vs2 for the current one, where a game counts from the first Monday that score logged it.
function compare(model) {
 const vs = {}, seen = new Map();
 for (const b of track.batches) {
  if ((b.model || 1) !== model) continue;
  for (const u of b.picks.map((p) => p.uid).concat(b.pool || [])) if (!seen.has(String(u)) && b.at0[u] && b.at0[u][1] > 0) seen.set(String(u), b);
 }
 for (const k of CHECKS) {
  const side = { picks: [], others: [] };
  for (const [u, b] of seen) {
    const r = b.cp[k] && b.cp[k].r[u];
    if (!(b.pool || []).length || !r || r[1] == null) continue;
    side[b.picks.some((p) => String(p.uid) === u) ? "picks" : "others"].push((r[1] / b.at0[u][1]) * 100);
  }
  if (side.picks.length < 30 || side.others.length < 30) continue;
  vs[k] = { picks: Math.round(quantile(side.picks, 0.5)), others: Math.round(quantile(side.others, 0.5)), nPicks: side.picks.length, nOthers: side.others.length };
 }
 return vs;
}
const vs = compare(1), vs2 = compare(2);

// The ones that beat the odds: most players gained over four weeks, among games still over 500.
const info = (u) => { const g = index[u] || (index.games && index.games[u]); return g ? { name: g.n, pid: g.p } : null; };
const grew = (ratios[28] || []).filter((x) => x.kept >= 100 && x.to >= 500).sort((a, b) => b.kept - a.kept)
  .map((x) => ({ x, g: info(x.u) })).filter((y) => y.g && y.g.name && y.g.pid).slice(0, 6)
  .map(({ x, g }) => ({ name: g.name, pid: g.pid, from: x.from, to: x.to }));

const last = track.batches[track.batches.length - 1];
const out = { since: track.batches[0].d, updated: read("pipeline/last-run.json").at.slice(0, 10), lastBatch: last.d, games: first.size, at, vs, vs2, grew };
fs.writeFileSync(new URL("public/findings.js", root), "/* What happened to every young game we've followed. Built by pipeline/findings.mjs. */\nwindow.FD = " + JSON.stringify(out) + ";\n");
console.log(JSON.stringify(out, null, 1));
