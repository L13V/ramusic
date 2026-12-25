// lib/tunnel.js
// Public HTTPS address for the setup flow and Jam QR code: a named Cloudflare
// tunnel when CLOUDFLARE_TUNNEL_TOKEN is set (lib/cloudflared.js), otherwise,
// and whenever that one isn't answering, localtunnel.
//
// Why: Spotify requires OAuth redirect URIs to be HTTPS. localtunnel provides
// a public HTTPS URL on port 443 (e.g. https://<subdomain>.loca.lt) via pure
// HTTP/HTTPS & WebSockets.
//
// Protocol: Uses HTTP/HTTPS over port 443 — DOES NOT use SSH (port 22). This allows
// tunneling through firewalls, proxies, and networks where outbound SSH is blocked.

import localtunnel from 'localtunnel';
import { cloudflareEnabled, startCloudflared, stopCloudflared } from './cloudflared.js';

const state = {
  url: null,
  status: 'off',   // 'off' | 'starting' | 'up' | 'error'
  error: null,
  since: 0,        // when the current attempt started (setup screen waits on this)
  attempts: 0,     // consecutive failures, drives the retry backoff
  retryAt: 0,      // don't re-attempt before this
};

let tunnelInstance = null;
let inFlight = false;

// ── Named Cloudflare tunnel (preferred) ──────────────────────
// It supervises itself; we only react to its address going live or dying. Give
// it a head start so the QR doesn't show a loca.lt link and then swap.
const CF_HEAD_START_MS = 15_000;
let cfUrl = null;
let cfStartedAt = 0;

function cloudflareUp(url) {
  cfUrl = url;
  stopProbe();
  const old = tunnelInstance;
  tunnelInstance = null;   // cleared first so its 'close' handler is a no-op
  try { old?.close(); } catch {}
  Object.assign(state, { url, status: 'up', error: null, attempts: 0, retryAt: 0 });
  console.log(`      Public link: ${url} (setup + Jam QR, via Cloudflare)`);
}

function cloudflareDown(reason) {
  if (!cfUrl) return;
  cfUrl = null;
  console.warn('  ⚠  Cloudflare address went down; using loca.lt until it is back');
  // 'off' => ensureTunnel() dials localtunnel on the next poll
  Object.assign(state, { url: null, status: 'off', error: reason, attempts: 0, retryAt: 0 });
}

/** loca.lt is reached over TLS, so a device whose clock is behind fails the
 *  handshake and the raw error ("certificate is not yet valid") reads like a
 *  problem with the tunnel service. Name the real cause; it is the same one
 *  that takes DoH down, and it clears itself once the clock is right. */
function explain(err) {
  const chain = [];
  for (let e = err, guard = 0; e && guard < 8; e = e.cause, guard++) chain.push(e);
  const code = chain.map((e) => e && e.code).find(Boolean);
  const msg = (err && err.message) || String(err);
  if (code === 'CERT_NOT_YET_VALID' || code === 'CERT_HAS_EXPIRED') {
    const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
    return `this device's clock is wrong — it reads ${now} UTC, so the TLS certificate does not validate [${code}]`;
  }
  return code ? `${msg} [${code}]` : msg;
}

export const tunnelState = () => ({ ...state });

// A failed attempt must never be terminal: the Pi often boots before the network
// is usable, and loca.lt itself has slow spells. Back off linearly, cap at 2 min,
// so /api/state's ensureTunnel() keeps trying for the whole session.
const backoffMs = () => Math.min(15_000 * state.attempts, 120_000);

/** True while it's still worth showing "preparing your link…" instead of the LAN URL. */
export const tunnelPending = () =>
  state.status === 'starting' ||
  (state.status !== 'up' && state.since > 0 && Date.now() - state.since < 30_000);

