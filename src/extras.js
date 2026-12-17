import miniHtml from "./mini.html";
import { ctxFor, uidForKey, isAdmin } from "./auth.js";
const API = "https://api.spotify.com/v1";
const KEEP_DAYS = 7;
const TTL = 86400 * (KEEP_DAYS + 1);
const TRACK_URI = /^spotify:track:[A-Za-z0-9]{22}$/;
const PL_ID = /^[A-Za-z0-9]{22}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RANGES = ["short_term", "medium_term", "long_term"];

const bearer = (t) => ({ Authorization: "Bearer " + t });
const labelFor = (t) => (t.artist ? `${t.name} (${t.artist})` : t.name);
const splitList = (s) => String(s || "").split("|").map((x) => x.trim()).filter(Boolean).slice(0, 5);

/* ---------- helpers ---------- */

async function nowTrack(H, token) {
  const r = await fetch(`${API}/me/player/currently-playing?additional_types=episode`, { headers: bearer(token) });
  if (r.status === 204) return { err: "Nothing playing" };
  if (!r.ok) return { err: "Spotify error reading player (" + r.status + ")" };
  const d = await r.json();
  if (d.currently_playing_type !== "track" || !d.item) return { err: "Not a song" };
  const it = d.item;
  return { track: { uri: it.uri, name: it.name, artist: it.artists?.[0]?.name ?? "", img: H.pickImg(it.album?.images) } };
}

async function getTrack(H, token, uri) {
  if (!TRACK_URI.test(uri || "")) return null;
  const r = await fetch(`${API}/tracks/${uri.split(":")[2]}`, { headers: bearer(token) });
  if (!r.ok) return null;
  const t = await r.json();
  return { uri: t.uri, name: t.name, artist: t.artists?.[0]?.name ?? "", img: H.pickImg(t.album?.images) };
}

/* ---------- add (one or several playlists) ---------- */

// Per-user in-memory state: survives between requests while the Worker instance stays warm.
// Everything here is keyed by Spotify user id so users never share tokens or caches.
const MEM = new Map();
function mem(uid) {
  let m = MEM.get(uid);
  if (!m) { m = { tok: null, tokExp: 0, pn: new Map(), pu: new Map(), last: null }; MEM.set(uid, m); }
  return m;
}

function getTok(H, env) {
  const m = mem(env.USER_ID);
  if (m.tok && m.tokExp > Date.now()) return Promise.resolve(m.tok);
  return H.getAccessToken(env).then((t) => { m.tok = t; m.tokExp = Date.now() + 300000; return t; });
}

const bg = (H, p) => {
  const q = Promise.resolve(p).catch(() => {});
  if (H.ctx) H.ctx.waitUntil(q);
  return q;
};

async function logMany(env, H, evts) {
  if (!evts.length) return;
  try {
    const log = await H.readLog(env);
    const now = Date.now();
    log.unshift(...evts.map((e) => ({ t: now, ...e })));
    await env.KV.put("log", JSON.stringify(log.slice(0, 1000)));
  } catch {}
}

const REF = /playlist[\/:][A-Za-z0-9]{22}|^[A-Za-z0-9]{22}$/;

// Playlist name -> id: memory, then KV (a day), then a real lookup. Links and ids need no lookup.
async function resolveFast(env, H, tokP, input) {
  const s = input.trim();
  if (REF.test(s)) return H.resolvePlaylist(s, null);
  const cache = mem(env.USER_ID).pn;
  const key = "pn:" + s.toLowerCase().slice(0, 200);
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return { ...hit.pl, cached: key };
  try {
    const c = JSON.parse((await env.KV.get(key)) || "null");
    if (c && c.id) { cache.set(key, { pl: c, exp: Date.now() + 600000 }); return { ...c, cached: key }; }
  } catch {}
  const pl = await H.resolvePlaylist(s, await tokP);
  if (pl) {
    cache.set(key, { pl, exp: Date.now() + 600000 });
    bg(H, env.KV.put(key, JSON.stringify(pl), { expirationTtl: 86400 }));
  }
  return pl;
}
const forget = (env, H, key) => { mem(env.USER_ID).pn.delete(key); return bg(H, env.KV.delete(key)); };

async function readIds(H, token, plId) {
  const page = async (o) => {
    const r = await H.playlistCall(`/playlists/${plId}/{kind}?limit=100&offset=${o}`, token);
    if (!r.ok) throw new Error("Couldn't read playlist (" + r.status + ")");
    return r.json();
  };
  const ids = [];
  const take = (d) => {
    for (const x of d.items || []) {
      const t = x.item || x.track;
      if (t && typeof t.uri === "string" && t.uri.startsWith("spotify:track:")) ids.push(t.uri.split(":")[2]);
    }
  };
  const d0 = await page(0);
  take(d0);
  const offs = [];
  for (let o = 100; o < (d0.total || 0); o += 100) offs.push(o);
  for (let i = 0; i < offs.length; i += 5) (await Promise.all(offs.slice(i, i + 5).map(page))).forEach(take);
  return ids.join(" ");
}

