// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { e2e, useStack, json, text$, hasClass, waitClass, waitToast } from './setup.mjs';

const STORE = 'openpanopticon.intel.v1';
/**
 * How a cropped attack map sits in its tile (runs in the page): the map
 * rectangle of Radar's 800 x 450 layout, 520 x 300 at (8, 86), scaled, must
 * meet the tile on two opposite sides and stay inside it.
 */
function mapFit(st) {
  const f = st.querySelector('iframe');
  const k = new DOMMatrix(getComputedStyle(f).transform).a;
  const s = st.getBoundingClientRect();
  const r = f.getBoundingClientRect();
  const map = { l: r.left + 8 * k - s.left, t: r.top + 86 * k - s.top, w: 520 * k, h: 300 * k };
  const near = (a, b) => Math.abs(a - b) <= 2;
  const inside = map.l >= -2 && map.t >= -2 && map.l + map.w <= st.clientWidth + 2 && map.t + map.h <= st.clientHeight + 2;
  const fills = inside && ((near(map.l, 0) && near(map.l + map.w, st.clientWidth)) || (near(map.t, 0) && near(map.t + map.h, st.clientHeight)));
  return { w: f.offsetWidth, h: f.offsetHeight, k, sw: st.clientWidth, sh: st.clientHeight, map, fills };
}

