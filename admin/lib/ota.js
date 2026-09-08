// OTA update engine: checks GitHub Releases (or takes a package uploaded from
// the browser, for devices with no internet), launches the apply script as a
// detached transient systemd unit (survives restarts of this service — that's
// also how the admin updates itself), and reads back its progress file.
import {
  readFileSync, writeFileSync, mkdirSync, existsSync, createWriteStream,
  rmSync, renameSync, statfsSync, openSync, readSync, closeSync,
} from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join, dirname } from 'node:path';
import { ROOT, MOCK, run, appVersion } from './sys.js';

const SETTINGS = join(ROOT, 'data', 'admin', 'settings.json');
const STATUS = join(ROOT, 'ota', 'status.json');
const APPLY = join(ROOT, 'bin', 'ramtech-ota-apply.sh');
const UPLOAD = join(ROOT, 'ota', 'upload.tar.gz');
const ASSET_PREFIX = 'ramtech-app-';
/** Room for a fat release (app + admin with node_modules) and not much more. */
export const MAX_UPLOAD = 768 * 1024 * 1024;
const BUSY = ['downloading', 'installing', 'verifying'];

export function settings() {
  try { return { repo: '', autoUpdate: false, ...JSON.parse(readFileSync(SETTINGS, 'utf8')) }; }
  catch { return { repo: process.env.RAMTECH_REPO || '', autoUpdate: false }; }
}

export function saveSettings(patch) {
  const s = { ...settings(), ...patch };
  if (s.repo && !/^[\w.-]+\/[\w.-]+$/.test(s.repo)) return { ok: false, error: 'Repo must be "owner/name".' };
  mkdirSync(dirname(SETTINGS), { recursive: true });
  writeFileSync(SETTINGS, JSON.stringify(s, null, 2));
  return { ok: true, settings: s };
}

// Anchored at BOTH ends. The old pattern only anchored the start, so a release
// tagged `v9.9.9/../../../etc` compared as 9.9.9, passed `newer()`, and was then
// used verbatim as a directory name by the apply script — which does `rm -rf`
// on that path as root.
const TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

function semver(tag) {
  const m = String(tag || '').match(TAG_RE);
  return m ? m.slice(1, 4).map(Number) : null;
}

/** A release tag we are willing to hand to a shell script as a path segment. */
export function isSafeTag(tag) { return TAG_RE.test(String(tag || '')); }
export function newer(a, b) { // a > b ?
  const A = semver(a), B = semver(b);
  if (!A || !B) return false;
  for (let i = 0; i < 3; i++) { if (A[i] !== B[i]) return A[i] > B[i]; }
  return false;
}

export async function check() {
  const { repo } = settings();
  if (!repo) return { ok: false, error: 'No GitHub repo configured (Settings → owner/name).' };
  const current = appVersion();
  let rel;
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'ramtech-admin' },
      signal: AbortSignal.timeout(15_000),
    });
    if (r.status === 404) return { ok: false, error: 'Repo not found or it has no releases yet.' };
    if (r.status === 403) return { ok: false, error: 'GitHub API rate limit hit — try again later.' };
    if (!r.ok) return { ok: false, error: `GitHub API error ${r.status}.` };
    rel = await r.json();
  } catch (e) {
    return { ok: false, error: `Cannot reach GitHub: ${e?.message || e}` };
  }
  const asset = (rel.assets || []).find(a => a.name.startsWith(ASSET_PREFIX) && a.name.endsWith('.tar.gz'));
  if (!asset) return { ok: false, error: `Latest release has no ${ASSET_PREFIX}*.tar.gz asset.` };
  if (!isSafeTag(rel.tag_name)) {
    return { ok: false, error: `Release tag "${rel.tag_name}" is not a plain vX.Y.Z version — refusing it.` };
  }
  // The OS image is checked against a published .sha256; the app tarball was
  // not checked against anything. Pass the digest through so the apply script
  // can verify what it downloaded before unpacking it as root.
  const sum = (rel.assets || []).find(a => a.name === `${asset.name}.sha256`);
  return {
    ok: true, current, latest: rel.tag_name,
    updateAvailable: newer(rel.tag_name, current),
    url: asset.browser_download_url, notes: rel.body || '',
    sha256Url: sum ? sum.browser_download_url : null,
    publishedAt: rel.published_at,
  };
}

export function otaStatus() {
  try { return JSON.parse(readFileSync(STATUS, 'utf8')); }
  catch { return { state: 'idle' }; }
}

function writeStatus(obj) {
  mkdirSync(dirname(STATUS), { recursive: true });
  writeFileSync(STATUS, JSON.stringify(obj, null, 2));
}

async function launch(args, label, ver = args[1] || '') {
  if (MOCK) { // simulate the script's status progression
    writeStatus({ state: 'downloading', step: label, version: ver });
    setTimeout(() => writeStatus({ state: 'installing', step: label }), 1500);
    setTimeout(() => writeStatus({ state: 'success', step: label, version: ver, finishedAt: new Date().toISOString() }), 4000);
    return { ok: true, mock: true };
  }
  if (!existsSync(APPLY)) return { ok: false, error: `${APPLY} missing.` };
  // Kill any leftover failed unit of the same name, then launch detached.
  await run('systemctl', ['reset-failed', 'ramtech-ota.service']);
  const r = await run('systemd-run', ['--unit=ramtech-ota', '--collect', APPLY, ...args]);
  return r.ok ? { ok: true } : { ok: false, error: r.stderr.trim() };
}