// ── Liveness probe ───────────────────────────────────────────
// localtunnel can leave us "up" with nothing behind the URL. When that happens
// loca.lt answers every request with `503 Tunnel Unavailable` while this module
// still reports status 'up' — so ensureTunnel() never rebuilds, and the setup
// link and the Jam QR point at a dead address for the rest of the session.
//
// Why it happens (localtunnel 2.0.2, lib/TunnelCluster.js): the 'close' handler
// that emits 'dead' — the only thing that makes Tunnel re-open a slot — is
// registered inside connLocal(), which runs on the remote socket's 'connect'
// event. A socket that errors BEFORE it connects (ECONNRESET / ETIMEDOUT /
// EHOSTUNREACH — routine on a Pi that boots ahead of its network, and on loca.lt
// under load) is simply end()ed: no 'dead', so no replacement, and no 'error'
// re-emitted to us either unless it was ECONNREFUSED. Lose every slot that way
// and the edge has no backend socket left for the subdomain — 503, silently,
// for good.
//
// So don't trust 'up'. Ask the public URL end-to-end on an interval, and when it
// stops answering, drop the tunnel so ensureTunnel() dials a fresh one.
const PROBE_MS = Number(process.env.TUNNEL_PROBE_MS) || 60_000;
const PROBE_FAILS = 2;      // one blip is a blip; two in a row is a dead tunnel
let probeTimer = null;
let probeFails = 0;

function stopProbe() {
  if (probeTimer) clearInterval(probeTimer);
  probeTimer = null;
  probeFails = 0;
}

async function probe() {
  if (state.status !== 'up' || !state.url) return;
  const url = state.url;
  let alive = false;
  try {
    const r = await fetch(`${url}/api/health`, {
      // Without this header loca.lt serves its browser interstitial instead of
      // proxying, which would make a perfectly healthy tunnel look ambiguous.
      headers: { 'bypass-tunnel-reminder': 'true', 'user-agent': 'ramtech-tunnel-probe' },
      signal: AbortSignal.timeout(15_000),
    });
    // 503 is the edge saying "I have no client sockets for this subdomain" —
    // precisely the state this probe exists to catch. Anything our own server
    // answered, even an error, proves the path end to end.
    alive = r.status !== 503;
  } catch { alive = false; }

  if (state.url !== url || state.status !== 'up') return;   // rebuilt under us
  if (alive) { probeFails = 0; return; }
  if (++probeFails < PROBE_FAILS) return;

  console.warn(`  ⚠  public link ${url} stopped answering (503 — localtunnel died behind it); rebuilding`);
  stopProbe();
  try { tunnelInstance?.close(); } catch {}
  tunnelInstance = null;
  state.url = null;
  state.error = 'tunnel stopped answering — reconnecting';
  state.attempts = 0;      // a fresh start, not the tail of a failing retry chain
  state.retryAt = 0;
  state.status = 'off';    // 'off' => ensureTunnel() dials a new one on the next poll
}

function startProbe() {
  stopProbe();
  probeTimer = setInterval(() => { probe().catch(() => {}); }, PROBE_MS);
  probeTimer.unref?.();    // never hold the process open on this alone
}

function adopt(tunnel) {
  if (cfUrl) { try { tunnel.close(); } catch {} return; }   // Cloudflare won the race
  if (tunnelInstance && tunnelInstance !== tunnel) {
    try { tunnelInstance.close(); } catch {}
  }
  tunnelInstance = tunnel;
  state.url = tunnel.url;
  state.status = 'up';
  state.error = null;
  state.attempts = 0;
  state.retryAt = 0;
  console.log(`      Public link: ${state.url} (setup + Jam QR, via localtunnel:443, no SSH)`);
  startProbe();   // 'up' is a claim; keep checking that it is still true

  tunnel.on('error', (err) => {
    console.warn(`  ⚠  localtunnel error: ${explain(err)}`);
    if (tunnelInstance === tunnel) {
      stopProbe();
      state.error = explain(err);
      state.status = 'off';   // 'off' => ensureTunnel() reconnects on the next poll
      state.url = null;
      tunnelInstance = null;
    }
  });

  tunnel.on('close', () => {
    if (tunnelInstance === tunnel) {
      stopProbe();
      state.status = 'off';
      state.url = null;
      tunnelInstance = null;
    }
  });
}

