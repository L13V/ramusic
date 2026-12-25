// server.js
import 'dotenv/config';
import express from 'express';
import https from 'https';
import QRCode from 'qrcode';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { writeFileSync, mkdirSync, rmSync } from 'fs';
import crypto from 'crypto';
import { getState, setWebDeviceId, getWebDeviceId, currentJoinUrl, refreshJam } from './lib/spotify.js';
import { demoState } from './lib/demo.js';
import { getWeather } from './lib/weather.js';
import {
  isConfigured, getCreds, saveStore, loadStore, disconnect,
  createLoginUrl, exchangeCode, getProfile, getAccessToken, lanIp, getTls,
} from './lib/auth.js';
import WebSocket, { WebSocketServer } from 'ws';
if (!globalThis.WebSocket) globalThis.WebSocket = WebSocket;
import { startTunnel, stopTunnel, tunnelState, tunnelPending } from './lib/tunnel.js';
import { getCountdowns, parseExtraDates } from './lib/countdowns.js';
import { tasksEnabled, getTasks, getSeasons, setTaskChecked } from './lib/tasks.js';
import { INSTANCE_ID, cloudflareEnabled } from './lib/cloudflared.js';
import { startRemote, stopRemote, getFrame, sendInput, remoteState, addRemoteSubscriber } from './lib/remote.js';
import { getWebToken as prewarmWebToken } from './lib/webtoken.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const PORT = Number(env.PORT) || 3000;
const HTTPS_PORT = Number(env.HTTPS_PORT) || PORT + 443; // 3443 by default

const app = express();
app.set('trust proxy', true); // reverse proxy / tunnel sits in front during setup
app.use(express.json());
app.use(express.static(join(__dirname, 'public')));

const isDemo = () => String(env.DEMO).toLowerCase() === 'true' || env.DEMO === '1';
const tunnelEnabled = () => String(env.TUNNEL ?? 'true').toLowerCase() !== 'false';
const webPlayerEnabled = () => String(env.WEBPLAYER ?? 'true').toLowerCase() !== 'false';

// Dashboard preferences: values saved from /setup (the .data store) win over
// .env, same rule as credentials. Empty store value = fall back to env.
const prefs = () => {
  const s = loadStore();
  return {
    weatherCity: s.weatherCity || env.WEATHER_CITY || '',
    countdownDate: s.countdownDate || env.COUNTDOWN_DATE || '',
    countdownLabel: s.countdownLabel || env.COUNTDOWN_LABEL || '',
    tasksSeason: s.tasksSeason || env.TASKS_SEASON || '',
    teamNumber: s.teamNumber || env.TEAM_NUMBER || '',
    buildEnd: s.buildEnd || '',
    extraDates: s.extraDates || '',
  };
};
const tbaKey = () => loadStore().tbaKey || env.TBA_API_KEY || '';
const countdowns = (opts) => {
  const p = prefs();
  return getCountdowns({ team: p.teamNumber, tbaKey: tbaKey(), extra: p.extraDates, buildEnd: p.buildEnd }, opts);
};

// Client-facing config, shared by every /api/state response.
const clientConfig = () => ({
  clock24h: String(env.CLOCK_24H).toLowerCase() === 'true',
  refreshMs: Number(env.REFRESH_MS) || 5000,
  city: prefs().weatherCity,
  countdown: { date: prefs().countdownDate, label: prefs().countdownLabel },
  webPlayer: webPlayerEnabled() && !isDemo(),
  deviceName: env.WEBPLAYER_NAME || 'TV Jam',
  // Volume/playback exist whenever an account is connected — covers the Pi's
  // librespot device even when the browser Web Playback SDK is off.
  canPlay: !isDemo() && isConfigured(env),
});

// Keep a public localtunnel up the whole time (not just for setup): it's
// the address the phone uses for sign-in AND the one the Jam QR points at, so
// scanners can reach it from anywhere — not only the TV's local network. The TV
// itself stays a plain web client on localhost. Set TUNNEL=false to disable
// (then the QR falls back to the LAN address, same-Wi-Fi only).
function ensureTunnel() {
  if (!tunnelEnabled() || isDemo()) return;
  // Retry on 'error' as well as 'off': a single failed attempt used to wedge the
  // tunnel for the whole process, which is why the setup QR fell back to the LAN
  // address permanently. startTunnel() throttles its own retries.
  const st = tunnelState().status;
  if (st === 'off' || st === 'error') {
    startTunnel(PORT); // fire and forget; /api/state picks the URL up when ready
  }
}
// The public base URL scanners/phones use: the tunnel when it's up, else LAN.
const publicBase = () =>
  tunnelState().status === 'up' ? tunnelState().url : `http://${lanIp()}:${PORT}`;

// ── QR cache (jam link + setup link both go through here) ──
const qrCache = new Map();
async function qrFor(url) {
  if (!url) return null;
  if (qrCache.has(url)) return qrCache.get(url);
  const dataUrl = await QRCode.toDataURL(url, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 520,
    color: { dark: '#0a0a0aff', light: '#ffffffff' },
  });
  if (qrCache.size > 8) qrCache.delete(qrCache.keys().next().value);
  qrCache.set(url, dataUrl);
  return dataUrl;
}