// The playlist's song ids, from cache while Spotify's snapshot_id still matches, else re-read.
async function loadIndex(env, H, token, plId) {
  const snapP = fetch(`${API}/playlists/${plId}?fields=snapshot_id`, { headers: bearer(token) })
    .then(async (r) => (r.ok ? (await r.json()).snapshot_id || null : null)).catch(() => null);
  const pu = mem(env.USER_ID).pu;
  let cache = pu.get(plId) || null, fromKV = false;
  if (!cache) {
    try { cache = JSON.parse((await env.KV.get("pu:" + plId)) || "null"); } catch {}
    fromKV = true;
  }
  const snap = await snapP;
  if (snap && cache && cache.snap !== snap && !fromKV) {
    try { const k = JSON.parse((await env.KV.get("pu:" + plId)) || "null"); if (k) cache = k; } catch {}
  }
  if (snap && cache && cache.snap === snap) { pu.set(plId, cache); return { all: cache.s, snap, rebuilt: false }; }
  return { all: await readIds(H, token, plId), snap, rebuilt: true };
}

const saveCache = (env, H, plId, snap, s) => {
  mem(env.USER_ID).pu.set(plId, { snap, s });
  return bg(H, env.KV.put("pu:" + plId, JSON.stringify({ snap, s }), { expirationTtl: 86400 * 30 }));
};

async function prep(env, H, token, pl) {
  try {
    const [name, idx] = await Promise.all([pl.name || H.playlistLabel(env, pl.id, token), loadIndex(env, H, token, pl.id)]);
    return { name, idx };
  } catch (e) {
    return { err: e.message };
  }
}

async function addResolved(env, H, token, track, inputs, pls, source, pre) {
  const id = track.uri.split(":")[2];
  const results = await Promise.all(pls.map(async (pl, i) => {
    if (!pl) return { fail: `No playlist found matching "${inputs[i]}"` };
    const pr = await (pre && pre[i] ? pre[i] : prep(env, H, token, pl));
    if (pr.err) {
      if (pl.cached) forget(env, H, pl.cached);
      return { fail: pr.err };
    }
    const { name, idx } = pr;
    const base = { uri: track.uri, name: track.name, artist: track.artist, img: track.img, playlistId: pl.id, playlistName: name, source };
    if (idx.all.includes(id)) {
      if (idx.rebuilt && idx.snap) saveCache(env, H, pl.id, idx.snap, idx.all);
      return { dup: name || "playlist", base };
    }
    const r = await H.playlistCall(`/playlists/${pl.id}/{kind}`, token, { method: "POST", body: JSON.stringify({ uris: [track.uri] }) });
    if (!r.ok) {
      if (pl.cached) forget(env, H, pl.cached);
      if (idx.rebuilt && idx.snap) saveCache(env, H, pl.id, idx.snap, idx.all);
      return { fail: `Failed to add to ${name || "playlist"} (${r.status})` };
    }
    let newSnap = null;
    try { newSnap = (await r.json()).snapshot_id || null; } catch {}
    if (newSnap) saveCache(env, H, pl.id, newSnap, idx.all ? idx.all + " " + id : id);
    return { ok: true, base };
  }));

  const added = results.filter((r) => r.ok).map((r) => r.base);
  const dups = results.filter((r) => r.dup);
  const fails = results.filter((r) => r.fail).map((r) => r.fail);
  bg(H, logMany(env, H, [...added.map((b) => ({ type: "add", ...b })), ...dups.map((r) => ({ type: "dup", ...r.base }))]));
  if (added.length) {
    mem(env.USER_ID).last = { t: Date.now(), group: added };
    bg(H, Promise.all([env.KV.put("last", JSON.stringify(added[0])), env.KV.put("lastgroup", JSON.stringify(added))]));
  }

  const parts = [];
  if (added.length) parts.push(`Added (${added.map((a) => a.playlistName || "playlist").join(", ")}): ${labelFor(track)}`);
  if (dups.length) parts.push(`Already in (${dups.map((d) => d.dup).join(", ")})` + (added.length ? "" : `: ${labelFor(track)}`));
  parts.push(...fails);
  return { ok: added.length > 0, added: added.length, dups: dups.length, message: parts.join(" | ") };
}

async function addTrack(env, H, token, track, inputs, source) {
  const tokP = Promise.resolve(token);
  const pls = await Promise.all(inputs.map((i) => resolveFast(env, H, tokP, i)));
  return addResolved(env, H, token, track, inputs, pls, source);
}

// Shortcut path. Token, playlist lookup and now-playing start together; the playlist check starts the
// moment the playlist is known, so it overlaps with now-playing instead of waiting for it.
async function addCurrentFast(env, H, inputs, source) {
  const tokP = getTok(H, env);
  const plsP = Promise.all(inputs.map((i) => resolveFast(env, H, tokP, i)));
  const npP = tokP.then((tk) => nowTrack(H, tk));
  npP.catch(() => {});
  plsP.catch(() => {});
  const [token, pls] = await Promise.all([tokP, plsP]);
  const pre = pls.map((pl) => (pl ? prep(env, H, token, pl) : null));
  const np = await npP;
  if (np.err) return { ok: false, message: np.err };
  return addResolved(env, H, token, np.track, inputs, pls, source, pre);
}

