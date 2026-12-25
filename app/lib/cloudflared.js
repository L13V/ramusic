// lib/cloudflared.js
// Named Cloudflare tunnel: a fixed public address that survives restarts.
//
// Enabled by CLOUDFLARE_TUNNEL_TOKEN in .env. The token only identifies the
// tunnel; which hostname points at it is configured in the Cloudflare dashboard
// (tunnel -> Public hostname -> http://localhost:3000). Cloudflare pushes that
// config down to cloudflared, which logs it, so the hostname is discovered from
// there. CLOUDFLARE_HOSTNAME overrides it.
//
// "cloudflared connected" is not "the address works" (missing DNS record, wrong
// service port, ...), so the URL is only reported live after our own
// /api/health has answered through it, and is withdrawn when that stops.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import crypto from 'node:crypto';

const CHECK_PENDING_MS = 5_000;    // waiting to go live
const CHECK_LIVE_MS = 30_000;      // confirming it still is
const FAILS_TO_DROP = 2;

// Echoed by /api/health, so a check proves it reached THIS server rather than an
// error page, or another machine running the same tunnel token.
export const INSTANCE_ID = crypto.randomBytes(8).toString('hex');

export const cloudflareEnabled = () => !!(process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim();

function findBinary() {
  if (process.env.CLOUDFLARED_PATH) return process.env.CLOUDFLARED_PATH;
  const dirs = process.platform === 'win32'
    ? [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES].filter(Boolean)
      .map((d) => join(d, 'cloudflared', 'cloudflared.exe'))
    : ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/opt/homebrew/bin/cloudflared'];
  return dirs.find((p) => existsSync(p)) || 'cloudflared';   // else rely on PATH
}

/** Hostname routed to our port in a cloudflared log line, or null when the line
 *  is a config push without one. undefined = not a config line. */
export function hostnameFromLog(line, port) {
  if (!/Updated to new configuration/i.test(line)) return undefined;
  let rules = [];
  try {
    // config="{\"ingress\":[...]}": a quoted string that itself holds JSON
    const quoted = /config=("(?:\\.|[^"\\])*")/.exec(line)[1];
    rules = (JSON.parse(JSON.parse(quoted)).ingress || [])
      .map((r) => ({ host: r.hostname, service: r.service || '' }))
      .filter((r) => r.host && !r.host.includes('*'));
  } catch { return undefined; }
  const ours = rules.find((r) => new RegExp(`:${port}(/|$)`).test(r.service));
  return (ours || rules[0])?.host || null;
}

let child = null;
let started = false;
let stopping = false;
let host = null;
let live = false;
let fails = 0;
let restarts = 0;
let checkTimer = null;
let restartTimer = null;
let lastWarning = '';
let cb = {};

function warnOnce(msg) {
  if (msg === lastWarning) return;
  lastWarning = msg;
  console.warn(`  ⚠  cloudflare tunnel: ${msg}`);
}

function setLive(v, reason) {
  if (live === v) return;
  live = v;
  fails = 0;
  if (v) { lastWarning = ''; cb.onUp?.(`https://${host}`); } else cb.onDown?.(reason);
}

function schedule(ms) {
  clearTimeout(checkTimer);
  if (stopping) return;
  checkTimer = setTimeout(check, ms);
  checkTimer.unref?.();
}

async function check() {
  const target = host;
  if (!target) return schedule(CHECK_PENDING_MS);
  let problem = null;
  try {
    const r = await fetch(`https://${target}/api/health`, {
      headers: { 'user-agent': 'ramtech-tunnel-probe' },
      signal: AbortSignal.timeout(10_000),
    });
    const body = await r.json().catch(() => null);
    if (body?.instance !== INSTANCE_ID) {
      problem = r.ok ? `https://${target} is answered by something other than this app`
        : `https://${target} returned HTTP ${r.status} (check the hostname's service is http://localhost:${cb.port})`;
    }
  } catch (e) {
    problem = `https://${target} is unreachable (${e.cause?.code || e.message})`;
  }
  if (stopping || host !== target) return;
  if (!problem) { fails = 0; restarts = 0; setLive(true); }
  else if (!live) warnOnce(problem);
  else if (++fails >= FAILS_TO_DROP) { warnOnce(problem); setLive(false, problem); }
  schedule(live && !fails ? CHECK_LIVE_MS : CHECK_PENDING_MS);
}

function setHost(h) {
  if (process.env.CLOUDFLARE_HOSTNAME || h === host) return;
  setLive(false, 'public hostname changed');
  host = h;
  if (!h) return warnOnce('connected, but no public hostname is set for it in the Cloudflare dashboard');
  schedule(0);
}

function launch() {
  let gone = false;
  // The token goes through the environment, not argv, where any user on the
  // machine could read it from the process list.
  const c = spawn(findBinary(), ['tunnel', '--no-autoupdate', 'run'], {
    env: { ...process.env, TUNNEL_TOKEN: process.env.CLOUDFLARE_TUNNEL_TOKEN.trim() },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  child = c;

  let buf = '';
  let hintTimer = null;
  c.stderr.setEncoding('utf8');
  c.stderr.on('data', (d) => {
    const lines = (buf + d).split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      const h = hostnameFromLog(line, cb.port);
      if (h !== undefined) setHost(h);
      if (!hintTimer && /Registered tunnel connection/.test(line)) {
        hintTimer = setTimeout(() => {
          if (!host) warnOnce('connected, but no public hostname is set for it in the Cloudflare dashboard');
        }, 3000);
        hintTimer.unref?.();
      }
    }
  });

  const ended = (why) => {
    if (gone) return;
    gone = true;
    clearTimeout(hintTimer);
    if (child === c) child = null;
    if (stopping) return;
    setLive(false, why);
    warnOnce(why);
    restartTimer = setTimeout(launch, Math.min(5_000 * 2 ** restarts++, 120_000));
    restartTimer.unref?.();
  };
  c.on('error', (e) => ended(e.code === 'ENOENT'
    ? 'cloudflared is not installed (or set CLOUDFLARED_PATH)' : e.message));
  c.on('exit', (code) => ended(`cloudflared exited (code ${code})`));
}

/** Start once; it then supervises itself. onUp(url) / onDown(reason) report
 *  whether the public address is really serving this app. */
export function startCloudflared({ port, onUp, onDown }) {
  if (started || !cloudflareEnabled()) return;
  started = true;
  stopping = false;
  cb = { port, onUp, onDown };
  host = (process.env.CLOUDFLARE_HOSTNAME || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '') || null;
  launch();
  schedule(CHECK_PENDING_MS);
}

export function stopCloudflared() {
  stopping = true;
  started = false;
  live = false;
  clearTimeout(checkTimer);
  clearTimeout(restartTimer);
  try { child?.kill(); } catch {}
  child = null;
}
