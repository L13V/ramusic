// public/safe-images.js: keeps nudity off the screen.
//
// Album art and Jam avatars start out blurred (style.css) and are cleared one by
// one after an on-device classifier (NSFWJS) has looked at them. Nothing is
// uploaded. It is a statistical model: it will miss some and over-blur others.
(function () {
  const WATCH = '#art, #queue img, #members img';
  const verdicts = new Map();     // url -> 'ok' | 'blocked'
  const waiting = new Map();      // url -> Promise
  let model = null;               // Promise, loaded on the first image

  const script = (src) => new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('could not load ' + src));
    document.head.appendChild(s);
  });
  const loadModel = () => (model ||= script('/vendor/tf.min.js')
    .then(() => tf.loadLayersModel('/vendor/nsfw/model.json')));

  // The model's outputs, in its order: Drawing, Hentai, Neutral, Porn, Sexy
  // Tuned on chart album covers: at 0.4 to 0.7 it was mostly flagging close-up faces.
  const adult = ([, hentai, , porn, sexy]) => hentai + porn + sexy;
  const wholeIsNude = (p) => p[1] + p[3] >= 0.72 || p[4] >= 0.75 || adult(p) >= 0.85;

  // Looked at whole, a small figure in a dark cover scores as harmless, so closer
  // crops are scored too: [top, left, bottom, right]. One crop alone is often fooled
  // by a face or an arm, so two have to agree.
  const VIEWS = [[0, 0, 1, 1], [0.2, 0.2, 0.8, 0.8], [0, 0, 0.6, 0.6], [0, 0.4, 0.6, 1], [0.4, 0, 1, 0.6], [0.4, 0.4, 1, 1]];
  const isNude = ([whole, ...crops]) => wholeIsNude(whole) || crops.filter((p) => adult(p) >= 0.85).length >= 2;

  const load = (url) => new Promise((res, rej) => {
    const i = new Image();
    i.crossOrigin = 'anonymous';  // needed to read the pixels
    i.onload = () => res(i); i.onerror = () => rej(new Error('unreadable image'));
    i.src = url;
  });

  let queue = Promise.resolve();  // one at a time, so the music and touch stay smooth
  function check(url) {
    if (!waiting.has(url)) {
      const job = queue.then(async () => {
        let net;
        try { net = await loadModel(); } catch (e) {
          // No checker at all (e.g. no WebGL): show pictures rather than blur everything forever
          console.warn('[safe images] checker unavailable:', e.message);
          return 'ok';
        }
        try {
          const img = await load(url);
          // Profile pictures are tiny, and a zoomed-in face or arm misleads the model
          const views = Math.min(img.naturalWidth, img.naturalHeight) >= 200 ? VIEWS : VIEWS.slice(0, 1);
          const out = tf.tidy(() => net.predict(tf.image.cropAndResize(
            tf.browser.fromPixels(img).toFloat().div(255).expandDims(0), views, views.map(() => 0), [224, 224])));
          const scores = await out.array(); out.dispose();
          return isNude(scores) ? 'blocked' : 'ok';
        } catch { return 'blocked'; }   // can't be checked, so it stays blurred
      }).then((v) => {
        if (verdicts.size > 500) verdicts.clear();
        verdicts.set(url, v); waiting.delete(url);
        return v;
      });
      queue = job;
      waiting.set(url, job);
    }
    return waiting.get(url);
  }

  function screen(img) {
    const url = img.src;
    if (!url || img.dataset.checkedSrc === url) return;
    img.dataset.checkedSrc = url;
    const known = verdicts.get(url);
    if (known) { img.dataset.safe = known; return; }
    img.dataset.safe = 'pending';
    check(url).then((v) => { if (img.src === url) img.dataset.safe = v; });
  }
  const scan = () => document.querySelectorAll(WATCH).forEach(screen);
  // Runs before the browser paints, so a new picture is never shown unchecked
  new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
  scan();
  window.__safeImages = { check, isNude };
})();