async function addTrackSlow(env, H, token, track, inputs, source) {
  const added = [], dups = [], fails = [];
  for (const input of inputs) {
    const pl = await H.resolvePlaylist(input, token);
    if (!pl) { fails.push(`No playlist found matching "${input}"`); continue; }
    const name = pl.name || (await H.playlistLabel(env, pl.id, token));
    const base = { uri: track.uri, name: track.name, artist: track.artist, img: track.img, playlistId: pl.id, playlistName: name, source };
    if (await H.isInPlaylist(pl.id, track.uri, token)) {
      await H.logEvent(env, { type: "dup", ...base });
      dups.push(name || "playlist");
      continue;
    }
    const r = await H.playlistCall(`/playlists/${pl.id}/{kind}`, token, { method: "POST", body: JSON.stringify({ uris: [track.uri] }) });
    if (!r.ok) { fails.push(`Failed to add to ${name || "playlist"} (${r.status})`); continue; }
    await H.logEvent(env, { type: "add", ...base });
    added.push(base);
  }
  if (added.length) {
    await env.KV.put("last", JSON.stringify(added[0]));
    await env.KV.put("lastgroup", JSON.stringify(added));
  }
  const parts = [];
  if (added.length) parts.push(`Added (${added.map((a) => a.playlistName || "playlist").join(", ")}): ${labelFor(track)}`);
  if (dups.length) parts.push(`Already in (${dups.join(", ")})` + (added.length ? "" : `: ${labelFor(track)}`));
  parts.push(...fails);
  return { ok: added.length > 0, added: added.length, dups: dups.length, message: parts.join(" | ") };
}

async function undoGroup(env, H, token, source) {
  let group = null;
  const u = mem(env.USER_ID);
  const m = u.last;
  if (m && Date.now() - m.t < 600000) group = m.group;
  if (!group) {
    const [lastRaw, grpRaw] = await Promise.all([env.KV.get("last"), env.KV.get("lastgroup")]);
    if (!lastRaw) { bg(H, env.KV.delete("lastgroup")); return { ok: false, message: "Nothing to undo" }; }
    try { group = JSON.parse(grpRaw || "[]"); } catch { group = []; }
    if (!group.length) group = [JSON.parse(lastRaw)];
  }

  const res = await Promise.all(group.map((g) => H.removeTrack(g.playlistId, g.uri, token)));
  const gone = group.filter((g, i) => res[i].ok);
  const left = group.filter((g, i) => !res[i].ok);
  const errs = group.map((g, i) => (res[i].ok ? null : `${g.playlistName || "playlist"}: ${res[i].err}`)).filter(Boolean);
  u.last = left.length ? { t: Date.now(), group: left } : null;
  for (const g of gone) u.pu.delete(g.playlistId);

  bg(H, (async () => {
    await logMany(env, H, gone.map((g) => ({ type: "undo", uri: g.uri, name: g.name || "Unknown track", artist: g.artist || "", img: g.img || "", playlistId: g.playlistId, playlistName: g.playlistName || null, source })));
    if (!left.length) {
      await env.KV.delete("last");
      await env.KV.delete("lastgroup");
    } else {
      await env.KV.put("last", JSON.stringify(left[0]));
      await env.KV.put("lastgroup", JSON.stringify(left));
    }
  })());

  if (!gone.length) return { ok: false, message: "Failed to remove (" + errs.join("; ") + ")" };
  const names = gone.map((g) => g.playlistName || "playlist").join(", ");
  return { ok: true, message: `Removed (${names}): ${labelFor(group[0])}` + (errs.length ? " | Failed: " + errs.join("; ") : "") };
}

async function undoGroupSlow(env, H, token, source) {
  const lastRaw = await env.KV.get("last");
  if (!lastRaw) { await env.KV.delete("lastgroup"); return { ok: false, message: "Nothing to undo" }; }
  let group = [];
  try { group = JSON.parse((await env.KV.get("lastgroup")) || "[]"); } catch {}
  if (!group.length) group = [JSON.parse(lastRaw)];

  const gone = [], errs = [];
  for (const g of group) {
    const res = await H.removeTrack(g.playlistId, g.uri, token);
    if (!res.ok) { errs.push(`${g.playlistName || "playlist"}: ${res.err}`); continue; }
    gone.push(g);
    await H.logEvent(env, { type: "undo", uri: g.uri, name: g.name || "Unknown track", artist: g.artist || "", img: g.img || "", playlistId: g.playlistId, playlistName: g.playlistName || null, source });
  }
  const left = group.filter((g) => !gone.includes(g));
  if (!left.length) {
    await env.KV.delete("last");
    await env.KV.delete("lastgroup");
  } else {
    await env.KV.put("last", JSON.stringify(left[0]));
    await env.KV.put("lastgroup", JSON.stringify(left));
  }
  if (!gone.length) return { ok: false, message: "Failed to remove (" + errs.join("; ") + ")" };
  const names = gone.map((g) => g.playlistName || "playlist").join(", ");
  return { ok: true, message: `Removed (${names}): ${labelFor(group[0])}` + (errs.length ? " | Failed: " + errs.join("; ") : "") };
}

