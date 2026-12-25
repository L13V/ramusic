// lib/countdowns.js
// Dates for the TV's countdowns pane (FIRST Robotics Competition):
//  - season key dates (Kickoff, payments, awards, Championship) from FIRST's
//    public calendar page. No key needed.
//  - the team's own events from The Blue Alliance API, which needs a free key.
//    (frc-events.firstinspires.org has them too, but asks not to be scraped.)

const CALENDAR_URL = 'https://www.firstinspires.org/programs/calendar?program=frc&view=list';
const TBA = 'https://www.thebluealliance.com/api/v3';
const REFRESH_MS = 6 * 3600_000;
const RETRY_MS = 10 * 60_000;
const H = { 'user-agent': 'ramtech-tv-dashboard' };

/** Registration for the next season opens in the fall, so September on counts as next year. */
export const seasonYear = (d = new Date()) => d.getFullYear() + (d.getMonth() >= 8 ? 1 : 0);

// ── FIRST calendar ───────────────────────────────────────────
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&#0?39;|&rsquo;/g, "'").replace(/\s+/g, ' ').trim();

/** "January 9, 2027 at 12:00 PM" (Eastern) -> Date */
export function easternDate(s) {
  const m = /([A-Z][a-z]+ \d{1,2}, \d{4}) at (\d{1,2}):(\d{2}) ([AP]M)/.exec(s || '');
  if (!m) return null;
  const guess = new Date(`${m[1]} ${m[2]}:${m[3]} ${m[4]} UTC`);
  if (Number.isNaN(guess.getTime())) return null;
  // How far Eastern is from UTC on that day (DST aware)
  const wall = new Date(guess.toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' UTC');
  return new Date(guess.getTime() + (guess.getTime() - wall.getTime()));
}

export function parseCalendar(html) {
  return html.split(/(?=<div[^>]*class="[^"]*event-block[^"]*event-card)/).slice(1).map((b) => {
    const dates = /class="event-dates"[^>]*>([\s\S]*?)<\/div>/.exec(b)?.[1] || '';
    return {
      title: text(/class="event-card-heading"[^>]*>([\s\S]*?)<\/p>/.exec(b)?.[1] || ''),
      kit: /kit_of_parts/.test(/class="([^"]*)"/.exec(b)?.[1] || ''),
      start: easternDate(/Starts:([\s\S]*?)<\/p>/.exec(dates)?.[1]?.replace(/<[^>]+>/g, '')),
      end: easternDate(/Ends:([\s\S]*?)<\/p>/.exec(dates)?.[1]?.replace(/<[^>]+>/g, '')),
    };
  }).filter((e) => e.title && e.start);
}

// The season dates worth a spot on the TV. FIRST's calendar lists many more
// (kit windows, Q&A, other awards); anything else can be typed in settings.
const WANTED = [
  [/Robotics Competition Kickoff$/i, 'Kickoff', 'season'],
  [/Impact Award Application/i, 'Impact Award submission due', 'due'],
  [/Leadership Award Application/i, 'Leadership Award due', 'due'],
  [/^FIRST Championship$/i, 'FIRST Championship', 'season'],
];

/** Calendar entry -> what the TV counts down to, or null to leave it out. */
export function toCountdown(e) {
  const hit = WANTED.find(([re]) => re.test(e.title));
  if (!hit) return null;
  const [, label, kind] = hit;
  // Award entries span "opens" to "closes"; the close is the deadline.
  const at = kind === 'due' ? (e.end || e.start) : e.start;
  const end = kind === 'due' || !e.end || e.end <= at ? null : e.end;
  return { label, at: at.toISOString(), end: end?.toISOString() || null, kind };
}

/** Dates typed in settings, one per line: "2027-02-20 Practice match" or
 *  "2/20/2027 Practice match". Throws on a line it can't read. */
export function parseExtraDates(input) {
  return String(input || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
    const m = /^(?:(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})\/(\d{1,2})\/(\d{4}))[\s:,-]+(.+)$/.exec(line);
    const [y, mo, d] = m ? (m[1] ? [m[1], m[2], m[3]] : [m[6], m[4], m[5]]).map(Number) : [];
    const check = new Date(Date.UTC(y, mo - 1, d));
    if (!m || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
      throw new Error(`Can't read this date: "${line.slice(0, 60)}". Use 2027-02-20 Practice match`);
    }
    return { label: m[7].slice(0, 80), at: `${check.toISOString().slice(0, 10)}T00:00:00`, end: null, kind: 'own' };
  });
}

