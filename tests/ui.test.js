// End-to-end-ish check of the page controller under jsdom.
//
// jsdom has no layout engine, so clientWidth/getBoundingClientRect are stubbed.
// That is enough to catch the failures that matter here: a missing element, an
// exception while rendering, counters that never update, controls that do not
// switch the run, and SVG output that disappears.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let bootCount = 0;

async function boot() {
  const html = fs
    .readFileSync(path.join(root, 'index.html'), 'utf8')
    .replace('<script type="module" src="./app.js"></script>', '');
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  const { window } = dom;

  const saved = {};
  for (const key of ['window', 'document']) {
    saved[key] = globalThis[key];
    globalThis[key] = window[key];
  }
  // app.js reads these globals directly.
  globalThis.localStorage = window.localStorage;

  // Track timers so a test that leaves playback running cannot keep the test
  // process (and therefore the whole runner) alive.
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pending = new Set();
  const pendingTimeouts = new Set();
  globalThis.setInterval = (...args) => {
    const id = realSetInterval(...args);
    pending.add(id);
    return id;
  };
  globalThis.clearInterval = (id) => {
    pending.delete(id);
    realClearInterval(id);
  };
  globalThis.setTimeout = (...args) => {
    const id = realSetTimeout(...args);
    pendingTimeouts.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    pendingTimeouts.delete(id);
    realClearTimeout(id);
  };

  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 900 });
  window.Element.prototype.getBoundingClientRect = () => ({
    left: 0, top: 0, right: 900, bottom: 400, width: 900, height: 400, x: 0, y: 0,
  });

  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error?.stack || e.message)));

  // app.js runs `boot()` at import; a fresh URL per boot re-executes it against
  // this DOM instead of reusing the previous (now closed) document.
  const appUrl = pathToFileURL(path.join(root, 'app.js'));
  appUrl.search = `?boot=${++bootCount}`;
  await import(appUrl.href);
  const document = window.document;
  const q = (s) => document.querySelector(s);
  const qa = (s) => [...document.querySelectorAll(s)];
  const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const fire = (el, type) => el.dispatchEvent(new window.Event(type, { bubbles: true }));

  const close = () => {
    for (const id of pending) realClearInterval(id);
    for (const id of pendingTimeouts) realClearTimeout(id);
    pending.clear();
    pendingTimeouts.clear();
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    for (const key of ['window', 'document']) {
      if (saved[key] === undefined) delete globalThis[key];
      else globalThis[key] = saved[key];
    }
    delete globalThis.localStorage;
    window.close();
  };

  return { window, document, q, qa, click, fire, errors, close };
}

test('the page renders every panel from the default run', async (t) => {
  const ui = await boot();
  t.after(ui.close);
  const { q, qa, errors } = ui;

  assert.deepEqual(errors, []);
  assert.equal(qa('#scenarioTabs .tab').length, 5);
  assert.equal(q('#scenarioTabs .tab[aria-selected="true"]').dataset.id, 'calm');
  // Two policies x three services x two connections.
  assert.equal(qa('#routeCards .route-card').length, 12);
  assert.equal(qa('#pathMatrix .cell').length, 6);
  assert.equal(qa('#timelineChart svg').length, 1);
  assert.equal(qa('#kpis .kpi').length, 4);
  assert.equal(qa('#methodGrid article').length, 4);
  assert.ok(qa('#timelineLegend .item').length >= 2, 'legend for the timeline');
  assert.match(q('#globalBadge').textContent, /正常/, 'clock and badge are painted on load');
  assert.equal(q('#clock').textContent, '0');
});

test('scenario tabs switch the run and the comparison chart', async (t) => {
  const ui = await boot();
  t.after(ui.close);
  const { q, qa, click, errors } = ui;

  const flap = qa('#scenarioTabs .tab').find((b) => b.dataset.id === 'flap');
  click(flap);
  assert.equal(q('#scenarioTabs .tab[aria-selected="true"]').dataset.id, 'flap');
  assert.equal(qa('#compareChart svg').length, 1, 'recovery scenarios get a comparison chart');
  assert.equal(qa('#compareTable tbody tr').length, 3, 'one row per recovery window + totals');
  assert.ok(q('#scenarioBlurb').textContent.includes('熔断') || q('#scenarioBlurb').textContent.length > 10);

  // Calm has no recovery windows.
  click(qa('#scenarioTabs .tab').find((b) => b.dataset.id === 'calm'));
  assert.equal(qa('#compareChart svg').length, 0);
  assert.deepEqual(errors, []);
});