/* ---------- like ---------- */

async function likeUri(token, uri) {
  const hdr = { ...bearer(token), "Content-Type": "application/json" };
  let r = await fetch(`${API}/me/library?uris=${encodeURIComponent(uri)}`, { method: "PUT", headers: hdr });
  if (!r.ok) r = await fetch(`${API}/me/tracks`, { method: "PUT", headers: hdr, body: JSON.stringify({ ids: [uri.split(":")[2]] }) });
  if (r.ok) return { ok: true };
  if (r.status === 401 || r.status === 403) return { ok: false, err: "Missing permission. Reconnect Spotify from the dashboard." };
  return { ok: false, err: "Failed to like (" + r.status + ")" };
}

export async function containsUri(token, uri) {
  const hdr = bearer(token);
  const id = uri.split(":")[2];
  let r = await fetch(`${API}/me/library/contains?uris=${encodeURIComponent(uri)}`, { headers: hdr });
  if (!r.ok) r = await fetch(`${API}/me/tracks/contains?ids=${id}`, { headers: hdr });
  if (!r.ok) return null;
  const arr = await r.json().catch(() => null);
  return Array.isArray(arr) ? !!arr[0] : null;
}

async function unlikeUri(token, uri) {
  const hdr = { ...bearer(token), "Content-Type": "application/json" };
  const id = uri.split(":")[2];
  let r = await fetch(`${API}/me/library?uris=${encodeURIComponent(uri)}`, { method: "DELETE", headers: hdr });
  if (!r.ok) r = await fetch(`${API}/me/tracks?ids=${id}`, { method: "DELETE", headers: hdr });
  if (r.ok) return { ok: true };
  if (r.status === 401 || r.status === 403) return { ok: false, err: "Missing permission. Reconnect Spotify from the dashboard." };
  return { ok: false, err: "Failed to remove from Liked Songs (" + r.status + ")" };
}

async function likeCurrent(env, H, token, source, uri) {
  let track;
  if (uri) {
    track = await getTrack(H, token, uri);
    if (!track) return { ok: false, message: "Track not found" };
  } else {
    const np = await nowTrack(H, token);
    if (np.err) return { ok: false, message: np.err };
    track = np.track;
  }
  const liked = await containsUri(token, track.uri);
  const base = { uri: track.uri, name: track.name, artist: track.artist, img: track.img, playlistId: "liked", playlistName: "Liked Songs", source };
  // The heart is a toggle: if it is already in Liked Songs, pressing it takes it out.
  if (liked === true) {
    const res = await unlikeUri(token, track.uri);
    if (!res.ok) return { ok: false, message: res.err };
    await H.logEvent(env, { ...base, type: "unlike" });
    return { ok: true, liked: false, message: "Removed from Liked Songs: " + labelFor(track) };
  }
  const res = await likeUri(token, track.uri);
  if (!res.ok) return { ok: false, message: res.err };
  await H.logEvent(env, { ...base, type: "like" });
  return { ok: true, liked: true, message: "Liked: " + labelFor(track) };
}

/* ---------- move ---------- */

async function moveCurrent(env, H, token, fromInput, toInput, source) {
  const np = await nowTrack(H, token);
  if (np.err) return { ok: false, message: np.err };
  const track = np.track, label = labelFor(track);

  let fromId, fromName;
  if (fromInput) {
    const f = await H.resolvePlaylist(fromInput, token);
    if (!f) return { ok: false, message: `No playlist found matching "${fromInput}"` };
    fromId = f.id; fromName = f.name;
  } else {
    let last = null;
    try { last = JSON.parse((await env.KV.get("last")) || "null"); } catch {}
    if (!last) return { ok: false, message: "No source playlist given and nothing was added recently" };
    fromId = last.playlistId; fromName = last.playlistName;
  }
  const to = await H.resolvePlaylist(toInput, token);
  if (!to) return { ok: false, message: `No playlist found matching "${toInput}"` };
  if (to.id === fromId) return { ok: false, message: "Source and destination are the same playlist" };
  fromName = fromName || (await H.playlistLabel(env, fromId, token));
  const toName = to.name || (await H.playlistLabel(env, to.id, token));

  if (!(await H.isInPlaylist(fromId, track.uri, token))) return { ok: false, message: `Not in ${fromName || "the source playlist"}: ${label}` };

  const add = await addTrack(env, H, token, track, [toInput], source);
  if (!add.ok && !add.dups) return add;

  const rem = await H.removeTrack(fromId, track.uri, token);
  if (!rem.ok) return { ok: false, message: `Added, but couldn't remove from ${fromName || "source"} (${rem.err})` };
  await H.logEvent(env, { type: "remove", uri: track.uri, name: track.name, artist: track.artist, img: track.img, playlistId: fromId, playlistName: fromName || null, source });
  await env.KV.delete("last");
  await env.KV.delete("lastgroup");
  return { ok: true, message: `Moved: ${label} from ${fromName || "source"} to ${toName || "destination"}` };
}

/* ---------- search, insights, widget ---------- */