// ── sources, each cached on its own ──────────────────────────
function source(load) {
  const s = { key: null, data: null, error: null, next: 0, busy: null };
  return (key, wait) => {
    if (s.key !== key) Object.assign(s, { key, data: null, error: null, next: 0, busy: null });
    if (Date.now() >= s.next && !s.busy) {
      const p = load(key).then(
        (data) => { if (s.key === key) Object.assign(s, { data, error: null, next: Date.now() + REFRESH_MS }); },
        (e) => {
          if (s.key !== key) return;
          s.error = e.name === 'TimeoutError' ? 'timed out' : (e.cause?.code || e.message);
          s.next = Date.now() + RETRY_MS;      // keep showing the last good data
          console.warn(`  ⚠  countdowns: ${s.error}`);
        },
      ).finally(() => { if (s.busy === p) s.busy = null; });
      s.busy = p;
    }
    return wait && s.busy ? s.busy.then(() => s) : s;
  };
}

const calendar = source(async () => {
  const r = await fetch(CALENDAR_URL, { headers: H, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`FIRST calendar returned HTTP ${r.status}`);
  const events = parseCalendar(await r.text());
  if (!events.length) throw new Error('FIRST calendar layout changed, no dates found');
  return events;
});

const teamInfo = source(async (key) => {
  const [team, year, tbaKey] = key.split('|');
  const get = async (path) => {
    const r = await fetch(TBA + path, { headers: { ...H, 'X-TBA-Auth-Key': tbaKey }, signal: AbortSignal.timeout(15_000) });
    if (r.status === 401) throw new Error('The Blue Alliance rejected the API key');
    if (r.status === 404) throw new Error(`team ${team} not found on The Blue Alliance`);
    if (!r.ok) throw new Error(`The Blue Alliance returned HTTP ${r.status}`);
    return r.json();
  };
  const [info, events] = await Promise.all([
    get(`/team/frc${team}/simple`), get(`/team/frc${team}/events/${year}/simple`),
  ]);
  return { name: info?.nickname || '', events: Array.isArray(events) ? events : [] };
});

/**
 * @param {{team?:string, tbaKey?:string, extra?:string, buildEnd?:string}} opts
 * wait: resolve only after a pending lookup (settings page). Otherwise returns
 * straight away with whatever is cached, so the TV's poll never blocks on it.
 */
export async function getCountdowns({ team, tbaKey, extra, buildEnd }, { wait = false } = {}) {
  let items = [];
  try { items = parseExtraDates(extra); } catch { /* validated on save */ }
  if (!team) return { enabled: items.length > 0, items: upcoming(items) };
  const [cal, tm] = await Promise.all([
    calendar('frc', wait), tbaKey ? teamInfo(`${team}|${seasonYear()}|${tbaKey}`, wait) : null,
  ]);
  items.push(...(cal.data || []).map(toCountdown).filter(Boolean));
  const events = (tm?.data?.events || []).filter((e) => e.start_date)
    .sort((a, b) => a.start_date.localeCompare(b.start_date));
  for (const e of events) {
    // Date only: the TV reads these as local days
    items.push({ label: e.name, at: `${e.start_date}T00:00:00`, end: `${e.end_date || e.start_date}T23:59:59`, kind: 'event' });
  }
  // FIRST has no official end of build season, so unless one is set it's taken
  // to be the day before the team's first event.
  let build = buildEnd;
  if (!build && events[0]) {
    build = new Date(Date.parse(events[0].start_date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  }
  if (build) items.push({ label: 'Build season ends', at: `${build}T00:00:00`, end: null, kind: 'due' });
  return {
    enabled: true, team, teamName: tm?.data?.name || '', teamEvents: tm?.data?.events.length ?? null,
    error: tm?.error || cal.error || null, items: upcoming(items),
  };
}

function upcoming(items) {
  const now = new Date();
  const seen = new Set();
  return items
    // a day's slack for date-only entries: the TV hides them itself, in its own time zone
    .filter((i) => new Date(i.end || i.at).getTime() + 86400000 > now.getTime())
    .sort((a, b) => new Date(a.at) - new Date(b.at))
    .filter((i) => { const k = i.label + i.at; return !seen.has(k) && seen.add(k); });
}
