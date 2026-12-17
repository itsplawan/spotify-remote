// Identity, sessions, Spotify OAuth and per-user storage for Playlist Desk.
// One Spotify app, one refresh token per user, one signed session cookie.

const API = "https://api.spotify.com/v1";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const SESSION_DAYS = 30;
const OAUTH_TTL = 600;
const OAUTH_MAX_PER_HOUR = 60;

export const SCOPES = [
  "user-read-currently-playing",
  "user-read-playback-state",
  "playlist-modify-public",
  "playlist-modify-private",
  "playlist-read-private",
  "playlist-read-collaborative",
  "user-modify-playback-state",
  "user-library-modify",
  "user-library-read",
  "user-top-read",
  "user-read-recently-played",
  "user-read-private",
  "user-read-email",
].join(" ");

const enc = new TextEncoder();

export class ReconnectError extends Error {
  constructor(message = "Spotify connection expired. Connect again.") {
    super(message);
    this.code = "RECONNECT";
  }
}
export const isReconnect = (e) => !!e && e.code === "RECONNECT";

export class OAuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/* ---------- scoped storage ---------- */

export function scopedKV(kv, uid) {
  const prefix = `u:${uid}:`;
  return {
    get: (key, type) => kv.get(prefix + key, type),
    put: (key, value, opts) => kv.put(prefix + key, value, opts),
    delete: (key) => kv.delete(prefix + key),
    list: (opts = {}) => kv.list({ ...opts, prefix: prefix + (opts.prefix || "") }),
  };
}

// Everything downstream receives this instead of env: KV is scoped, creds are passed through.
export const ctxFor = (env, uid) => ({
  KV: scopedKV(env.KV, uid),
  USER_ID: uid,
  CLIENT_ID: env.CLIENT_ID,
  CLIENT_SECRET: env.CLIENT_SECRET,
});

/* ---------- cookies / sessions ---------- */

export async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export function getCookie(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? m[1] : null;
}

export const clearCookie = "sid=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0";

// Falls back to AUTH_KEY so the app still boots before SESSION_SECRET is set.
const sessionSecret = (env) => env.SESSION_SECRET || env.AUTH_KEY || "change-me";