async function search(H, token, q) {
  const r = await fetch(`${API}/search?q=${encodeURIComponent(q)}&type=track&limit=10`, { headers: bearer(token) });
  if (!r.ok) return { error: "Search failed (" + r.status + ")" };
  const d = await r.json();
  const tracks = (d.tracks?.items || []).filter(Boolean).map((t) => ({
    uri: t.uri,
    name: t.name,
    artist: t.artists?.map((a) => a.name).join(", ") ?? "",
    album: t.album?.name ?? "",
    img: H.pickImg(t.album?.images),
  }));
  return { tracks };
}

async function insights(H, token, range) {
  const get = async (path) => {
    const r = await fetch(API + path, { headers: bearer(token) });
    return r.ok ? r.json() : { _err: r.status };
  };
  const [tt, ta, rp] = await Promise.all([
    get(`/me/top/tracks?limit=10&time_range=${range}`),
    get(`/me/top/artists?limit=10&time_range=${range}`),
    get(`/me/player/recently-played?limit=20`),
  ]);
  const errors = [];
  if (tt._err) errors.push(`Top songs unavailable (${tt._err}).`);
  if (ta._err) errors.push(`Top artists unavailable (${ta._err}).`);
  if (rp._err) errors.push(`Recently played unavailable (${rp._err}).`);
  if ([tt._err, ta._err, rp._err].some((s) => s === 401 || s === 403)) errors.push("If that is a 403, reconnect Spotify from the dashboard to grant the new permissions.");
  return {
    errors,
    tracks: (tt.items || []).map((t) => ({ name: t.name, artist: t.artists?.map((a) => a.name).join(", ") ?? "", img: H.pickImg(t.album?.images) })),
    artists: (ta.items || []).map((a) => ({ name: a.name, genres: (a.genres || []).slice(0, 2).join(", "), img: H.pickImg(a.images) })),
    recent: (rp.items || []).filter((x) => x.track).map((x) => ({
      name: x.track.name,
      artist: x.track.artists?.[0]?.name ?? "",
      img: H.pickImg(x.track.album?.images),
      t: Date.parse(x.played_at),
    })),
  };
}

async function widget(env, H, token, tz) {
  const r = await fetch(`${API}/me/player/currently-playing?additional_types=episode`, { headers: bearer(token) });
  let track = null, isPlaying = false;
  if (r.ok && r.status !== 204) {
    const d = await r.json();
    if (d.currently_playing_type === "track" && d.item) {
      isPlaying = !!d.is_playing;
      track = {
        name: d.item.name,
        artist: d.item.artists?.map((a) => a.name).join(", ") ?? "",
        album: d.item.album?.name ?? "",
        img: H.pickImg(d.item.album?.images),
      };
    }
  }
  const log = await H.readLog(env);
  const off = (Number(tz) || 0) * 60000;
  const start = Math.floor((Date.now() + off) / 86400000) * 86400000 - off;
  const adds = log.filter((e) => e.type === "add");
  return { isPlaying, track, today: adds.filter((e) => e.t >= start).length, total: adds.length };
}

/* ---------- backups ---------- */

export async function backupStep(env, H, force = false) {
  const today = new Date().toISOString().slice(0, 10);
  let token = null;
  const tok = async () => (token ||= await H.getAccessToken(env));

  let job = JSON.parse((await env.KV.get("bk:job")) || "null");
  if (!job) {
    const idx = JSON.parse((await env.KV.get("bk:index")) || "[]");
    if (!force && idx.includes(today)) return { done: true, idle: true };
    const pls = await H.listPlaylists(await tok());
    job = { date: today, queue: pls.map((p) => ({ id: p.id, name: p.name })), cur: null, manifest: [] };
  }

  let budget = 30;
  while (budget > 0 && (job.cur || job.queue.length)) {
    if (!job.cur) {
      const p = job.queue.shift();
      job.cur = { id: p.id, name: p.name, offset: 0, tracks: [] };
    }
    const c = job.cur;
    const r = await H.playlistCall(`/playlists/${c.id}/{kind}?limit=100&offset=${c.offset}`, await tok());
    budget--;
    if (!r.ok) {
      job.manifest.push({ id: c.id, name: c.name, count: 0, error: r.status });
      job.cur = null;
      continue;
    }
    const d = await r.json();
    for (const x of d.items || []) {
      const t = x.item || x.track;
      if (t && t.uri) c.tracks.push([t.uri, t.name || "", t.artists?.[0]?.name || ""]);
    }
    if (d.next) { c.offset += 100; continue; }
    await env.KV.put(`bk:${job.date}:${c.id}`, JSON.stringify({ name: c.name, tracks: c.tracks }), { expirationTtl: TTL });
    job.manifest.push({ id: c.id, name: c.name, count: c.tracks.length });
    job.cur = null;
  }

  if (job.cur || job.queue.length) {
    await env.KV.put("bk:job", JSON.stringify(job), { expirationTtl: 86400 });
    return { done: false, left: job.queue.length + (job.cur ? 1 : 0) };
  }

  await env.KV.put(`bk:${job.date}`, JSON.stringify(job.manifest), { expirationTtl: TTL });
  const idx = JSON.parse((await env.KV.get("bk:index")) || "[]");
  await env.KV.put("bk:index", JSON.stringify([job.date, ...idx.filter((d) => d !== job.date)].slice(0, KEEP_DAYS)));
  await env.KV.delete("bk:job");
  return { done: true, date: job.date, playlists: job.manifest.length };
}

