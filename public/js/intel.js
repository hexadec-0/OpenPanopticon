// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
/**
 * The Datafeeds panel (internally "intel"): what is happening that has no single place on the globe.
 *
 * Screens at the top (up to four, one above another; a wider panel makes
 * them bigger) play live news channels, attack maps or any page. They stay put while the feeds below
 * scroll, and a bar between them shares out the height. The feeds are tabs:
 * service outages (status pages and country-level internet outages),
 * trending searches and topics, and headlines. The panel's right edge drags
 * to resize it.
 *
 * Everything refreshes on its own every datafeeds.refresh (cache.conf, 30 min
 * by default, set in the Settings menu), and at once from the ↻ button.
 * Outages are checked whether or not the panel is open: a service that goes
 * down raises the count on the INTEL button and a toast, which is the point
 * of watching them. Trends and headlines are only asked for while it is open.
 */
import { api } from './layers.js';

const STORE = 'openpanopticon.intel.v1';
/**
 * How often everything refreshes on its own: datafeeds.refresh in cache.conf,
 * which the Settings menu edits. 0 turns the automatic checks off; the
 * refresh button always works. Never more often than once a minute.
 */
const DEFAULT_REFRESH_MS = 30 * 60_000;
/** How long a channel's live video is trusted before asking again (the server holds it as long). */
const LIVE_TTL_MS = 10 * 60_000;
const MIN_REFRESH_MS = 60_000;
/** Lets the globe and its layers have the network to themselves while booting. */
const FIRST_STATUS_DELAY_MS = 8000;

// enablejsapi lets the panel pause a player when it closes (see pauseFrames).
const yt = (channel) => `https://www.youtube-nocookie.com/embed/live_stream?channel=${channel}&autoplay=1&mute=1&enablejsapi=1`;

/**
 * What the screen can show. YouTube's live_stream embed plays whatever the
 * channel is broadcasting now. The channels in the first group run a 24/7
 * stream; those in "Often off air" only stream at times (CNN and BBC keep
 * their round-the-clock channels off YouTube, and C-SPAN's are for cable
 * subscribers), and YouTube shows "This video
 * is unavailable" in between. NETSCOUT Horizon refuses to be framed
 * (frame-ancestors), so its screen offers it in a new tab.
 */
/**
 * Where the map sits in a Radar attack embed laid out at 800 x 450 (measured
 * 2026-12-09): the world map and its zoom buttons, without the title above or
 * the chart to the right. If Radar changes its layout, this is what to adjust.
 */
const RADAR_MAP_CROP = Object.freeze({ w: 800, h: 450, x: 8, y: 86, cw: 520, ch: 300 });

export const SCREENS = [
  { group: 'Live news', items: [
    ['aje', 'Al Jazeera English', yt('UCNye-wNBqNL5ZzHSJj3l8Bg')],
    ['f24', 'France 24 English', yt('UCQfwfsi5VrQ8yKZ-UWmAEFg')],
    ['dw', 'DW News', yt('UCknLrEdhRCp1aegoMqRaCZg')],
    ['euronews', 'Euronews', yt('UCSrZ3UV4jOidv8ppoVuvW9Q')],
    ['nbc', 'NBC News NOW', yt('UCeY0bbntWzzVIaj2z3QigXg')],
    ['cbs', 'CBS News 24/7', yt('UC8p1vwvWtl6T73JiExfWs1g')],
    ['bloomberg', 'Bloomberg', yt('UCIALMKvObZNtJ6AmdCLP7Lg')],
    ['cna', 'CNA', yt('UC83jt4dlz1Gjl58fzQrrKZg')],
    ['trt', 'TRT World', yt('UC7fWeaHhqgM4Ry-RMpM2YYw')],
    ['nhk', 'NHK World-Japan', yt('UCSPEjw8F2nQDtmUKPFNF7_A')],
  ] },
  { group: 'Often off air', items: [
    ['cnn', 'CNN', yt('UCupvZG-5ko_eiXAupbDfxWw')],
    ['bbc', 'BBC News', yt('UC16niRr50-MSBwiO3YDb3RA')],
    ['sky', 'Sky News', yt('UCoMdktPbSTixAyNGwb-UYkQ')],
    ['abc', 'ABC News (US)', yt('UCBi2mrWuNuyYy4gbM6fU18Q')],
    ['livenow', 'LiveNOW from FOX', yt('UCJg9wBPyKMNA5sRDnvzmkdg')],
    ['wion', 'WION', yt('UC_gUM8rL-Lrg6O3adPW9K1g')],
    // C-SPAN's three TV channels stream only to cable subscribers; its YouTube
    // channel carries hearings and briefings live as they happen.
    ['cspan', 'C-SPAN', yt('UCb--64Gl51jIEVE-GLDAVTg')],
  ] },
  { group: 'Attack maps', items: [
    // Radar's embeds are laid out for 800 x 450 (their embed code's size);
    // narrower, they stack the title over a map a few pixels tall. They are
    // drawn at exactly that size, and only the map is shown, cropped out and
    // scaled to the tile: the title, the source-to-target chart and the
    // footer are left out. ↗ opens the whole page.
    ['cf-l7', 'Cloudflare Radar: application-layer attacks', 'https://radar.cloudflare.com/embed/Layer7AttacksChoropleth?theme=dark', RADAR_MAP_CROP],
    ['cf-l3', 'Cloudflare Radar: network-layer attacks', 'https://radar.cloudflare.com/embed/Layer3AttacksChoropleth?theme=dark', RADAR_MAP_CROP],
    ['statesig', 'State Signal globe', 'https://tech.statesig.tv/globe/?fs=1'],
    // NETSCOUT allows framing only on its own sites (frame-ancestors), so its
    // screen offers the page in a new tab instead of an empty frame.
    ['netscout', 'NETSCOUT Horizon (opens in a new tab)', 'https://horizon.netscout.com/', null, { noFrame: true }],
  ] },
  // A blank screen that asks for an address (see customScreenUrl).
  { group: 'Custom', items: [
    ['custom', 'Custom URL…', ''],
  ] },
];
/** By id. `crop`: draw the page at w x h and show only the x/y/cw/ch part, scaled to the tile. */
const SCREEN_BY_ID = new Map(SCREENS.flatMap((g) => g.items.map(([id, name, src, crop, opts]) =>
  [id, { id, name, src, group: g.group, crop: crop || null, noFrame: !!opts?.noFrame }])));

