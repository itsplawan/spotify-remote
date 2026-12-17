import dashboardHtml from "./dashboard.html";
import { handleExtras, backupStep, containsUri } from "./extras.js";
import {
  ctxFor,
  readSession,
  makeSessionCookie,
  clearCookie,
  getProfile,
  isAdmin,
  startOAuth,
  finishOAuth,
  OAuthError,
  isReconnect,
  getAccessToken,
  issueToken,
  tokenMeta,
  revokeToken,
  oauthRateLimited,
  sanitizeNext,
  listUsers,
  createPair,
  getPair,
  completePair,
  claimPair,
  pairRateLimited,
  readAccess,
  addAccessRequest,
  removeAccessRequest,
  accessRateLimited,
} from "./auth.js";

const API = "https://api.spotify.com/v1";

const LOG_MAX = 1000;
let RM = 0;
let KIND = "items";

const text = (msg, status = 200) =>
  new Response(msg, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/* Spotify helpers */

// Try /items first, fall back to /tracks (Spotify has been renaming these)
async function playlistCall(path, token, opts = {}) {
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  let r = await fetch(`${API}${path.replace("{kind}", KIND)}`, { ...opts, headers });
  if (r.status === 404) { const alt = KIND === "items" ? "tracks" : "items"; const r2 = await fetch(`${API}${path.replace("{kind}", alt)}`, { ...opts, headers }); if (r2.status !== 404) KIND = alt; r = r2; }
  return r;
}

async function isInPlaylist(playlistId, uri, token) {
  let offset = 0;
  while (true) {
    const r = await playlistCall(`/playlists/${playlistId}/{kind}?limit=100&offset=${offset}`, token);
    if (!r.ok) throw new Error("Couldn't read playlist (" + r.status + ")");
    const data = await r.json();
    if (JSON.stringify(data.items).includes(uri)) return true;
    if (!data.next) return false;
    offset += 100;
  }
}

// Accepts a share link, spotify:playlist: URI, or bare 22-char ID. Returns null otherwise.
function extractId(input) {
  const s = input.trim();
  const m = s.match(/playlist[\/:]([A-Za-z0-9]{22})/);
  if (m) return m[1];
  if (/^[A-Za-z0-9]{22}$/.test(s)) return s;
  return null;
}

// Looks through the user's own/followed playlists: exact name first, then partial.
async function findPlaylistByName(name, token) {
  const q = name.trim().toLowerCase();
  let next = `${API}/me/playlists?limit=50`;
  let partial = null;
  while (next) {
    const r = await fetch(next, { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) throw new Error("Couldn't list your playlists (" + r.status + ")");
    const d = await r.json();
    for (const p of d.items || []) {
      if (!p) continue;
      const n = (p.name || "").toLowerCase();
      if (n === q) return p;
      if (!partial && n.includes(q)) partial = p;
    }
    next = d.next;
  }
  return partial;
}

async function resolvePlaylist(input, token) {
  const id = extractId(input);
  if (id) return { id, name: null };
  const p = await findPlaylistByName(input, token);
  return p ? { id: p.id, name: p.name } : null;
}

// Playlist display name for an ID, cached in KV for 30 days
async function playlistLabel(env, id, token) {
  const cached = await env.KV.get("pl:" + id);
  if (cached) return cached;
  const r = await fetch(`${API}/playlists/${id}?fields=name`, { headers: { Authorization: "Bearer " + token } });
  if (!r.ok) return null;
  const name = (await r.json()).name || null;
  if (name) await env.KV.put("pl:" + id, name, { expirationTtl: 86400 * 30 });
  return name;
}

async function listPlaylists(token) {
  const headers = { Authorization: "Bearer " + token };
  let meId = null;
  try {
    const m = await fetch(`${API}/me`, { headers });
    if (m.ok) meId = (await m.json()).id;
  } catch {}

  const out = [];
  let next = `${API}/me/playlists?limit=50`;
  while (next && out.length < 400) {
    const r = await fetch(next, { headers });
    if (!r.ok) throw new Error("Couldn't list your playlists (" + r.status + ")");
    const d = await r.json();
    for (const p of d.items || []) {
      if (!p) continue;
      if (meId && p.owner?.id !== meId && !p.collaborative) continue; // can't add to others' playlists
      out.push({ id: p.id, name: p.name, total: p.items?.total ?? p.tracks?.total ?? null });
    }
    next = d.next;
  }
  return out;
}

const pickImg = (images) => images?.[1]?.url || images?.[0]?.url || "";
const labelOf = (e) => e.label || (e.artist ? `${e.name} (${e.artist})` : e.name || e.uri);

/* Log */

async function readLog(env) {
  try {
    return JSON.parse((await env.KV.get("log")) || "[]");
  } catch {
    return [];
  }
}

async function logEvent(env, evt) {
  try {
    const log = await readLog(env);
    log.unshift({ t: Date.now(), ...evt });
    await env.KV.put("log", JSON.stringify(log.slice(0, LOG_MAX)));
  } catch {
    // never let logging break the action itself
  }
}

/* Core actions (shared by the shortcut routes and the dashboard) */

async function addCurrent(env, input, source) {
  const token = await getAccessToken(env);
  const pl = await resolvePlaylist(input, token);
  if (!pl) return { ok: false, message: `No playlist found matching "${input}"` };

  const np = await fetch(`${API}/me/player/currently-playing?additional_types=episode`, {
    headers: { Authorization: "Bearer " + token },
  });
  if (np.status === 204) return { ok: false, message: "Nothing playing" };
  if (!np.ok) return { ok: false, message: "Spotify error reading player (" + np.status + ")" };
  const data = await np.json();
  if (data.currently_playing_type !== "track" || !data.item) return { ok: false, message: "Not a song" };

  const item = data.item;
  const artist = item.artists?.[0]?.name ?? "";
  const label = artist ? `${item.name} (${artist})` : item.name;
  const plName = pl.name || (await playlistLabel(env, pl.id, token));
  const where = plName ? ` (${plName})` : "";
  const base = {
    uri: item.uri,
    name: item.name,
    artist,
    img: pickImg(item.album?.images),
    playlistId: pl.id,
    playlistName: plName,
    source,
  };

  if (await isInPlaylist(pl.id, item.uri, token)) {
    await logEvent(env, { type: "dup", ...base });
    return { ok: false, message: "Already in playlist" + where + ": " + label };
  }

  const add = await playlistCall(`/playlists/${pl.id}/{kind}`, token, {
    method: "POST",
    body: JSON.stringify({ uris: [item.uri] }),
  });
  if (!add.ok) return { ok: false, message: "Failed to add (" + add.status + "): " + (await add.text()) };

  await env.KV.put("last", JSON.stringify(base));
  await logEvent(env, { type: "add", ...base });
  return { ok: true, message: "Added" + where + ": " + label };
}

async function removeTrack(playlistId, uri, token) {
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  // Spotify has been renaming endpoints/body fields, so try the known variants
  const attempts = [
    [`/playlists/${playlistId}/tracks`, { tracks: [{ uri }] }],
    [`/playlists/${playlistId}/items`, { items: [{ uri }] }],
    [`/playlists/${playlistId}/items`, { tracks: [{ uri }] }],
  ];
  let err = "";
  for (const [path, body] of [...attempts.slice(RM), ...attempts.slice(0, RM)]) {
    const r = await fetch(API + path, { method: "DELETE", headers, body: JSON.stringify(body) });
    if (r.ok) RM = attempts.findIndex((a) => a[1] === body);
    if (r.ok) return { ok: true };
    err = r.status + " " + (await r.text());
  }
  return { ok: false, err };
}

async function undoLast(env, source) {
  const raw = await env.KV.get("last");
  if (!raw) return { ok: false, message: "Nothing to undo" };
  const last = JSON.parse(raw);
  const token = await getAccessToken(env);
  const res = await removeTrack(last.playlistId, last.uri, token);
  if (!res.ok) return { ok: false, message: "Failed to remove (" + res.err + ")" };
  await env.KV.delete("last");
  await logEvent(env, {
    type: "undo",
    uri: last.uri,
    name: last.name || last.label || "Unknown track",
    artist: last.artist || "",
    img: last.img || "",
    playlistId: last.playlistId,
    playlistName: last.playlistName || null,
    source,
  });
  return { ok: true, message: "Removed: " + labelOf(last) };
}

async function removeSpecific(env, playlistId, uri, source) {
  const token = await getAccessToken(env);
  const log = await readLog(env);
  const src = log.find((e) => e.uri === uri && e.playlistId === playlistId) || {};
  const res = await removeTrack(playlistId, uri, token);
  if (!res.ok) return { ok: false, message: "Failed to remove (" + res.err + ")" };

  const raw = await env.KV.get("last");
  if (raw) {
    const last = JSON.parse(raw);
    if (last.uri === uri && last.playlistId === playlistId) await env.KV.delete("last");
  }
  await logEvent(env, {
    type: "remove",
    uri,
    name: src.name || "Unknown track",
    artist: src.artist || "",
    img: src.img || "",
    playlistId,
    playlistName: src.playlistName || null,
    source,
  });
  return { ok: true, message: "Removed: " + (src.name || "track") };
}

async function readFail(r) {
  let reason = "", msg = "";
  try {
    const d = JSON.parse(await r.text());
    reason = d?.error?.reason || "";
    msg = d?.error?.message || "";
  } catch {}
  return { status: r.status, reason, msg };
}

function failMessage(f) {
  if (f.reason === "NO_ACTIVE_DEVICE" || f.status === 404) return "No active device. Start playing in the Spotify app once, then try again.";
  if (f.reason === "PREMIUM_REQUIRED") return "Spotify Premium is required for playback control.";
  if (f.reason === "VOLUME_CONTROL_DISALLOW") return "This device doesn't allow volume control.";
  if (f.reason === "RESTRICTION_VIOLATED") return "Spotify won't let this device be controlled from here.";
  if (/scope/i.test(f.msg)) return "Missing permission. Reconnect Spotify from the dashboard.";
  return "Spotify error (" + f.status + ")" + (f.msg ? ": " + f.msg : "");
}

async function spotifyErr(r) {
  return failMessage(await readFail(r));
}

/* ---------- device memory + last-played cache ----------
   Spotify drops the "active device" the moment playback stops, so PUT /me/player/play
   answers 404 NO_ACTIVE_DEVICE and /me/player returns 204. We remember the device and the
   song per user so the player keeps its controls and the play button can wake it again. */

const NP_KEY = "np";                // { dev, track } for this user
const NP_TTL_MS = 60 * 60 * 1000;   // keep the paused song available for an hour
const NP_TOUCH_MS = 5 * 60 * 1000;  // don't rewrite the same track more often than this

async function readJsonKey(E, key, fallback) {
  try {
    const raw = await E.KV.get(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

async function writeJsonKey(E, key, value, ttl) {
  try {
    await E.KV.put(key, JSON.stringify(value), ttl ? { expirationTtl: ttl } : undefined);
  } catch {}
}

async function spotify(token, method, path, body) {
  const headers = { Authorization: "Bearer " + token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function listDevices(token) {
  const r = await spotify(token, "GET", "/me/player/devices");
  if (!r.ok) return null;
  const d = await r.json().catch(() => ({}));
  return (Array.isArray(d.devices) ? d.devices : []).filter((x) => x && x.id);
}

const devBrief = (d) => ({ id: d.id, name: d.name || "Device", type: d.type || "", active: !!d.is_active });
const usable = (devices) => devices.filter((d) => d.id && !d.is_restricted);
const isComputer = (d) => /computer/i.test((d && d.type) || "");

// The PC that runs the desktop widget. The host reports its machine name; without it we
// fall back to the only computer in the list. Used as a silent last-resort device.
function findPc(devices, pcName) {
  const list = usable(devices);
  const name = (pcName || "").trim().toLowerCase();
  if (name.length >= 3) {
    const exact = list.find((d) => (d.name || "").toLowerCase() === name);
    if (exact) return exact;
    const near = list.find((d) => {
      const dn = (d.name || "").toLowerCase();
      return dn.length >= 3 && (dn.includes(name) || name.includes(dn));
    });
    if (near) return near;
  }
  const pcs = list.filter(isComputer);
  return pcs.length === 1 ? pcs[0] : null;
}

// Which device should a command land on when Spotify reports no active device?
// Never guess between several candidates - ask the user instead.
function pickDevice(devices, wantedId, remembered) {
  const list = usable(devices);
  if (!list.length) return null;
  if (wantedId) {
    const m = list.find((d) => d.id === wantedId);
    if (m) return m;
  }
  if (remembered?.id) {
    const m = list.find((d) => d.id === remembered.id);
    if (m) return m;
  }
  if (remembered?.name) {
    const m = list.find((d) => d.name === remembered.name);
    if (m) return m;
  }
  const active = list.find((d) => d.is_active);
  if (active) return active;
  return list.length === 1 ? list[0] : null;
}

// Where a *play* should land. The PC is the very last resort and gets silenced first,
// because it is usually sitting unattended somewhere. If several real devices exist and
// nothing tells us which one, we ask instead of picking one at random.
function chooseTarget(devices, wantedId, forceMute, remembered, pc) {
  const list = usable(devices);
  const notPc = (d) => !pc || d.id !== pc.id;
  if (wantedId) {
    const m = list.find((d) => d.id === wantedId);
    if (m) return { dev: m, mute: !!forceMute };
  }
  if (remembered?.id) {
    const m = list.find((d) => d.id === remembered.id && notPc(d));
    if (m) return { dev: m };
  }
  if (remembered?.name) {
    const m = list.find((d) => d.name === remembered.name && notPc(d));
    if (m) return { dev: m };
  }
  const active = list.find((d) => d.is_active && notPc(d));
  if (active) return { dev: active };
  const others = list.filter(notPc);
  if (others.length === 1) return { dev: others[0] };
  if (others.length > 1) return { needsDevice: true };
  if (pc) {
    const pcWasLast = !!remembered?.id && remembered.id === pc.id;
    return { dev: pc, mute: !pcWasLast };
  }
  return { needsPc: true };
}

const volPath = (id, percent) => `/me/player/volume?volume_percent=${percent}&device_id=${encodeURIComponent(id)}`;

// Start playback on one device, optionally silencing it first. Muting is a hard
// precondition: if Spotify refuses to turn the volume down we start nothing at all.
async function startOn(token, dev, opts) {
  const { mute = false, uri = "", position = 0 } = opts || {};
  const playUrl = () => `/me/player/play?device_id=${encodeURIComponent(dev.id)}`;
  if (mute) {
    const v = await spotify(token, "PUT", volPath(dev.id, 0));
    if (!(v.ok || v.status === 204)) {
      const f = await readFail(v);
      return {
        ok: false,
        message: f.reason === "VOLUME_CONTROL_DISALLOW"
          ? "This PC won't let the widget turn its volume down, so playback was not started. Open Spotify on your phone instead."
          : "Couldn't silence " + (dev.name || "this device") + " first, so playback was not started.",
      };
    }
  }
  let r = await spotify(token, "PUT", playUrl(), {});
  if (!(r.ok || r.status === 204) && uri) {
    // Nothing was queued on that device; restart from the song we remember.
    const body = { uris: [uri] };
    if (Number.isFinite(position) && position > 0) body.position_ms = Math.round(position);
    r = await spotify(token, "PUT", playUrl(), body);
  }
  if (!(r.ok || r.status === 204)) return { ok: false, message: await spotifyErr(r) };
  // Re-assert: a transfer can restore the device's previous volume.
  if (mute) await spotify(token, "PUT", volPath(dev.id, 0));
  return { ok: true };
}

// Remember the live device and the current song in one small record. We read it once
// per state poll and only write when something actually changed.
async function rememberPlay(E, dev, track) {
  const cur = (await readJsonKey(E, NP_KEY, null)) || {};
  const next = { ...cur, at: Date.now() };
  let changed = false;
  if (dev?.id) {
    const name = dev.name || "";
    if (!cur.dev || cur.dev.id !== dev.id || cur.dev.name !== name) {
      next.dev = { id: dev.id, name, type: dev.type || "", at: Date.now() };
      changed = true;
    }
  }
  if (track?.uri) {
    const old = cur.track;
    if (!old || old.uri !== track.uri || Date.now() - (old.at || 0) >= NP_TOUCH_MS) {
      next.track = { ...track, deviceId: dev?.id || old?.deviceId || "", at: Date.now() };
      changed = true;
    }
  }
  if (changed) await writeJsonKey(E, NP_KEY, next, 86400);
}

// Did we silence a device on the user's behalf? Remembered so the widget can offer to
// unmute even while nothing is playing and no device reports a volume.
async function markMuted(E, on) {
  const cur = (await readJsonKey(E, NP_KEY, null)) || {};
  if (!!cur.muted === !!on) return;
  await writeJsonKey(E, NP_KEY, { ...cur, muted: !!on }, 86400);
}

// Nothing is playing: hand back the song we last saw so the controls survive, and the
// play button can wake the remembered device.
async function staleState(E, note) {
  const mem = (await readJsonKey(E, NP_KEY, null)) || {};
  const last = mem.track;
  const dev = mem.dev;
  const devName = dev?.name || "";
  const devId = dev?.id || "";
  if (!last?.uri || Date.now() - (last.at || 0) > NP_TTL_MS) {
    return { track: null, note: note || "No active device.", device: devName, deviceId: devId, muted: !!mem.muted };
  }
  return {
    track: {
      uri: last.uri,
      name: last.name || "",
      artist: last.artist || "",
      album: last.album || "",
      img: last.img || "",
      progress: Math.max(0, Math.min(last.progress || 0, last.duration || 0)),
      duration: last.duration || 0,
    },
    isPlaying: false,
    stale: true,
    shuffle: false,
    repeat: "off",
    volume: null,
    device: devName,
    deviceId: devId,
    muted: !!mem.muted,
  };
}

function actionRequest(b, deviceId) {
  const q = (p) => (deviceId ? p + (p.includes("?") ? "&" : "?") + "device_id=" + encodeURIComponent(deviceId) : p);
  switch (b.action) {
    case "play": return { method: "PUT", path: q("/me/player/play"), body: {} };
    case "pause": return { method: "PUT", path: q("/me/player/pause"), body: {} };
    case "next": return { method: "POST", path: q("/me/player/next") };
    case "previous": return { method: "POST", path: q("/me/player/previous") };
    case "seek":
      return { method: "PUT", path: q(`/me/player/seek?position_ms=${Math.max(0, Math.floor(Number(b.ms) || 0))}`), body: {} };
    case "volume":
      return { method: "PUT", path: q(`/me/player/volume?volume_percent=${Math.min(100, Math.max(0, Math.round(Number(b.percent) || 0)))}`), body: {} };
    case "shuffle":
      return { method: "PUT", path: q(`/me/player/shuffle?state=${b.on ? "true" : "false"}`), body: {} };
    case "repeat": {
      const m = ["off", "context", "track"].includes(b.mode) ? b.mode : "off";
      return { method: "PUT", path: q(`/me/player/repeat?state=${m}`), body: {} };
    }
    default:
      return null;
  }
}

async function playerControl(E, token, b) {
  const wanted = typeof b.device === "string" && b.device ? b.device : "";
  const pcName = typeof b.pc === "string" ? b.pc : "";
  const mem = (await readJsonKey(E, NP_KEY, null)) || {};

  // Keep the phone registered in Spotify Connect while it is only paused. A transfer to
  // the device that is already active is a no-op, so send a real command instead: a pause
  // targeted at the phone is delivered to it and can keep its session alive. (iOS still
  // suspends a locked app eventually - nothing server-side can prevent that.)
  if (b.action === "keepalive") {
    const dev = mem.dev;
    if (!dev?.id || isComputer(dev)) return { ok: true, skipped: true };
    const r = await spotify(token, "PUT", `/me/player/pause?device_id=${encodeURIComponent(dev.id)}`);
    if (r.ok || r.status === 204) return { ok: true };
    const f = await readFail(r);
    if (f.reason === "NO_ACTIVE_DEVICE" || r.status === 404) return { ok: false, gone: true };
    return { ok: true, skipped: true };
  }

  // Move playback to a device the user picked from the device list.
  if (b.action === "transfer") {
    if (!wanted) return { ok: false, message: "No device chosen." };
    const r = await spotify(token, "PUT", "/me/player", { device_ids: [wanted], play: !!b.play });
    if (!r.ok && r.status !== 204) return { ok: false, message: await spotifyErr(r) };
    const hit = ((await listDevices(token)) || []).find((d) => d.id === wanted);
    await rememberPlay(E, hit || { id: wanted, name: "", type: "" }, null);
    if (hit && !isComputer(hit)) await markMuted(E, false);
    return { ok: true, woke: true, device: hit?.name || "" };
  }

  const req = actionRequest(b, wanted);
  if (!req) return { ok: false, message: "Unknown action" };
  const forceMute = !!b.mute; // the widget is running the silent-PC fallback

  // Try the plain command first. Muting is skipped: nothing has played yet.
  if (!forceMute) {
    const r = await spotify(token, req.method, req.path, req.body);
    if (r.ok || r.status === 204) {
      if (b.action === "volume") await markMuted(E, Number(b.percent) === 0);
      return { ok: true };
    }
    const f = await readFail(r);
    if (!(f.reason === "NO_ACTIVE_DEVICE" || f.status === 404)) return { ok: false, message: failMessage(f) };
  }

  // Spotify has no active device: pick one, start there, and only then report success.
  const devices = await listDevices(token);
  if (!devices) return { ok: false, message: "Could not reach Spotify. Try again." };
  const pc = findPc(devices, pcName);

  if (b.action === "play" || forceMute) {
    const t = chooseTarget(devices, wanted, forceMute, mem.dev, pc);
    if (t.needsDevice) return { ok: false, needsDevice: true, devices: devices.map(devBrief), message: "Pick a device to play on." };
    if (!t.dev) {
      return {
        ok: false,
        needsPc: true,
        devices: devices.map(devBrief),
        message: devices.length
          ? "No reachable device to play on."
          : "No Spotify device is reachable. Open Spotify on your phone once, then try again.",
      };
    }
    const st = await startOn(token, t.dev, { mute: t.mute, uri: mem.track?.uri || "", position: mem.track?.progress || 0 });
    if (!st.ok) return { ok: false, message: st.message };
    await rememberPlay(E, t.dev, null);
    await markMuted(E, t.mute);
    return { ok: true, woke: true, muted: !!t.mute, device: t.dev.name || "" };
  }

  // Pause/next/previous/seek/... have nothing to start, so just wake what we remember.
  if (!devices.length) {
    return { ok: false, noDevice: true, devices: [], message: "No Spotify device is reachable. Open Spotify on your phone once, then try again." };
  }
  const target = pickDevice(devices, wanted, mem.dev);
  if (!target) return { ok: false, needsDevice: true, devices: devices.map(devBrief), message: "Pick a device first." };

  await spotify(token, "PUT", "/me/player", { device_ids: [target.id], play: false });
  const again = actionRequest(b, target.id);
  const r2 = await spotify(token, again.method, again.path, again.body);
  if (!(r2.ok || r2.status === 204)) return { ok: false, message: await spotifyErr(r2) };
  await rememberPlay(E, target, null);
  return { ok: true, woke: true, device: target.name || "" };
}

/* OAuth result page */

const escHtml = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const PAGE_CSS = `
:root{
  color-scheme:dark;
  --bg:#07080a;--panel:#101318;--panel2:#171c23;
  --line:rgba(255,255,255,.09);--line2:rgba(255,255,255,.18);
  --text:#f1f4f8;--mute:#8b94a4;
  --accent:#1ed760;--accent2:#2dd4bf;--ink:#04170b;--bad:#ff6b7a;
}
@media (prefers-color-scheme:light){
  :root{
    color-scheme:light;
    --bg:#f2f4f7;--panel:#ffffff;--panel2:#f1f4f7;
    --line:#e1e6ec;--line2:#ccd4de;
    --text:#0e1217;--mute:#66707e;
    --accent:#0a9d5a;--accent2:#0f9d8a;--ink:#ffffff;--bad:#d64550;
  }
}
*{box-sizing:border-box}
body{
  margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;
  background:
    radial-gradient(900px 500px at 10% -10%,rgba(30,215,96,.13),transparent 62%),
    radial-gradient(700px 420px at 100% 0%,rgba(45,212,191,.07),transparent 58%),
    var(--bg);
  color:var(--text);
  font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI Variable Text","Segoe UI",Roboto,sans-serif;
  -webkit-font-smoothing:antialiased;
}
.card{
  width:100%;max-width:440px;background:var(--panel);border:1px solid var(--line);
  border-radius:20px;padding:28px;box-shadow:0 44px 100px -56px rgba(0,0,0,.95);
}
.mark{
  width:46px;height:46px;border-radius:14px;display:grid;place-items:center;margin-bottom:16px;
  background:linear-gradient(140deg,var(--accent),var(--accent2));color:var(--ink);
  box-shadow:0 14px 30px -14px rgba(30,215,96,.85);
}
.mark svg{width:24px;height:24px;fill:currentColor}
.tick{
  width:54px;height:54px;border-radius:50%;display:grid;place-items:center;margin-bottom:16px;
  background:rgba(30,215,96,.14);color:var(--accent);
}
.tick svg{width:28px;height:28px;fill:currentColor}
h1{font-size:23px;letter-spacing:-.02em;margin:0 0 8px}
p{margin:0 0 18px;color:var(--mute);font-size:14px}
p.hint{font-size:12px;margin:-4px 0 14px}
p.hint a{color:var(--text);text-decoration:underline;text-underline-offset:2px}
p.hint a:hover{color:var(--accent)}
input,button{
  font:inherit;width:100%;border-radius:12px;padding:12px 14px;
  border:1px solid var(--line);background:var(--panel2);color:var(--text);
  transition:border-color .15s,filter .15s;
}
input{margin-bottom:10px}
input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(30,215,96,.14)}
input::placeholder{color:var(--mute)}
button{
  background:linear-gradient(140deg,var(--accent),var(--accent2));color:var(--ink);
  border:0;font-weight:700;cursor:pointer;margin-top:4px;
  box-shadow:0 12px 26px -14px rgba(30,215,96,.85);
}
button:hover{filter:brightness(1.06)}
button:active{transform:translateY(1px)}
a{color:var(--accent)}
a.btn{
  display:flex;align-items:center;justify-content:center;text-decoration:none;
  border-radius:12px;padding:11px 14px;font-weight:700;
  background:linear-gradient(140deg,var(--accent),var(--accent2));color:var(--ink);
}
a.btn.alt{background:transparent;border:1px solid var(--line);color:var(--text)}
a.btn:hover{filter:brightness(1.06)}
.actions{display:grid;gap:8px}
#code{text-align:center;text-transform:uppercase;letter-spacing:7px;font-weight:800;font-size:20px}
#err,#m{min-height:20px;margin:10px 0 0;font-size:13px;color:var(--bad)}
#m.ok{color:var(--accent)}
a.dl{
  display:block;text-decoration:none;color:inherit;background:var(--panel2);
  border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin-bottom:10px;
  transition:border-color .15s,transform .15s;
}
a.dl:hover{border-color:var(--accent);transform:translateY(-1px)}
a.dl b{display:block;color:var(--text);font-size:14.5px}
a.dl span{display:block;color:var(--mute);font-size:12.5px;margin-top:2px}
.fine{font-size:12px;color:var(--mute);margin-top:18px;line-height:1.5}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
`;

const MARK = '<div class="mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg></div>';

function pageShell(title, inner) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex, nofollow"><title>' + escHtml(title) + '</title>' +
    '<style>' + PAGE_CSS + '</style></head><body><main class="card">' + inner + '</main></body></html>';
}

function oauthPage(message, status = 400) {
  return new Response(
    pageShell("Playlist Desk", MARK +
      "<h1>Playlist Desk</h1><p>" + escHtml(message) + "</p>" +
      '<div class="actions"><a class="btn" href="/login">Try again</a>' +
      '<a class="btn alt" href="/request">Request access</a>' +
      '<a class="btn alt" href="/">Home</a></div>'),
    { status, headers: PAGE_HEADERS }
  );
}

function pairPage(message) {
  return new Response(
    pageShell("Playlist Mini - connect", MARK +
      "<h1>Connect Playlist Mini</h1>" +
      "<p>" + (message ? escHtml(message) : "Open this page on the phone you use Spotify on, then enter the code shown in the app.") + "</p>" +
      '<form method="get" action="/pair">' +
      '<input id="code" name="c" inputmode="text" autocapitalize="characters" autocomplete="off" maxlength="8" placeholder="CODE" required>' +
      '<button type="submit">Connect</button></form>' +
      '<p class="hint" style="margin-top:16px"><a href="/request">Not added to this app yet? Request access</a></p>'),
    { headers: PAGE_HEADERS }
  );
}

const pairDonePage = () =>
  new Response(
    pageShell("Connected",
      '<div class="tick"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg></div>' +
      "<h1>Connected</h1><p>You're signed in. Go back to the Playlist Mini window - it will pick up the session on its own.</p>"),
    { headers: PAGE_HEADERS }
  );

function requestPage() {
  const html = pageShell("Request access", MARK +
    "<h1>Request access</h1><p>Not on this app's Spotify allowlist yet? Leave your email and the owner will add your account. Then press Connect Spotify again.</p>" +
    '<form id="f">' +
    '<input id="e" name="email" type="email" placeholder="Your Spotify email" maxlength="160" autocomplete="email" required>' +
    '<input id="n" name="name" placeholder="Your name (optional)" maxlength="80" autocomplete="name">' +
    '<button type="submit">Send request</button></form>' +
    '<p class="hint">Use the email on your Spotify account (Settings &rarr; Account &rarr; Email).</p><p id="m"></p>' +
    "<script>(function(){var f=document.getElementById('f'),m=document.getElementById('m');" +
    "f.addEventListener('submit',async function(ev){ev.preventDefault();m.className='';m.textContent='Sending...';" +
    "try{var r=await fetch('/api/access',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:document.getElementById('n').value,email:document.getElementById('e').value})});" +
    "var d={};try{d=await r.json()}catch(e){}" +
    "if(r.ok&&d.ok){f.style.display='none';m.className='ok';m.textContent='Request sent. The owner will add your Spotify account, then press Connect Spotify again.';}" +
    "else{m.textContent=d.error||'Could not send. Try again.';}}catch(e){m.textContent='Network error.';}});})();</script>");
  return new Response(html, { headers: PAGE_HEADERS });
}

/* Dashboard API */

async function handleApi(req, env, url) {
  const path = url.pathname;

  if (path === "/api/me" && req.method === "GET") {
    const uid = await readSession(req, env);
    if (!uid) return json({ error: "unauthorized" }, 401);
    const [prof, admin] = await Promise.all([getProfile(env, uid), isAdmin(env, uid)]);
    const connected = !!(await ctxFor(env, uid).KV.get("refresh"));
    return json({ id: uid, name: (prof && prof.name) || "", admin, connected });
  }

  if (path === "/api/pair" && req.method === "POST") {
    if (await pairRateLimited(env, req)) return json({ error: "Too many attempts. Try again later." }, 429);
    return json(await createPair(env, url.origin));
  }

  if (path === "/api/access" && req.method === "POST") {
    if (await accessRateLimited(env, req)) return json({ ok: false, error: "Too many requests. Try again later." }, 429);
    const body = await req.json().catch(() => ({}));
    const res = await addAccessRequest(env, body.name, body.email);
    return json(res, res.ok ? 200 : 400);
  }

  if (path === "/api/pair/status" && req.method === "GET") {
    const c = (url.searchParams.get("c") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const rec = c ? await getPair(env, c) : null;
    return json({ status: rec ? rec.status : "unknown" });
  }

  if (path === "/api/pair/claim" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const res = await claimPair(env, String(body.code || "").toUpperCase(), String(body.verifier || ""));
    if (res.status === "done") {
      return json({ ok: true, status: "done" }, 200, { "set-cookie": await makeSessionCookie(env, res.uid) });
    }
    return json({ ok: false, status: res.status });
  }

  const uid = await readSession(req, env);
  if (!uid) return json({ error: "unauthorized" }, 401);
  const E = ctxFor(env, uid);

  // CSRF defence on top of SameSite=Strict
  if (req.method === "POST") {
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin) return json({ error: "bad origin" }, 403);
    if (!(req.headers.get("content-type") || "").includes("application/json")) return json({ error: "bad content type" }, 415);
  }

  if (path === "/api/logout" && req.method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": clearCookie });
  }

  if (path === "/api/disconnect" && req.method === "POST") {
    await Promise.all([E.KV.delete("refresh"), E.KV.delete("access"), revokeToken(env, uid)]);
    return json({ ok: true }, 200, { "set-cookie": clearCookie });
  }

  if (path === "/api/token" && req.method === "GET") return json(await tokenMeta(env, uid));
  if (path === "/api/token" && req.method === "POST") return json(await issueToken(env, uid));

  // Admin: registered users and pending access requests
  if ((path === "/api/users" || path === "/api/access") && req.method === "GET") {
    if (!(await isAdmin(env, uid))) return json({ error: "forbidden" }, 403);
    const users = await listUsers(env);
    const out = [];
    for (const u of users) {
      out.push({
        id: u.id,
        name: u.name || "",
        email: u.email || "",
        addedAt: u.addedAt || null,
        connected: !!(await ctxFor(env, u.id).KV.get("refresh")),
        admin: await isAdmin(env, u.id),
      });
    }
    return json({ users: out, requests: await readAccess(env), max: Number(env.MAX_USERS) || 10 });
  }

  if (path === "/api/access/dismiss" && req.method === "POST") {
    if (!(await isAdmin(env, uid))) return json({ error: "forbidden" }, 403);
    const body = await req.json().catch(() => ({}));
    return json(await removeAccessRequest(env, String(body.id || "")));
  }

  if (path === "/api/state" && req.method === "GET") {
    const token = await getAccessToken(E);
    const r = await spotify(token, "GET", "/me/player?additional_types=episode");
    if (r.status === 204 || !r.ok) {
      return json(await staleState(E, r.status === 204 ? "" : "Spotify error (" + r.status + ")"));
    }
    const d = await r.json();
    const base = {
      isPlaying: !!d.is_playing,
      shuffle: !!d.shuffle_state,
      repeat: d.repeat_state || "off",
      volume: d.device?.volume_percent ?? null,
      device: d.device?.name || "",
      deviceId: d.device?.id || "",
      muted: (d.device?.volume_percent ?? -1) === 0 && isComputer(d.device),
    };
    if (d.currently_playing_type !== "track" || !d.item) return json({ ...base, track: null, note: "Not a song" });
    const track = {
      uri: d.item.uri,
      name: d.item.name,
      artist: d.item.artists?.map((a) => a.name).join(", ") ?? "",
      album: d.item.album?.name ?? "",
      img: pickImg(d.item.album?.images),
      progress: d.progress_ms ?? 0,
      duration: d.item.duration_ms ?? 0,
    };
    await rememberPlay(E, d.device, track);
    return json({ ...base, track });
  }

  if (path === "/api/liked" && req.method === "GET") {
    // One call per song change, so the heart knows whether it starts filled.
    const uri = url.searchParams.get("uri") || "";
    if (!/^spotify:(track|episode):[A-Za-z0-9]+$/.test(uri)) return json({ ok: false, liked: false });
    const liked = await containsUri(await getAccessToken(E), uri);
    return json({ ok: liked !== null, liked: !!liked });
  }

  if (path === "/api/devices" && req.method === "GET") {
    const devices = await listDevices(await getAccessToken(E));
    if (!devices) return json({ ok: false, devices: [], message: "Could not reach Spotify." });
    const remembered = ((await readJsonKey(E, NP_KEY, null)) || {}).dev;
    const pc = findPc(devices, url.searchParams.get("pc") || "");
    return json({ ok: true, devices: devices.map(devBrief), last: remembered?.id || "", pc: pc?.id || "", pcName: pc?.name || "" });
  }

  if (path === "/api/player" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    return json(await playerControl(E, await getAccessToken(E), body));
  }

  if (path === "/api/log" && req.method === "GET") return json({ log: await readLog(E) });

  if (path === "/api/playlists" && req.method === "GET") {
    return json({ playlists: await listPlaylists(await getAccessToken(E)) });
  }

  if (path === "/api/now" && req.method === "GET") {
    const token = await getAccessToken(E);
    const r = await fetch(`${API}/me/player/currently-playing?additional_types=episode`, {
      headers: { Authorization: "Bearer " + token },
    });
    if (r.status === 204) return json({ track: null });
    if (!r.ok) return json({ track: null, note: "Spotify error (" + r.status + ")" });
    const d = await r.json();
    if (d.currently_playing_type !== "track" || !d.item) return json({ track: null, note: "Not a song" });
    return json({
      isPlaying: !!d.is_playing,
      track: {
        uri: d.item.uri,
        name: d.item.name,
        artist: d.item.artists?.map((a) => a.name).join(", ") ?? "",
        album: d.item.album?.name ?? "",
        img: pickImg(d.item.album?.images),
        progress: d.progress_ms ?? 0,
        duration: d.item.duration_ms ?? 0,
      },
    });
  }

  if (path === "/api/remove" && req.method === "POST") {
    const { playlistId, uri } = await req.json().catch(() => ({}));
    if (!/^[A-Za-z0-9]{22}$/.test(playlistId || "") || !/^spotify:track:[A-Za-z0-9]{22}$/.test(uri || "")) {
      return json({ ok: false, message: "Bad request" }, 400);
    }
    return json(await removeSpecific(E, playlistId, uri, "dashboard"));
  }

  return json({ error: "not found" }, 404);
}

const H = {
  json, text, pickImg, getAccessToken, resolvePlaylist, playlistLabel, playlistCall,
  isInPlaylist, removeTrack, logEvent, readLog, listPlaylists, isAuthed: readSession,
  pageShell, pageCss: PAGE_CSS, pageMark: MARK,
};

/* Router */

export default {
  async scheduled(event, env) {
    try {
      const users = await listUsers(env);
      const admin = env.ADMIN_UID || users[0]?.id;
      if (!admin) return;
      const E = ctxFor(env, admin);
      await getAccessToken(E).catch(() => {});
      await backupStep(E, H, false);
    } catch (e) {
      console.log("scheduled failed: " + e.message);
    }
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/") return new Response(dashboardHtml, { headers: PAGE_HEADERS });
      const ex = await handleExtras(req, env, url, { ...H, ctx });
      if (ex) return ex;
      if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
      if (url.pathname.startsWith("/api/")) return await handleApi(req, env, url);

      if (url.pathname === "/login") {
        if (req.method !== "GET") return text("Method not allowed", 405);
        const pair = (url.searchParams.get("pair") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const uid = await readSession(req, env);
        if (uid && url.searchParams.get("reconnect") !== "1") {
          // Already signed in: no need to re-consent, just bind the pairing to this account.
          if (pair) await completePair(env, pair, uid);
          return Response.redirect(url.origin + sanitizeNext(url.searchParams.get("next") || (pair ? "/pair/done" : "/")), 302);
        }
        return startOAuth(env, url);
      }

      if (url.pathname === "/callback") {
        if (await oauthRateLimited(env, req)) return text("Too many attempts. Try again later.", 429);
        try {
          const { uid, next } = await finishOAuth(env, url);
          return new Response(null, {
            status: 302,
            headers: { location: next, "set-cookie": await makeSessionCookie(env, uid) },
          });
        } catch (e) {
          if (e instanceof OAuthError) return oauthPage(e.message, e.status);
          throw e;
        }
      }

      if (url.pathname === "/pair") {
        if (req.method !== "GET") return text("Method not allowed", 405);
        const c = (url.searchParams.get("c") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const rec = c ? await getPair(env, c) : null;
        if (rec) return Response.redirect(url.origin + "/login?pair=" + c + "&next=/pair/done", 302);
        return pairPage(c ? "That code is not valid or has expired. Enter a current code from the app." : "");
      }

      if (url.pathname === "/pair/done") return pairDonePage();

      if (url.pathname === "/request") return requestPage();

      return text("Not found", 404);
    } catch (e) {
      if (url.pathname.startsWith("/api/")) {
        if (isReconnect(e)) return json({ error: "reconnect", message: e.message }, 401);
        return json({ error: e.message }, 500);
      }
      if (isReconnect(e)) return text("Reconnect Spotify at /login", 401);
      return text("Error: " + e.message, 500);
    }
  },
};