async function createPlaylist(token, name) {
  const hdr = { ...bearer(token), "Content-Type": "application/json" };
  const body = JSON.stringify({ name, public: false });
  let r = await fetch(`${API}/me/playlists`, { method: "POST", headers: hdr, body });
  if (!r.ok) {
    const me = await fetch(`${API}/me`, { headers: bearer(token) });
    if (!me.ok) return null;
    r = await fetch(`${API}/users/${(await me.json()).id}/playlists`, { method: "POST", headers: hdr, body });
  }
  return r.ok ? (await r.json()).id : null;
}

async function restore(env, H, token, date, playlistId) {
  if (!DATE_RE.test(date || "") || !PL_ID.test(playlistId || "")) return { ok: false, message: "Bad request" };
  const raw = await env.KV.get(`bk:${date}:${playlistId}`);
  if (!raw) return { ok: false, message: "Snapshot not found (it may have expired)" };
  const snap = JSON.parse(raw);
  const want = [...new Set(snap.tracks.map((t) => t[0]).filter((u) => TRACK_URI.test(u)))];

  let target = playlistId, created = false;
  const have = new Set();
  let offset = 0;
  while (true) {
    const r = await H.playlistCall(`/playlists/${target}/{kind}?limit=100&offset=${offset}`, token);
    if (r.status === 404 && !created && offset === 0) {
      const id = await createPlaylist(token, snap.name + " (restored)");
      if (!id) return { ok: false, message: "The playlist is gone and a new one couldn't be created" };
      target = id; created = true;
      break;
    }
    if (!r.ok) return { ok: false, message: "Couldn't read the playlist (" + r.status + ")" };
    const d = await r.json();
    for (const x of d.items || []) {
      const t = x.item || x.track;
      if (t && t.uri) have.add(t.uri);
    }
    if (!d.next) break;
    offset += 100;
  }

  const missing = want.filter((u) => !have.has(u));
  for (let i = 0; i < missing.length; i += 100) {
    const r = await H.playlistCall(`/playlists/${target}/{kind}`, token, { method: "POST", body: JSON.stringify({ uris: missing.slice(i, i + 100) }) });
    if (!r.ok) return { ok: false, message: `Restored ${i} songs, then failed (${r.status})` };
  }
  if (created) return { ok: true, message: `Playlist was gone. Created "${snap.name} (restored)" with ${missing.length} songs` };
  return { ok: true, message: missing.length ? `Restored ${missing.length} missing songs to "${snap.name}"` : `Nothing missing in "${snap.name}"` };
}

/* ---------- router hook ---------- */

const DASH_ROUTES = new Set([
  "/api/add", "/api/undo", "/api/like", "/api/move", "/api/search", "/api/addtrack",
  "/api/insights", "/api/backups", "/api/backup", "/api/backup/run", "/api/restore",
]);
const ADMIN_ONLY = new Set(["/api/backups", "/api/backup", "/api/backup/run", "/api/restore"]);

const DL_FILES = {
  "PlaylistMini-Windows.zip": { label: "Windows 10 / 11", type: "application/zip", note: "Unzip it, then double-click Install.cmd." },
  "playlist-mini-linux.py": { label: "Linux", type: "text/x-python; charset=utf-8", note: "Needs Python 3 and pywebview. The script explains the setup." },
};
const DL_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};
function dlPage(authed, have, H) {
  if (!authed) {
    return H.pageShell("Playlist Mini downloads", H.pageMark +
      "<h1>Playlist Mini</h1><p>Sign in with Spotify to download the always-on-top player.</p>" +
      '<a class="btn" href="/login?next=/download">Connect Spotify</a>' +
      '<div class="fine">Spotify blocked on this network? Connect once from your phone or home. The download and the player work here afterwards.</div>');
  }
  const rows = have.length
    ? have.map((n) => '<a class="dl" href="/download/' + n + '"><b>' + DL_FILES[n].label + "</b><span>" + DL_FILES[n].note + "</span></a>").join("")
    : '<p class="empty">Nothing has been uploaded yet.</p>';
  return H.pageShell("Playlist Mini downloads", H.pageMark +
    "<h1>Playlist Mini</h1><p>A small always-on-top player for your Spotify playlists.</p>" + rows +
    '<div class="fine">Windows may show a "Windows protected your PC" notice the first time, because the app is not code-signed. Choose More info, then Run anyway.</div>');
}

