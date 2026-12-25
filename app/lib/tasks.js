// lib/tasks.js
// Task board (WhaleNet /api/tasks/export) for the dashboard.
//
// The API key is read-only, so a task checked off on the TV cannot be written
// back. Check-offs are kept here (.data/task-checks.json) and laid over the
// exported list, flagged `local` so the screen can say so. Once the task is
// marked done upstream as well, the local record is dropped.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const CHECKS_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '.data', 'task-checks.json');
const CACHE_MS = 15_000;
const LIMIT = 500;

let cache = { at: 0, tasks: null, season: '', error: null };
let cacheSeason = null;   // the season setting the cache was fetched for
let inFlight = null;
let checks = null;   // { [taskId]: ISO time it was checked off here }

export const tasksEnabled = (env) => !!((env.TASKS_API_URL || '').trim() && (env.TASKS_API_KEY || '').trim());

function loadChecks() {
  if (!checks) {
    try { checks = JSON.parse(readFileSync(CHECKS_FILE, 'utf8')); } catch { checks = {}; }
  }
  return checks;
}
function saveChecks() {
  mkdirSync(dirname(CHECKS_FILE), { recursive: true });
  writeFileSync(CHECKS_FILE, JSON.stringify(checks, null, 2));
}

// Kind of work ("cut", "print"...). WhaleNet lifts these words out of the task name
// into `modifiers`. Where the export doesn't include that field, only tasks whose
// name still has the word can be labelled. Same words as WhaleNet's parse-task.ts.
const KIND_WORDS = {
  print: 'print', printing: 'print', cut: 'cut', cutting: 'cut', cnc: 'cut',
  program: 'program', programming: 'program', laser: 'laser', lasercut: 'laser', 'laser-cut': 'laser',
  lathe: 'lathe', lathed: 'lathe', gcode: 'gcode', 'g-code': 'gcode', cad: 'cad',
  weld: 'weld', welding: 'weld', welded: 'weld',
  assemble: 'assemble', assembly: 'assemble', assembling: 'assemble', assembled: 'assemble',
};
function kindsOf(t) {
  if (Array.isArray(t.modifiers) && t.modifiers.length) return t.modifiers.map(String);
  const words = String(t.action || '').toLowerCase().match(/[a-z]+(?:-[a-z]+)*/g) || [];
  return [...new Set(words.map((w) => (Object.hasOwn(KIND_WORDS, w) ? KIND_WORDS[w] : null)).filter(Boolean))];
}

/** The name without a leading "cut"/"print", which the label already says. */
function nameOf(t) {
  const name = String(t.action || '').trim();
  const [, first, rest] = /^([a-z-]+)\s+(.+)$/is.exec(name) || [];
  const kind = first && Object.hasOwn(KIND_WORDS, first.toLowerCase()) ? KIND_WORDS[first.toLowerCase()] : null;
  return kind && kindsOf(t).includes(kind) ? rest : name;
}

async function callApi(env, season) {
  const u = new URL(env.TASKS_API_URL.trim());
  u.searchParams.set('limit', String(LIMIT));
  if (season) u.searchParams.set('season', season);   // empty = the board's active season
  const r = await fetch(u, {
    headers: { Authorization: `Bearer ${env.TASKS_API_KEY.trim()}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(r.status === 401 || r.status === 403 ? 'API key rejected' : `HTTP ${r.status}`);
  const j = await r.json();
  if (!Array.isArray(j.tasks)) throw new Error('unexpected response');
  return j;
}

/** Seasons for the settings page. The API has no season list, so this is the
 *  active one plus every season that has at least one task. */
export async function getSeasons(env) {
  const j = await callApi(env, 'all');
  const found = new Map();
  const add = (s) => { if (s?.id) found.set(s.id, { id: s.id, label: s.label || s.id, tasks: found.get(s.id)?.tasks || 0 }); };
  add(j.activeSeason);
  for (const t of j.tasks) { add(t.season); if (t.season?.id) found.get(t.season.id).tasks++; }
  return { active: j.activeSeason?.label || '', total: j.tasks.length, seasons: [...found.values()].sort((a, b) => b.id.localeCompare(a.id)) };
}

async function fetchTasks(env, season) {
  try {
    const j = await callApi(env, season);
    if (season !== cacheSeason) return;   // the setting changed while this was loading
    // Only what the screen needs: the export also carries people's email
    // addresses, which have no business leaving this process.
    const tasks = j.tasks.map((t) => ({
      id: String(t.id),
      action: nameOf(t),
      kinds: kindsOf(t),
      quantity: t.quantity ?? null,
      done: t.status === 'done',
      people: (t.assignees || []).map((a) => a.user?.name).filter(Boolean),
    }));
    const label = j.seasonFilter === 'all' ? 'All seasons'
      : j.seasonId === j.activeSeasonId ? (j.activeSeason?.label || '')
        : (j.tasks[0]?.season?.label || j.seasonId || '');
    cache = { at: Date.now(), tasks, season: label, error: null };

    const c = loadChecks();
    let changed = false;
    for (const t of tasks) if (t.done && c[t.id]) { delete c[t.id]; changed = true; }
    if (changed) saveChecks();
  } catch (e) {
    if (season !== cacheSeason) return;
    // Keep showing the last good list; one bad fetch shouldn't blank the board.
    const error = e.name === 'TimeoutError' ? 'timed out' : (e.cause?.code || e.message);
    if (error !== cache.error) console.warn(`  ⚠  task board: ${error}`);
    cache = { ...cache, at: Date.now(), error };
  }
}

export async function getTasks(env, season = '') {
  if (season !== cacheSeason) {
    cacheSeason = season;
    cache = { at: 0, tasks: null, season: '', error: null };
    inFlight = null;
  }
  if (Date.now() - cache.at > CACHE_MS) {
    inFlight ||= fetchTasks(env, season).finally(() => { if (season === cacheSeason) inFlight = null; });
    await inFlight;
  }
  const c = loadChecks();
  const tasks = (cache.tasks || []).map((t) => (!t.done && c[t.id] ? { ...t, done: true, local: true } : t));
  return {
    season: cache.season,
    error: cache.error,
    loaded: !!cache.tasks,
    total: tasks.length,
    done: tasks.filter((t) => t.done).length,
    tasks,
  };
}

/** Check a task off (or undo that) on this TV. Returns an error string or null. */
export function setTaskChecked(id, done) {
  const t = (cache.tasks || []).find((x) => x.id === id);
  if (!t) return 'unknown task';
  if (t.done) return 'already done on the task board';
  const c = loadChecks();
  if (done) c[id] = new Date().toISOString(); else delete c[id];
  saveChecks();
  return null;
}