export async function apply() {
  const c = await check();
  if (!c.ok) return c;
  if (!c.updateAvailable) return { ok: false, error: `Already up to date (${c.current}).` };
  if (BUSY.includes(otaStatus().state)) return { ok: false, error: 'An update is already running.' };
  return launch([c.url, c.latest, ...(c.sha256Url ? ['--sha256-url', c.sha256Url] : [])], 'update');
}

export async function rollback() {
  if (BUSY.includes(otaStatus().state)) return { ok: false, error: 'An update is running — wait for it.' };
  return launch(['--rollback'], 'rollback');
}

// ── Local install: a package uploaded from the browser ───────
// Same pipeline as a GitHub update — atomic swap into releases/, health check,
// automatic rollback — only the source differs. This is what updates a device
// with no internet, or one that has to run a build nobody released.

const fmtMB = (n) => `${Math.round(n / (1024 * 1024))} MB`;

function freeBytes() {
  try { const s = statfsSync(ROOT); return s.bavail * s.bsize; } catch { return null; }
}

function isGzip(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const head = Buffer.alloc(2);
    return readSync(fd, head, 0, 2, 0) === 2 && head[0] === 0x1f && head[1] === 0x8b;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** vX.Y.Z out of a `ramtech-app-vX.Y.Z.tar.gz` filename, or ''. Anchored, so a
 *  browser-supplied name can never contribute a path segment. */
function versionFromName(name) {
  const m = String(name || '').match(/^ramtech-app-(v?\d+\.\d+\.\d+)\.tar\.gz$/);
  return m ? m[1] : '';
}

/** Read VERSION out of the package — and prove it is a package on the way.
 *  VERSION is the last member the release build writes, so tar has to inflate
 *  the whole stream to reach it: a truncated or corrupt upload fails here,
 *  before anything on the device has been touched. */
async function packageVersion(file) {
  for (const member of ['VERSION', './VERSION']) {
    const r = await run('tar', ['-xzOf', file, member], { timeout: 600_000 });
    if (r.ok) return { ok: true, version: r.stdout.split('\n')[0].trim() };
  }
  return { ok: false, error: 'No VERSION file in the archive — this is not a RAMTECH package (or the upload is damaged).' };
}

// One staging file, so two browsers uploading at once would interleave into it.
let uploading = false;

/** Streams the request body to <ROOT>/ota/upload.tar.gz and installs it. */
export async function receiveUpload(req, name) {
  if (uploading) return { ok: false, error: 'Another package is already uploading.' };
  if (BUSY.includes(otaStatus().state)) return { ok: false, error: 'An update is already running.' };
  uploading = true;
  try { return await takeUpload(req, name); } finally { uploading = false; }
}

async function takeUpload(req, name) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_UPLOAD) return { ok: false, error: `Package is ${fmtMB(len)} — the limit is ${fmtMB(MAX_UPLOAD)}.` };
  // Room for the tarball plus the release it expands into, on a persistence
  // partition that is 4 GB by default.
  const free = MOCK ? null : freeBytes();
  if (free != null && len && free < len * 3) {
    return { ok: false, error: `Not enough space: ${fmtMB(free)} free, about ${fmtMB(len * 3)} needed.` };
  }

  const part = `${UPLOAD}.part`;
  mkdirSync(dirname(UPLOAD), { recursive: true });
  rmSync(part, { force: true });
  let bytes = 0;
  try {
    await pipeline(req, async function* (source) {
      // Content-Length is a claim; count what actually arrives.
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > MAX_UPLOAD) throw new Error(`package exceeds ${fmtMB(MAX_UPLOAD)}`);
        yield chunk;
      }
    }, createWriteStream(part));
  } catch (e) {
    rmSync(part, { force: true });
    return { ok: false, error: `Upload failed: ${e?.message || e}` };
  }
  if (!bytes) { rmSync(part, { force: true }); return { ok: false, error: 'Nothing was uploaded.' }; }
  if (!isGzip(part)) {
    rmSync(part, { force: true });
    return { ok: false, error: 'That file is not a .tar.gz — pick a ramtech-app-vX.Y.Z.tar.gz package.' };
  }
  rmSync(UPLOAD, { force: true });
  renameSync(part, UPLOAD);

  const drop = (error) => { rmSync(UPLOAD, { force: true }); return { ok: false, error }; };
  const info = await packageVersion(UPLOAD);
  const version = info.version || versionFromName(name);
  if (!info.ok && !(MOCK && version)) return drop(info.error);
  if (!isSafeTag(version)) {
    return drop(version
      ? `Package version "${version}" is not a plain vX.Y.Z — refusing it.`
      : 'Could not work out which version this package is.');
  }
  // Deliberately no newer-than check: installing an identical or older build is
  // the point of a local install — reinstalling a dev build, or backing out.
  const r = await launch(['--file', UPLOAD, version], 'local update', version);
  if (!r.ok) return drop(r.error);
  if (r.mock) rmSync(UPLOAD, { force: true }); // nothing consumes it in mock mode
  return { ok: true, version, bytes };
}

export async function setAutoUpdate(on) {
  saveSettings({ autoUpdate: !!on });
  if (!MOCK) await run('systemctl', [on ? 'enable' : 'disable', '--now', 'ramtech-ota-check.timer']);
  return { ok: true, autoUpdate: !!on };
}