export async function makeSessionCookie(env, uid) {
  const exp = Date.now() + SESSION_DAYS * 86400 * 1000;
  const sig = await hmac(sessionSecret(env), "s|" + uid + "|" + exp);
  return `sid=${uid}.${exp}.${sig}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
}

export async function readSession(req, env) {
  const tok = getCookie(req, "sid");
  if (!tok) return null;
  const parts = tok.split(".");
  if (parts.length !== 3) return null;
  const [uid, exp, sig] = parts;
  if (!/^[A-Za-z0-9]{1,64}$/.test(uid)) return null;
  if (!(Number(exp) > Date.now())) return null;
  const want = await hmac(sessionSecret(env), "s|" + uid + "|" + exp);
  return safeEqual(sig, want) ? uid : null;
}

/* ---------- users ---------- */

async function readUsers(env) {
  try {
    const a = JSON.parse((await env.KV.get("users")) || "[]");
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

export async function listUsers(env) {
  return readUsers(env);
}

export async function getProfile(env, uid) {
  try {
    const p = JSON.parse((await env.KV.get("profile:" + uid)) || "null");
    if (p && p.id) return p;
  } catch {}
  const users = await readUsers(env);
  return users.find((u) => u.id === uid) || null;
}

export async function addUser(env, profile) {
  if (!profile || !/^[A-Za-z0-9]{1,64}$/.test(profile.id || "")) return { ok: false, reason: "bad-profile" };
  const users = await readUsers(env);
  const i = users.findIndex((u) => u.id === profile.id);
  if (i >= 0) {
    const user = { ...users[i], name: profile.name || users[i].name || "", email: profile.email || users[i].email || "" };
    users[i] = user;
    await env.KV.put("users", JSON.stringify(users));
    await env.KV.put("profile:" + user.id, JSON.stringify(user));
    return { ok: true, user, existing: true };
  }
  const max = Number(env.MAX_USERS) || 10;
  if (users.length >= max) return { ok: false, reason: "full" };
  const user = { id: profile.id, name: profile.name || "", email: profile.email || "", addedAt: Date.now() };
  users.push(user);
  await env.KV.put("users", JSON.stringify(users));
  await env.KV.put("profile:" + user.id, JSON.stringify(user));
  return { ok: true, user };
}

// ADMIN_UID wins; until it is set, the first registered user is the owner.
export async function isAdmin(env, uid) {
  if (!uid) return false;
  const admin = env.ADMIN_UID || (await readUsers(env))[0]?.id;
  return admin === uid;
}

/* ---------- Spotify tokens ---------- */

export async function tokenRequest(env, params) {
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(env.CLIENT_ID + ":" + env.CLIENT_SECRET),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
  });
  let d = {};
  try {
    d = await r.json();
  } catch {}
  if (!r.ok) {
    if (d.error === "invalid_grant") throw new ReconnectError(d.error_description || undefined);
    throw new Error("Token error: " + (d.error_description || d.error || r.status));
  }
  return d;
}

// Single-flight per user inside this isolate; a losing isolate retries after re-reading the token.
const REFRESHING = new Map();

export async function getAccessToken(env) {
  const cached = await env.KV.get("access");
  if (cached) return cached;

  const uid = env.USER_ID || "anon";
  if (REFRESHING.has(uid)) return REFRESHING.get(uid);

  const job = (async () => {
    let refresh = await env.KV.get("refresh");
    if (!refresh) throw new ReconnectError("Not connected to Spotify.");
    let d;
    try {
      d = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: refresh });
    } catch (e) {
      if (!isReconnect(e)) throw e;
      const again = await env.KV.get("refresh");
      if (!again || again === refresh) throw e;
      d = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: again });
    }
    if (d.refresh_token) await env.KV.put("refresh", d.refresh_token);
    await env.KV.put("access", d.access_token, { expirationTtl: 3000 });
    return d.access_token;
  })();

  REFRESHING.set(uid, job);
  try {
    return await job;
  } finally {
    REFRESHING.delete(uid);
  }
}

/* ---------- OAuth ---------- */

const randHex = (n = 24) => {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
};

export function sanitizeNext(next, fallback = "/") {
  const s = String(next || "");
  return s === "/" || s === "/mini" || s === "/download" || s === "/pair/done" ? s : fallback;
}

export async function startOAuth(env, url) {
  const next = sanitizeNext(url.searchParams.get("next"));
  const force = url.searchParams.get("reconnect") === "1" || url.searchParams.get("force") === "1";
  const pair = (url.searchParams.get("pair") || "").toUpperCase().replace(/[^A-Z0-9]/g, "") || null;
  const state = randHex(24);
  await env.KV.put("oauth:" + state, JSON.stringify({ next, pair, t: Date.now() }), { expirationTtl: OAUTH_TTL });

  const auth = new URL("https://accounts.spotify.com/authorize");
  auth.search = new URLSearchParams({
    client_id: env.CLIENT_ID,
    response_type: "code",
    redirect_uri: url.origin + "/callback",
    scope: SCOPES,
    state,
    ...(force ? { show_dialog: "true" } : {}),
  });
  return Response.redirect(auth.toString(), 302);
}

export async function finishOAuth(env, url) {
  const state = url.searchParams.get("state") || "";
  let rec = null;
  try {
    rec = JSON.parse((state && (await env.KV.get("oauth:" + state))) || "null");
  } catch {}
  if (!rec) throw new OAuthError("This login link expired or was already used. Try again.", 400);
  await env.KV.delete("oauth:" + state);

  const err = url.searchParams.get("error");
  if (err) {
    throw new OAuthError(err === "access_denied" ? "You cancelled the Spotify login." : "Spotify returned an error: " + err, 400);
  }
  const code = url.searchParams.get("code");
  if (!code) throw new OAuthError("Spotify did not return a code. Try again.", 400);

  let d;
  try {
    d = await tokenRequest(env, { grant_type: "authorization_code", code, redirect_uri: url.origin + "/callback" });
  } catch (e) {
    throw new OAuthError("Spotify rejected the login: " + e.message, 502);
  }
  if (!d.refresh_token) throw new OAuthError("Spotify did not return a refresh token. Try again.", 502);

  const me = await fetch(API + "/me", { headers: { Authorization: "Bearer " + d.access_token } });
  if (!me.ok) throw new OAuthError("Couldn't read your Spotify profile (" + me.status + ").", 502);
  const prof = await me.json();
  if (!prof.id) throw new OAuthError("Spotify profile has no id.", 502);

  const added = await addUser(env, { id: prof.id, name: prof.display_name || "", email: prof.email || "" });
  if (!added.ok) throw new OAuthError("This beta is full. Ask the owner for a spot.", 403);

  const E = ctxFor(env, prof.id);
  await E.KV.put("refresh", d.refresh_token);
  if (d.access_token) await E.KV.put("access", d.access_token, { expirationTtl: 3000 });
  if (rec.pair) await completePair(env, rec.pair, prof.id);

  return { uid: prof.id, next: sanitizeNext(rec.next) };
}

/* ---------- device pairing (for the native app / blocked networks) ---------- */

const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIR_TTL = 1200;

export async function createPair(env, origin) {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const code = [...bytes].map((b) => PAIR_ALPHABET[b % PAIR_ALPHABET.length]).join("");
  const verifier = randHex(24);
  await env.KV.put("pair:" + code, JSON.stringify({ v: verifier, status: "pending", t: Date.now() }), { expirationTtl: PAIR_TTL });
  return { code, verifier, url: origin + "/pair?c=" + code };
}

export async function getPair(env, code) {
  if (!/^[A-Z0-9]{4,12}$/.test(code || "")) return null;
  try {
    const r = JSON.parse((await env.KV.get("pair:" + code)) || "null");
    return r && r.v ? r : null;
  } catch {
    return null;
  }
}

export async function completePair(env, code, uid) {
  const rec = await getPair(env, code);
  if (!rec) return false;
  await env.KV.put("pair:" + code, JSON.stringify({ ...rec, status: "done", uid }), { expirationTtl: PAIR_TTL });
  return true;
}

export async function claimPair(env, code, verifier) {
  const rec = await getPair(env, code);
  if (!rec) return { status: "invalid" };
  if (!verifier || !safeEqual(String(verifier), rec.v)) return { status: "invalid" };
  if (rec.status !== "done" || !rec.uid) return { status: "pending" };
  await env.KV.delete("pair:" + code);
  return { status: "done", uid: rec.uid };
}

export async function pairRateLimited(env, req) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const key = "rl:pair:" + ip;
  let rec = { n: 0 };
  try {
    rec = JSON.parse((await env.KV.get(key)) || "null") || { n: 0 };
  } catch {}
  if (rec.n >= 30) return true;
  rec.n += 1;
  await env.KV.put(key, JSON.stringify(rec), { expirationTtl: 3600 });
  return false;
}

/* ---------- access requests (for people not yet on the Spotify allowlist) ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function readAccess(env) {
  try {
    const a = JSON.parse((await env.KV.get("accessreq")) || "[]");
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

export async function addAccessRequest(env, name, email) {
  const n = String(name || "").trim().slice(0, 80);
  const e = String(email || "").trim().toLowerCase().slice(0, 160);
  if (!EMAIL_RE.test(e)) return { ok: false, error: "Enter a valid email." };
  const list = await readAccess(env);
  const existing = list.find((x) => x.email === e);
  const rec = { id: (existing && existing.id) || randHex(6), name: n, email: e, t: Date.now() };
  const next = [rec, ...list.filter((x) => x.email !== e)].slice(0, 100);
  await env.KV.put("accessreq", JSON.stringify(next));
  return { ok: true };
}

export async function removeAccessRequest(env, id) {
  const list = await readAccess(env);
  await env.KV.put("accessreq", JSON.stringify(list.filter((x) => x.id !== id)));
  return { ok: true };
}

export async function accessRateLimited(env, req) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const key = "rl:access:" + ip;
  let rec = { n: 0 };
  try {
    rec = JSON.parse((await env.KV.get(key)) || "null") || { n: 0 };
  } catch {}
  if (rec.n >= 20) return true;
  rec.n += 1;
  await env.KV.put(key, JSON.stringify(rec), { expirationTtl: 3600 });
  return false;
}

export async function oauthRateLimited(env, req) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const key = "rl:oauth:" + ip;
  let rec = { n: 0 };
  try {
    rec = JSON.parse((await env.KV.get(key)) || "null") || { n: 0 };
  } catch {}
  if (rec.n >= OAUTH_MAX_PER_HOUR) return true;
  rec.n += 1;
  await env.KV.put(key, JSON.stringify(rec), { expirationTtl: 3600 });
  return false;
}

/* ---------- shortcut / widget keys ---------- */

export async function hashToken(token) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(String(token)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const randToken = () => {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function uidForKey(env, key) {
  if (!key) return null;
  if (env.AUTH_KEY && safeEqual(String(key), env.AUTH_KEY)) {
    const users = await readUsers(env);
    return env.ADMIN_UID || users[0]?.id || null;
  }
  const uid = await env.KV.get("key:" + (await hashToken(key)));
  return uid || null;
}

export async function tokenMeta(env, uid) {
  try {
    const m = JSON.parse((await ctxFor(env, uid).KV.get("keymeta")) || "null");
    if (m && m.last4) return { last4: m.last4, at: m.at || null };
  } catch {}
  return { last4: null, at: null };
}

export async function issueToken(env, uid) {
  const E = ctxFor(env, uid);
  let old = null;
  try {
    old = JSON.parse((await E.KV.get("keymeta")) || "null");
  } catch {}
  if (old && old.h) await env.KV.delete("key:" + old.h);

  const token = randToken();
  const h = await hashToken(token);
  const meta = { h, last4: token.slice(-4), at: Date.now() };
  await env.KV.put("key:" + h, uid);
  await E.KV.put("keymeta", JSON.stringify(meta));
  return { ok: true, token, last4: meta.last4, at: meta.at };
}

export async function revokeToken(env, uid) {
  const E = ctxFor(env, uid);
  let old = null;
  try {
    old = JSON.parse((await E.KV.get("keymeta")) || "null");
  } catch {}
  if (old && old.h) await env.KV.delete("key:" + old.h);
  await E.KV.delete("keymeta");
}
