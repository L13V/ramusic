// public/tasks.js: the task board panel. Polls /api/tasks and lets the
// touchscreen check tasks off. Loaded after app.js ($ and escapeHtml).
(function () {
  let lastSig = '';
  let saving = 0;       // don't repaint from a poll that predates a tap
  let timer = null;

  function paint(d) {
    const wrap = $('tasks-wrap');
    wrap.hidden = !d.enabled;
    if (!d.enabled) return;

    $('tk-season').textContent = d.season || '';
    $('tk-count').textContent = d.total ? `${d.done} of ${d.total} done` : '';
    $('tk-fill').style.width = (d.total ? (d.done / d.total) * 100 : 0) + '%';
    $('tk-bar').hidden = !d.total;
    $('tk-note').textContent = d.error
      ? `Can't reach the task board (${d.error})${d.loaded ? '. Showing the last list.' : ''}`
      : !d.total ? 'No tasks yet'
        : d.tasks.some((t) => t.local) ? 'Tasks marked "this TV" still need checking off in WhaleNet' : '';

    const sig = JSON.stringify(d.tasks);
    if (sig === lastSig) return;       // keep the scroll position between polls
    lastSig = sig;
    const ul = $('tasks');
    const top = ul.scrollTop;
    ul.innerHTML = '';
    for (const t of [...d.tasks.filter((x) => !x.done), ...d.tasks.filter((x) => x.done)]) {
      const li = document.createElement('li');
      const meta = t.local ? 'this TV' : t.people.join(', ');
      li.innerHTML = `<button type="button" role="checkbox" aria-checked="${t.done}" class="${t.done ? 'is-done' : ''}"
        ${t.done && !t.local ? 'disabled' : ''}>
        <span class="tk-box">✓</span>
        ${(t.kinds || []).map((k) => `<span class="tk-kind k-${escapeHtml(k)}">${escapeHtml(k)}</span>`).join('')}
        <span class="tk-name">${escapeHtml(t.action)}${t.quantity != null ? `<span class="tk-qty">×${escapeHtml(t.quantity)}</span>` : ''}</span>
        <span class="tk-meta">${escapeHtml(meta)}</span></button>`;
      li.firstChild.addEventListener('click', () => toggle(t, li.firstChild));
      ul.appendChild(li);
    }
    ul.scrollTop = top;
  }

  async function toggle(t, btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.toggle('is-done', !t.done);     // show it right away
    saving++;
    try {
      const r = await fetch('/api/tasks/' + encodeURIComponent(t.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ done: !t.done }),
      });
      if (!r.ok) throw new Error();
    } catch { /* the repaint below puts it back */ }
    saving--;
    lastSig = '';
    poll();
  }

  async function poll() {
    clearTimeout(timer);
    try {
      const r = await fetch('/api/tasks', { cache: 'no-store' });
      // 403: opened through the public link, where the list isn't served.
      const d = r.status === 403 ? { enabled: false } : await r.json();
      if (!saving) paint(d);
    } catch { /* server restarting: keep what's on screen */ }
    clearTimeout(timer);
    timer = setTimeout(poll, 10_000);
  }
  poll();
})();