/**
 * Start a reverse tunnel via localtunnel over port 443 (HTTP/HTTPS, non-SSH).
 * Resolves with the public https URL, or null if it isn't up yet. Safe to call
 * on every poll — it self-throttles and retries after a failure.
 */
export async function startTunnel(port) {
  if (cloudflareEnabled() && !cfStartedAt) {
    cfStartedAt = Date.now();
    state.since = cfStartedAt;
    startCloudflared({ port: Number(port) || 3000, onUp: cloudflareUp, onDown: cloudflareDown });
  }
  if (state.status === 'up') return state.url;
  if (cfStartedAt && Date.now() - cfStartedAt < CF_HEAD_START_MS) return null;
  if (inFlight) return null;
  if (state.status === 'error' && Date.now() < state.retryAt) return null;

  inFlight = true;
  state.status = 'starting';
  state.error = null;
  state.since = Date.now();
  state.attempts += 1;

  // localtunnel's handshake regularly needs >10s on a cold Pi; the old 10s cap
  // was the main reason the public link never appeared for the setup screen.
  const timeoutMs = Number(process.env.TUNNEL_TIMEOUT_MS) || 25_000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };

    // Report "not up yet" so callers fall back to the LAN address — but DON'T
    // kill the attempt. If it lands late, adopt() still promotes it and the next
    // /api/state poll swaps the QR over to the public link.
    const timer = setTimeout(() => {
      if (cfUrl) return finish(cfUrl);
      state.status = 'error';
      state.error = `timed out after ${Math.round(timeoutMs / 1000)}s`;
      state.retryAt = Date.now() + backoffMs();
      console.warn('  ⚠  localtunnel is slow to connect — using the local network for now, still trying');
      finish(null);
    }, timeoutMs);

    (async () => {
      try {
        const opts = {
          port: Number(port) || 3000,
          // Crucial: localtunnel defaults internally to localtunnel.me which is dead/unresponsive.
          // We target https://loca.lt directly.
          host: process.env.LOCALTUNNEL_HOST || 'https://loca.lt',
        };
        if (process.env.LOCALTUNNEL_SUBDOMAIN) {
          opts.subdomain = process.env.LOCALTUNNEL_SUBDOMAIN;
        }

        const tunnel = await localtunnel(opts);
        clearTimeout(timer);
        adopt(tunnel);
        finish(state.url);
      } catch (err) {
        clearTimeout(timer);
        if (cfUrl) return finish(cfUrl);
        state.status = 'error';
        state.error = explain(err);
        state.retryAt = Date.now() + backoffMs();
        console.warn(`  ⚠  localtunnel failed to start: ${state.error} (retrying in ${Math.round(backoffMs() / 1000)}s)`);
        finish(null);
      } finally {
        inFlight = false;
      }
    })();
  });
}

export function stopTunnel() {
  stopProbe();
  stopCloudflared();
  cfUrl = null;
  cfStartedAt = 0;
  try {
    tunnelInstance?.close();
  } catch {}
  tunnelInstance = null;
  state.url = null;
  state.status = 'off';
  state.error = null;
  state.since = 0;
  state.attempts = 0;
  state.retryAt = 0;
}

// Clean up tunnel on process exit
process.on('exit', () => {
  stopCloudflared();
  try { tunnelInstance?.close(); } catch {}
});
// Close the tunnel on a signal, but do NOT exit here. This module is imported
// by server.js, so its handler is registered first — calling process.exit()
// used to end the process before server.js's own handler could remove
// .data/server.pid, leaving a stale pid behind for stop.bat/stop.sh to chase.
// Whoever owns the process lifecycle does the exiting.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { stopTunnel(); });
}