const shot = async (page, name) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` });
};

e2e('intel panel', () => {
  const stack = useStack();

  test('opens from the top bar on the left, moves the sensor panel over, and lists outages', async () => {
    await stack.reset();
    const { page, errors } = await stack.open();
    await page.setViewport({ width: 1600, height: 900 });
    assert.equal(await hasClass(page, 'body', 'intel-open'), false, 'closed by default');
    assert.equal(await page.$eval('#intel', (n) => n.inert), true);

    assert.equal(await text$(page, '#intel-toggle span'), 'DATAFEEDS');
    assert.equal(await page.$eval('#intel', (n) => n.getAttribute('aria-label')), 'Datafeeds');
    await page.click('#intel-toggle');
    await waitClass(page, 'body', 'intel-open');
    assert.equal(await text$(page, '#intel .intel-head h2'), 'Datafeeds');
    await page.waitForFunction(() => Math.round(document.querySelector('#sidebar').getBoundingClientRect().left) === 380, { timeout: 5000 });
    assert.equal(await page.$eval('#intel', (n) => Math.round(n.getBoundingClientRect().left)), 0);
    assert.equal(await page.$eval('#intel-toggle', (n) => n.getAttribute('aria-expanded')), 'true');

    // Outages: worst first, and the count on the button.
    await page.waitForSelector('#intel .intel-svc.st-major', { timeout: 30_000 });
    const names = await page.$$eval('#intel [data-pane="outages"] .intel-svc .intel-svc-name', (ns) => ns.map((n) => n.textContent));
    assert.deepEqual(names.slice(0, 3), ['Amazon Web Services', 'GitHub', 'Google Cloud']);
    // Only services that are down count: AWS and GitHub, not degraded Google Cloud.
    assert.equal(await page.$('#intel-toggle .intel-badge'), null, 'no count on the top-bar button');
    assert.equal(await page.$eval('#intel-toggle', (b) => b.textContent.trim()), 'DATAFEEDS');
    assert.equal(await text$(page, '#intel .intel-tab[data-tab="outages"] .intel-tab-n'), '2');
    assert.match(await page.$eval('#intel-toggle', (b) => b.title), /^Datafeeds: 2 services down/);
    // Upstream text arrives as text, not markup.
    assert.ok(await page.$eval('#intel', (n) => n.textContent.includes('Git pushes <failing>')));
    assert.equal(await page.$('#intel failing'), null);
    await page.waitForFunction(() => document.querySelector('#intel [data-fly]'), { timeout: 5000 });

    // The screen plays the video the first channel is live with (a channel
    // running two streams breaks YouTube's channel embed), in a sandboxed,
    // origin-only-referrer frame.
    await page.waitForFunction(() => document.querySelector('#intel .intel-tile iframe'), { timeout: 10000 });
    const frame = await page.$eval('#intel .intel-tile iframe', (f) => ({
      src: f.src, sandbox: f.getAttribute('sandbox'), ref: f.getAttribute('referrerpolicy'),
    }));
    assert.match(frame.src, /^https:\/\/www\.youtube-nocookie\.com\/embed\/L[\w-]{10}\?autoplay=1&mute=1&enablejsapi=1$/);
    assert.equal(frame.sandbox, 'allow-scripts allow-same-origin allow-presentation allow-popups');
    assert.equal(frame.ref, 'strict-origin');
    await shot(page, 'intel-outages');

    // An attack map: no referrer.
    await page.select('#intel .intel-screen-pick', 'cf-l7');
    await page.waitForFunction(() => document.querySelector('#intel .intel-tile iframe')?.dataset.screen === 'cf-l7');
    assert.equal(await page.$eval('#intel .intel-tile iframe', (f) => f.getAttribute('referrerpolicy')), 'no-referrer');
    assert.equal(await hasClass(page, '#intel .intel-stage', 'map'), true);
    // Drawn at Radar's own 800 x 450 layout; only the map part is shown,
    // as large as the tile allows.
    const fit = await page.$eval('#intel .intel-stage', mapFit);
    assert.deepEqual([fit.w, fit.h], [800, 450]);
    assert.equal(await page.$eval('#intel .intel-stage iframe', (f) => f.style.clipPath), 'inset(86px 272px 64px 8px)', 'nothing outside the map shows');
    assert.ok(fit.fills, JSON.stringify(fit));
    // Widening the panel rescales it.
    await page.evaluate(() => WV.intel.setWidth(700));
    await page.waitForFunction((src) => {
      const f = new Function(`return (${src})`)();
      const r = f(document.querySelector('#intel .intel-stage'));
      return r.fills && r.sw > 600;
    }, { timeout: 5000 }, mapFit.toString());
    await page.evaluate(() => WV.intel.setWidth(380));

    assert.deepEqual(errors.map((e) => e.message), []);
    assert.deepEqual(await page.evaluate(() => window.__csp), []);
    // Every intel upstream is answered by a fixture (map tiles are another matter).
    assert.deepEqual(stack.server.mock.unmatched.map((c) => c.url).filter((u) => !/tile\.openstreetmap\.org/.test(u)), []);
  });

  test('trending and headlines load on open and follow the chosen country', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true, tab: 'trending', screenOn: false } } });
    await page.setViewport({ width: 1600, height: 900 });
    await page.waitForFunction(() => document.querySelector('#intel [data-pane="trending"]')?.textContent.includes('big storm'), { timeout: 30_000 });
    assert.ok(await page.$eval('#intel [data-pane="trending"]', (n) => n.textContent.includes('Big storm')), 'Bluesky topic');
    assert.equal(await page.$('#intel .intel-stage iframe'), null, 'screen switched off plays nothing');
    await shot(page, 'intel-trending');

    await page.select('#intel .intel-geo', 'GB');
    await page.waitForFunction(() => document.querySelector('#intel .intel-geo')?.value === 'GB'
      && !document.querySelector('#intel .intel-stamp').classList.contains('busy'), { timeout: 15_000 });
    assert.ok(stack.server.mock.callsTo('news.google.com').some((c) => new URL(c.url).searchParams.get('gl') === 'GB'));

    await page.click('#intel .intel-tab[data-tab="headlines"]');
    const heads = await page.$$eval('#intel .intel-news > li a', (ns) => ns.map((n) => n.textContent));
    assert.deepEqual(heads, ['Quake hits coast', 'Summit ends without deal', 'Markets rally – again', 'Talks resume']);
    await page.click('#intel [data-feed="bbc"]');
    assert.equal((await page.$$('#intel .intel-news > li')).length, 2);
    await shot(page, 'intel-headlines');
  });

  test('I toggles it, the frame goes with it, and the choice survives a reload', async () => {
    await stack.reset();
    const { page } = await stack.open();
    await page.keyboard.press('i');
    await waitClass(page, 'body', 'intel-open');
    await page.waitForSelector('#intel .intel-stage iframe');
    // Closing pauses the player and keeps it; reopening plays the same one, no reload.
    await page.evaluate(() => {
      window.__player = [];
      WV.intel.constructor.player = (f, func) => window.__player.push(`${f.dataset.screen}:${func}`);
      document.querySelector('#intel .intel-stage iframe').__mark = 1;
    });
    await page.keyboard.press('i');
    await waitClass(page, 'body', 'intel-open', false);
    assert.deepEqual(await page.evaluate(() => window.__player), ['aje:pauseVideo'], 'nothing plays behind a closed panel');
    await page.keyboard.press('i');
    await waitClass(page, 'body', 'intel-open');
    assert.equal(await page.$eval('#intel .intel-stage iframe', (f) => f.__mark), 1, 'the same frame, not reloaded');
    assert.deepEqual(await page.evaluate(() => window.__player), ['aje:pauseVideo', 'aje:playVideo']);
    await page.keyboard.press('i');
    await waitClass(page, 'body', 'intel-open', false);
    await page.keyboard.press('i');
    await waitClass(page, 'body', 'intel-open');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitClass(page, 'body', 'intel-open', true, 60_000);
  });

  test('the right edge drags to resize, the sensor panel follows, and the width is kept', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true } } });
    await page.setViewport({ width: 1600, height: 900 });
    await waitClass(page, 'body', 'intel-open');
    const h = await page.$eval('#intel .intel-resize', (n) => { const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await page.mouse.move(h.x, h.y);
    await page.mouse.down();
    await page.mouse.move(h.x + 150, h.y, { steps: 5 });
    await page.mouse.move(700, h.y, { steps: 5 });
    await page.mouse.up();
    const w = await page.$eval('#intel', (n) => Math.round(n.getBoundingClientRect().width));
    assert.ok(Math.abs(w - 700) <= 2, `width ${w}`);
    await page.waitForFunction((x) => Math.abs(document.querySelector('#sidebar').getBoundingClientRect().left - x) <= 2,
      { timeout: 5000 }, w);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('openpanopticon.intel.v1')).width), w);

    // Never narrower than 300px, never wider than 70% of the window.
    const hw = await page.$eval('#intel .intel-resize', (n) => { const r = n.getBoundingClientRect(); return r.x + r.width / 2; });
    await page.mouse.move(hw, h.y);
    await page.mouse.down();
    await page.mouse.move(1550, h.y, { steps: 5 });
    await page.mouse.up();
    assert.equal(await page.$eval('#intel', (n) => Math.round(n.getBoundingClientRect().width)), 1120);

    // Double-click puts it back.
    const h2 = await page.$eval('#intel .intel-resize', (n) => { const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await page.mouse.click(h2.x, h2.y, { count: 2 });
    await page.waitForFunction(() => Math.round(document.querySelector('#intel').getBoundingClientRect().width) === 380, { timeout: 5000 });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitClass(page, 'body', 'intel-open', true, 60_000);
    assert.equal(await page.$eval('#intel', (n) => Math.round(n.getBoundingClientRect().width)), 380);
  });

  test('screens stay in view beside the feeds, several at once, and the split shares the height', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true, width: 760, tab: 'headlines' } } });
    await page.setViewport({ width: 1600, height: 900 });
    await page.waitForSelector('#intel .intel-tile iframe');

    // A second screen: an attack map, next to the news channel.
    await page.click('#intel [data-act="add"]');
    await page.waitForFunction(() => document.querySelectorAll('#intel .intel-tile iframe').length === 2);
    const ids = await page.$$eval('#intel .intel-tile iframe', (fs) => fs.map((f) => f.dataset.screen));
    assert.deepEqual(ids, ['aje', 'cf-l7']);
    const [a, b] = await page.$$eval('#intel .intel-stage', (ss) => ss.map((s) => s.getBoundingClientRect().toJSON()));
    assert.ok(b.top >= a.bottom && Math.abs(a.left - b.left) < 2, 'one above the other, even in a wide panel');
    assert.ok(a.width > 700, `each as wide as the panel allows: ${a.width}`);

    // Switching one tile leaves the other's player alone.
    const before = await page.$eval('#intel .intel-tile iframe', (f) => { f.__mark = 1; return true; });
    assert.ok(before);
    const pick = '#intel .intel-tile:nth-child(2) .intel-screen-pick';
    await page.select(pick, 'f24');
    await page.waitForFunction(() => document.querySelectorAll('#intel .intel-tile iframe')[1]?.dataset.screen === 'f24');
    assert.equal(await page.$eval('#intel .intel-tile iframe', (f) => f.__mark), 1);

    // Feeds scroll on their own; the screens do not move.
    await page.waitForFunction(() => document.querySelectorAll('#intel .intel-news > li').length === 4, { timeout: 30_000 });
    const top0 = await page.$eval('#intel .intel-stage', (s) => s.getBoundingClientRect().top);
    await page.$eval('#intel .intel-feeds', (f) => { f.scrollTop = 9999; });
    assert.equal(await page.$eval('#intel .intel-stage', (s) => s.getBoundingClientRect().top), top0);
    const feeds = await page.$eval('#intel .intel-feeds', (f) => f.getBoundingClientRect().toJSON());
    const stage = await page.$eval('#intel .intel-stage', (s) => s.getBoundingClientRect().toJSON());
    assert.ok(feeds.top >= stage.bottom && feeds.height > 140, 'both in view, feeds below the screens');
    await shot(page, 'intel-two-screens');

    // The split bar shares the height.
    const gridH = await page.$eval('#intel .intel-grid', (g) => g.getBoundingClientRect().height);
    const split = await page.$eval('#intel .intel-split', (n) => { const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await page.mouse.move(split.x, split.y);
    await page.mouse.down();
    await page.mouse.move(split.x, split.y + 120, { steps: 6 });
    await page.mouse.up();
    const stage2 = await page.$eval('#intel .intel-stage', (s) => s.getBoundingClientRect().toJSON());
    const grid2 = await page.$eval('#intel .intel-grid', (g) => g.getBoundingClientRect().height);
    assert.ok(grid2 > gridH + 60, `screens grew: ${gridH} -> ${grid2}`);
    assert.ok(stage2.height > stage.height + 25, 'each stacked screen takes its share');
    // ...but always leaves the feeds a usable strip.
    await page.mouse.move(split.x, split.y + 120);
    await page.mouse.down();
    await page.mouse.move(split.x, 890, { steps: 6 });
    await page.mouse.up();
    assert.ok(await page.$eval('#intel .intel-feeds', (f) => f.getBoundingClientRect().height) >= 140);

    // Removing a screen; the last one cannot be removed.
    await page.click('#intel .intel-tile:nth-child(2) [data-act="remove"]');
    await page.waitForFunction(() => document.querySelectorAll('#intel .intel-tile').length === 1);
    assert.equal(await page.$eval('#intel .intel-tile [data-act="remove"]', (b) => getComputedStyle(b).display), 'none');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('openpanopticon.intel.v1')).screens), ['aje']);

    // Four at most.
    for (let i = 0; i < 3; i++) await page.click('#intel [data-act="add"]');
    assert.equal((await page.$$('#intel .intel-tile')).length, 4);
    assert.equal(await page.$eval('#intel [data-act="add"]', (b) => b.disabled), true);
    await shot(page, 'intel-four-screens');
    assert.deepEqual(await page.evaluate(() => window.__csp), []);
  });

  test('a save from before (one screen, wide switch) still loads', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true, screen: 'f24', wide: true } } });
    await page.setViewport({ width: 1600, height: 900 });
    await page.waitForSelector('#intel .intel-tile iframe');
    assert.equal(await page.$eval('#intel .intel-tile iframe', (f) => f.dataset.screen), 'f24');
    assert.equal(await page.$eval('#intel', (n) => Math.round(n.getBoundingClientRect().width)), 600);
  });

  test('datafeeds.refresh from Settings sets the interval; 0 leaves only the refresh button', async () => {
    await stack.reset();
    const R = stack.server.mod.RETAIN;
    const was = R['datafeeds.refresh'];
    try {
      // The setting is in the Settings menu's Cache tab, at 30 minutes.
      const { page } = await stack.open();
      assert.equal(await page.evaluate(() => WV.intel.refreshMs), 30 * 60_000);
      await page.click('#open-config');
      await page.click('.cfg-tab[data-tab="cache"]');
      await page.waitForSelector('#cfg-cache .cfg-row[data-name="datafeeds.refresh"] input');
      assert.equal(await page.$eval('#cfg-cache .cfg-row[data-name="datafeeds.refresh"] input', (i) => i.value), '30m');
      await page.click('#config-close');

      // Off: no look at boot, and nothing scheduled. (A clean slate first: the
      // page above may already have made its first check.)
      await stack.reset();
      R['datafeeds.refresh'] = 0;
      const off = await stack.open({ storage: { [STORE]: { open: false } } });
      assert.equal(await off.page.evaluate(() => WV.intel.refreshMs), 0);
      assert.match(await off.page.$eval('#intel [data-act="refresh"]', (b) => b.title), /automatic checks are off/);
      await new Promise((r) => setTimeout(r, 10_000));
      assert.equal(stack.server.mock.callsTo('www.githubstatus.com').length, 0, 'no automatic check');

      // Opening the panel still loads it once, and the button asks for fresh answers.
      await off.page.keyboard.press('i');
      await off.page.waitForSelector('#intel .intel-svc.st-major', { timeout: 30_000 });
      const n = stack.server.mock.callsTo('www.githubstatus.com').length;
      assert.equal(n, 1);
      // The panel slides in over 280 ms; on a slow machine the rows can arrive
      // first, leaving the button still off-screen and unclickable.
      await off.page.waitForFunction(() => Math.round(document.querySelector('#intel').getBoundingClientRect().left) === 0,
        { timeout: 5000 });
      await off.page.click('#intel [data-act="refresh"]');
      await off.page.waitForFunction(() => !WV.intel._statusBusy && !WV.intel._feedsBusy, { timeout: 30_000 });
      assert.equal(stack.server.mock.callsTo('www.githubstatus.com').length, n + 1, 'past the server cache');

      // Never more often than once a minute.
      R['datafeeds.refresh'] = 5000;
      const fast = await stack.open();
      assert.equal(await fast.page.evaluate(() => WV.intel.refreshMs), 60_000);
    } finally {
      R['datafeeds.refresh'] = was;
    }
  });

  test('a custom screen asks for an address, refuses unsafe ones, and keeps the one it shows', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true, width: 760 } } });
    await page.setViewport({ width: 1600, height: 900 });
    await page.waitForSelector('#intel .intel-tile iframe');
    await page.click('#intel [data-act="add"]');
    const pick = '#intel .intel-tile:nth-child(2) .intel-screen-pick';
    await page.waitForSelector(pick);
    await page.select(pick, 'custom');

    // A blank screen with the address box; the first screen keeps playing.
    const form = '#intel .intel-tile:nth-child(2) .intel-url-form';
    await page.waitForSelector(form);
    assert.equal((await page.$$('#intel .intel-tile iframe')).length, 1);
    const input = `${form} input`;
    const err = `${form} .intel-url-err`;
    const tryUrl = async (u) => {
      await page.$eval(input, (i) => { i.value = ''; });
      await page.type(input, u);
      await page.click(`${form} button[type="submit"]`);
    };
    await tryUrl('javascript:alert(1)');
    assert.match(await text$(page, err), /Only http:\/\/ and https:\/\//);
    await tryUrl(await page.evaluate(() => `${location.origin}/`));
    assert.match(await text$(page, err), /cannot show itself/);
    assert.ok(await page.$(form), 'still asking');

    // A page on the local network, over plain http, is allowed.
    await tryUrl('http://192.168.1.20:3000/d/home');
    await page.waitForFunction(() => document.querySelectorAll('#intel .intel-tile iframe')[1]?.src === 'http://192.168.1.20:3000/d/home');
    await page.click('#intel .intel-tile:nth-child(2) [data-act="edit-url"]');
    await page.waitForSelector(form);

    await tryUrl('youtu.be/dQw4w9WgXcQ');
    await page.waitForSelector('#intel .intel-tile:nth-child(2) iframe');
    const f = await page.$eval('#intel .intel-tile:nth-child(2) iframe', (x) => ({
      src: x.src, sandbox: x.getAttribute('sandbox'), ref: x.getAttribute('referrerpolicy'),
    }));
    assert.equal(f.src, 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&mute=1&enablejsapi=1', 'a YouTube link becomes its player');
    assert.equal(f.sandbox, 'allow-scripts allow-same-origin allow-presentation allow-popups');
    assert.equal(f.ref, 'strict-origin');

    // Change it with the pencil; Escape keeps what was there.
    await page.click('#intel .intel-tile:nth-child(2) [data-act="edit-url"]');
    await page.waitForSelector(form);
    assert.equal(await page.$eval(input, (i) => i.value), 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&mute=1&enablejsapi=1');
    await page.focus(input);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#intel .intel-tile:nth-child(2) iframe');
    await page.click('#intel .intel-tile:nth-child(2) [data-act="edit-url"]');
    await tryUrl('example.org/board');
    await page.waitForFunction(() => document.querySelectorAll('#intel .intel-tile iframe')[1]?.src === 'https://example.org/board');
    assert.equal(await page.$eval('#intel .intel-tile:nth-child(2) .intel-popout', (a) => a.href), 'https://example.org/board');
    assert.equal(await page.$eval('#intel .intel-tile:nth-child(2) iframe', (x) => x.getAttribute('referrerpolicy')), 'no-referrer');

    // Kept in this browser and back after a reload.
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('openpanopticon.intel.v1')).screens),
      ['aje', { id: 'custom', url: 'https://example.org/board' }]);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelectorAll('#intel .intel-tile iframe')[1]?.src === 'https://example.org/board', { timeout: 60_000 });
    assert.deepEqual(await page.evaluate(() => window.__csp), []);
  });

  test('an attack map is fitted to its tile even when it loads before the tile has a size', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true, width: 600, screens: ['cf-l3'] } } });
    await page.setViewport({ width: 1600, height: 900 });
    await page.waitForSelector('#intel .intel-tile iframe');
    // Hide the screens, show them again in a different size: the frame must follow.
    await page.evaluate(() => { document.querySelector('#intel .intel-grid').style.display = 'none'; });
    await page.evaluate(() => WV.intel.setWidth(900));
    await page.evaluate(() => { document.querySelector('#intel .intel-grid').style.display = ''; });
    await page.waitForFunction((src) => {
      const f = new Function(`return (${src})`)();
      const r = f(document.querySelector('#intel .intel-stage'));
      return r.fills && r.sw > 800;
    }, { timeout: 5000 }, mapFit.toString());
  });

  test('NETSCOUT Horizon is in the attack maps and, refusing frames, opens in a new tab', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true, screens: ['netscout'] } } });
    await page.waitForSelector('#intel .intel-noframe');
    assert.equal(await page.$('#intel .intel-tile iframe'), null, 'no empty frame');
    const a = await page.$eval('#intel .intel-noframe a', (x) => ({ href: x.href, target: x.target, rel: x.rel, text: x.textContent }));
    assert.deepEqual(a, { href: 'https://horizon.netscout.com/', target: '_blank', rel: 'noopener noreferrer', text: 'Open NETSCOUT Horizon ↗' });
    const group = await page.$eval('#intel .intel-screen-pick option[value="netscout"]', (o) => o.parentElement.label);
    assert.equal(group, 'Attack maps');
    // The toolbar carries no links any more.
    assert.equal(await page.$$eval('#intel .intel-screens-bar a', (as) => as.length), 0);
    // Switching to a map replaces the notice with the map.
    await page.select('#intel .intel-screen-pick', 'cf-l7');
    await page.waitForSelector('#intel .intel-tile iframe');
    assert.equal(await page.$('#intel .intel-noframe'), null);
  });

  test('a saved custom address that is not http(s) is dropped on load', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true, screens: [{ id: 'custom', url: 'javascript:alert(1)' }] } } });
    await page.waitForSelector('#intel .intel-url-form');
    assert.equal(await page.$('#intel .intel-tile iframe'), null);
    assert.equal(await page.$eval('#intel .intel-url-form input', (i) => i.value), '');
  });

  test('the "checked" label ages on its own while the panel is open, and says when the next check is', async () => {
    await stack.reset();
    const { page } = await stack.open({ storage: { [STORE]: { open: true } } });
    await page.waitForFunction(() => /^checked just now · next in 30m$/.test(document.querySelector('#intel .intel-stamp').textContent), { timeout: 30_000 });
    // Pretend the last check was five minutes ago; the label catches up within its 30 s tick.
    await page.evaluate(() => {
      WV.intel.status.checkedAt = new Date(Date.now() - 5 * 60_000).toISOString();
      WV.intel._nextStatusAt = Date.now() + 25 * 60_000;
    });
    await page.waitForFunction(() => document.querySelector('#intel .intel-stamp').textContent === 'checked 5m ago · next in 25m', { timeout: 35_000 });
  });

  test('a service that newly goes down raises a toast', async () => {
    await stack.reset();
    const { page } = await stack.open();
    await page.evaluate(() => WV.intel.pollStatus());
    await page.waitForFunction(() => WV.intel.status && !WV.intel._statusBusy, { timeout: 30_000 });
    stack.server.mock.on((url) => url.hostname === 'discordstatus.com', () => json({
      status: { indicator: 'critical', description: 'Major Service Outage' }, components: [],
      incidents: [{ id: 'd1', name: 'Messages not sending', status: 'investigating', impact: 'critical' }],
    }));
    await page.evaluate(() => WV.intel.pollStatus({ fresh: true }));
    await waitToast(page, /Discord: critical outage — Messages not sending/, 30_000);
    assert.equal(await text$(page, '#intel .intel-tab[data-tab="outages"] .intel-tab-n'), '3');
  });
});