/**
 * What someone typed into a custom screen, as an address that can be
 * framed, or the reason it cannot. http and https both: a dashboard or a
 * device on the local network is as likely a thing to watch as a public
 * page. Nothing else (javascript:, data:, file:). Never this app's own
 * origin, which the sandbox (scripts plus same-origin, as players need)
 * would not contain. A YouTube watch, share or live link
 * becomes its embed player, the only form YouTube lets another page show.
 */
export function customScreenUrl(text, origin = globalThis.location?.origin) {
  let t = String(text ?? '').trim();
  if (!t) return { error: 'Enter an address.' };
  // With no scheme typed, a local-looking host (localhost, a private address,
  // a one-word name, .local/.lan/.home/.internal) gets http, since such pages
  // rarely have TLS; anything else gets https.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && !/^(javascript|data|file|blob|about|vbscript):/i.test(t)) {
    const host = t.split(/[/?#]/)[0].replace(/:\d+$/, '').toLowerCase();
    const local = host === 'localhost' || /^127\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\./.test(host)
      || /^\[?(::1|f[cd][0-9a-f]{2}:|fe80:)/.test(host) || !host.includes('.') || /\.(local|lan|home|internal|localdomain)$/.test(host);
    t = `${local ? 'http' : 'https'}://${t}`;
  }
  let u;
  try { u = new URL(t); } catch { return { error: 'That is not a web address.' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'Only http:// and https:// addresses can be shown here.' };
  if (origin && u.origin === origin) return { error: 'This app cannot show itself in a screen.' };
  if (u.username || u.password) return { error: 'Leave sign-in details out of the address.' };
  const host = u.hostname.replace(/^(www|m)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else id = (/^\/(?:live|shorts|embed)\/([\w-]{6,})/.exec(u.pathname) || [])[1] || null;
  }
  if (id && /^[\w-]{6,20}$/.test(id)) return { url: `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&mute=1&enablejsapi=1` };
  return { url: u.href };
}

const TABS = [['outages', 'Outages'], ['trending', 'Trending'], ['headlines', 'Headlines']];

const STATE_LABEL = {
  critical: 'Critical outage', major: 'Major outage', minor: 'Degraded',
  maintenance: 'Maintenance', unknown: 'Unreachable', ok: 'Operational',
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** An http(s) URL, or null. The server filters these too; this is the second line. */
const safeHref = (u) => {
  try {
    const p = new URL(String(u));
    return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : null;
  } catch { return null; }
};
const link = (url, text, cls = '') => {
  const h = safeHref(url);
  return h
    ? `<a class="${cls}" href="${esc(h)}" target="_blank" rel="noopener noreferrer">${text}</a>`
    : `<span class="${cls}">${text}</span>`;
};

/** "4m ago", "3h ago", "2d ago". */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** "45m", "3h 10m", "2d 4h". */
export function span(secs) {
  const s = Math.round(Number(secs));
  if (!Number.isFinite(s) || s <= 0) return '';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) { const m = Math.round((s % 3600) / 60); return `${Math.floor(s / 3600)}h${m ? ` ${m}m` : ''}`; }
  const h = Math.round((s % 86400) / 3600);
  return `${Math.floor(s / 86400)}d${h ? ` ${h}h` : ''}`;
}

/** What an IODA entity type is called in the panel. */
const IODA_KIND = { country: 'Country', region: 'Region', asn: 'Network' };

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(STORE) || '{}') || {}; } catch { return {}; }
}

/** Panel width limits in px; the upper one also stays under 70% of the window. */
const MIN_W = 300;
const MAX_W = 1200;
const DEFAULT_W = 380;
/** At most this many screens at once: each live player costs a video decode. */
const MAX_SCREENS = 4;
/** Below this height the feeds would be a sliver; above, the screens would be. */
const MIN_SCREENS_H = 120;
const MIN_FEEDS_H = 140;

export class IntelPanel {
  /**
   * @param {object} o
   * @param {(msg: string) => void} o.toast  shows an alert
   * @param {(p: {lat:number, lon:number}) => void} o.flyTo  points the globe
   * @param {number} [o.refreshMs]  datafeeds.refresh from the server; 0 = manual only
   */
  constructor({ toast = () => {}, flyTo = () => {}, refreshMs = DEFAULT_REFRESH_MS } = {}) {
    this.toast = toast;
    this.flyTo = flyTo;
    this.refreshMs = IntelPanel.refreshOf(refreshMs);
    const p = loadPrefs();
    // Older saves held one screen (`screen`) and a wide/narrow switch.
    // A screen is saved as its id, or { id: 'custom', url } for a custom one.
    const saved = Array.isArray(p.screens) ? p.screens : [p.screen];
    const screens = saved.map((e) => (typeof e === 'string' ? { id: e } : { id: e?.id, url: e?.url }))
      .filter((e) => SCREEN_BY_ID.has(e.id))
      .map((e) => (e.id === 'custom' ? { id: 'custom', url: customScreenUrl(e.url).url || '' } : { id: e.id }))
      .slice(0, MAX_SCREENS);
    this.prefs = {
      open: p.open === true,
      tab: TABS.some(([k]) => k === p.tab) ? p.tab : 'outages',
      screens: screens.length ? screens : [{ id: 'aje' }],
      screenOn: p.screenOn !== false,
      width: Number.isFinite(p.width) ? p.width : p.wide === true ? 600 : DEFAULT_W,
      screensH: Number.isFinite(p.screensH) ? p.screensH : null,
      geo: typeof p.geo === 'string' ? p.geo : 'US',
      problemsOnly: p.problemsOnly !== false,
      feed: typeof p.feed === 'string' ? p.feed : 'all',
    };
    // Each tile keeps one slot number for as long as it exists, so removing
    // one screen does not reload the players in the others.
    this.slots = this.prefs.screens.map((e, i) => ({ slot: i + 1, ...e }));
    this.nextSlot = this.slots.length + 1;
    this.status = null;
    this.feeds = null;
    this.statusError = null;
    this.feedsError = null;
    this.alerted = new Map();     // service id -> state already toasted
    this.live = new Map();        // YouTube channel id -> { videoId, title, at } (see liveVideo)
    this.firstStatus = true;
    this.frozen = false;          // set while saved settings are being reset
  }

