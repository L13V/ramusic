// public/countdowns.js: the countdowns column. app.js hands it each /api/state
// result; the numbers then tick locally. Loaded after app.js.
(function () {
  let data = null;
  const DAY = 86400000;
  const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

  function left(i, now) {
    const ms = i.atD - now;
    if (ms <= 0) return i.endD && i.kind === 'event' ? 'Now' : 'Today';
    if (ms < DAY) {
      const s = Math.floor(ms / 1000);
      return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }
    const days = Math.round((dayStart(i.atD) - dayStart(now)) / DAY);
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  function when(i) {
    const f = (d, o) => d.toLocaleDateString(undefined, o);
    const a = f(i.atD, { weekday: 'short', month: 'short', day: 'numeric' });
    if (!i.endD || dayStart(i.endD) <= dayStart(i.atD)) return a;
    return `${a} to ${f(i.endD, i.endD.getMonth() === i.atD.getMonth() ? { day: 'numeric' } : { month: 'short', day: 'numeric' })}`;
  }

  function paint() {
    const own = cfg.countdown?.date
      ? [{ label: cfg.countdown.label || 'Countdown', at: cfg.countdown.date + (/^\d{4}-\d{2}-\d{2}$/.test(cfg.countdown.date) ? 'T00:00:00' : ''), kind: 'own' }] : [];
    const on = !!data?.enabled;
    $('countdowns').hidden = !on;
    if (!on) return;
    $('cd-team').textContent = data.team ? `${data.team}${data.teamName ? ' ' + data.teamName : ''}` : '';
    const now = new Date();
    const items = [...own, ...data.items]
      .map((i) => ({ ...i, atD: new Date(i.at), endD: i.end ? new Date(i.end) : null }))
      .filter((i) => (i.endD || (i.at.endsWith('T00:00:00') ? new Date(+i.atD + DAY) : i.atD)) > now)
      .sort((a, b) => a.atD - b.atD);
    const html = items.map((i, n) => `<li class="k-${escapeHtml(i.kind)}${n ? '' : ' is-next'}${i.atD - now < 7 * DAY ? ' is-soon' : ''}">
      <span class="cd-left">${escapeHtml(left(i, now))}</span>
      <span class="cd-label">${escapeHtml(i.label)}</span>
      <span class="cd-date">${escapeHtml(when(i))}</span></li>`).join('')
      || `<li class="cd-none">${data.error ? "Can't load dates right now" : 'Loading dates…'}</li>`;
    const el = $('cd-list');
    if (el.dataset.html !== html) {
      const top = el.scrollTop;
      el.dataset.html = html; el.innerHTML = html; el.scrollTop = top;
    }
  }

  window.__paintCountdowns = (c) => { data = c; paint(); };
  setInterval(paint, 1000);
})();