let httpsUp = false;
// Best available setup origin: public tunnel > self-signed LAN https > LAN http.
const setupOrigin = () => {
  const t = tunnelState();
  if (t.status === 'up') return t.url;
  if (httpsUp) return `https://${lanIp()}:${HTTPS_PORT}`;
  return `http://${lanIp()}:${PORT}`;
};

// ─────────────────────────────────────────────────────────────
//  TV state
// ─────────────────────────────────────────────────────────────
app.get('/api/state', async (_req, res) => {
  try {
    const weatherP = getWeather(env, prefs().weatherCity);
    ensureTunnel(); // keep the public tunnel up (for setup AND the Jam QR)

    // Not signed in yet (and not demo) -> tell the TV to show the setup screen.
    if (!isDemo() && !isConfigured(env)) {
      // While the public link is still being provisioned, tell the TV to show a
      // "preparing" message instead of a QR that would change seconds later.
      // tunnelPending() is anchored to the tunnel attempt, not process boot: the
      // tunnel only starts after the TLS cert work in the listen callback, so the
      // old boot-relative window expired before it had a chance and pinned the
      // setup QR to the LAN address. It gives up after 30s so an offline TV still
      // gets a usable local link.
      const pending = tunnelEnabled() && tunnelPending();
      const url = pending ? null : `${setupOrigin()}/setup`;
      res.json({
        ok: true,
        needsSetup: true,
        setup: { url, qr: await qrFor(url), pending },
        weather: await weatherP,
        config: clientConfig(),
      });
      return;
    }

    const [state, weather] = await Promise.all([
      isDemo() ? Promise.resolve(demoState()) : getState(env),
      weatherP,
    ]);
    // The QR points at our /j redirect on the PUBLIC base (localtunnel when
    // up, else LAN) so scanning it starts playback on the TV and forwards into
    // the live Jam — reachable from anywhere, not just the TV's Wi-Fi. Only shown
    // once a Jam exists.
    const scanUrl = state.jam.joinUrl ? `${publicBase()}/j` : null;
    const qr = await qrFor(scanUrl);
    kickJamPlayback(state); // play only while a guest is in the Jam (fire-and-forget)
    res.json({
      ok: true,
      needsSetup: false,
      ...state,
      jam: { ...state.jam, qr },
      weather,
      countdowns: await countdowns(),
      config: clientConfig(),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/health', (_req, res) => res.json({ ok: true, ts: Date.now(), instance: INSTANCE_ID }));

// ── Task board panel ──
// TV/LAN only, both ways: the list is the team's, and the dashboard page itself
// is reachable by anyone through the public tunnel.
app.get('/api/tasks', requireLocal, async (_req, res) => {
  if (!tasksEnabled(env)) return res.json({ ok: true, enabled: false });
  res.json({ ok: true, enabled: true, ...(await getTasks(env, prefs().tasksSeason)) });
});
app.post('/api/tasks/:id', requireLocal, (req, res) => {
  if (!tasksEnabled(env)) return res.status(404).json({ ok: false });
  if (typeof req.body?.done !== 'boolean') return res.status(400).json({ ok: false, error: 'done must be true or false' });
  const error = setTaskChecked(req.params.id, req.body.done);
  res.status(error ? 409 : 200).json({ ok: !error, error });
});

// ─────────────────────────────────────────────────────────────
//  Web Playback SDK support (the TV becomes a Spotify Connect device)
// ─────────────────────────────────────────────────────────────

// Short-lived access token for the Web Playback SDK running in the TV page.
// LOCAL ONLY. This token carries streaming + user-modify-playback-state, so
// serving it to whoever reaches the public tunnel would hand the account over
// to anyone who guessed the loca.lt URL. The TV and the LAN get it; the tunnel
// never does.
app.get('/api/token', requireLocal, async (_req, res) => {
  if (isDemo() || !webPlayerEnabled()) return res.status(404).json({ ok: false });
  try {
    const accessToken = await getAccessToken(env);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, accessToken });
  } catch (e) {
    res.status(401).json({ ok: false, error: e.message });
  }
});

// The TV page reports its SDK device id here so the server can attach the Jam
// to the exact device that's playing (current_or_new?local_device_id=…).
app.post('/api/player/device', requireLocal, (req, res) => {
  const { deviceId } = req.body || {};
  setWebDeviceId(deviceId ? String(deviceId) : null);
  res.json({ ok: true });
});

// Hand playback to a device (the TV's SDK device) and start it. Called once
// the SDK reports ready, so the TV actually produces sound and — because it's
// now the active device — the Jam can auto-create against it.
app.put('/api/player/transfer', requireLocal, async (req, res) => {
  if (isDemo() || !webPlayerEnabled()) return res.status(404).json({ ok: false });
  const { deviceId, play = true } = req.body || {};
  if (!deviceId) return res.status(400).json({ ok: false, error: 'deviceId required' });
  try {
    if (play) manualPlay = true;   // same intent as a forced ensure — see manualPlay
    const tok = await getAccessToken(env);
    const r = await fetch('https://api.spotify.com/v1/me/player', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_ids: [deviceId], play: !!play }),
    });
    // 202/204 = accepted; 404 = no active playback context to resume (that's ok)
    res.json({ ok: r.ok || r.status === 404, status: r.status });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// A Jam plays through its host; if the host (this TV) isn't playing, guests
// see "waiting for host to start playback" — and a remote guest CANNOT fix
// that from their phone (their play button starts local playback and drops
// them out of the Jam). So: JAM_AUTOSTART=true ARMS the TV on boot — active
// device, default context loaded, PAUSED — which is enough for the Jam + QR
// to appear silently; actual sound starts when the first guest joins (see
// manageJamPlayback). JAM_DEFAULT_URI sets what gets loaded. Needs Premium.
const jamAutostart = () => String(env.JAM_AUTOSTART ?? 'false').toLowerCase() === 'true';
const jamDefaultUri = () => env.JAM_DEFAULT_URI || 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M';

// Make the TV the active device. Silent by default (the handoff never starts
// sound); what happens to the loaded context depends on the caller:
//  - force (first guest joined, or the manual ▶ button): actually play,
//    seeding the default context if nothing is loaded.
//  - arm (JAM_AUTOSTART boot): seed the default context if nothing is
//    loaded, but leave it PAUSED — just enough for the Jam QR to exist.
// Returns a short status string.
async function ensurePlaying(deviceId, { force = false, arm = false } = {}) {
  if (!deviceId) return 'no-device';
  const tok = await getAccessToken(env);
  const H = { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' };
  // 1) Hand playback to the TV. Only the manual button starts sound here.
  await fetch('https://api.spotify.com/v1/me/player', {
    method: 'PUT', headers: H, body: JSON.stringify({ device_ids: [deviceId], play: force }),
  });
  // 2) Seed the default context only if asked (manual play / guest arm /
  //    JAM_AUTOSTART boot) and nothing is loaded — never clobbers a track.
  if (!force && !arm && !jamAutostart()) return 'active';
  await new Promise((r) => setTimeout(r, 1200)); // let the transfer settle
  const cur = await fetch('https://api.spotify.com/v1/me/player/currently-playing', { headers: { Authorization: `Bearer ${tok}` } });
  let hasTrack = false;
  if (cur.status === 200) { const j = await cur.json().catch(() => null); hasTrack = !!j?.item; }
  if (hasTrack) return force ? 'resumed' : 'armed';
  const pr = await fetch(
    `https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(deviceId)}`,
    { method: 'PUT', headers: H, body: JSON.stringify({ context_uri: jamDefaultUri() }) }
  );
  if (!pr.ok) return `default-failed-${pr.status}`;
  if (force) return 'default';
  // Arming: the play call above is only how a context gets loaded — pause it
  // right away so the guest sees a track ready to go, not hears one.
  await new Promise((r) => setTimeout(r, 500));
  await fetch(`https://api.spotify.com/v1/me/player/pause?device_id=${encodeURIComponent(deviceId)}`, {
    method: 'PUT', headers: H,
  });
  return 'armed-default';
}

// ── Jam-driven playback ──────────────────────────────────────
// Music plays only while someone ELSE is in the Jam, and joining IS the play
// press: Spotify gives remote guests no way to start the host's playback (a
// guest phone pressing play starts LOCAL playback and drops them out of the
// Jam), so the host must be playing for guest phones to mirror + queue. On
// each poll: first non-owner appears -> start the Pi's player (librespot,
// matched by name) / the web player ONCE; nobody left -> pause it. Between
// those two moments the transport belongs to humans — a pause isn't fought.
const autoPlayOnGuest = () => String(env.JAM_PLAY_ON_GUEST ?? 'true').toLowerCase() !== 'false';
let jamAuto = { started: false, deviceId: null, devTs: 0 };

// The device to play through: the browser Web Playback SDK if present, else the
// Spotify Connect device whose name matches WEBPLAYER_NAME (that's librespot on
// the Pi). Cached briefly to avoid hammering the devices endpoint.
async function resolvePlaybackDevice() {
  const sdk = getWebDeviceId();
  if (sdk) return sdk;
  if (jamAuto.deviceId && Date.now() - jamAuto.devTs < 10_000) return jamAuto.deviceId;
  try {
    const tok = await getAccessToken(env);
    const r = await fetch('https://api.spotify.com/v1/me/player/devices', { headers: { Authorization: `Bearer ${tok}` } });
    if (r.ok) {
      const j = await r.json();
      const want = (env.WEBPLAYER_NAME || 'TV Jam').toLowerCase();
      const dev = (j.devices || []).find((d) => (d.name || '').toLowerCase() === want)
               || (j.devices || []).find((d) => d.is_active);
      jamAuto.deviceId = dev?.id || null;
      jamAuto.devTs = Date.now();
      return jamAuto.deviceId;
    }
  } catch { /* offline / not allowlisted */ }
  return null;
}

async function pausePlayback() {
  try {
    const tok = await getAccessToken(env);
    await fetch('https://api.spotify.com/v1/me/player/pause', { method: 'PUT', headers: { Authorization: `Bearer ${tok}` } });
  } catch { /* nothing to pause */ }
}

// What's the account's active device actually doing right now?
async function playerStatus() {
  try {
    const tok = await getAccessToken(env);
    const r = await fetch('https://api.spotify.com/v1/me/player', { headers: { Authorization: `Bearer ${tok}` } });
    if (r.status === 204) return { playing: false, deviceId: null };
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    return { playing: !!j?.is_playing, deviceId: j?.device?.id || null };
  } catch { return null; }
}

// Idle unless a guest is in the Jam. First guest -> start the Pi's player ONCE
// (join = consent to music; see the Spotify constraint above). While guests
// remain, the transport belongs to humans — a deliberate pause isn't fought.
// Nobody but the owner -> the Pi goes idle. Pausing is scoped to the Pi's own
// device so it never touches music playing on your phone/other speakers.
let zeroGuestsSince = 0;              // debounce: a lookup blip must not pause
const GUEST_GONE_GRACE_MS = 15_000;   // guests must be gone this long to pause
let lastScanAt = 0;                   // last time someone scanned the Jam QR
const SCAN_GRACE_MS = 60_000;         // hold the host armed that long after a scan
// A human pressed play here — the TV's "▶ Play on this TV" button, or its touch
// transport. The idle sweep below used to undo exactly that: with no Jam guest
// visible it paused the TV's own device GUEST_GONE_GRACE_MS after the press, so
// pressing play bought 15 seconds of music and then silence, every time. And
// when the Jam member lookup is degraded (no sp_dc, or the social-connect
// endpoint blips) the guest count is permanently 0, so the automatic path never
// starts either — that combination is "music won't play" with no error anywhere.
//
// "Joining is the play press" only ever meant we won't START the music for you.
// It never meant we'll STOP music you started. This is the mirror of the rule
// the sweep already honours in the other direction (a deliberate pause isn't
// fought): a deliberate play isn't fought either, until something equally
// deliberate — a pause — takes it back.
let manualPlay = false;

async function manageJamPlayback(state) {
  if (isDemo() || !autoPlayOnGuest()) return;
  const guests = (state.jam?.members || []).filter((m) => !m.isOwner).length;

  if (guests > 0) {
    zeroGuestsSince = 0;
    if (jamAuto.started) return;       // started for this crowd — humans own it now
    const ps = await playerStatus();
    if (ps?.playing) { jamAuto.started = true; return; } // already live somewhere
    const dev = await resolvePlaybackDevice();
    if (!dev) return;                  // no player yet — retry next poll
    await ensurePlaying(dev, { force: true });
    jamAuto.started = true;
    return;
  }

  // Someone at the TV asked for music. Leave it alone — an empty guest list is
  // not a reason to override a person standing in front of the screen.
  if (manualPlay) { zeroGuestsSince = 0; return; }

  // Someone just scanned to (re)join: joining takes a few seconds to show up in
  // the member list, and pausing the host in that window is exactly what makes a
  // returning guest land in a Jam that immediately drops them.
  if (Date.now() - lastScanAt < SCAN_GRACE_MS) { zeroGuestsSince = 0; return; }

  // No guests visible. Session reads flake occasionally (and the member list
  // rides a sticky cache) — require a sustained empty room before pausing.
  if (!zeroGuestsSince) zeroGuestsSince = Date.now();
  if (Date.now() - zeroGuestsSince < GUEST_GONE_GRACE_MS) return;

  // Guests really gone -> enforce idle; start fresh for the next guest.
  if (!state.isPlaying) { jamAuto.started = false; return; }
  const dev = await resolvePlaybackDevice();
  const ps = await playerStatus();
  const piPlaying = ps && ps.playing && dev && ps.deviceId === dev;
  if (piPlaying) {                     // the Pi (jam host) is playing -> stop it
    await pausePlayback();
  }
  jamAuto.started = false;
}
let jamMgmtBusy = false;
function kickJamPlayback(state) {
  if (jamMgmtBusy) return;               // single-flight across overlapping polls
  jamMgmtBusy = true;
  manageJamPlayback(state).catch(() => {}).finally(() => { jamMgmtBusy = false; });
}

app.put('/api/player/ensure', requireLocal, async (req, res) => {
  if (isDemo() || !webPlayerEnabled()) return res.status(404).json({ ok: false });
  const { deviceId, force } = req.body || {};
  if (!deviceId) return res.status(400).json({ ok: false, error: 'deviceId required' });
  try {
    // A forced ensure is the ▶ button on the TV. Record the intent BEFORE the
    // await: ensurePlaying sleeps ~1.7s, and an /api/state poll landing inside
    // that window would otherwise sweep the room as idle and pause the very
    // playback this call is starting.
    if (force) manualPlay = true;
    const started = await ensurePlaying(deviceId, { force: !!force });
    res.json({ ok: true, started });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Set the TV/active-device volume from the dashboard (Web API fallback; the TV
// page controls its own SDK volume directly for instant response).
app.put('/api/player/volume', requireLocal, async (req, res) => {
  if (isDemo() || !webPlayerEnabled()) return res.status(404).json({ ok: false });
  const pct = Math.max(0, Math.min(100, Math.round(Number(req.query.percent ?? req.body?.percent))));
  if (Number.isNaN(pct)) return res.status(400).json({ ok: false, error: 'percent required' });
  try {
    const tok = await getAccessToken(env);
    const r = await fetch(`https://api.spotify.com/v1/me/player/volume?volume_percent=${pct}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${tok}` },
    });
    res.json({ ok: r.ok, status: r.status });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Touch controls on the TV: act on whatever device is playing via the Web API.
// (The Jam QR's /j redirect doesn't start playback — the scanner showing up as
// a member is what starts it, via manageJamPlayback.)
app.post('/api/player/control/:action', requireLocal, async (req, res) => {
  const map = {
    play: ['PUT', '/me/player/play'],
    pause: ['PUT', '/me/player/pause'],
    next: ['POST', '/me/player/next'],
    previous: ['POST', '/me/player/previous'],
  };
  const m = map[req.params.action];
  if (!m) return res.status(400).json({ ok: false, error: 'bad action' });
  // The clearest statement of intent there is. Play means keep it playing; pause
  // hands the room back to the guest-count sweep (and next/previous say nothing
  // either way, so they leave the flag alone).
  if (req.params.action === 'play') manualPlay = true;
  if (req.params.action === 'pause') manualPlay = false;
  try {
    const tok = await getAccessToken(env);
    const r = await fetch(`https://api.spotify.com/v1${m[1]}`, {
      method: m[0], headers: { Authorization: `Bearer ${tok}` },
    });
    res.json({ ok: r.ok || r.status === 204, status: r.status });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Scanning the QR is an explicit "let me (back) in", and two things have to hold
// for that to work: the session must still exist, and the host must be armed (a
// Jam whose host isn't playing just tells guests "waiting for the host" — and we
// deliberately pause once the last guest leaves). The old handler did neither: it
// handed out lastJam's sticky token, which survives 10 minutes past the session
// it names, so leaving and re-scanning dead-ended on an ended Jam.
async function resolveJamLink() {
  if (isDemo()) return currentJoinUrl();
  try {
    let r = await refreshJam(env);          // bypasses the poll cache AND the idle backoff
    if (r.fresh && r.joinUrl) return r.joinUrl;

    // No live session. Re-arm the TV (active device + a loaded context, still
    // silent) — that's what lets current_or_new?activate=true mint one again.
    jamAuto.started = false;
    const dev = await resolvePlaybackDevice();
    if (dev) {
      await ensurePlaying(dev, { arm: true });
      r = await refreshJam(env);
      if (r.fresh && r.joinUrl) return r.joinUrl;
    }
  } catch { /* fall through to the last link we knew about */ }
  return currentJoinUrl();
}

app.get('/j', async (_req, res) => {
  lastScanAt = Date.now();
  zeroGuestsSince = 0;
  ensureTunnel(); // a scan means the public link matters — make sure it's coming up
  // A phone camera's in-app browser gives up on a slow redirect, so cap the work
  // and fall back to the last known link rather than hanging.
  let url = null;
  try {
    url = await Promise.race([
      resolveJamLink(),
      new Promise((r) => setTimeout(() => r(currentJoinUrl()), 8_000)),
    ]);
  } catch { url = currentJoinUrl(); }
  res.redirect(url || env.JAM_URL_FALLBACK || 'https://open.spotify.com');
});

// ─────────────────────────────────────────────────────────────
//  Setup OTP gate — because the tunnel makes /setup publicly reachable, any
//  *change* requires a one-time code that is shown ONLY on the TV screen (so you
//  must physically see the TV to make changes). Requests coming straight from
//  the TV itself (loopback) are trusted and skip the code.
// ─────────────────────────────────────────────────────────────
const setupGate = { otp: null, otpExp: 0, tokens: new Map() };
const OTP_TTL = 5 * 60_000;       // code is valid for 5 min after it's shown
const SESSION_TTL = 30 * 60_000;  // once entered, changes stay unlocked 30 min

// Anything the public tunnel forwarded carries one of these. Their presence is
// what separates "someone on our own wire" from "someone on the internet who
// guessed the loca.lt URL", so every trust decision below starts here.
function isForwarded(req) {
  return !!(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['forwarded']);
}
const peerIp = (req) => String(req.ip || req.socket?.remoteAddress || '').replace('::ffff:', '');

// Direct request from the TV/host itself (not forwarded by the tunnel).
function isLoopback(req) {
  if (isForwarded(req)) return false;
  const ip = peerIp(req);
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

// This machine or the LAN it sits on — never the public tunnel. The dashboard
// is documented as viewable from any device on the network, so "local" has to
// mean more than loopback; it must never mean "reachable from the internet".
function isLocalNetwork(req) {
  if (isForwarded(req)) return false;
  const ip = peerIp(req);
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;                    // link-local
  if (/^(fe80|fc|fd)/i.test(ip)) return true;                 // IPv6 link-local / ULA
  return false;
}

// Gate for everything that acts on the Spotify account on the TV's behalf:
// the SDK token and the transport controls. These are what the dashboard page
// itself calls, so they have to work from the TV and the LAN — but handing an
// account-scoped token to whoever finds the tunnel URL is not "a LAN app".
function requireLocal(req, res, next) {
  if (isLocalNetwork(req)) return next();
  res.status(403).json({ ok: false, error: 'local-only' });
}
function beginOtp() {
  setupGate.otp = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  setupGate.otpExp = Date.now() + OTP_TTL;
  return setupGate.otpExp;
}
function verifyOtp(code) {
  if (!setupGate.otp || Date.now() > setupGate.otpExp) return null;
  if (String(code || '').trim() !== setupGate.otp) return null;
  setupGate.otp = null;                                   // single use
  const token = crypto.randomBytes(24).toString('hex');
  setupGate.tokens.set(token, Date.now() + SESSION_TTL);
  return token;
}
function tokenValid(token) {
  const exp = token && setupGate.tokens.get(token);
  if (!exp) return false;
  if (Date.now() > exp) { setupGate.tokens.delete(token); return false; }
  return true;
}
function setupUnlocked(req) {
  return isLoopback(req) || tokenValid(req.headers['x-setup-token']);
}
function requireSetupAuth(req, res, next) {
  if (setupUnlocked(req)) return next();
  res.status(401).json({ ok: false, error: 'setup-locked', needOtp: true });
}

// A 6-digit code is only a secret while guessing costs something, and /setup is
// deliberately reachable from the internet. Lock an address out after 5 wrong
// codes, and throttle `begin` too — it reprints the code on the TV, so spamming
// it is both a nuisance on screen and a way to farm fresh 5-minute windows.
const otpFails = new Map(); // ip -> { count, until }
const OTP_LOCKOUT_MS = 5 * 60_000;
const OTP_MAX_FAILS = 5;
function otpLimited(ip) {
  const f = otpFails.get(ip);
  return !!(f && f.until && Date.now() < f.until);
}
function otpRecordFail(ip) {
  const f = otpFails.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= OTP_MAX_FAILS) { f.until = Date.now() + OTP_LOCKOUT_MS; f.count = 0; }
  otpFails.set(ip, f);
}

let lastOtpBegin = 0;
// Phone opens /setup -> it calls this to make a fresh code appear on the TV.
app.post('/api/setup/otp/begin', (req, res) => {
  if (otpLimited(peerIp(req))) {
    return res.status(429).json({ ok: false, error: 'Too many attempts — wait 5 minutes.' });
  }
  // Reuse the live code rather than reprinting a new one on every page load.
  if (setupGate.otp && Date.now() < setupGate.otpExp && Date.now() - lastOtpBegin < 30_000) {
    return res.json({ ok: true, expiresAt: setupGate.otpExp });
  }
  lastOtpBegin = Date.now();
  res.json({ ok: true, expiresAt: beginOtp() });
});
// Phone submits the code it read off the TV -> gets an unlock token.
app.post('/api/setup/otp/verify', (req, res) => {
  const ip = peerIp(req);
  if (otpLimited(ip)) {
    return res.status(429).json({ ok: false, error: 'Too many attempts — wait 5 minutes.' });
  }
  const token = verifyOtp((req.body || {}).code);
  if (!token) {
    otpRecordFail(ip);
    return res.status(401).json({ ok: false, error: 'Wrong or expired code — check the TV.' });
  }
  otpFails.delete(ip);
  res.json({ ok: true, token });
});
// TV-ONLY: the dashboard (on loopback) reads the active code to display it. The
// public tunnel gets nothing, so the code can't be grabbed remotely.
app.get('/api/tv/otp', (req, res) => {
  if (!isLoopback(req)) return res.status(403).json({ ok: false });
  const active = setupGate.otp && Date.now() < setupGate.otpExp;
  res.json({ ok: true, otp: active ? setupGate.otp : null });
});

// ─────────────────────────────────────────────────────────────
//  Setup flow (phone-friendly)
// ─────────────────────────────────────────────────────────────
app.get('/setup', (_req, res) => res.sendFile(join(__dirname, 'public', 'setup.html')));

app.get('/api/setup/status', async (req, res) => {
  const c = getCreds(env);
  const configured = isConfigured(env);
  const t = tunnelState();

  // The exact redirect URIs to whitelist in the Spotify developer dashboard,
  // best option first. The tunnel one is what the phone flow actually uses.
  const redirectUris = [];
  if (t.status === 'up') redirectUris.push(`${t.url}/callback`);
  if (httpsUp) redirectUris.push(`https://${lanIp()}:${HTTPS_PORT}/callback`);
  redirectUris.push(`http://127.0.0.1:${PORT}/callback`);

  res.json({
    ok: true,
    configured,
    demo: isDemo(),
    hasClientId: !!c.clientId,
    hasClientSecret: !!c.clientSecret,
    hasSpDc: !!c.spDc,
    clientIdPreview: c.clientId ? c.clientId.slice(0, 6) + '…' : null,
    profile: configured ? await getProfile(env) : null,
    redirectUris,
    origin: `${req.protocol}://${req.get('host')}`,
    httpsUp,
    tunnel: t,
    prefs: prefs(),
    hasTbaKey: !!tbaKey(),
    tasksEnabled: tasksEnabled(env),
    locked: !setupUnlocked(req), // client must enter the TV code before changes
  });
});

app.post('/api/setup/creds', requireSetupAuth, (req, res) => {
  const { clientId, clientSecret, spDc } = req.body || {};
  const patch = {};
  if (clientId !== undefined) patch.clientId = String(clientId).trim();
  if (clientSecret !== undefined) patch.clientSecret = String(clientSecret).trim();
  if (spDc !== undefined) patch.spDc = String(spDc).trim();
  saveStore(patch);
  res.json({ ok: true });
});

app.get('/api/setup/seasons', requireSetupAuth, async (_req, res) => {
  if (!tasksEnabled(env)) return res.status(404).json({ ok: false });
  try { res.json({ ok: true, ...(await getSeasons(env)) }); }
  catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

// Dashboard preferences (weather city, countdown, task season, FRC team). Empty string clears the
// saved value (saveStore drops empty keys), falling back to .env.
app.post('/api/setup/prefs', requireSetupAuth, async (req, res) => {
  const { weatherCity, countdownDate, countdownLabel, tasksSeason, teamNumber, buildEnd, extraDates, tbaKey: newTbaKey } = req.body || {};
  const patch = {};
  if (tasksSeason !== undefined) patch.tasksSeason = String(tasksSeason).trim();
  if (teamNumber !== undefined) {
    const n = String(teamNumber).trim();
    if (n && !/^[1-9]\d{0,4}$/.test(n)) return res.status(400).json({ ok: false, error: 'Team number must be 1 to 5 digits.' });
    patch.teamNumber = n;
  }
  if (buildEnd !== undefined) {
    const d = String(buildEnd).trim();
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ ok: false, error: 'Build season end must be a date.' });
    patch.buildEnd = d;
  }
  if (extraDates !== undefined) {
    try { parseExtraDates(extraDates); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    patch.extraDates = String(extraDates).trim().slice(0, 4000);
  }
  if (newTbaKey) patch.tbaKey = String(newTbaKey).trim();   // never sent back, so blank means unchanged
  if (weatherCity !== undefined) patch.weatherCity = String(weatherCity).trim();
  if (countdownDate !== undefined) {
    const d = String(countdownDate).trim();
    if (d && Number.isNaN(Date.parse(d))) {
      return res.status(400).json({ ok: false, error: 'Countdown date must be a valid date (YYYY-MM-DD).' });
    }
    patch.countdownDate = d;
  }
  if (countdownLabel !== undefined) patch.countdownLabel = String(countdownLabel).trim();
  saveStore(patch);
  // Look the team up now, so a wrong number or key is reported here
  const c = await countdowns({ wait: true });
  res.json({ ok: true, prefs: prefs(), countdowns: { ...c, items: undefined, count: c.items.length, hasKey: !!tbaKey() } });
});

app.post('/api/setup/disconnect', requireSetupAuth, (_req, res) => {
  disconnect();
  res.json({ ok: true });
});

// ── Remote sign-in: phone drives a real Spotify login running on the PC, so
//    reCAPTCHA passes (real domain) and we read sp_dc straight off that browser.
app.get('/remote', (_req, res) => res.sendFile(join(__dirname, 'public', 'remote.html')));

app.post('/api/remote/start', requireSetupAuth, async (_req, res) => {
  if (isDemo()) return res.status(404).json({ ok: false });
  if (!getCreds(env).clientId) {
    return res.status(400).json({ ok: false, error: 'Save your Client ID first (step 1).' });
  }
  try {
    // Build the authorize URL with a STATIC loopback redirect URI
    // (http://127.0.0.1:PORT/callback) and launch the PC browser DIRECTLY on
    // accounts.spotify.com — same-site through the interactive sign-in, so the
    // screen-share stays alive. The redirect URI never changes between restarts,
    // and the same sign-in also yields sp_dc for Jam.
    const authUrl = createLoginUrl(env, `http://127.0.0.1:${PORT}`);
    await startRemote({
      startUrl: authUrl,
      onCapture: (spDc) => saveStore({ spDc }),
      isOauthDone: () => isConfigured(env),
      wantSpDc: !getCreds(env).spDc,
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Latest screen frame as raw PNG (with 304 caching).
// Gated: these frames are a live video of a real Spotify sign-in, password
// keystrokes included, and the page they belong to is served over the public
// tunnel. Same lock as every other setup change.
app.get('/api/remote/frame', requireSetupAuth, (req, res) => {
  const since = req.query.since || req.headers['if-none-match']?.replace(/"/g, '');
  const frame = getFrame(since);
  if (!frame) return res.status(204).end();
  if (frame.notModified) return res.status(304).end();
  res.set({
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Content-Type': frame.mimeType || 'image/jpeg',
    'ETag': `"${frame.seq}"`,
    'X-Frame-Seq': String(frame.seq),
  }).send(frame.buffer);
});

// Gated: this injects mouse and keystrokes into a real Chrome running on the
// host. Unauthenticated, it is remote control of the machine, not of a form.
app.post('/api/remote/input', requireSetupAuth, async (req, res) => {
  await sendInput(req.body || {});
  res.json({ ok: true });
});

app.get('/api/remote/status', requireSetupAuth, (_req, res) => res.json(remoteState()));
app.post('/api/remote/stop', requireSetupAuth, async (_req, res) => { await stopRemote(); res.json({ ok: true }); });

// Kick off the OAuth dance. The redirect URI is derived from whatever origin
// the user opened the page on (phone https / desktop 127.0.0.1) so the
// round-trip always comes back to the right listener.
// Spotify rejects "localhost" redirect URIs (only the literal loopback IP is
// allowed over http), so normalize it — the kiosk browses http://localhost.
app.get('/login', (req, res) => {
  try {
    const origin = `${req.protocol}://${req.get('host')}`
      .replace(/^http:\/\/localhost(?=[:/]|$)/i, 'http://127.0.0.1');
    res.redirect(createLoginUrl(env, origin));
  } catch (e) {
    res.redirect('/setup?error=' + encodeURIComponent(e.message));
  }
});

app.get('/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.redirect('/setup?error=' + encodeURIComponent(String(error)));
  try {
    await exchangeCode(env, { code: String(code), state: String(state) });
    res.redirect('/setup?done=1');
  } catch (e) {
    res.redirect('/setup?error=' + encodeURIComponent(e.message));
  }
});

// ─────────────────────────────────────────────────────────────
//  Listeners: HTTP for the TV, self-signed HTTPS for phone OAuth
// ─────────────────────────────────────────────────────────────
// Record our PID so stop.bat / stop.sh can end exactly this server on any OS.
const PID_FILE = join(__dirname, '.data', 'server.pid');
try { mkdirSync(join(__dirname, '.data'), { recursive: true }); writeFileSync(PID_FILE, String(process.pid)); } catch {}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { rmSync(PID_FILE, { force: true }); } catch {}; process.exit(0); });
}

const wss = new WebSocketServer({ noServer: true });
wss.on('connection', (ws) => {
  addRemoteSubscriber(ws);
});

function attachWsUpgrade(server) {
  server.on('upgrade', (request, socket, head) => {
    try {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      if (pathname === '/ws/remote') {
        // The socket carries the same screen frames and accepts the same input
        // events as the HTTP routes above, so it needs the same lock. A browser
        // cannot set headers on a WebSocket, so the unlock token rides in the
        // query string; the TV itself (loopback) still needs nothing.
        if (!isLoopback(request) && !tokenValid(searchParams.get('token'))) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
        return;
      }
    } catch {}
    socket.destroy();
  });
}

const httpServer = app.listen(PORT, async () => {
  attachWsUpgrade(httpServer);
  console.log(`\n  🎧  spotify-tv-jam running`);
  console.log(`      TV view:     http://localhost:${PORT}   (kiosk / full-screen this)`);

  try {
    const tls = await getTls();
    let httpsServer;
    await new Promise((resolve, reject) => {
      httpsServer = https.createServer(tls, app).listen(HTTPS_PORT, resolve).on('error', reject);
    });
    if (httpsServer) attachWsUpgrade(httpsServer);
    httpsUp = true;
    console.log(`      Setup page:  https://${lanIp()}:${HTTPS_PORT}/setup   (phone sign-in)`);
  } catch (e) {
    console.warn(`  ⚠  HTTPS listener failed (${e.message}) — phone sign-in falls back to`);
    console.warn(`      http://127.0.0.1:${PORT}/setup on this computer.`);
  }

  if (isDemo()) {
    console.log('      DEMO mode is on — showing fake data. Set DEMO=false for the real thing.');
  } else if (!isConfigured(env)) {
    console.log('      Not signed in yet — the TV will show a "Scan to set up" QR code.');
  } else if (!getCreds(env).spDc) {
    console.log('  ⚠  sp_dc not set — Jam QR/contributors disabled (optional, see /setup).');
  }

  // Keep a public tunnel up the whole session — it's the address the Jam QR uses
  // so phones can scan it from anywhere (not just the local network).
  if (tunnelEnabled() && !isDemo()) {
    console.log(cloudflareEnabled()
      ? '      Opening your Cloudflare tunnel (loca.lt is the fallback)…'
      : '      Opening a public localtunnel on port 443 (used for setup + the Jam QR)…');
    ensureTunnel();
  }
  console.log('');

  // Pre-warm the Jam web token so the first dashboard poll isn't slow (it mints
  // via a brief background browser). Best-effort.
  if (!isDemo() && getCreds(env).spDc) prewarmWebToken().catch(() => {});
});
