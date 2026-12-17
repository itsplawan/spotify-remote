# Playlist Desk / Playlist Mini

A remote-control stack for Spotify for situations where Spotify itself is blocked or impractical on your network (e.g. a work LAN). A **Cloudflare Worker** talks to the Spotify API on your behalf, a web dashboard manages playlists, and a tiny **always-on-top desktop overlay** (Playlist Mini) gives you playback control and OS media keys.

## Features

**Playlist Desk (web dashboard)**
- Now playing, playback controls (play / pause / next / previous / seek / volume / shuffle / repeat) against any Spotify Connect device
- Add the current song to a playlist, with undo
- Like / unlike from Liked Songs
- Activity log with search & filters, adds-over-14-days chart, top playlists/artists
- Admin panel: users & access requests, library backups & restore, insights
- Shortcut / widget key (`x-key` header) for `/add`, `/undo`, `/like`, `/move`, `/widget`

**Playlist Mini (desktop overlay)**
- Frameless, always-on-top, draggable & resizable; remembers position and size
- Compact size-aware layout that adapts when the window is squeezed
- OS media keys + Windows "Now Playing" overlay via SystemMediaTransportControls (SMTC)
- Toggle hotkey (`Ctrl+Alt+N`) and pin-on-top
- Pair-from-phone login for networks that block Spotify's sign-in page

**iOS Shortcuts & widget key**
Drive it from the **iOS Shortcuts app** (or any HTTP client) without logging in, using a per-user **widget key** sent as the `x-key` header — create/rotate the key under *Advanced → Shortcut & widget key* in the dashboard.

Endpoints (all accept the `x-key` header):
- `GET /widget` — the currently playing track (`name`, `artist`, `album`, `artwork`; pass `?tz=` for extra stats)
- `POST /add` — add the currently playing song to one or more playlists
- `POST /undo` — undo the last add
- `POST /like` — like/unlike the current song
- `POST /move` — move the current song from one playlist to another (`x-from` header = source)

Playlist input for `/add` and `/move` is deliberately forgiving — give it any of:
- a **full link** (`https://open.spotify.com/playlist/<id>` or `spotify:playlist:<id>`),
- just the **playlist id**,
- or a **name** — it tries an exact match first, then falls back to the closest partial match, so "study beats" still finds your "Study Beats 2026".

## Architecture

```
Cloudflare Worker  <-->  Spotify Web API (with your tokens)
    |--- Playlist Desk (dashboard.html)      web UI
    |--- Playlist Mini (mini.html)           overlay UI
    |--- /download host zip                  distributed via KV
    |--- PlaylistMini (C#/WebView2 host)     draws the overlay window, SMTC
```

### `src/` — Cloudflare Worker (ES modules)
- `auth.js` — Spotify OAuth (authorization code + phone-pair flow), signed session cookies, per-user tokens in KV, users & admin
- `index.js` — router: state, player, add/undo/like, log/stats, devices, token, pair, users
- `extras.js` — search & insights, backups/restore, downloads, widget keys, web manifest
- `dashboard.html` — the Playlist Desk web UI
- `mini.html` — the Playlist Mini overlay UI (container-query based, size-aware)

### `PlaylistMini/` — desktop host (C# / .NET 11, WinForms + WebView2)
- `Program.cs` — frameless always-on-top window, edge drag-to-resize, pin & toggle, SMTC media controls, message bridge to `mini.html`
- `PlaylistMini.csproj`

### Storage (Cloudflare Workers KV)
Per-user Spotify access/refresh tokens, users & profiles, activity log, playlist-name caches, OAuth/pair state, backups, widget keys, the desktop-host download zip.

## Setup & deploy

1. `wrangler.toml` — set your **KV namespace id** and **`ADMIN_UID`** (they're placeholders in this repo on purpose).
2. Create a Spotify app and store its credentials as worker **secrets** (never commit them):
   ```
   wrangler secret put CLIENT_ID
   wrangler secret put CLIENT_SECRET
   wrangler secret put SESSION_SECRET
   ```
3. Deploy:
   ```
   npm install
   npm run deploy
   ```

### Building the desktop host
The host is a .NET 11 WinForms app. Build and re-upload it to KV (so `/download` serves it):
```
.\build-host.ps1          # dotnet publish + zip
.\build-host.ps1 -Upload  # + push zip to KV as dl:PlaylistMini-Windows.zip
```
Note: KV values are capped at 25 MB, so the host publishes **framework-dependent** (not self-contained) and needs the .NET 11 Windows Desktop Runtime on machines that run it.

## Security notes
- Never commit secrets. `CLIENT_ID`, `CLIENT_SECRET`, `SESSION_SECRET` live only as Cloudflare secret bindings.
- `ADMIN_UID` pins the admin account. Without it the app falls back to "first user to sign in is admin" — set it.
- `wrangler.toml`, `.gitignore`, and the publish scripts are committed with sensitive values redacted.

## License
Private / personal use. Not affiliated with Spotify.
