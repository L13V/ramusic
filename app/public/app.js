// public/app.js — polls /api/state and paints the TV.
const $ = (id) => document.getElementById(id);
let cfg = { clock24h: false, refreshMs: 5000 };
let lastArt = null, lastTrackId = null, lastQueueSig = '';

// ── Clock ticks locally every second (no network) ──
function tickClock() {
  const now = new Date();
  let h = now.getHours();
  const m = String(now.getMinutes()).padStart(2, '0');
  let suffix = '';
  if (!cfg.clock24h) { suffix = h >= 12 ? ' PM' : ' AM'; h = h % 12 || 12; }
  $('time').textContent = `${cfg.clock24h ? String(h).padStart(2,'0') : h}:${m}${suffix}`;
  $('date').textContent = now.toLocaleDateString(undefined,
    { weekday: 'long', month: 'long', day: 'numeric' });
  tickCountdown(now);
}
setInterval(tickClock, 1000);
tickClock();

// ── Countdown to a date (configured in /setup; rides the clock tick) ──
// Far out it shows whole days; inside 48h it flips to a live H:MM:SS timer;
// on the day itself it celebrates; after that it hides.
function tickCountdown(now) {
  const el = $('countdown');
  const raw = cfg.countdown?.date;
  // With the countdowns pane on, this date is shown there instead
  if (!raw || !$('countdowns').hidden) { el.hidden = true; return; }
  // A bare YYYY-MM-DD parses as UTC midnight — pin it to LOCAL midnight so the
  // countdown flips at 12am on the TV, not at some UTC offset.
  const target = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(raw + 'T00:00:00') : new Date(raw);
  if (Number.isNaN(target.getTime())) { el.hidden = true; return; }
  const label = cfg.countdown?.label || target.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
  const diff = target - now;
  let big, sub, today = false;
  if (diff <= -86400000) { el.hidden = true; return; }          // day's over — done
  if (diff <= 0) {
    today = true; big = `🎉 ${label}`; sub = `it's today!`;
  } else if (diff < 48 * 3600000) {
    const s = Math.floor(diff / 1000);
    big = `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    sub = `until ${label}`;
  } else {
    const days = Math.ceil(diff / 86400000);
    big = `${days} days`;
    sub = `until ${label}`;
  }
  const html = `<span class="cd-big">${escapeHtml(big)}</span><span class="cd-sub">${escapeHtml(sub)}</span>`;
  if (el.innerHTML !== html) el.innerHTML = html;
  el.classList.toggle('is-today', today);
  el.hidden = false;
}

const fmt = (ms) => {
  const s = Math.floor((ms || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
// Escaped at the source: every caller drops the result straight into innerHTML.
const initials = (name) => escapeHtml((name || '?').trim().slice(0, 1).toUpperCase());
// URLs land in src="…" attributes, so they need escaping too — a stray quote in
// a third-party URL would otherwise close the attribute and start a new one.
const attr = (url) => escapeHtml(String(url || ''));

// Weather icons, drawn so they look the same on every machine (emoji don't)
const W_CLOUD = 'M7 18.5a4 4 0 0 1-.4-7.98 5.5 5.5 0 0 1 10.6-1.3A4.7 4.7 0 0 1 17 18.5z';
const W_RAIN_CLOUD = 'M7 15a4 4 0 0 1-.4-7.98 5.5 5.5 0 0 1 10.6-1.3A4.7 4.7 0 0 1 17 15z';
const W_SUN = '<circle cx="12" cy="12" r="4.6" fill="#ffc83d"/><path stroke="#ffc83d" stroke-width="2" stroke-linecap="round" d="M12 2v2.4M12 19.6V22M2 12h2.4M19.6 12H22M4.9 4.9l1.7 1.7M17.4 17.4l1.7 1.7M19.1 4.9l-1.7 1.7M6.6 17.4l-1.7 1.7"/>';
const W_MOON = '<path fill="#e6e9f5" d="M20 14.3A8.5 8.5 0 0 1 9.7 4a8.5 8.5 0 1 0 10.3 10.3z"/>';
function weatherIcon(kind, night) {
  const orb = night ? W_MOON : W_SUN;
  const cloud = `<path fill="#dfe5ec" d="${W_CLOUD}"/>`, wet = `<path fill="#c3ccd6" d="${W_RAIN_CLOUD}"/>`;
  const line = (c, d) => `<path stroke="${c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none" d="${d}"/>`;
  const art = {
    clear: orb,
    partly: `<g transform="translate(8.5 -.5) scale(.62)">${orb}</g><g transform="translate(-.5 3.5) scale(.92)">${cloud}</g>`,
    cloud,
    fog: line('#c3ccd6', 'M4 8h13M7 12h13M4 16h13'),
    rain: wet + line('#5db4ff', 'M8 18l-1 3M12.5 18l-1 3M17 18l-1 3'),
    snow: wet + line('#fff', 'M7.5 19v.01M12 21v.01M16.5 19v.01'),
    storm: wet + line('#ffc83d', 'M12.8 13.5l-2.6 4h3.4l-2.2 4'),
  }[kind] || cloud;
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${art}</svg>`;
}

function paintWeather(w) {
  const ok = !!w && !w.error;
  $('weather').hidden = !ok;             // nothing beats a row of dashes
  if (!ok) return;
  const hour = (h) => cfg.clock24h ? `${String(h).padStart(2, '0')}:00` : `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
  $('w-ic').innerHTML = weatherIcon(w.icon, w.night);
  $('w-temp').textContent = `${w.temp}°`;
  $('w-meta').innerHTML = `<b>${escapeHtml(w.label)}</b><span>High ${w.hi}° · Low ${w.lo}°</span><span>${escapeHtml(w.city)}</span>`;
  $('w-hours').innerHTML = (w.hours || []).map((h) => `<div><span>${hour(h.hour)}</span>${weatherIcon(h.icon, h.night)}<b>${h.temp}°</b>${h.rain >= 20 ? `<i>${h.rain}%</i>` : ''}</div>`).join('');
}

function paintNow(s) {
  const t = s.nowPlaying;
  const art = $('art'), empty = $('art-empty');
  if (!t) {
    $('track').textContent = 'Nothing playing';
    $('artist').textContent = 'Start the music on Spotify';
    $('now-status').textContent = 'PAUSED';
    art.style.display = 'none'; empty.style.display = 'grid';
    $('scrub-fill').style.width = '0%';
    $('t-cur').textContent = '0:00'; $('t-dur').textContent = '0:00';
    $('now-added').innerHTML = '';
    return;
  }
  $('now-status').textContent = s.isPlaying ? 'NOW PLAYING' : 'PAUSED';
  $('track').textContent = t.name;
  $('artist').textContent = t.artists;
  if (t.image && t.image !== lastArt) {
    art.src = t.image; art.style.display = 'block'; empty.style.display = 'none';
    $('bg').style.backgroundImage = `url("${t.image}")`;
    lastArt = t.image;
  } else if (!t.image) { art.style.display = 'none'; empty.style.display = 'grid'; }
  // Snapshot for the 250ms interpolation ticker — the bar moves smoothly
  // between polls instead of jumping once per refresh.
  prog = { ms: s.progressMs || 0, dur: t.durationMs || 0, playing: !!s.isPlaying, at: Date.now() };
  paintProgress();
  $('t-dur').textContent = fmt(t.durationMs);
  $('now-added').innerHTML = t.addedBy ? `Added by <b>${escapeHtml(t.addedBy)}</b>` : '';
  paintPlayIcon(!!s.isPlaying);
  lastTrackId = t.id;
}

// ── Smooth progress: advance locally between polls ──
let prog = { ms: 0, dur: 0, playing: false, at: 0 };
function paintProgress() {
  const ms = prog.playing ? Math.min(prog.ms + (Date.now() - prog.at), prog.dur || Infinity) : prog.ms;
  $('scrub-fill').style.width = (prog.dur ? Math.min(100, (ms / prog.dur) * 100) : 0) + '%';
  $('t-cur').textContent = fmt(ms);
}
setInterval(paintProgress, 250);

// ── Touch transport controls ──
function paintPlayIcon(playing) {
  $('ic-play').style.display = playing ? 'none' : 'block';
  $('ic-pause').style.display = playing ? 'block' : 'none';
}
async function ctl(action) {
  try { await fetch('/api/player/control/' + action, { method: 'POST' }); } catch {}
  setTimeout(fastPoll, 250); // give Spotify a beat, then repaint right away
}
$('ctl-prev').addEventListener('click', () => ctl('previous'));
$('ctl-next').addEventListener('click', () => ctl('next'));
$('ctl-play').addEventListener('click', () => {
  const playing = $('ic-pause').style.display !== 'none';
  paintPlayIcon(!playing);                          // optimistic flip
  prog = { ...prog, ms: prog.playing ? prog.ms + (Date.now() - prog.at) : prog.ms, playing: !playing, at: Date.now() };
  ctl(playing ? 'pause' : 'play');
});

function paintIdle(idle) {
  document.body.classList.toggle('is-idle', idle);
  if (idle) {
    $('now-status').textContent = 'IDLE · WAITING FOR THE JAM';
    $('track').textContent = 'Waiting for someone to join';
    $('artist').textContent = 'Scan the QR — the music starts the moment you join';
    $('jam-sub').textContent = 'Scan to join — playback begins when you do';
  }
}

function paintQueue(q) {
  const ul = $('queue'), empty = $('queue-empty');
  $('q-count').textContent = q.length ? `· ${q.length}` : '';
  const sig = q.map((t) => t.id).join(',');
  if (sig === lastQueueSig) return;       // avoid re-animating on every poll
  lastQueueSig = sig;
  ul.innerHTML = '';
  empty.style.display = q.length ? 'none' : 'block';
  for (const t of q) {
    const li = document.createElement('li');
    const by = t.addedBy
      ? `<div class="q-by"><span class="av" style="display:grid;place-items:center;font-size:11px;font-weight:700">${initials(t.addedBy)}</span>${escapeHtml(t.addedBy)}</div>`
      : '';
    li.innerHTML = `
      <img class="q-art" src="${attr(t.image)}" alt="" onerror="this.style.visibility='hidden'"/>
      <div class="q-txt">
        <div class="q-name">${escapeHtml(t.name)}</div>
        <div class="q-art-name">${escapeHtml(t.artists)}</div>
      </div>${by}`;
    ul.appendChild(li);
  }
}

function paintJam(j) {
  const qr = $('qr'), qe = $('qr-empty');
  if (j.qr) { qr.src = j.qr; qr.style.display = 'block'; qe.style.display = 'none'; }
  else { qr.style.display = 'none'; qe.style.display = 'grid'; qe.textContent = j.auto ? 'Starting…' : 'No active Jam'; }
  $('jam-sub').textContent = j.active
    ? 'Add songs to the queue from your phone'
    : (j.auto ? 'Starting automatically — just press play on Spotify'
              : 'Start a Jam on your phone to activate');
  const mem = $('members');
  mem.innerHTML = '';
  for (const m of j.members || []) {
    const el = document.createElement('div');
    el.className = 'm' + (m.isOwner ? ' owner' : '');
    const av = m.image
      ? `<img src="${attr(m.image)}" alt=""/>`
      : `<span class="m-av">${initials(m.name)}</span>`;
    el.innerHTML = `${av}<span>${escapeHtml(m.name)}</span>`;
    mem.appendChild(el);
  }
}

// First-run "Scan to set up" overlay — auto-shows until the server is signed in.
let lastSetupQr = null;
function paintSetup(d) {
  const ov = $('setup-overlay');
  if (!d.needsSetup) { ov.hidden = true; return; }
  ov.hidden = false;
  const pending = !!d.setup?.pending || !d.setup?.qr;
  $('setup-qr-wait').style.display = pending ? 'grid' : 'none';
  $('setup-qr').style.display = pending ? 'none' : 'block';
  if (d.setup?.qr && d.setup.qr !== lastSetupQr) {
    $('setup-qr').src = d.setup.qr;
    lastSetupQr = d.setup.qr;
  }
  $('setup-url').textContent = d.setup?.url ? `or open ${d.setup.url}` : '';
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── Volume control (drives the TV web player) ──
function setupVolume() {
  const range = $('vol-range'), val = $('vol-val');
  const apply = (pct) => {
    pct = Math.max(0, Math.min(100, pct));
    range.value = pct; val.textContent = pct + '%';
    if (window.__setVolume) window.__setVolume(pct);
  };
  range.addEventListener('input', () => apply(Number(range.value)));
  $('vol-up').addEventListener('click', () => apply(Number(range.value) + 5));
  $('vol-down').addEventListener('click', () => apply(Number(range.value) - 5));
}
setupVolume();

// Setup code display — /api/tv/otp only answers on loopback (the TV itself), so
// the code can never be read through the public tunnel.
async function pollOtp() {
  try {
    const r = await fetch('/api/tv/otp', { cache: 'no-store' });
    if (r.ok) {
      const j = await r.json();
      const ov = $('otp-overlay');
      if (j.otp) { $('otp-code').textContent = j.otp; ov.hidden = false; }
      else ov.hidden = true;
    }
  } catch { /* not local / offline */ }
  setTimeout(pollOtp, 2500);
}
pollOtp();

let pollTimer = null;
function fastPoll() { clearTimeout(pollTimer); poll(); }
async function poll() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    const d = await r.json();
    if (!d.ok) throw new Error(d.error || 'server error');
    cfg = d.config || cfg;
    if (window.__onConfig) window.__onConfig(cfg); // web-player hook
    $('vol').hidden = !(cfg.webPlayer || cfg.canPlay); // volume for SDK or librespot
    paintWeather(d.weather);
    paintSetup(d);
    if (!d.needsSetup) {
      paintNow(d);
      paintQueue(d.queue || []);
      paintJam(d.jam || {});
      window.__paintCountdowns?.(d.countdowns);
      // Idle = a Jam is up but nobody but the owner is in it; nothing plays until
      // someone joins. Make that state read as "waiting", not "broken".
      const guests = (d.jam?.members || []).filter((m) => !m.isOwner).length;
      paintIdle(!!(d.jam?.active && guests === 0));
    }
    $('err').textContent = '';
  } catch (e) {
    $('err').textContent = 'offline: ' + e.message;
  } finally {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, cfg.refreshMs || 2000);
  }
}
poll();