export async function handleExtras(req, env, url, H) {
  const p = url.pathname;
  if (p === "/download" || p === "/download/") {
    const authed = await H.isAuthed(req, env);
    let have = [];
    if (authed) {
      const l = await env.KV.list({ prefix: "dl:" });
      have = l.keys.map((k) => k.name.slice(3)).filter((n) => Object.prototype.hasOwnProperty.call(DL_FILES, n));
    }
    return new Response(dlPage(!!authed, have, H), { headers: DL_HEADERS });
  }
  if (p.startsWith("/download/")) {
    let name = "";
    try { name = decodeURIComponent(p.slice(10)); } catch (e) { return H.text("Not found", 404); }
    if (!Object.prototype.hasOwnProperty.call(DL_FILES, name)) return H.text("Not found", 404);
    if (!(await H.isAuthed(req, env))) return H.text("Sign in at /download first.", 401);
    const data = await env.KV.get("dl:" + name, "arrayBuffer");
    if (!data) return H.text("Not uploaded yet", 404);
    return new Response(data, { headers: {
      "content-type": DL_FILES[name].type,
      "content-disposition": 'attachment; filename="' + name + '"',
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    } });
  }
  if (p === "/manifest.webmanifest") {
    return new Response(JSON.stringify({
      id: "/mini", name: "Playlist Mini", short_name: "Playlist Mini",
      start_url: "/mini", scope: "/", display: "standalone",
      display_override: ["window-controls-overlay"],
      background_color: "#0c0e11", theme_color: "#0c0e11",
      icons: [
        { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      ],
    }), { headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=3600" } });
  }
  if (p === "/icon-192.png" || p === "/icon-512.png") {
    const b = atob(p === "/icon-192.png" ? "iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAEVUlEQVR42u3dTUokQRRF4YzAoQgupZ24CVck9EhwRb0JJ7qUgqLmOrEdCFJWZmVlRNzvzBsh3j1xX5Q/XaaNub65fZ8Qy2G/K1t+/SLwSBaiCD2SZSiCj2QRiuAjWYQi+EgWoQg+kkWowo9eOUf2qvAjWYIi+EheiarwI7kNqvAjWYIq/EiWoAo/kiWojgrJ1HOZBPTYAlX4kSxBFX4kS+ANAG8Atz9SW0ADQAO4/ZHaAhoAGsDtj9QW0ADQAG5/pLaABoAGAKIFsP4gdQ3SAIjmyhGsy5/X50X//u3u0SGuSLECtRF0Ylyew35XivD3EXhCrNQABOg39GQggNCTgQCCTwQCCD4RCCD4RCCA4BOBAIJPBAIIPhGOUIUfyWdUDRbJZzX8CiT4VqLYBhB+ZxgrgPA7y1gBhN+ZRr4BBN+7ILYBhN9Zxwog/M48VgDhd/axAgi/GViBgEQB3P5mESuA8JtJrADCbzaxAgi/GVmBgEQB3P5aIFYA4SdBrADCTwIrEJAogNtfC2iAxnl5eHIIGiD79n95eCJCp7PUANpAA7gxtEHqTDUAETSAm8JalDpbDaANNIAbQhukzlgDaAMN4GYgQuqsNYC1SANAGxBAJRIhcOYawFqkAaANCGD9IULg7DWAtUgDQBsQANqAAPZ/bZCVAQ1ABA0AaxEBoA0IACIQANYiAoz++tcG7bBlFjQAETQArEUEgDYgALQBAaANCAAiEADWIgJAG4zLlXHjO/f//moACL8GgOATAIJvBYLwawAIPgEg+ARYztvdo98JEPyvLHgDwK1vBYLgEwCCbwWC8GsACP7IAvgkSPC3/ATICiT8GsARCD4BIPihbL4Cbb0DCn/27DWA4FuBIPhWIGuQ8AfOXAMIvhUIgk+ABiox6bvCycFvaeX1nWDh1wBaQPATb39vAMGPp7kVaLSPRIW/7dlqAMH3Bmjxpuj1LSD4fTW7T4GEXwNoAcFPfddpAOGPpmkB/JCc218DAMkCaAG3f3wDkED441cgEgi/NwCQLIAWMKP4BiCB2cSvQCQwk/g3AAnMwiMYSBZAC5hBfAOQwNnHr0AkcObxbwASOOs5lOub2/fRBuS/XRL8uAbQBs6UACRwlgQggTMMfwN4Fwi+BtAGzooAJHBGViArkeATgAiCTwAiCD4BskUQfAJEiiD4BIgUQfAJECeD0BMgTgahnynANE0TCfoTQuCXc9jvCgEaF0PQCQCsJoA/i4Jo6n8THAXSbv8vAYDoBgDiBbAGIW390QDQAD+ZAYx++2sAaIBjhgCj3v4aABrgt6YAo93+GgAa4FRjgFFu/6MNQAKMHP5frUAkwKjh9waAN8C5TAJ6u/1PagASYLTwn7wCkQAjhX/WG4AEGCX80/T5Z1Hm4pfp0WvwZzeANsAo4V8sAAnQc/gXr0BWIvQa/FUEIAJ6Cf6qAhABrQf/IgIQAa2/Ly/+gCUDtg79pgIQAlsG/jsfS+xMRXUjUp8AAAAASUVORK5CYII=" : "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");
    const u = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    return new Response(u, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
  }
  if (p === "/mini") {
    return new Response(miniHtml, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' https: data:; manifest-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      },
    });
  }

  // Shortcut and widget routes (x-key header, per-user token)
  if (p === "/add" || p === "/undo" || p === "/like" || p === "/move" || p === "/widget") {
    const uid = await uidForKey(env, req.headers.get("x-key"));
    if (!uid) return H.text("Unauthorized", 401);
    const E = ctxFor(env, uid);
    if (p === "/add") {
      const inputs = splitList(req.headers.get("x-playlist") || url.searchParams.get("playlist"));
      if (!inputs.length) return H.text("No playlist given", 400);
      return H.text((await addCurrentFast(E, H, inputs, "shortcut")).message);
    }
    const token = await getTok(H, E);
    if (p === "/undo") return H.text((await undoGroup(E, H, token, "shortcut")).message);
    if (p === "/like") return H.text((await likeCurrent(E, H, token, "shortcut")).message);
    if (p === "/widget") return H.json(await widget(E, H, token, url.searchParams.get("tz")));
    const input = req.headers.get("x-playlist") || url.searchParams.get("playlist");
    if (!input) return H.text("No playlist given", 400);
    if (p === "/move") return H.text((await moveCurrent(E, H, token, req.headers.get("x-from") || "", input, "shortcut")).message);
    const np = await nowTrack(H, token);
    if (np.err) return H.text(np.err);
    return H.text((await addTrack(E, H, token, np.track, splitList(input), "shortcut")).message);
  }

  if (!DASH_ROUTES.has(p)) return null;
  const uid = await H.isAuthed(req, env);
  if (!uid) return H.json({ error: "unauthorized" }, 401);
  if (ADMIN_ONLY.has(p) && !(await isAdmin(env, uid))) return H.json({ error: "forbidden" }, 403);
  const E = ctxFor(env, uid);

  let body = {};
  if (req.method === "POST") {
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin) return H.json({ error: "bad origin" }, 403);
    if (!(req.headers.get("content-type") || "").includes("application/json")) return H.json({ error: "bad content type" }, 415);
    body = await req.json().catch(() => ({}));
  }
  const token = await getTok(H, E);

  switch (p) {
    case "/api/add": {
      const ids = splitList(body.playlist);
      if (!ids.length) return H.json({ ok: false, message: "No playlist given" }, 400);
      const np = await nowTrack(H, token);
      if (np.err) return H.json({ ok: false, message: np.err });
      return H.json(await addTrack(E, H, token, np.track, ids, "dashboard"));
    }
    case "/api/undo":
      return H.json(await undoGroup(E, H, token, "dashboard"));
    case "/api/like":
      return H.json(await likeCurrent(E, H, token, "dashboard", body.uri ? String(body.uri) : ""));
    case "/api/move": {
      if (!body.from || !body.to) return H.json({ ok: false, message: "Pick both playlists" }, 400);
      return H.json(await moveCurrent(E, H, token, String(body.from), String(body.to), "dashboard"));
    }
    case "/api/search": {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
      if (!q) return H.json({ error: "Type something to search" }, 400);
      const res = await search(H, token, q);
      return H.json(res, res.error ? 502 : 200);
    }
    case "/api/addtrack": {
      const track = await getTrack(H, token, String(body.uri || ""));
      if (!track) return H.json({ ok: false, message: "Track not found" }, 400);
      const ids = (Array.isArray(body.playlists) ? body.playlists : []).map(String).filter((x) => PL_ID.test(x)).slice(0, 5);
      if (!ids.length) return H.json({ ok: false, message: "Pick a playlist first" }, 400);
      return H.json(await addTrack(E, H, token, track, ids, "dashboard"));
    }
    case "/api/insights": {
      const range = RANGES.includes(url.searchParams.get("range")) ? url.searchParams.get("range") : "medium_term";
      return H.json(await insights(H, token, range));
    }
    case "/api/backups": {
      const dates = JSON.parse((await E.KV.get("bk:index")) || "[]");
      const job = JSON.parse((await E.KV.get("bk:job")) || "null");
      return H.json({ dates, running: !!job, left: job ? job.queue.length + (job.cur ? 1 : 0) : 0 });
    }
    case "/api/backup": {
      const date = url.searchParams.get("date") || "";
      if (!DATE_RE.test(date)) return H.json({ error: "bad date" }, 400);
      const manifest = JSON.parse((await E.KV.get(`bk:${date}`)) || "null");
      if (!manifest) return H.json({ error: "Backup not found" }, 404);
      if (url.searchParams.get("full") !== "1") return H.json({ date, playlists: manifest });
      const out = [];
      for (const m of manifest) {
        const snap = JSON.parse((await E.KV.get(`bk:${date}:${m.id}`)) || "null");
        out.push({ id: m.id, name: m.name, tracks: snap ? snap.tracks.map((t) => ({ uri: t[0], name: t[1], artist: t[2] })) : [] });
      }
      return new Response(JSON.stringify({ date, playlists: out }, null, 1), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="playlists-${date}.json"`,
          "cache-control": "no-store",
        },
      });
    }
    case "/api/backup/run": {
      try {
        return H.json({ ok: true, ...(await backupStep(E, H, !!body.force)) });
      } catch (e) {
        return H.json({ ok: false, error: e.message }, 500);
      }
    }
    case "/api/restore":
      return H.json(await restore(E, H, token, String(body.date || ""), String(body.playlistId || "")));
  }
  return null;
}