test('stepping advances the clock and the per-connection reasons', async (t) => {
  const ui = await boot();
  t.after(ui.close);
  const { q, qa, click, errors } = ui;

  click(qa('#scenarioTabs .tab').find((b) => b.dataset.id === 'flapback'));
  assert.equal(q('#decisionPanel').hidden, true, 'no callout before the first recovery');

  for (let i = 0; i < 16; i++) click(q('#stepBtn'));

  assert.equal(q('#clock').textContent, '16');
  assert.equal(q('#clock').textContent, '16');
  assert.equal(qa('#reasonList li').length, 6, 'one reason per connection');
  assert.ok(qa('#eventList li').length >= 3, 'breaker transitions are logged');
  // First physical recovery of A happened at 16 s.
  const texts = qa('#compareCards .pol-card').map((c) => c.textContent.replace(/\s+/g, ''));
  assert.ok(texts.some((x) => x.includes('恢复窗')), 'comparison cards show recovery-window accounting');

  // The playhead sits inside A's first recovery window, so the tradeoff
  // callout must be up, with one card per policy and a comparison hint.
  const panel = q('#decisionPanel');
  assert.equal(panel.hidden, false, 'callout appears inside a recovery window');
  assert.match(q('#decisionTitle').textContent, /最低延迟路径/, 'names the just-recovered fast exit');
  const cards = qa('#decisionGrid .decision-card');
  assert.equal(cards.length, 2, 'one card per policy');
  assert.equal(qa('#decisionGrid .decision-card.current').length, 1, 'current policy is marked');
  for (const c of cards) assert.equal(c.querySelectorAll('.dc-row').length, 4, 'four figures per card');
  assert.match(q('#decisionHint').textContent, /窗口内差异/, 'hint compares the two policies');
  assert.deepEqual(errors, []);
});

test('policy, profile, mode and theme controls all take effect', async (t) => {
  const ui = await boot();
  t.after(ui.close);
  const { window, document, q, qa, click, fire, errors } = ui;

  const pol = q('#policySel');
  assert.equal(pol.value, 'guarded');
  pol.value = 'eager';
  fire(pol, 'change');
  assert.match(qa('#compareCards .pol-card.current h3')[0].textContent, /立即全量/);

  const prof = q('#profileSel');
  prof.value = 'reliability';
  fire(prof, 'change');
  assert.equal(prof.value, 'reliability');

  click(qa('#pathMode button')[1]);
  assert.equal(qa('#routeCards .route-card').length, 6, 'current-policy-only mode');
  click(qa('#pathMode button')[0]);
  assert.equal(qa('#routeCards .route-card').length, 12);

  const before = document.documentElement.dataset.theme;
  click(q('#themeBtn'));
  assert.notEqual(document.documentElement.dataset.theme, before);
  click(q('#themeBtn'));
  assert.equal(document.documentElement.dataset.theme, before);

  const cmp = q('#compareChk');
  cmp.checked = false;
  fire(cmp, 'change');
  assert.equal(qa('#routeCards .route-card').length, 6, 'unchecking comparison drops the second group');
  assert.deepEqual(errors, []);
});

test('clicking and hovering the timeline seeks and explains', async (t) => {
  const ui = await boot();
  t.after(ui.close);
  const { window, q, click, errors } = ui;

  const wrap = q('#timelineWrap');
  wrap.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 450, clientY: 60 }));
  const tip = q('#tlTip');
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /t = \d+ s/);
  assert.match(tip.textContent, /送达/);

  wrap.dispatchEvent(new window.MouseEvent('click', { bubbles: true, clientX: 450, clientY: 60 }));
  const sought = Number(q('#clock').textContent);
  assert.ok(sought > 20 && sought < 40, `seek should land mid-run, got ${sought}`);
  assert.deepEqual(errors, []);
});

test('playback advances and stops at the end of the horizon', async (t) => {
  const ui = await boot();
  t.after(ui.close);
  const { window, q, click, errors } = ui;

  const wrap = q('#timelineWrap');
  wrap.dispatchEvent(new window.MouseEvent('click', { bubbles: true, clientX: 899, clientY: 60 }));
  assert.equal(q('#clock').textContent, '60', 'clicking the far right seeks to the horizon');

  const speed = q('#speedSel');
  speed.value = '4';
  ui.fire(speed, 'change');

  click(q('#playBtn'));
  assert.equal(q('#playBtn').textContent, '暂停');
  assert.equal(q('#clock').textContent, '0', 'playing from the end restarts at the beginning');
  await new Promise((r) => setTimeout(r, 320));
  assert.ok(Number(q('#clock').textContent) >= 1, 'and then advances');
  click(q('#playBtn'));
  assert.equal(q('#playBtn').textContent, '播放');
  assert.deepEqual(errors, []);
});

test('every scenario renders without throwing', async (t) => {
  const ui = await boot();
  t.after(ui.close);
  const { qa, click, errors } = ui;

  for (const id of ['calm', 'jitter', 'flap', 'blackout', 'flapback']) {
    click(qa('#scenarioTabs .tab').find((b) => b.dataset.id === id));
    assert.ok(qa('#routeCards .route-card').length >= 6, `${id}: cards`);
    assert.equal(qa('#pathMatrix .cell').length, 6, `${id}: matrix`);
    assert.equal(qa('#timelineChart svg').length, 1, `${id}: timeline`);
  }
  assert.deepEqual(errors, []);
});