  install() {
    this.root = document.getElementById('intel');
    this.btn = document.getElementById('intel-toggle');
    if (!this.root || !this.btn) return this;
    this.build();
    this.btn.addEventListener('click', () => this.toggle());
    this.setWidth(this.prefs.width, { save: false });
    // The outage count on the INTEL button needs one look even while the
    // panel is closed, unless automatic checks are off. Set before opening:
    // a panel that opens checks at once, and that check replaces this timer.
    if (this.refreshMs) this._statusTimer = setTimeout(() => this.pollStatus(), FIRST_STATUS_DELAY_MS);
    this.setOpen(this.prefs.open, { save: false });
    this.renderRefreshTitle();
    // A tab in the background lets timers drift; catch up on return.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || !this.refreshMs) return;
      const stale = (d) => !d || Date.now() - Date.parse(d.checkedAt) > this.refreshMs;
      if (stale(this.status)) this.pollStatus();
      if (this.prefs.open && stale(this.feeds)) this.pollFeeds();
    });
    window.addEventListener('resize', () => {
      this.setWidth(this.prefs.width, { save: false });
      this.layoutScreens();
    });
    return this;
  }

  save() {
    if (this.frozen) return;
    this.prefs.screens = this.slots.map((s) => (s.id === 'custom' ? { id: 'custom', url: s.url || '' } : s.id));
    try { localStorage.setItem(STORE, JSON.stringify(this.prefs)); } catch { /* private mode: not fatal */ }
  }

  /** Forget the panel's saved state (the sidebar's "Reset saved settings"). */
  clearSaved() {
    this.frozen = true;
    try { localStorage.removeItem(STORE); } catch { /* not fatal */ }
  }

  /* ---------------------------------------------------------------- */

  build() {
    const r = this.root;
    r.innerHTML = `
      <header class="intel-head">
        <h2>Datafeeds</h2>
        <span class="intel-stamp" aria-live="polite"></span>
        <button type="button" class="intel-ibtn" data-act="refresh" title="Check everything again now">↻</button>
        <button type="button" class="intel-ibtn" data-act="close" title="Close (I)" aria-label="close">×</button>
      </header>
      <section class="intel-screens">
        <div class="intel-screens-bar">
          <span class="intel-label">Screens</span>
          <button type="button" class="intel-ibtn" data-act="add" title="Add a screen">＋</button>
          <button type="button" class="intel-ibtn" data-act="screen" title="Hide or show the screens" aria-pressed="true">▣</button>
          <span class="intel-note intel-screens-note">Players start muted</span>
        </div>
        <div class="intel-grid"></div>
      </section>
      <div class="intel-split" role="separator" aria-orientation="horizontal" aria-label="Resize screens and feeds"
           title="Drag to share the height between screens and feeds · double-click to reset"></div>
      <section class="intel-feeds">
        <nav class="intel-tabs" role="tablist">
          ${TABS.map(([k, label]) => `<button type="button" role="tab" class="intel-tab" data-tab="${k}" aria-selected="false">${label}<b class="intel-tab-n"></b></button>`).join('')}
        </nav>
        <div class="intel-pane" data-pane="outages" role="tabpanel"></div>
        <div class="intel-pane" data-pane="trending" role="tabpanel" hidden></div>
        <div class="intel-pane" data-pane="headlines" role="tabpanel" hidden></div>
      </section>
      <div class="intel-resize" role="separator" aria-orientation="vertical" aria-label="Resize the intel panel"
           title="Drag to resize · double-click to reset"></div>`;

    this.grid = r.querySelector('.intel-grid');
    this.screensEl = r.querySelector('.intel-screens');

    r.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'close') this.setOpen(false);
      else if (act === 'refresh') { this.pollStatus({ fresh: true }); this.pollFeeds({ fresh: true }); }
      else if (act === 'add') this.addScreen();
      else if (act === 'screen') {
        this.prefs.screenOn = !this.prefs.screenOn;
        this.save();
        this.renderScreens();
      } else if (act === 'remove') {
        this.removeScreen(Number(e.target.closest('[data-slot]')?.dataset.slot));
      } else if (act === 'edit-url') {
        const slot = this.slotOf(e.target);
        if (slot) { slot.editing = true; this.renderScreens(); }
      }
      const tab = e.target.closest('.intel-tab')?.dataset.tab;
      if (tab) this.setTab(tab);
      const fly = e.target.closest('[data-fly]');
      if (fly) {
        const [lat, lon] = fly.dataset.fly.split(',').map(Number);
        if (Number.isFinite(lat) && Number.isFinite(lon)) this.flyTo({ lat, lon });
      }
      const feed = e.target.closest('[data-feed]')?.dataset.feed;
      if (feed) { this.prefs.feed = feed; this.save(); this.renderHeadlines(); }
    });
    r.addEventListener('submit', (e) => {
      if (!e.target.matches('.intel-url-form')) return;
      e.preventDefault();
      const slot = this.slotOf(e.target);
      if (!slot) return;
      const input = e.target.querySelector('input');
      const got = customScreenUrl(input.value);
      const note = e.target.querySelector('.intel-url-err');
      if (got.error) { note.textContent = got.error; input.focus(); return; }
      slot.url = got.url;
      slot.editing = false;
      this.prefs.screenOn = true;
      this.save();
      this.renderScreens();
    });
    r.addEventListener('keydown', (e) => {
      // Escape leaves an address being changed as it was.
      if (e.key !== 'Escape' || !e.target.matches('.intel-url-form input')) return;
      const slot = this.slotOf(e.target);
      if (slot?.url) { e.stopPropagation(); slot.editing = false; this.renderScreens(); }
    });
    r.addEventListener('change', (e) => {
      if (e.target.matches('.intel-screen-pick')) {
        const slot = this.slotOf(e.target);
        if (slot) {
          slot.id = e.target.value;
          slot.editing = slot.id === 'custom' && !slot.url;
          this.save();
          this.renderScreens();
        }
      }
      if (e.target.matches('.intel-problems')) {
        this.prefs.problemsOnly = e.target.checked;
        this.save();
        this.renderOutages();
      }
      if (e.target.matches('.intel-geo')) {
        this.prefs.geo = e.target.value;
        this.save();
        this.pollFeeds();
      }
    });
    this.wireWidthHandle(r.querySelector('.intel-resize'));
    this.wireSplit(r.querySelector('.intel-split'));
    this.setTab(this.prefs.tab, { save: false });
  }

  toggle() { this.setOpen(!this.prefs.open); }

  /** datafeeds.refresh as a polling interval: 0 (manual only) or at least a minute. */
  static refreshOf(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_REFRESH_MS;
    return n === 0 ? 0 : Math.max(MIN_REFRESH_MS, n);
  }

  /** A new interval from the server: the next checks follow it from now. */
  setRefresh(ms) {
    this.refreshMs = IntelPanel.refreshOf(ms);
    if (!this.root) return;
    clearTimeout(this._statusTimer);
    if (this.refreshMs && !this._statusBusy) this._statusTimer = setTimeout(() => this.pollStatus(), this.refreshMs);
    this._nextStatusAt = this.refreshMs ? Date.now() + this.refreshMs : null;
    this.renderStamp();
    if (!this._feedsBusy) this.scheduleFeeds();
    this.renderRefreshTitle();
  }

  renderRefreshTitle() {
    const b = this.root?.querySelector('[data-act="refresh"]');
    if (!b) return;
    const m = Math.round(this.refreshMs / 60_000);
    const every = !this.refreshMs ? 'automatic checks are off'
      : m >= 60 && m % 60 === 0 ? `checks on its own every ${m / 60} h` : `checks on its own every ${m} min`;
    b.title = `Check everything again now (${every}; set datafeeds refresh in Settings › Cache)`;
  }

  setOpen(on, { save = true } = {}) {
    this.prefs.open = !!on;
    document.body.classList.toggle('intel-open', this.prefs.open);
    this.root.setAttribute('aria-hidden', String(!this.prefs.open));
    this.root.inert = !this.prefs.open;
    this.btn.classList.toggle('active', this.prefs.open);
    this.btn.setAttribute('aria-expanded', String(this.prefs.open));
    if (save) this.save();
    // Nothing plays or polls behind a closed panel.
    this.renderScreens();
    clearInterval(this._stampTimer);
    if (this.prefs.open) {
      this.renderStamp();
      this._stampTimer = setInterval(() => this.renderStamp(), 30_000);
    }
    clearTimeout(this._feedsTimer);
    if (this.prefs.open) {
      // With automatic checks off, what is on screen stays until ↻ is pressed.
      const fresh = this.feeds && (!this.refreshMs || Date.now() - Date.parse(this.feeds.checkedAt) < this.refreshMs);
      if (fresh) this.scheduleFeeds(); else this.pollFeeds();
      if (!this.status && !this._statusBusy) this.pollStatus();
    }
  }

  setTab(tab, { save = true } = {}) {
    this.prefs.tab = tab;
    for (const b of this.root.querySelectorAll('.intel-tab')) {
      const on = b.dataset.tab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    }
    for (const p of this.root.querySelectorAll('.intel-pane')) p.hidden = p.dataset.pane !== tab;
    if (save) this.save();
  }

  /* ---------------------------------------------------------------- */
  /* Size: the panel's width, and the height the screens take          */
  /* ---------------------------------------------------------------- */

  clampWidth(w) {
    return Math.round(Math.max(MIN_W, Math.min(w, MAX_W, window.innerWidth * 0.7)));
  }

  /** The width lives in --intel-w, which the sensor panel and toasts follow too. */
  setWidth(w, { save = true } = {}) {
    this.prefs.width = this.clampWidth(Number(w) || DEFAULT_W);
    document.documentElement.style.setProperty('--intel-w', `${this.prefs.width}px`);
    this.layoutScreens();
    if (save) this.save();
  }

  /** A press-drag-release on a handle, with the players kept out of the way. */
  drag(handle, cls, onMove, onDone) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      // A player under the pointer would swallow the moves otherwise.
      document.body.classList.add('resizing-intel', cls);
      const move = (ev) => onMove(ev);
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        document.body.classList.remove('resizing-intel', cls);
        onDone();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  }

  wireWidthHandle(handle) {
    this.drag(handle, 'resizing-intel-w',
      (ev) => this.setWidth(ev.clientX - this.root.getBoundingClientRect().left, { save: false }),
      () => this.save());
    handle.addEventListener('dblclick', () => this.setWidth(DEFAULT_W));
  }

  wireSplit(handle) {
    this.drag(handle, 'resizing-intel-h', (ev) => {
      this.prefs.screensH = ev.clientY - this.screensEl.getBoundingClientRect().top;
      this.layoutScreens();
    }, () => this.save());
    handle.addEventListener('dblclick', () => {
      this.prefs.screensH = null;
      this.layoutScreens();
      this.save();
    });
  }

  /**
   * Height for the screens, which always stack in one column: a wider panel
   * makes each one bigger rather than putting them side by side. Unless the
   * split has been dragged, the height fits the tiles at 16:9. Either way it
   * leaves the feeds room.
   */
  layoutScreens() {
    if (!this.grid) return;
    const n = this.slots.length;
    const w = this.prefs.width;
    const cols = 1;
    const rows = Math.ceil(n / cols);
    this.grid.style.setProperty('--cols', String(cols));
    this.grid.style.setProperty('--rows', String(rows));
    const barH = 34;          // each tile's own picker row
    const tileW = (w - 24 - (cols - 1) * 8) / cols;
    const natural = rows * (tileW * 9 / 16 + barH) + (rows - 1) * 8;
    const avail = this.root.clientHeight || window.innerHeight;
    // Everything in the panel that is neither the screens nor the feeds:
    // the header, the screens' toolbar and padding, and the split bar.
    const q = (sel) => this.root.querySelector(sel)?.offsetHeight || 0;
    const chrome = q('.intel-head') + q('.intel-split')
      + Math.max(0, (this.screensEl.offsetHeight || 0) - (this.grid.offsetHeight || 0)) || 120;
    const max = Math.max(MIN_SCREENS_H, avail - MIN_FEEDS_H - chrome);
    // Left to itself the stack takes at most 60% of the panel, so stacked
    // screens in a wide panel do not squeeze the feeds to a sliver; the split
    // bar can still give them more.
    const h = Math.max(MIN_SCREENS_H, Math.min(this.prefs.screensH ?? Math.min(natural, avail * 0.6), max));
    this.grid.style.height = `${Math.round(h)}px`;
    const add = this.root.querySelector('[data-act="add"]');
    add.disabled = n >= MAX_SCREENS;
    add.title = n >= MAX_SCREENS ? `At most ${MAX_SCREENS} screens` : 'Add a screen';
  }

  /* ---------------------------------------------------------------- */
  /* Screens                                                           */
  /* ---------------------------------------------------------------- */

  addScreen() {
    if (this.slots.length >= MAX_SCREENS) return;
    const used = new Set(this.slots.map((s) => s.id));
    // Something not already showing: an attack map beside the news first.
    const order = ['cf-l7', ...SCREENS.flatMap((g) => g.items.map(([id]) => id))].filter((x) => x !== 'custom');
    const id = order.find((x) => !used.has(x)) || 'aje';
    this.slots.push({ slot: this.nextSlot++, id });
    this.prefs.screenOn = true;
    this.save();
    this.renderScreens();
  }

  removeScreen(slot) {
    if (this.slots.length <= 1) return;
    this.slots = this.slots.filter((s) => s.slot !== slot);
    this.save();
    this.renderScreens();
  }

  tileMarkup(s) {
    return `
      <div class="intel-tile-bar">
        <select class="ctl intel-screen-pick" aria-label="What this screen shows">
          ${SCREENS.map((g) => `<optgroup label="${esc(g.group)}">${g.items.map(([id, name]) =>
            `<option value="${esc(id)}" ${id === s.id ? 'selected' : ''}>${esc(name)}</option>`).join('')}</optgroup>`).join('')}
        </select>
        <button type="button" class="intel-ibtn intel-edit-url" data-act="edit-url" title="Change the address" aria-label="Change the address" hidden>✎</button>
        <a class="intel-ibtn intel-popout" target="_blank" rel="noopener noreferrer" title="Open in a new tab">↗</a>
        <button type="button" class="intel-ibtn" data-act="remove" title="Remove this screen" aria-label="Remove this screen">×</button>
      </div>
      <div class="intel-stage"></div>`;
  }

  /** Make the tiles match this.slots, touching only the ones that changed. */
  renderScreens() {
    const on = this.prefs.open && this.prefs.screenOn;
    const toggle = this.root.querySelector('[data-act="screen"]');
    toggle.setAttribute('aria-pressed', String(this.prefs.screenOn));
    toggle.classList.toggle('active', this.prefs.screenOn);
    this.screensEl.classList.toggle('off', !this.prefs.screenOn);
    this.root.classList.toggle('screens-off', !this.prefs.screenOn);

    const keep = new Set(this.slots.map((s) => String(s.slot)));
    for (const t of [...this.grid.children]) if (!keep.has(t.dataset.slot)) t.remove();
    this.slots.forEach((s, i) => {
      let tile = this.grid.querySelector(`.intel-tile[data-slot="${s.slot}"]`);
      if (!tile) {
        tile = document.createElement('div');
        tile.className = 'intel-tile';
        tile.dataset.slot = String(s.slot);
        tile.innerHTML = this.tileMarkup(s);
      }
      if (this.grid.children[i] !== tile) this.grid.insertBefore(tile, this.grid.children[i] || null);
      this.renderTile(tile, s, on);
    });
    this.grid.classList.toggle('single', this.slots.length === 1);
    this.layoutScreens();
  }

  slotOf(node) {
    const n = Number(node.closest('[data-slot]')?.dataset.slot);
    return this.slots.find((s) => s.slot === n) || null;
  }

  /** A blank screen's address box, or the box for changing its address. */
  urlForm(slot) {
    const form = document.createElement('form');
    form.className = 'intel-url-form';
    form.noValidate = true;
    form.innerHTML = `
      <label class="intel-url-label">Show a web page in this screen</label>
      <div class="intel-url-row">
        <input class="ctl" type="text" inputmode="url" autocomplete="off" spellcheck="false"
               placeholder="https://…" aria-label="Address of the page to show">
        <button type="submit" class="hm-btn">Show</button>
      </div>
      <p class="intel-url-err" role="alert"></p>
      <p class="intel-note">Local pages work too (http:// is fine). Many sites refuse to be shown inside another page; if it stays blank, ↗ opens it in a new tab. YouTube links become the embedded player. The address is kept in this browser only.</p>`;
    form.querySelector('input').value = slot.url || '';
    return form;
  }

  /**
   * The video a channel is live with, asked of the server (/api/intel/live)
   * and held for ten minutes. YouTube's channel embed fails while a channel
   * runs two live streams at once, so a channel screen embeds the video. Until
   * the answer arrives, or if there is none, the channel embed stands in.
   */
  liveVideo(channel) {
    const hit = this.live.get(channel);
    if (hit && Date.now() - hit.at < LIVE_TTL_MS) return hit;
    if (!hit?.pending) {
      const entry = { ...(hit || {}), pending: true, at: hit?.at || 0 };
      this.live.set(channel, entry);
      api('/api/intel/live', { channel }, { timeoutMs: 20000 })
        .then((d) => ({ videoId: /^[\w-]{11}$/.test(d?.videoId || '') ? d.videoId : null, title: d?.title || null }))
        .catch(() => ({ videoId: null, title: null }))
        .then((r) => {
          this.live.set(channel, { ...r, at: Date.now() });
          this.renderScreens();
        });
    }
    return hit?.at ? hit : null;
  }

  /** What a screen shows now: its page, and the key that says whether a frame already shows it. */
  screenSource(s) {
    const ch = /\/embed\/live_stream\?channel=(UC[\w-]{22})/.exec(s.src || '')?.[1];
    if (!ch) return { src: s.src, key: s.id, title: s.name };
    const live = this.liveVideo(ch);
    if (!live) return { pending: true, key: s.id };
    if (!live.videoId) return { src: s.src, key: `${s.id}:channel`, title: s.name };
    return {
      src: `https://www.youtube-nocookie.com/embed/${live.videoId}?autoplay=1&mute=1&enablejsapi=1`,
      key: `${s.id}:${live.videoId}`,
      title: live.title ? `${s.name}: ${live.title}` : s.name,
    };
  }

  renderTile(tile, slot, on) {
    const custom = slot.id === 'custom';
    const base = SCREEN_BY_ID.get(slot.id) || SCREEN_BY_ID.get('aje');
    const s = custom ? { ...base, name: slot.url ? `Custom: ${slot.url}` : 'Custom URL', src: slot.url || '' } : base;
    const source = custom ? { src: s.src, key: `custom:${slot.url || ''}`, title: s.name } : this.screenSource(s);
    const key = source.key;
    const pick = tile.querySelector('.intel-screen-pick');
    if (pick.value !== base.id) pick.value = base.id;
    pick.title = s.group === 'Often off air'
      ? `${s.name} streams on YouTube only at times; "unavailable" means it is off air now.` : s.name;
    const edit = tile.querySelector('.intel-edit-url');
    edit.hidden = !custom || !slot.url || !!slot.editing;
    const pop = tile.querySelector('.intel-popout');
    pop.hidden = custom && !slot.url;
    const shown = source.src || s.src;
    if (shown) pop.href = shown.replace(/[?&](autoplay|mute|enablejsapi)=1/g, '').replace(/^([^?]*)&/, '$1?');
    const stage = tile.querySelector('.intel-stage');
    stage.classList.toggle('map', s.group === 'Attack maps');
    stage.classList.toggle('blank', custom && (!slot.url || !!slot.editing));

    // A custom screen with no address yet (or one being changed) shows the box.
    if (custom && (!slot.url || slot.editing)) {
      if (!stage.querySelector('.intel-url-form')) {
        stage.classList.remove('scaled');
        stage.replaceChildren(this.urlForm(slot));
        if (this.prefs.open) setTimeout(() => stage.querySelector('input')?.focus(), 0);
      }
      return;
    }
    // A page that refuses to be framed: say so, and offer it in a new tab.
    if (s.noFrame) {
      stage.classList.remove('scaled');
      if (stage.dataset.noframe !== s.id) {
        stage.dataset.noframe = s.id;
        stage.innerHTML = `<div class="intel-noframe">
          <p>${esc(s.name.replace(/ \(opens in a new tab\)$/, ''))} does not allow other sites to show it in a frame.</p>
          ${link(s.src, `Open ${esc(s.name.replace(/ \(opens in a new tab\)$/, ''))} ↗`, 'hm-btn intel-noframe-open')}
        </div>`;
      }
      return;
    }
    delete stage.dataset.noframe;
    const current = stage.querySelector('iframe');
    // Closing the panel or hiding the screens keeps the frames and pauses the
    // players. Throwing them away and loading them again on reopening is
    // slow, and players and maps can refuse quick repeat loads.
    if (!on) { if (current) IntelPanel.player(current, 'pauseVideo'); return; }
    if (current && current.dataset.key === key) { IntelPanel.player(current, 'playVideo'); return; }
    // Still finding out which video the channel is live with: keep what is
    // there (a player from before, or nothing) until the answer arrives.
    if (source.pending) return;

    const frame = document.createElement('iframe');
    // screen: which screen this is; key: what it shows (a channel's live video changes).
    frame.dataset.screen = custom ? key : s.id;
    frame.dataset.key = key;
    frame.title = source.title;
    frame.src = source.src;
    // Third-party pages: they get what a player or a map needs and nothing
    // that would let them reach this page.
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-popups');
    // YouTube refuses an embed that sends no referrer ("Error 153"); it gets
    // the origin and no more. Everything else gets nothing.
    frame.setAttribute('referrerpolicy', /youtube/.test(new URL(source.src).hostname) ? 'strict-origin' : 'no-referrer');
    frame.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture; encrypted-media');
    frame.setAttribute('allowfullscreen', '');
    stage.classList.toggle('scaled', !!s.crop);
    stage.replaceChildren(frame);
    if (s.crop) this.fitFrame(stage);
  }

  /**
   * Draw a page at its fixed layout size and show only its crop rectangle,
   * as large as fits the tile and centred in it.
   */
  fitFrame(stage) {
    const frame = stage.querySelector('iframe');
    const c = SCREEN_BY_ID.get(frame?.dataset.screen)?.crop;
    if (!frame || !c) return;
    // Watch first: a page loaded before its tile has a size (the panel still
    // sliding open, or laid out hidden) is fitted when the size arrives.
    if (!this._fit) {
      // One observer for every tile: dragging the panel or the split, or a
      // change in how many screens there are, resizes the stages.
      this._fit = new ResizeObserver((entries) => { for (const e of entries) this.fitFrame(e.target); });
    }
    if (!stage.__fitObserved) { this._fit.observe(stage); stage.__fitObserved = true; }
    // Always at its layout size, never full-width and reflowed.
    frame.style.width = `${c.w}px`;
    frame.style.height = `${c.h}px`;
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (!w || !h) return;
    const k = Math.min(w / c.cw, h / c.ch);
    frame.style.left = `${Math.round((w - c.cw * k) / 2 - c.x * k)}px`;
    frame.style.top = `${Math.round((h - c.ch * k) / 2 - c.y * k)}px`;
    frame.style.transform = `scale(${k})`;
    // Only the crop shows: where the tile's shape differs from the crop's,
    // the rest of the page (the chart beside the map) would otherwise fill
    // the spare width. clip-path works in the frame's own (unscaled) pixels.
    frame.style.clipPath = `inset(${c.y}px ${c.w - c.x - c.cw}px ${c.h - c.y - c.ch}px ${c.x}px)`;
  }

  /** Tell a YouTube player to pause or play; other frames are left alone. */
  static player(frame, func) {
    let u;
    try { u = new URL(frame.src); } catch { return; }
    if (!/(^|\.)youtube(-nocookie)?\.com$/.test(u.hostname) || u.searchParams.get('enablejsapi') !== '1') return;
    try { frame.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args: [] }), u.origin); } catch { /* not loaded yet */ }
  }


  /* ---------------------------------------------------------------- */
  /* Polling                                                           */
  /* ---------------------------------------------------------------- */

  async pollStatus({ fresh = false } = {}) {
    clearTimeout(this._statusTimer);
    if (this._statusBusy) return;
    this._statusBusy = true;
    this.renderStamp();
    try {
      this.status = await api('/api/intel/status', fresh ? { fresh: 1 } : {}, { timeoutMs: 90000 });
      this.statusError = null;
      this.raiseAlerts();
    } catch (e) {
      this.statusError = e.message;
    } finally {
      this._statusBusy = false;
      if (this.refreshMs) this._statusTimer = setTimeout(() => this.pollStatus(), this.refreshMs);
      this._nextStatusAt = this.refreshMs ? Date.now() + this.refreshMs : null;
      this.renderBadge();
      this.renderOutages();
      this.renderStamp();
    }
  }

  scheduleFeeds() {
    clearTimeout(this._feedsTimer);
    if (this.prefs.open && this.refreshMs) this._feedsTimer = setTimeout(() => this.pollFeeds(), this.refreshMs);
  }

  async pollFeeds({ fresh = false } = {}) {
    clearTimeout(this._feedsTimer);
    if (!this.prefs.open) return;
    const ticket = (this._feedsTicket = (this._feedsTicket || 0) + 1);
    this._feedsBusy = true;
    this.renderStamp();
    try {
      const d = await api('/api/intel/feeds', { geo: this.prefs.geo, ...(fresh ? { fresh: 1 } : {}) }, { timeoutMs: 60000 });
      if (ticket !== this._feedsTicket) return;    // a newer ask (another country) won
      this.feeds = d;
      this.feedsError = null;
    } catch (e) {
      if (ticket !== this._feedsTicket) return;
      this.feedsError = e.message;
    } finally {
      if (ticket === this._feedsTicket) {
        this._feedsBusy = false;
        this.scheduleFeeds();
        this.renderTrending();
        this.renderHeadlines();
        this.renderStamp();
      }
    }
  }

  /** A toast for each service that has newly gone to a major or critical outage. */
  raiseAlerts() {
    const bad = (s) => s.state === 'major' || s.state === 'critical';
    const now = new Map();
    for (const s of this.status?.services || []) if (bad(s)) now.set(s.id, s.state);
    if (!this.firstStatus) {
      for (const s of this.status.services) {
        if (!bad(s) || this.alerted.get(s.id) === s.state) continue;
        const what = s.incidents?.[0]?.title || s.summary || STATE_LABEL[s.state];
        this.toast(`⚠ ${s.name}: ${STATE_LABEL[s.state].toLowerCase()} — ${what}`);
      }
    }
    this.alerted = now;
    this.firstStatus = false;
  }

  /* ---------------------------------------------------------------- */
  /* Rendering                                                         */
  /* ---------------------------------------------------------------- */

  /**
   * "checked 4m ago · next in 26m". Redrawn every half minute while the
   * panel is open (see setOpen), not only when a check finishes: with checks
   * half an hour apart, a label drawn once would say "just now" all along.
   */
  renderStamp() {
    const busy = this._statusBusy || this._feedsBusy;
    const at = this.status?.checkedAt;
    const n = this.root.querySelector('.intel-stamp');
    let next = '';
    if (!this.refreshMs) next = ' · auto off';
    else if (this._nextStatusAt) {
      const m = Math.max(0, Math.round((this._nextStatusAt - Date.now()) / 60_000));
      next = m ? ` · next in ${m}m` : ' · next soon';
    }
    n.textContent = busy ? 'checking…' : at ? `checked ${ago(at)}${next}` : '';
    n.title = at ? `Last checked ${new Date(at).toLocaleString()}` : '';
    n.classList.toggle('busy', !!busy);
  }

  /**
   * The count on the INTEL button and the Outages tab: services that are
   * down (a major or critical outage). Degraded services and maintenance
   * are listed in the panel but do not count as outages.
   */
  renderBadge() {
    const c = this.status?.counts || {};
    const down = (c.critical || 0) + (c.major || 0);
    this.btn.title = down
      ? `Datafeeds: ${down} service${down > 1 ? 's' : ''} down (I)`
      : 'News, outages, live TV and attack maps (I)';
    const tabN = this.root.querySelector('.intel-tab[data-tab="outages"] .intel-tab-n');
    tabN.textContent = down ? ` ${down}` : '';
    tabN.classList.toggle('severe', down > 0);
  }

  renderOutages() {
    const pane = this.root.querySelector('[data-pane="outages"]');
    const d = this.status;
    if (!d) {
      pane.innerHTML = this.statusError
        ? `<p class="intel-note bad">Could not check: ${esc(this.statusError)}</p>`
        : '<p class="intel-note">Checking service status pages…</p>';
      return;
    }
    const c = d.counts || {};
    const problems = d.services.filter((s) => s.state !== 'ok');
    const ok = d.services.filter((s) => s.state === 'ok');
    const shown = this.prefs.problemsOnly ? problems : d.services;

    const summary = [
      c.critical || c.major ? `<b class="st-major">${(c.critical || 0) + (c.major || 0)} down</b>` : '',
      c.minor ? `<b class="st-minor">${c.minor} degraded</b>` : '',
      c.maintenance ? `<b class="st-maintenance">${c.maintenance} in maintenance</b>` : '',
      c.unknown ? `<b class="st-unknown">${c.unknown} unreachable</b>` : '',
      `<span class="st-ok">${c.ok || 0} operational</span>`,
    ].filter(Boolean).join(' · ');

    const row = (s) => {
      const inc = (s.incidents || []).map((i) => `
        <li>
          ${link(i.url, esc(i.title), 'intel-link')}
          <small>${esc([i.status, i.started && `since ${ago(i.started)}`, i.updated && `updated ${ago(i.updated)}`].filter(Boolean).join(' · '))}</small>
          ${i.detail ? `<p>${esc(i.detail)}</p>` : ''}
        </li>`).join('');
      const aff = s.affected?.length ? `<p class="intel-aff">${esc(s.affected.join(' · '))}</p>` : '';
      const body = inc || aff ? `<ul class="intel-inc">${inc}</ul>${aff}` : '';
      return `
        <div class="intel-svc st-${esc(s.state)}">
          <span class="dot" title="${esc(STATE_LABEL[s.state] || s.state)}"></span>
          <div class="intel-svc-main">
            <div class="intel-svc-head">${link(s.url, esc(s.name), 'intel-svc-name')}<small>${esc(s.category)}</small></div>
            <div class="intel-svc-sum">${esc(STATE_LABEL[s.state] || s.state)}${s.summary && s.state !== 'ok' ? ` — ${esc(s.summary)}` : ''}</div>
            ${body}
          </div>
        </div>`;
    };

    const quiet = this.prefs.problemsOnly && ok.length
      ? `<div class="intel-ok-list">${ok.map((s) => link(s.url, esc(s.name), 'intel-chip st-ok')).join('')}</div>` : '';

    const internet = (d.internet || []).map((o) => {
      const fly = Number.isFinite(o.lat) && Number.isFinite(o.lon);
      return `<li>
        <button type="button" class="intel-row-btn" ${fly ? `data-fly="${o.lat},${o.lon}"` : 'disabled'} title="${fly ? 'Show on the globe' : 'No position known'}">
          <span>${esc(o.name)}</span><b>${esc(o.events)} event${o.events === 1 ? '' : 's'}</b>
        </button></li>`;
    }).join('');

    const events = (d.internetEvents || []).map((e) => `<li>
        ${link(e.url, esc(e.name), 'intel-link')}${e.type === 'asn' ? ` <small>AS${esc(e.code)}</small>` : ''}
        <small>${esc([
          IODA_KIND[e.type] || e.type,
          e.ongoing ? `ongoing, since ${ago(e.started)}` : `${ago(e.started)}, lasted ${span(e.durationS) || 'briefly'}`,
          e.score != null && `score ${Math.round(e.score).toLocaleString()}`,
        ].filter(Boolean).join(' · '))}</small>
      </li>`).join('');

    const radar = (d.radar || []).map((a) => `<li>
        ${link(a.linkedUrl || 'https://radar.cloudflare.com/outage-center', esc(a.description || a.eventType || 'Outage'), 'intel-link')}
        <small>${esc([a.locations?.join(', '), a.scope, a.startDate && `since ${ago(a.startDate)}`, a.endDate ? 'ended' : 'ongoing'].filter(Boolean).join(' · '))}</small>
      </li>`).join('');

    const failed = Object.keys(d.problems || {}).filter((k) => k === 'ioda' || k === 'iodaEvents' || k === 'cloudflare');

    pane.innerHTML = `
      <div class="intel-sumline">${summary}</div>
      <label class="check intel-filter"><input type="checkbox" class="intel-problems" ${this.prefs.problemsOnly ? 'checked' : ''}> Problems only</label>
      ${shown.length ? shown.map(row).join('') : '<p class="intel-note">Every tracked service reports normal operation.</p>'}
      ${quiet}
      <h3 class="intel-h">Internet outages by country <small>IODA, last 24h</small></h3>
      ${internet ? `<ul class="intel-list">${internet}</ul>` : `<p class="intel-note">${failed.includes('ioda') ? `IODA: ${esc(d.problems.ioda)}` : 'None detected.'}</p>`}
      <h3 class="intel-h">Internet outage events <small>IODA · countries, regions &amp; networks, last 24h</small></h3>
      ${events ? `<ul class="intel-inc intel-ioda">${events}</ul>` : `<p class="intel-note">${failed.includes('iodaEvents') ? `IODA: ${esc(d.problems.iodaEvents)}` : 'None detected.'}</p>`}
      ${d.configured?.cloudflare ? `<h3 class="intel-h">Cloudflare Radar outages</h3>${radar ? `<ul class="intel-inc">${radar}</ul>` : `<p class="intel-note">${failed.includes('cloudflare') ? esc(d.problems.cloudflare) : 'None listed.'}</p>`}` : ''}
      <p class="intel-note">From each provider's own status page, so a service can be failing before its page says so. Outages that began more than ${esc(d.maxAgeDays || 90)} days ago are left out.</p>`;
  }

  renderTrending() {
    const pane = this.root.querySelector('[data-pane="trending"]');
    const d = this.feeds;
    const geos = d?.geos || ['US', 'GB', 'CA', 'AU', 'IN', 'IE', 'NZ', 'SG', 'ZA', 'NG', 'PH'];
    const pick = `<label class="intel-geo-wrap">Country
      <select class="ctl intel-geo" aria-label="Country for trends and Google News">
        ${geos.map((g) => `<option value="${esc(g)}" ${g === this.prefs.geo ? 'selected' : ''}>${esc(g)}</option>`).join('')}
      </select></label>`;
    if (!d) {
      pane.innerHTML = pick + (this.feedsError
        ? `<p class="intel-note bad">Could not load: ${esc(this.feedsError)}</p>`
        : '<p class="intel-note">Loading…</p>');
      return;
    }
    const trends = d.trends.map((t, i) => `<li>
        <div class="intel-trend-head"><span class="intel-rank">${i + 1}</span>${link(t.url, esc(t.title), 'intel-link')}${t.traffic ? `<b class="intel-traffic">${esc(t.traffic)}</b>` : ''}</div>
        ${t.news.length ? `<ul class="intel-sub">${t.news.slice(0, 2).map((n) => `<li>${link(n.url, esc(n.title), 'intel-link')} <small>${esc(n.source || '')}</small></li>`).join('')}</ul>` : ''}
      </li>`).join('');
    const social = d.social.map((t) => `<li>${link(t.url, esc(t.title), 'intel-link')}${t.detail ? `<p>${esc(t.detail)}</p>` : ''}</li>`).join('');
    pane.innerHTML = `
      ${pick}
      <h3 class="intel-h">Trending searches <small>Google Trends · ${esc(d.geo)}</small></h3>
      ${trends ? `<ol class="intel-list intel-trends">${trends}</ol>` : `<p class="intel-note">${esc(d.problems.trends || 'Nothing listed.')}</p>`}
      <h3 class="intel-h">Trending on social <small>Bluesky</small></h3>
      ${social ? `<ul class="intel-list intel-social">${social}</ul>` : `<p class="intel-note">${esc(d.problems.bluesky || 'Nothing listed.')}</p>`}
      <p class="intel-note">X (Twitter) trends need a paid API, so Bluesky's public trending topics stand in for them.</p>`;
  }

  renderHeadlines() {
    const pane = this.root.querySelector('[data-pane="headlines"]');
    const d = this.feeds;
    if (!d) {
      pane.innerHTML = this.feedsError
        ? `<p class="intel-note bad">Could not load: ${esc(this.feedsError)}</p>`
        : '<p class="intel-note">Loading…</p>';
      return;
    }
    const feed = d.feeds.some((f) => f.id === this.prefs.feed) ? this.prefs.feed : 'all';
    const chips = [['all', 'All'], ...d.feeds.map((f) => [f.id, f.name])].map(([id, name]) =>
      `<button type="button" class="intel-chip ${id === feed ? 'active' : ''}" data-feed="${esc(id)}">${esc(name)}${d.problems[id] ? ' ⚠' : ''}</button>`).join('');
    const items = d.headlines.filter((h) => feed === 'all' || h.feed === feed).map((h) => `<li>
        ${link(h.url, esc(h.title), 'intel-link')}
        <small>${esc(h.source)}${h.published ? ` · ${esc(ago(h.published))}` : ''}</small>
      </li>`).join('');
    const bad = d.feeds.filter((f) => d.problems[f.id]).map((f) => `${f.name}: ${d.problems[f.id]}`);
    pane.innerHTML = `
      <div class="intel-chips">${chips}</div>
      ${bad.length ? `<p class="intel-note bad">${esc(bad.join(' · '))}</p>` : ''}
      ${items ? `<ul class="intel-list intel-news">${items}</ul>` : '<p class="intel-note">No headlines.</p>'}
      <p class="intel-note">Google News follows the country chosen under Trending.</p>`;
    const n = this.root.querySelector('.intel-tab[data-tab="headlines"] .intel-tab-n');
    if (n) n.textContent = '';
  }
}
