// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
/**
 * layers.js — one class per intelligence source.
 *
 * Every layer owns a Cesium DataSource, knows how to refresh itself for the
 * current view, and returns a structured record when one of its entities is
 * picked. Nothing here talks to an upstream API directly — it all goes
 * through the local proxy on /api/*, which holds the credentials.
 */

import { ShortbreadImageryProvider, SHORTBREAD_DRAW_MAX } from './shortbread.js';

/**
 * How long to wait on each endpoint, in milliseconds.
 *
 * `fetch()` has no default timeout, so a request that never gets a response
 * never settles and the UI waiting on it hangs forever. But a blanket short
 * budget is just as wrong: the Overpass-backed routes can legitimately run
 * for minutes — the server tries three mirrors at 45s each, and every
 * Overpass caller shares one serial queue, so a second layer waits out the
 * first before its own attempt even starts. Cutting those off at 20s
 * reported a timeout while the server was still working, and nothing
 * appeared in its log because the request had not finished either way.
 *
 * Each budget below is the server's own worst case for that route plus
 * slack. The default covers the routes that talk to a single fast upstream.
 */
const API_TIMEOUTS = {
  // 3 Overpass mirrors x 45s, plus the wait for the shared queue.
  '/api/overpass': 180000,
  '/api/alpr': 180000,
  // Fan out across many upstreams at 25-30s each.
  '/api/webcams': 90000,
  // Up to three search pages, then the video lookups, one after another.
  '/api/youtube': 60000,
  '/api/events': 90000,
  '/api/netinfra': 90000,
  '/api/traffic': 90000,
  '/api/iot': 90000,
  '/api/signals': 90000,
  '/api/vessels': 60000,
  // CelesTrak at 30s, then parsing a few thousand TLEs.
  '/api/satellites': 60000,
  // Scene searches (Sentinel-2's STAC, Esri Wayback's version walk) can be
  // slow on a first look at a place. Wayback answers within seconds with the
  // newest mosaic and fills in the rest later; this is the backstop.
  '/api/basemap': 90000,
};
const DEFAULT_API_TIMEOUT = 20000;

/**
 * Dispatch queue.
 *
 * A browser opens at most six connections per host over HTTP/1.1. Refreshing
 * every layer at once asks for more than that, so the surplus sits queued
 * inside the browser and is never put on the wire — invisible to the server,
 * which is why a pile-up showed up as several layers timing out with nothing
 * at all in the server log.
 *
 * Holding requests here instead of handing them all to the browser keeps two
 * connections free for page assets and interactive lookups, and lets the
 * timeout start when a request is actually sent rather than while it waits
 * its turn. A 180s Overpass query no longer makes a 20s Shodan request
 * "time out" without ever having been attempted.
 */
const MAX_INFLIGHT = 4;
// Bulk layer refreshes may never take the last lane. Priority alone was not
// enough: a queue-jumping request still has to wait for a slot, and with
// every slot held by a 180s Overpass query there was nothing to jump into —
// so aircraft stopped updating and detail lookups came back "flaky".
const BULK_LIMIT = MAX_INFLIGHT - 1;

// Short lookups behind a click.
const INTERACTIVE = new Set([
  '/api/route', '/api/aircraft', '/api/vessel-photo', '/api/nearby-photos', '/api/enrich', '/api/geocode',
  // A click's port lookup; the background ones go one at a time, so they
  // never hold more than one lane.
  '/api/shodan/host',
  '/api/health', '/api/config', '/api/geoip',
]);
// Time-critical polls. These are worthless late: an aircraft position that
// arrives a minute after it was asked for is not a live track.
const LIVE = new Set(['/api/flights', '/api/vessels']);

const isBulk = (path) => !INTERACTIVE.has(path) && !LIVE.has(path);

let inflight = 0;
let bulkInflight = 0;
const waiting = [];            // { bulk, start }

function canStart(bulk) {
  if (inflight >= MAX_INFLIGHT) return false;
  if (bulk && bulkInflight >= BULK_LIMIT) return false;
  return true;
}

function pump() {
  // Walk the whole queue rather than only its head: a bulk request that
  // cannot start must not block a live one sitting behind it.
  for (let i = 0; i < waiting.length;) {
    const w = waiting[i];
    if (canStart(w.bulk)) {
      waiting.splice(i, 1);
      inflight++;
      if (w.bulk) bulkInflight++;
      w.start();
    } else i++;
  }
}

/** Resolves to a release function once there is room to send. */
function acquire(bulk) {
  const done = () => release(bulk);
  if (canStart(bulk)) {
    inflight++;
    if (bulk) bulkInflight++;
    return Promise.resolve(done);
  }
  return new Promise((resolve) => {
    const entry = { bulk, start: () => resolve(done) };
    if (bulk) waiting.push(entry);
    else waiting.unshift(entry);
  });
}

function release(bulk) {
  inflight = Math.max(0, inflight - 1);
  if (bulk) bulkInflight = Math.max(0, bulkInflight - 1);
  pump();
}

/** In-flight and queued counts, for the layer tooltips. */
export function apiQueueDepth() {
  return { inflight, bulkInflight, waiting: waiting.length };
}

/**
 * How far a reported aircraft fix is carried forward, in seconds.
 *
 * Long enough to cover any poll interval the credit budget will produce,
 * short enough that a contact which has genuinely dropped out stops moving
 * instead of gliding on as a ghost.
 */
const DR_MAX_SEC = 45;

/**
 * How long a trail segment stays on screen, in milliseconds.
 *
 * Capped by age rather than point count, and with the aircraft box snapped to
 * a whole degree the globe carries a few hundred contacts. Four minutes of
 * track shows a heading, a turn and most of an approach, and it bounds the
 * line to the distance an aircraft covers in that time rather than to a
 * number of fixes.
 *
 * The default only: at boot the flight layer takes aircraft.trails from the
 * server's cache.conf (see app.js, cfg.retention.flightTrails).
 */
const TRAIL_MAX_AGE_MS = 240_000;

/**
 * A hard ceiling on points per contact, whatever the poll rate and the
 * configured age: a trail set to hours must not grow without bound across a
 * few hundred aircraft.
 */
const TRAIL_MAX_POINTS = 240;

/** The fastest the feed is polled, for sizing a trail's point budget. */
const TRAIL_MIN_POLL_MS = 5000;

/** Shared empty positions array, so a contact with no history allocates none. */
const EMPTY_TRAIL = Object.freeze([]);

/**
 * How long to wait after a failure, by consecutive failure count.
 *
 * A layer that failed and then retried on its own normal schedule is the
 * worst of both: it hammers an upstream that is already struggling, and it
 * fills the log with the same error. Backing off turns a dead mirror, an
 * exhausted credit bucket or an IP ban into something the terminal rides out
 * quietly instead of making worse.
 *
 * The last step repeats, so a persistent failure settles at one attempt an
 * hour — often enough to notice a recovery, rare enough to cost nothing.
 */
/**
 * How close to the camera a marker skips the depth test.
 *
 * Markers skip it so they stay visible over buildings and hills up close.
 * At an infinite distance they also skipped the one depth test that hides
 * things behind the planet, so flying to the other side of the world showed
 * the pins left behind through the Earth. Ground hidden by the curve of the
 * Earth is always beyond the horizon, about 600 km from a camera 30 km up
 * and 110 km from one at 1 km, so 50 km keeps every marker near the camera
 * on top and leaves everything farther to be hidden by the globe.
 */
export const DEPTH_FREE_M = 50_000;

const RETRY_LADDER_SEC = [30, 60, 90, 120, 300, 3600];

/**
 * An OSM answer that came back in part: drawn already, and the rest is owed.
 * Thrown after drawing so the layer neither claims the ground as covered nor
 * waits for the next camera move to ask for the remainder.
 */
function partialAnswer(d) {
  const secs = Math.max(5, Number(d.retryAfter) || 30);
  const e = new Error(`Partly loaded: ${d.cells - d.missing} of ${d.cells} areas in. `
    + `Overpass is busy, so the rest follows in about ${secs}s.`);
  e.status = 429;
  e.retryAfter = secs;
  e.partial = true;
  return e;
}

/**
 * How long the browser treats an area as already fetched.
 *
 * Defaults only: at boot each layer takes its figure from the server's
 * cache.conf (see app.js, cfg.retention), so the two stay in step.
 *
 * Paired with the server's retention policy: INVENTORY_COVERAGE_MS matches
 * TTL.static there, so a layer that cannot have changed is not even asked
 * about again, and CURRENT_COVERAGE_MS matches TTL.hazard for the ones whose
 * answer is a statement about now. Setting only the server side would still
 * leave the browser re-asking on its own clock and getting a cached reply —
 * harmless, but a round trip for nothing.
 */
const INVENTORY_COVERAGE_MS = 72 * 60 * 60_000;
const CURRENT_COVERAGE_MS = 60 * 60_000;

/** Every call to the local proxy goes through here. */
const api = async (path, params, {
  timeoutMs = API_TIMEOUTS[path] ?? DEFAULT_API_TIMEOUT,
  method = 'GET',
} = {}) => {
  const url = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params || {})) {
    if (v != null && v !== '') url.searchParams.set(k, v);
  }

  const done = await acquire(isBulk(path));

  // The clock starts here, once a slot is free — not when the caller asked.
  // Time spent queued is not the upstream's fault and must not be charged
  // against its budget.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    let res;
    try {
      // The server refuses /api/* without this header. A page on another
      // origin cannot add a custom header without a CORS preflight, which
      // the server never approves, so blind cross-site requests are blocked.
      res = await fetch(url, { method, signal: ac.signal, headers: { 'X-Panopticon': '1' } });
    } catch (e) {
      if (ac.signal.aborted) {
        const err = new Error(`no response after ${Math.round(timeoutMs / 1000)}s`);
        err.timeout = true;
        throw err;
      }
      throw e;
    }
    const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) {
      const err = new Error(json.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.retryAfter = json.retryAfter ?? null;
      throw err;
    }
    return json;
  } finally {
    // Only now is the connection actually free: the body has been read, or
    // the request failed. Releasing at the end of fetch() would let the next
    // request start while this one still holds a socket.
    clearTimeout(timer);
    done();
  }
};

// Images in detail panels that fail to load are hidden rather than left as a
// broken-image box. One capturing listener instead of inline onerror
// attributes, which the page's Content-Security-Policy refuses to run.
// (error does not bubble, so this listens in the capture phase.)
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && t.hasAttribute('data-hide-on-error')) t.style.display = 'none';
  }, true);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * An upstream URL, or null if its scheme is not http(s).
 *
 * esc() makes a value safe inside an attribute but does nothing about a
 * `javascript:` or `data:` scheme, so every upstream URL that becomes an
 * href or src passes through here as well. The server already filters these;
 * this is the second line. `httpsOnly` is for iframes, which run scripts.
 */
const safeUrl = (u, { httpsOnly = false } = {}) => {
  if (!u) return null;
  try {
    const p = new URL(String(u), location.origin);
    if (p.protocol === 'https:' || (!httpsOnly && p.protocol === 'http:')) return p.href;
  } catch { /* not a URL */ }
  return null;
};

const rows = (pairs) => pairs
  .filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length))
  .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${Array.isArray(v) ? esc(v.join(', ')) : esc(v)}</td></tr>`)
  .join('');

/* ================================================================== */
/* Base                                                                */
/* ================================================================== */

/* ------------------------------------------------------------------ */
/* Ground heights                                                      */
/*                                                                     */
/* Markers used to be drawn with HeightReference.CLAMP_TO_GROUND, which */
/* clamps to whatever terrain tile happens to be loaded under the point.*/
/* Two things went wrong with that:                                     */
/*                                                                     */
/*  - Away from the camera only coarse tiles are loaded, and Cesium's   */
/*    height lookup there lands on tile skirts — the curtains that hide */
/*    seams between tiles, kilometres deep at coarse levels. Markers     */
/*    sat ~7 km underground and, drawn through terrain on purpose, were */
/*    seen through the ground below the horizon.                        */
/*  - Nearer in, the loaded level is often still tens of metres off the */
/*    real ground. In a tilted view that height error is parallax: the  */
/*    pin draws away from the field-of-view wedge, which is draped onto */
/*    the terrain itself and so is always in the right place.           */
/*                                                                     */
/* So each marker's ground is asked for once, from the most detailed    */
/* terrain, and the marker is placed at that absolute height. Heights   */
/* are kept for the session, so a redraw costs nothing. With no terrain */
/* (the plain ellipsoid) clamping is exact and is left alone.           */
/* ------------------------------------------------------------------ */

const groundHeights = new Map();     // "lat,lon" (1e-5 deg) -> metres
const groundInflight = new Map();    // same key -> Promise
const GROUND_CACHE_MAX = 50_000;
const GROUND_LIFT_M = 0.5;           // just clear of the surface, no z-fighting

const groundKey = (c) => `${(c.latitude * 180 / Math.PI).toFixed(5)},${(c.longitude * 180 / Math.PI).toFixed(5)}`;

function realTerrain(viewer) {
  const tp = viewer?.scene?.terrainProvider;
  if (!tp || typeof Cesium.sampleTerrainMostDetailed !== 'function') return null;
  if (Cesium.EllipsoidTerrainProvider && tp instanceof Cesium.EllipsoidTerrainProvider) return null;
  return tp.availability ? tp : null;
}

/** Heights for some cartographics, fetched once each and shared by every layer. */
function groundHeightsFor(tp, items) {
  const fresh = [];
  for (const it of items) {
    if (groundHeights.has(it.key) || groundInflight.has(it.key)) continue;
    if (fresh.some((f) => f.key === it.key)) continue;
    fresh.push(it);
  }
  if (fresh.length) {
    const batch = Cesium.sampleTerrainMostDetailed(tp,
      fresh.map((f) => Cesium.Cartographic.fromRadians(f.c.longitude, f.c.latitude, 0)))
      .then((out) => {
        out.forEach((c, i) => {
          if (Number.isFinite(c?.height)) groundHeights.set(fresh[i].key, c.height);
        });
        while (groundHeights.size > GROUND_CACHE_MAX) groundHeights.delete(groundHeights.keys().next().value);
      })
      .catch((e) => console.warn('terrain heights unavailable; markers stay clamped', e))
      .finally(() => { for (const f of fresh) groundInflight.delete(f.key); });
    for (const f of fresh) groundInflight.set(f.key, batch);
  }
  return Promise.all([...new Set(items.map((it) => groundInflight.get(it.key)).filter(Boolean))]);
}

class Layer {
  constructor(viewer, id, label) {
    this.viewer = viewer;
    this.id = id;
    this.label = label;
    this.enabled = false;
    this.status = 'idle';
    this.count = 0;
    this.error = null;
    // Bumped by every enrich() call. A lookup that lands after the operator
    // has picked something else compares its own number and stays quiet.
    this.enrichSeq = 0;
    // Whether this layer's data is fetched for the current view. Everything
    // that takes a bbox is; orbital assets are not, and must keep working
    // from altitude because that is where you look at them from.
    this.viewportBound = true;
    // Wide-area layers hold things that span a region (aircraft, hazard and
    // airspace polygons, shipping lanes), which are read from a few hundred
    // kilometres up. They answer to the WIDE ceiling instead of FETCH; see
    // heldFor() in app.js.
    this.wideArea = false;
    this.source = new Cesium.CustomDataSource(id);
    viewer.dataSources.add(this.source);
    this.source.show = false;

    // Feature cache. Queries only ever cover the current view, and the view
    // span is capped, so redrawing from the response alone made everything
    // outside the current box vanish the moment you zoomed or panned.
    // Accumulating layers keep what they've seen and redraw from the cache.
    this.accumulate = false;
    this.store = new Map();          // id -> { rec, seen, first }
    this.cacheCap = 4000;
    this.cacheTtlMs = 60 * 60_000;
    this.covered = [];               // regions already fetched
    // How long a fetched area counts as still covered.
    //
    // The default is short, because the layers that keep it are the ones
    // tracking things that move. Layers holding an inventory of fixed things
    // override it to INVENTORY_COVERAGE_MS, matching the server: re-asking
    // for something that cannot have changed is a request for nothing.
    this.coverageTtlMs = 5 * 60_000;
    // How much wider than the view to fetch, so small pans stay inside cover.
    this.padFactor = 0.3;
    this.lastSig = null;
    this.skipped = 0;                // fetches avoided by the cache
    this.failures = 0;               // consecutive failures, indexes the ladder
    this.retryAt = null;             // when the next attempt is due
    this.retryInSec = null;          // the step being served, for the UI
    this.fromCache = false;
    this.lastFetchedBbox = null;
  }

  setEnabled(on) {
    this.enabled = on;
    this.source.show = on;
    if (!on) {
      this.status = 'idle';
      // Nothing should fire for a layer that has been switched off.
      clearTimeout(this._retryTimer); this._retryTimer = null;
    } else {
      // Switching a layer back on is a request to try it, not to resume a
      // backoff from an hour ago.
      this.resetBackoff();
    }
  }

  clear() { this.source.entities.removeAll(); }

  /** Fold a freshly fetched page into the cache. */
  remember(records) {
    if (!this.accumulate) { this.lastRecords = records; return records; }
    const now = Date.now();
    for (const r of records) {
      if (r?.id == null) continue;
      const prev = this.store.get(r.id);
      this.store.set(r.id, { rec: r, seen: now, first: prev?.first ?? now });
    }
    this.prune();
    return this.records();
  }

  records() {
    if (!this.accumulate) return this.lastRecords || [];
    return [...this.store.values()].map((v) => v.rec);
  }

  prune() {
    // An accumulating layer must not drop features from an area it still
    // claims to have covered. The two clocks are independent: `covered`
    // suppresses the refetch for coverageTtlMs, while this prune drops
    // features after cacheTtlMs. With the store expiring first, an hour after
    // a fetch every pin would be deleted, `isCovered` would still say the
    // area was done, and the layer would sit at zero with no error and
    // nothing in the server log — the refetch never happens.
    //
    // So the coverage lifetime is a floor: as long as we are telling
    // ourselves the ground is fetched, we keep what we fetched.
    const ttl = this.accumulate
      ? Math.max(this.cacheTtlMs, this.coverageTtlMs)
      : this.cacheTtlMs;
    const cutoff = Date.now() - ttl;
    for (const [id, v] of this.store) if (v.seen < cutoff) this.store.delete(id);
    if (this.store.size > this.cacheCap) {
      // Evict least-recently-seen first, so the area you're working in stays.
      const byAge = [...this.store.entries()].sort((a, b) => a[1].seen - b[1].seen);
      const excess = this.store.size - this.cacheCap;
      const evicted = [];
      for (let i = 0; i < excess; i++) {
        evicted.push(byAge[i][1].rec);
        this.store.delete(byAge[i][0]);
      }
      // Ground that has lost features is no longer fully held, so a layer
      // that tracks coverage finely can give it up and fetch it again.
      this.onEvict?.(evicted);
    }
  }

  get cached() { return this.accumulate ? this.store.size : this.count; }

  clearCache() {
    this.store.clear();
    this.lastRecords = [];
    this.covered = [];
    this.skipped = 0;
    this.clear();
    this.count = 0;
    // Changing what is being asked for is a new question, so it is owed a
    // fresh attempt rather than the backoff earned by the old one.
    this.resetBackoff();
  }

  /**
   * Re-render from whatever is cached, applying the layer's current filters.
   * Subclasses implement draw(records) and return how many they rendered,
   * which lets a filter toggle repaint instantly with no network round-trip.
   */
  redraw() {
    if (typeof this.draw !== 'function') return;
    this.clear();
    this.count = this.draw(this.records()) || 0;
    this.settleOnGround();
  }

  /**
   * Move every ground-clamped marker this layer drew onto the true ground
   * height (see "Ground heights" above). Markers whose height is not known
   * yet stay clamped until it arrives, then move.
   */
  settleOnGround() {
    const tp = realTerrain(this.viewer);
    if (!tp) return;
    const CLAMP = Cesium.HeightReference.CLAMP_TO_GROUND;
    const t = this.viewer.clock?.currentTime;
    const pending = [];
    for (const ent of this.source.entities.values) {
      const gfx = [ent.billboard, ent.point, ent.label]
        .filter((g) => g && (g.heightReference?.getValue?.(t) ?? g.heightReference) === CLAMP);
      if (!gfx.length) continue;
      const pos = ent.position?.getValue?.(t);
      if (!pos) continue;
      const c = Cesium.Cartographic.fromCartesian(pos);
      if (!c) continue;
      const key = groundKey(c);
      if (groundHeights.has(key)) this.placeOnGround(ent, c, groundHeights.get(key), gfx);
      else pending.push({ ent, c, key, gfx });
    }
    if (!pending.length) return;
    groundHeightsFor(tp, pending).then(() => {
      let moved = 0;
      for (const p of pending) {
        if (!groundHeights.has(p.key) || !this.source.entities.contains(p.ent)) continue;
        this.placeOnGround(p.ent, p.c, groundHeights.get(p.key), p.gfx);
        moved++;
      }
      if (moved) this.viewer.scene?.requestRender?.();
    });
  }

  placeOnGround(ent, c, h, gfx) {
    ent.position = Cesium.Cartesian3.fromRadians(c.longitude, c.latitude, h + GROUND_LIFT_M);
    for (const g of gfx) g.heightReference = Cesium.HeightReference.NONE;
  }

  /**
   * Fingerprint of everything that changes what the *server* would return.
   * Display-only options must NOT appear here. When it changes the cache is
   * dropped, because records fetched under different criteria would
   * otherwise linger — switching the Shodan preset from ICS to RDP would
   * merge both sets together and mislabel the result.
   */
  settingsSig() { return ''; }

  /** True when this view sits inside a region already fetched recently. */
  isCovered(bbox) {
    const p = String(bbox).split(',').map(Number);
    if (p.length !== 4 || p.some((v) => !Number.isFinite(v))) return false;
    const [s, w, n, e] = p;
    const now = Date.now();
    this.covered = (this.covered || []).filter((c) => now - c.at < this.coverageTtlMs);
    return this.covered.some((c) =>
      s >= c.south && n <= c.north && w >= c.west && e <= c.east);
  }

  markCovered(bbox) {
    const p = String(bbox).split(',').map(Number);
    if (p.length !== 4 || p.some((v) => !Number.isFinite(v))) return;
    (this.covered ||= []).push({
      south: p[0], west: p[1], north: p[2], east: p[3], at: Date.now(),
    });
    while (this.covered.length > (this.coverMax || 40)) this.covered.shift();
  }

  /** Fetch a little wider than the view so small pans stay inside cover. */
  padBbox(bbox, factor = this.padFactor) {
    const p = String(bbox).split(',').map(Number);
    if (p.length !== 4 || p.some((v) => !Number.isFinite(v))) return bbox;
    const [s, w, n, e] = p;
    const dy = (n - s) * factor;
    const dx = (e - w) * factor;
    return [
      Math.max(-85, s - dy), Math.max(-180, w - dx),
      Math.min(85, n + dy), Math.min(180, e + dx),
    ].map((v) => v.toFixed(4)).join(',');
  }

  /**
   * Stand down: the camera is too high for a query to be worth making.
   *
   * Anything already drawn stays drawn — the accumulated cache is still
   * valid ground truth, just not being added to — and coverage is left
   * alone so descending does not refetch what is already held.
   */
  async holdForAltitude() {
    clearTimeout(this._retryTimer); this._retryTimer = null;
    // A request already on its way is not held: it will land and draw, and
    // calling it "held" left the label stuck on "descend to query" after the
    // camera had come back down, until that answer arrived.
    if (this.enabled && !this._inFlight) {
      this.status = 'held';
      // Keep the reason for a backoff that is still running: coming back
      // down inside it, that is what the layer will be waiting on.
      if (!this.retryAt) this.error = null;
    }
  }

  async refresh(ctx, { isRetry = false, force = false } = {}) {
    if (!this.enabled) return;
    this._viewBbox = ctx.bbox;   // where the camera is now, for _doRefresh

    // One refresh at a time, per layer.
    //
    // The camera-settled handler and the poll timer can both fire within a
    // few hundred milliseconds of each other, and a slow layer's previous
    // refresh may still be in flight when the next is due. Joining the one
    // already running means the duplicate never reaches the queue, let alone
    // the network, and two near-identical answers never race.
    //
    // Joining is only right for the same view, though. Pan away and back
    // while a slow query for the other place is still running, and the view
    // you came back to waited on that query — showing "loading" for ground
    // already in hand — and a new view was never asked for at all once it
    // finished, until the camera moved again.
    if (this._inFlight && !force) {
      // Ground already fetched needs no network: draw it now.
      if (this.accumulate && ctx.bbox && this.isCovered(ctx.bbox)) {
        this._next = null;
        this.skipped = (this.skipped || 0) + 1;
        this.fromCache = true;
        this.redraw();
        this.status = 'ok';
        this.error = null;
        ctx.onStatus?.();
        return undefined;
      }
      if (this.status === 'held') {
        this.status = 'loading';
        this.error = null;
        ctx.onStatus?.();
      }
      // Somewhere new: ask for it as soon as the running query is done. Only
      // the latest view is kept; the ones panned through on the way are not.
      if (ctx.bbox && ctx.bbox !== this._inFlightBbox) this._next = ctx;
      return this._inFlight;
    }

    const run = this._doRefresh(ctx, { isRetry, force });
    this._inFlight = run;
    this._inFlightBbox = ctx.bbox;
    try { return await run; } finally {
      this._inFlight = null;
      this._inFlightBbox = null;
      const next = this._next;
      this._next = null;
      if (next && this.enabled) this.refresh(next).catch?.(() => {});
    }
  }

  /**
   * Fetch for this layer, carrying the manual-refresh flag.
   *
   * The server holds most things for days, so a forced refresh has to
   * say so: clearing only the browser's copy would refetch straight back out
   * of the server's. Layer state rather than a parameter, because refresh()
   * already guarantees one load() at a time per layer.
   */
  fetch(path, params) {
    return api(path, this._forced ? { ...params, fresh: 1 } : params);
  }

  async _doRefresh(ctx, { isRetry = false, force = false } = {}) {
    clearTimeout(this._retryTimer); this._retryTimer = null;
    this._forced = !!force;
    // SYNC means "try now": the ladder starts again rather than resuming at
    // the hour-long step it had crawled to.
    if (force) this.resetBackoff();
    // Never carry one fetch's coverage claim into the next.
    this.coveredBbox = null;

    // The signature is read before the backoff gate, not after: changing what
    // the layer is asking for is a different question, and clearCache()
    // resets the ladder so the new one is tried straight away. Gating first
    // would leave a filter change doing nothing for up to an hour.
    const sig = this.settingsSig();
    if (this.lastSig !== null && this.lastSig !== undefined && sig !== this.lastSig) {
      this.clearCache();
    }
    this.lastSig = sig;

    // Hold off while a backoff is running. Without this the live poll and the
    // camera-settle refetch kept arriving on their own schedule regardless,
    // so being told "too many requests" was answered with more requests.
    if (this.retryAt && Date.now() < this.retryAt && !force && !isRetry) {
      this.skipped = (this.skipped || 0) + 1;
      // Coming back down from an altitude hold in the middle of a backoff.
      // The hold cancelled the retry timer and left the status at "held", so
      // the layer kept saying "descend to query" after you had, and nothing
      // was booked to bring it back. Say what it is actually waiting for,
      // and book the retry again.
      if (this.status === 'held') {
        this.status = 'error';
        this.error = this.error || 'Waiting out an earlier refusal from the upstream.';
      }
      if (!this._retryTimer) this.armRetry(ctx, this.retryAt - Date.now());
      ctx.onStatus?.();
      return;
    }

    // Already-covered views repaint from cache instead of hitting the network.
    // This is what keeps panning around from burning Shodan query credits.
    if (this.accumulate && !force && !isRetry && ctx.bbox && this.isCovered(ctx.bbox)) {
      this.skipped = (this.skipped || 0) + 1;
      this.fromCache = true;
      this.redraw();
      this.status = 'ok';
      ctx.onStatus?.();
      return;
    }

    this.status = 'loading';
    this.loadingSince = Date.now();
    this.error = null;
    ctx.onStatus?.();
    try {
      await this.load(ctx);
      this.fromCache = false;
      // Prefer the box the server says it covered: it snaps the request
      // outward to a whole cell, so the answer covers more ground than was
      // asked for. Recording the request instead threw that away and made
      // the next small pan refetch ground already in hand.
      // `false` means load() recorded coverage itself, piece by piece.
      if (this.accumulate && ctx.bbox && this.coveredBbox !== false) {
        this.markCovered(this.coveredBbox || this.lastFetchedBbox || ctx.bbox);
      }
      this.status = 'ok';
      this.lastFetchAt = Date.now();   // for "how old is this?" readouts
      this.retryAt = null;
      this.retryInSec = null;
      this.failures = 0;
    } catch (e) {
      if (this.accumulate && this._viewBbox && this._viewBbox !== ctx.bbox
          && this.isCovered(this._viewBbox)) {
        // The camera has since gone back to ground already held. This
        // failure is about a place nobody is looking at: don't paint the
        // view in front of you as failed, or book a retry for elsewhere.
        this.status = 'ok';
        this.error = null;
      } else {
        this.status = 'error';
        this.error = e.message;
        this.scheduleRetry(e, ctx);
      }
    }
    ctx.onStatus?.();
  }

  /**
   * Step the backoff and book the next attempt.
   *
   * Every failure, not only a rate limit: a mirror that is down, an upstream
   * that has banned the address, a malformed response, a timeout. They all
   * want the same treatment, which is to stop asking so often.
   *
   * Where the upstream has said how long to wait, that wins if it is longer
   * than the ladder step — being told 137 seconds and coming back in 30 is
   * not a retry, it is ignoring the answer.
   */
  scheduleRetry(err, ctx) {
    clearTimeout(this._retryTimer); this._retryTimer = null;
    const told = Number(err?.retryAfter) || 0;
    let wait;
    if (err?.status === 429 && told > 0) {
      // Told exactly when to come back, by our own server (Overpass's
      // cooldown) or the upstream behind it. Climbing the ladder on top of
      // that turned a few minutes of cooldown into an hour of nothing after
      // five refusals in a row, which a busy Overpass easily produces. A few
      // seconds of spread so two layers do not come back on the same tick.
      this.failures = Math.min(this.failures + 1, 3);
      wait = told + Math.floor(Math.random() * 5);
    } else {
      const step = RETRY_LADDER_SEC[Math.min(this.failures, RETRY_LADDER_SEC.length - 1)];
      this.failures += 1;
      wait = Math.max(step, told);
    }
    this.retryInSec = wait;
    this.retryAt = Date.now() + wait * 1000;

    this.armRetry(ctx, wait * 1000);
  }

  /** Book the next attempt `ms` from now, replacing any already booked. */
  armRetry(ctx, ms) {
    clearTimeout(this._retryTimer); this._retryTimer = null;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      if (!this.enabled) return;
      // Ask the app to refetch rather than replaying the captured context.
      // An hour into a backoff the camera is somewhere else, and the stale
      // bbox would fetch ground nobody is looking at — and skip the altitude
      // gate, which only the caller knows about.
      if (ctx.retry) ctx.retry();
      else this.refresh(ctx, { isRetry: true });
    }, Math.max(0, ms) + 500);
  }

  /** A deliberate act starts the ladder over. */
  resetBackoff() {
    clearTimeout(this._retryTimer); this._retryTimer = null;
    this.failures = 0;
    this.retryAt = null;
    this.retryInSec = null;
  }
}

/* ================================================================== */
/* SHODAN — internet-exposed hosts                                     */
/* ================================================================== */

// Most notable first, as on the server: a machine takes the colour of the
// most notable category among its services.
const CATEGORY_RANK = ['ics', 'database', 'remote', 'camera', 'file', 'mail', 'network', 'infra', 'web', 'other'];

function topCategory(cats) {
  let best = null;
  for (const c of cats) {
    const r = CATEGORY_RANK.indexOf(c);
    if (r >= 0 && (best === null || r < CATEGORY_RANK.indexOf(best))) best = c;
  }
  return best || 'other';
}

/** 125591 -> "126k", 14395297 -> "14M": legend chips have room for a few characters. */
export function compactCount(n) {
  const v = Number(n) || 0;
  if (v >= 1e7) return `${Math.round(v / 1e6)}M`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e4) return `${Math.round(v / 1e3)}k`;
  return v.toLocaleString();
}

const parseBox = (bbox) => {
  if (bbox && typeof bbox === 'object') return [bbox.south, bbox.west, bbox.north, bbox.east].map(Number);
  const p = String(bbox ?? '').split(',').map(Number);
  return p.length === 4 && p.every(Number.isFinite) ? p : null;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Most host summaries the browser holds at once. Each is a few kilobytes;
// the server keeps them all on disk, so one dropped here costs a fast,
// free re-read, not a credit.
const HOST_INFO_MAX = 5000;

/**
 * Shodan is searched only with the camera below this height, whatever the
 * FETCH ceiling is set to.
 *
 * A search covers the view's grid cells, and above about 45 km that is a
 * region: one search page then holds the first 100 of millions of services,
 * mostly hosting blocks somewhere else in the region, and every new region
 * spends credits on such a sample. Below it a search covers roughly a city,
 * where the first pages are a fair picture. The free per-machine port
 * lookups pause above it as well, so nothing at all is asked of Shodan from
 * altitude.
 */
export const SHODAN_MAX_ALTITUDE_M = 45_000;

// How long Shodan results count as fetched and stay drawn: 60 days, the
// server's default for cache.conf [shodan] hosts. Every miss spends a query
// credit and Shodan rescans a host over days, so a month-old answer is still
// worth keeping. The browser follows the server's actual setting at boot
// (/api/config retention); this is the value without one.
const SHODAN_RETENTION_MS = 60 * 24 * 60 * 60_000;

// How a Shodan search is sized, the server's defaults: a view no wider than
// maxDeg, leftover ground thinner than minPieceDeg not bought, and a sampled
// answer speaking for a view only while the view is at least sampleMinShare
// of its area. The app replaces these with the server's own values at boot
// (/api/config shodanView).
const SHODAN_VIEW = { maxDeg: 0.8, minPieceDeg: 0.01, sampleMinShare: 0.25 };

const boxArea = (b) => Math.max(0, b.north - b.south) * Math.max(0, b.east - b.west);
const boxesOverlap = (a, b) => a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;

/**
 * A box minus every box in `holes`, as rectangles, largest first; pieces
 * thinner than minDeg are dropped. The same sum as the server's
 * subtractBoxes(), so both agree on what is left to buy.
 */
export function subtractBoxes(box, holes, minDeg = 0) {
  const r = (v) => Number(v.toFixed(4));
  let pieces = [{ south: box.south, west: box.west, north: box.north, east: box.east }];
  for (const h of holes) {
    const next = [];
    for (const p of pieces) {
      if (!boxesOverlap(p, h)) { next.push(p); continue; }
      if (h.north < p.north) next.push({ south: h.north, west: p.west, north: p.north, east: p.east });
      if (h.south > p.south) next.push({ south: p.south, west: p.west, north: h.south, east: p.east });
      const s = Math.max(p.south, h.south);
      const n = Math.min(p.north, h.north);
      if (h.west > p.west) next.push({ south: s, west: p.west, north: n, east: h.west });
      if (h.east < p.east) next.push({ south: s, west: h.east, north: n, east: p.east });
    }
    pieces = next;
  }
  return pieces
    .map((p) => ({ south: r(p.south), west: r(p.west), north: r(p.north), east: r(p.east) }))
    .filter((p) => p.north - p.south >= minDeg - 1e-9 && p.east - p.west >= minDeg - 1e-9
      && p.north > p.south && p.east > p.west)
    .sort((a, b) => boxArea(b) - boxArea(a));
}

export class ShodanLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'shodan', 'Shodan exposure');
    // Its own altitude limit, in place of the FETCH ceiling: see
    // SHODAN_MAX_ALTITUDE_M. `altitudeHeld` is set while the camera is above it.
    this.maxAltitudeM = SHODAN_MAX_ALTITUDE_M;
    this.altitudeHeld = false;
    // Every miss spends a query credit. Held for 60 days (SHODAN_RETENTION_MS),
    // refreshed on demand with Shift+SYNC.
    this.coverageTtlMs = SHODAN_RETENTION_MS;
    this.cacheTtlMs = SHODAN_RETENTION_MS;
    this.padFactor = 0.6;
    this.accumulate = true;
    // No type filter and no query box: the layer searches for every service
    // in view and draws the machines from the first pages of the answer;
    // reading them is done by colour instead.
    this.preset = 'all';
    this.lastQuery = null;
    this.total = 0;
    this.colorBy = 'category';   // 'risk' | 'category' — category by default,
                                 // since everything is on screen at once
    // Drawn machines, per category and with known CVEs.
    this.byCategory = {};
    this.vulnerable = 0;
    // The last answer's area: totals from the count endpoint, and whether
    // the search pages held every match or only the first few hundred.
    this.area = null;
    this.complete = true;
    this.pages = 1;
    this.pagesMax = null;
    this.radiusKm = null;
    this.partial = null;
    this.returned = 0;
    // How a search is sized; set from the server's config at boot.
    this.maxDeg = SHODAN_VIEW.maxDeg;
    this.minPieceDeg = SHODAN_VIEW.minPieceDeg;
    this.sampleMinShare = SHODAN_VIEW.sampleMinShare;
    // Every view answered is kept as covered ground for the retention period.
    this.coverMax = 3000;

    // Every port on each machine, looked up one address at a time. Host
    // lookups spend no query credit, but Shodan takes about one request a
    // second, so a few hundred machines fill in over a few minutes.
    this.lookupsOn = true;
    this.hosts = new Map();          // ip -> /api/shodan/host summary
    this.lookupQueue = [];
    this.queued = new Set();
    this.lookupTries = new Map();
    this.lookupInflight = new Map();
    this.lookupError = null;
    this.ipLoc = new Map();          // ip -> { lat, lon }, to look up what is in view first
    // Set by the app while the camera moves and during Shodan's settle wait:
    // lookups are queries too, and wait for the camera like the search does.
    this.lookupsPaused = false;
  }

  settingsSig() { return 'all'; }

  setEnabled(on) {
    super.setEnabled(on);
    if (on) this.pumpLookups();
  }

  /** Above the limit: no search, and the port lookups wait too. */
  async holdForAltitude() {
    this.altitudeHeld = true;
    return super.holdForAltitude();
  }

  /** Whether the camera is above the limit right now (or was, at the last refresh). */
  aboveLimit() {
    if (globalThis.OP_DEMO) return false;
    const h = this.cameraHeight();
    return this.altitudeHeld || (h != null && h > this.maxAltitudeM);
  }

  /** Camera height, when the viewer has one (the test stub may not). */
  cameraHeight() {
    const h = this.viewer?.camera?.positionCartographic?.height;
    return Number.isFinite(h) ? h : null;
  }

  /**
   * Checked here as well as in the app: a retry or a queued view can reach
   * refresh() without passing the app's altitude gate, and none of them may
   * search Shodan from above the limit.
   */
  async refresh(ctx, opts) {
    const h = this.cameraHeight();
    if (!globalThis.OP_DEMO && h != null && h > this.maxAltitudeM) return this.holdForAltitude();
    const wasHeld = this.altitudeHeld;
    this.altitudeHeld = false;
    if (wasHeld) this.pumpLookups();
    return super.refresh(ctx, opts);
  }

  /** The view a search covers, sized by the same rules as the server's shodanView(). */
  viewBox(bbox) {
    const p = parseBox(bbox);
    if (!p) return null;
    const r = (v) => Number(v.toFixed(4));
    let [s, w, n, e] = p;
    const span = this.maxDeg || SHODAN_VIEW.maxDeg;
    const min = this.minPieceDeg || SHODAN_VIEW.minPieceDeg;
    if (n - s > span) { const c = (s + n) / 2; s = c - span / 2; n = c + span / 2; }
    if (e - w > span) { const c = (w + e) / 2; w = c - span / 2; e = c + span / 2; }
    const v = { south: r(s), west: r(w), north: r(n), east: r(e) };
    if (v.north - v.south < min) v.north = r(v.south + min);
    if (v.east - v.west < min) v.east = r(v.west + min);
    v.key = `${v.south},${v.west},${v.north},${v.east}`;
    return v;
  }

  /**
   * The ground in this view not yet answered: the view minus every answered
   * view that still speaks for it, as rectangles. A sampled answer (only the
   * first pages) speaks for a view only while the view is at least
   * sampleMinShare of its area, so zooming well in asks about the smaller
   * ground. Mirrors the server's heldShodanBoxes() and subtractBoxes().
   */
  uncovered(bbox) {
    const v = this.viewBox(bbox);
    if (!v) return [];
    const now = Date.now();
    this.covered = (this.covered || []).filter((c) => now - c.at < this.coverageTtlMs);
    const share = this.sampleMinShare ?? SHODAN_VIEW.sampleMinShare;
    const holes = this.covered.filter((c) => c.complete || boxArea(v) >= share * boxArea(c));
    return subtractBoxes(v, holes, this.minPieceDeg || SHODAN_VIEW.minPieceDeg);
  }

  /** Covered when no ground in view is left to ask about. */
  isCovered(bbox) {
    return !!this.viewBox(bbox) && this.uncovered(bbox).length === 0;
  }

  async load(ctx) {
    const { bbox } = ctx;
    const view = this.viewBox(bbox);
    this.lastFetchedBbox = bbox;
    // Coverage is recorded below, with whether the answer was complete.
    this.coveredBbox = false;
    if (!view) return;

    // One request for the whole view: the server works out which parts are
    // already held and buys only the rest.
    const data = await this.fetch('/api/shodan', { bbox: view.key, preset: 'all' });
    this.lastQuery = data.query;
    this.pagesMax = data.pagesMax || this.pagesMax;
    this.total = Number(data.total) || 0;
    this.pages = data.pages || 1;
    this.area = data.area || null;
    this.complete = data.complete ?? true;
    this.partial = data.partial || null;
    this.radiusKm = data.radiusKm ?? null;

    const matches = data.matches || [];
    for (const m of matches) {
      m.id = `${m.ip}:${m.port}/${m.transport || 'tcp'}`;
      if (Number.isFinite(m.lat) && Number.isFinite(m.lon)) this.ipLoc.set(m.ip, { lat: m.lat, lon: m.lon });
    }
    this.remember(matches);
    const q = data.queried || view;
    (this.covered ||= []).push({
      south: q.south, west: q.west, north: q.north, east: q.east,
      complete: data.complete !== false, at: Date.now(),
    });
    while (this.covered.length > this.coverMax) this.covered.shift();
    this.enqueueLookups(matches.map((m) => m.ip));
    this.returned = this.records().length;
    this.redraw();
    ctx.onStatus?.();
  }

  /* ---------------- per-machine lookups ---------------- */

  enqueueLookups(ips) {
    if (globalThis.OP_DEMO) return;
    for (const ip of new Set(ips)) {
      if (!ip || this.hosts.has(ip) || this.queued.has(ip)) continue;
      this.queued.add(ip);
      this.lookupQueue.push(ip);
    }
    this.pumpLookups();
  }

  /** The next address to look up: one in view if there is one, else the oldest. */
  nextLookup() {
    const v = parseBox(this._viewBbox);
    let i = 0;
    if (v) {
      const [s, w, n, e] = v;
      const at = this.lookupQueue.findIndex((ip) => {
        const p = this.ipLoc.get(ip);
        return p && p.lat >= s && p.lat <= n && p.lon >= w && p.lon <= e;
      });
      if (at > 0) i = at;
    }
    const [ip] = this.lookupQueue.splice(i, 1);
    this.queued.delete(ip);
    return ip;
  }

  /** Work through the queue one address at a time, for as long as the layer is on. */
  async pumpLookups() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      while (this.enabled && this.lookupsOn && !this.lookupsPaused && !this.aboveLimit()
          && this.lookupQueue.length) {
        const ip = this.nextLookup();
        try {
          await this.lookupHost(ip);
        } catch (e) {
          if (e.status === 400) continue;
          // No key, or a server without the route (the static demo): no
          // point asking about the rest.
          if (e.status === 404 || e.status === 412 || e.status === 403) {
            this.lookupError = e.message;
            this.lookupQueue.length = 0;
            this.queued.clear();
            break;
          }
          const tries = (this.lookupTries.get(ip) || 0) + 1;
          this.lookupTries.set(ip, tries);
          if (tries < 3 && !this.queued.has(ip)) { this.queued.add(ip); this.lookupQueue.push(ip); }
          this.lookupError = e.message;
          this.lookupsChanged();
          // Refused or failing: slow down rather than retry at full speed.
          await sleep(e.status === 429 ? 15_000 : 5_000);
        }
      }
    } finally {
      this._pumping = false;
      this.lookupsChanged();
    }
  }

  /** One address's full record, fetched once however many callers ask. */
  lookupHost(ip) {
    if (this.hosts.has(ip)) return Promise.resolve(this.hosts.get(ip));
    let p = this.lookupInflight.get(ip);
    if (!p) {
      p = api('/api/shodan/host', { ip })
        .then((info) => {
          this.hosts.set(ip, info);
          while (this.hosts.size > HOST_INFO_MAX) this.hosts.delete(this.hosts.keys().next().value);
          this.lookupError = null;
          this.lookupsChanged();
          return info;
        })
        .finally(() => this.lookupInflight.delete(ip));
      this.lookupInflight.set(ip, p);
    }
    return p;
  }

  /** A click: this address goes ahead of the queue. */
  lookupNow(ip) {
    const i = this.lookupQueue.indexOf(ip);
    if (i >= 0) { this.lookupQueue.splice(i, 1); this.queued.delete(ip); }
    return this.lookupHost(ip);
  }

  /** Redraw and re-label as lookups land, at most every 1.5 s. */
  lookupsChanged() {
    if (this._lookupTimer) return;
    this._lookupTimer = setTimeout(() => {
      this._lookupTimer = null;
      if (this.enabled) this.redraw();
      this.onLookupProgress?.();
    }, 1500);
  }

  /** How far the lookups have got, over the machines drawn now. */
  lookupProgress() {
    const ips = new Set(this.records().map((m) => m.ip));
    let done = 0;
    for (const ip of ips) if (this.hosts.has(ip)) done++;
    return { done, total: ips.size, queued: this.lookupQueue.length, error: this.lookupError };
  }

  /* ---------------- drawing ---------------- */

  /** Fill in a machine from its banners and, once looked up, everything Shodan holds on it. */
  describeMachine(h) {
    const info = this.hosts.get(h.ip);
    const full = info?.found ? info : null;
    h.lookedUp = !!info;
    h.info = full;
    const matched = h.matches || [];
    h.category = full?.category || topCategory(matched.map((m) => m.category));
    h.vulns = [...new Set([...(full?.vulns || []), ...matched.flatMap((m) => m.vulns || [])])];
    h.ports = full?.ports?.length
      ? full.ports
      : [...new Set(matched.map((m) => m.port))].sort((a, b) => a - b);
    return h;
  }

  /** A banner record as a machine of its own. */
  asMachine(m) {
    return {
      kind: 'host', ip: m.ip, lat: m.lat, lon: m.lon, city: m.city, country: m.country,
      org: m.org, asn: m.asn, os: m.os, hostnames: m.hostnames || [], tags: m.tags || [],
      matches: [m],
    };
  }

  draw(banners) {
    // Banners are per service; group them into machines by address.
    const machines = new Map();
    for (const m of banners) {
      if (!Number.isFinite(m.lat) || !Number.isFinite(m.lon)) continue;
      const h = machines.get(m.ip);
      if (h) h.matches.push(m);
      else machines.set(m.ip, this.asMachine(m));
    }

    // Shodan places many addresses on one point (a city's or a provider's
    // registered location). Machines on the same point share one marker
    // with a count, rather than a spiral of dots.
    const places = new Map();
    const byCategory = {};
    let vulnerable = 0;
    for (const h of machines.values()) {
      this.describeMachine(h);
      byCategory[h.category] = (byCategory[h.category] || 0) + 1;
      if (h.vulns.length) vulnerable++;
      const key = `${h.lat.toFixed(4)},${h.lon.toFixed(4)}`;
      const list = places.get(key);
      if (list) list.push(h);
      else places.set(key, [h]);
    }

    for (const [key, hs] of places) {
      const n = hs.length;
      const risky = hs.some((h) => h.vulns.length);
      let css;
      if (this.colorBy === 'category') {
        // The most common category on the point; a tie goes to the more notable.
        const tally = {};
        for (const h of hs) tally[h.category] = (tally[h.category] || 0) + 1;
        const cat = Object.keys(tally).sort((a, b) => tally[b] - tally[a]
          || CATEGORY_RANK.indexOf(a) - CATEGORY_RANK.indexOf(b))[0];
        css = SERVICE_COLORS[cat] || SERVICE_COLORS.other;
      } else {
        css = risky ? '#ff2d55' : '#00e5ff';
      }
      const color = Cesium.Color.fromCssColorString(css);
      const record = n === 1 ? hs[0] : {
        kind: 'place', lat: hs[0].lat, lon: hs[0].lon,
        city: hs[0].city, country: hs[0].country, hosts: hs,
      };
      const size = n === 1 ? (risky ? 11 : 7) : Math.min(34, Math.round(12 + 5 * Math.log2(n)));

      this.source.entities.add({
        // Stable per point, so a redraw as lookups land keeps the selection.
        id: `shodan:${key}`,
        position: Cesium.Cartesian3.fromDegrees(hs[0].lon, hs[0].lat, 0),
        point: {
          pixelSize: size,
          color: color.withAlpha(n > 1 ? 0.55 : 0.85),
          outlineColor: color,
          outlineWidth: risky ? 2 : 1,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e3, 1.6, 6e5, 0.5),
        },
        label: n > 1 ? {
          text: String(n),
          font: '11px "JetBrains Mono", monospace',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e3, 1.3, 6e5, 0.6),
        } : undefined,
        properties: { layer: 'shodan', record },
      });
    }

    this.byCategory = byCategory;
    this.vulnerable = vulnerable;
    this.places = places.size;
    return machines.size;
  }

  /**
   * Legend rows: machines drawn per category and, where the count endpoint
   * answered, services in the whole area per category.
   */
  categoryLegend() {
    const area = this.area?.byCategory || {};
    const drawn = this.byCategory || {};
    return [...new Set([...Object.keys(drawn), ...Object.keys(area)])]
      .map((cat) => ({ cat, n: drawn[cat] || 0, area: area[cat] ?? null, color: SERVICE_COLORS[cat] || SERVICE_COLORS.other }))
      .sort((a, b) => (b.area ?? -1) - (a.area ?? -1) || b.n - a.n);
  }

  /* ---------------- detail ---------------- */

  detail(rec) {
    if (rec?.kind === 'place') return this.placeDetail(rec);
    return this.hostDetail(rec?.kind === 'host' ? rec : this.asMachine(rec || {}));
  }

  hostDetail(h) {
    this.describeMachine(h);
    const info = h.info;
    const vulnList = h.vulns.length
      ? `<div class="vulns">${h.vulns.slice(0, 24)
          .map((v) => `<a href="https://nvd.nist.gov/vuln/detail/${encodeURIComponent(v)}"
                          target="_blank" rel="noopener">${esc(v)}</a>`).join('')}</div>`
      : '';
    const seen = (h.matches || []).map((m) => m.timestamp).filter(Boolean).sort().pop();
    return {
      kind: 'SHODAN HOST',
      title: h.ip,
      accent: h.vulns.length ? '#ff2d55' : '#00e5ff',
      html: `
        <table>${rows([
          ['Organisation', info?.org || h.org],
          ['ASN', info?.asn || h.asn],
          ['OS', info?.os || h.os],
          ['Location', [h.city, h.country].filter(Boolean).join(', ')],
          ['Hostnames', info?.hostnames?.length ? info.hostnames : h.hostnames],
          ['Tags', info?.tags?.length ? info.tags : h.tags],
          ['Open ports', h.ports.join(', ')],
          ['Last seen', (info?.lastUpdate || seen)?.replace('T', ' ').slice(0, 19)],
        ])}</table>
        ${h.vulns.length ? `<h4>${h.vulns.length} known CVE${h.vulns.length > 1 ? 's' : ''}</h4>${vulnList}` : ''}
        <div data-slot="ports">${this.servicesHtml(h)}</div>
        <div data-slot="enrich"><p class="hint pending">Checking reputation…</p></div>
        <a class="ext" href="https://www.shodan.io/host/${encodeURIComponent(h.ip)}"
           target="_blank" rel="noopener">Open in Shodan ↗</a>`,
    };
  }

  /** The services list: every port once looked up, the matched ones until then. */
  servicesHtml(h) {
    const info = h.info;
    const services = info ? info.services : (h.matches || []);
    const plural = (n) => (n === 1 ? '' : 's');
    let head;
    if (info) {
      head = `<h4>${info.servicesTotal} service${plural(info.servicesTotal)} on this machine</h4>`
        + (info.servicesTotal > services.length
          ? `<p class="hint">The ${services.length} lowest ports are listed.</p>` : '');
    } else if (h.lookedUp) {
      head = `<h4>Matched service${plural(services.length)}</h4>
        <p class="hint">Shodan holds nothing more on this address than the area search returned.</p>`;
    } else if (this.aboveLimit() && this.lookupsOn) {
      head = `<h4>Matched service${plural(services.length)}</h4>
        <p class="hint">Every port on this machine is looked up with the camera below
          ${Math.round(SHODAN_MAX_ALTITUDE_M / 1000)} km. Zoom in to fetch them.</p>`;
    } else {
      const waiting = this.lookupsOn && !globalThis.OP_DEMO;
      head = `<h4>Matched service${plural(services.length)}</h4>
        <p class="hint${waiting ? ' pending' : ''}">${waiting
          ? 'Looking up every port Shodan has on this machine…'
          : 'Only the services the area search matched are known.'}</p>`;
    }
    const items = services.map((v) => {
      const what = [v.product, v.version].filter(Boolean).join(' ') || '—';
      const cves = v.vulns?.length ? ` <span class="svc-cve">${v.vulns.length} CVE${plural(v.vulns.length)}</span>` : '';
      return `<details class="svc"><summary><b>${esc(`${v.port}/${v.transport || 'tcp'}`)}</b> ${esc(what)}
        <span class="svc-cat">${esc(v.category || 'other')}</span>${cves}</summary>${
        v.banner ? `<pre>${esc(v.banner)}</pre>` : '<p class="hint">No banner.</p>'}</details>`;
    }).join('');
    return `${head}<div class="svc-list">${items}</div>`;
  }

  placeDetail(p) {
    const hosts = p.hosts.map((h) => this.describeMachine(h))
      .sort((a, b) => (b.vulns.length > 0) - (a.vulns.length > 0) || b.ports.length - a.ports.length);
    const n = hosts.length;
    const risky = hosts.filter((h) => h.vulns.length).length;
    const shown = hosts.slice(0, 200);
    const items = shown.map((h) => `<li><button type="button" class="host-pick" data-ip="${esc(h.ip)}">${esc(h.ip)}</button>
        <span class="hl-meta">${esc([h.info?.org || h.org, `${h.ports.length} port${h.ports.length === 1 ? '' : 's'}`, h.category]
          .filter(Boolean).join(' · '))}</span>${h.vulns.length ? ' <span class="svc-cve">CVE</span>' : ''}</li>`).join('');
    return {
      kind: 'SHODAN LOCATION',
      title: `${n} machines`,
      accent: risky ? '#ff2d55' : '#00e5ff',
      html: `
        <p class="hint">Shodan places these ${n} addresses on the same point. That is usually the
          registered location of a city, an ISP or a hosting provider, not where each machine sits.</p>
        <table>${rows([
          ['Location', [p.city, p.country].filter(Boolean).join(', ')],
          ['With known CVEs', String(risky)],
        ])}</table>
        <h4>Machines</h4>
        <ul class="host-list">${items}</ul>
        ${n > shown.length ? `<p class="hint">The first ${shown.length} of ${n} are listed.</p>` : ''}`,
    };
  }

  /** Cross-reference the host against GreyNoise and abuse.ch, and fetch every port it has. */
  async enrich(rec, root) {
    // Re-query rather than reuse a captured node: see FlightLayer.enrich.
    const seq = ++this.enrichSeq;
    if (rec?.kind === 'place') {
      // Each machine in the list opens its own panel.
      for (const b of root.querySelectorAll?.('.host-pick') || []) {
        b.addEventListener('click', () => {
          const h = rec.hosts.find((x) => x.ip === b.getAttribute('data-ip'));
          if (h) this.openRecord?.(h);
        });
      }
      return;
    }
    const h = rec?.kind === 'host' ? rec : this.asMachine(rec || {});
    const tasks = [enrichHost(h.ip, () =>
      (this.enrichSeq === seq ? root.querySelector('[data-slot="enrich"]') : null))];
    if (h.ip && !this.hosts.has(h.ip) && !globalThis.OP_DEMO && !this.aboveLimit()) {
      const slot = () => (this.enrichSeq === seq ? root.querySelector('[data-slot="ports"]') : null);
      tasks.push(this.lookupNow(h.ip)
        .then(() => {
          const s = slot();
          if (s) s.innerHTML = this.servicesHtml(this.describeMachine(h));
        })
        .catch((e) => {
          const s = slot();
          const hint = s?.querySelector?.('.pending');
          if (hint) { hint.classList.remove('pending'); hint.textContent = `Port lookup failed: ${e.message}`; }
        }));
    }
    await Promise.all(tasks);
  }
}

const SERVICE_COLORS = {
  web: '#4cc9f0', remote: '#ff9f1c', database: '#c77dff', ics: '#ff2d55',
  camera: '#00d9a3', mail: '#f9c74f', file: '#90be6d', network: '#f72585',
  infra: '#8ac6ff', other: '#8b949e',
};

/* ================================================================== */
/* FLIGHTS — live ADS-B via OpenSky                                    */
/* ================================================================== */

export class FlightLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'flights', 'Live aircraft');
    this.wideArea = true;
    this.showLabels = true;
    this.showTrails = true;
    // Only contacts the aggregator's database flags as military.
    this.militaryOnly = false;
    this.feed = null;
    this.problems = {};
    this.trails = new Map();   // icao24 -> { pos: Cartesian3[], at: number[] }
    this.trailMaxAgeMs = TRAIL_MAX_AGE_MS;   // aircraft.trails in cache.conf
    // Dead-reckoning anchors: icao24 -> the last reported fix plus the motion
    // to carry it forward with. See deadReckon().
    this.dr = new Map();
    // Reused per-contact buffers for the drawn trail. See trailWithHead().
    this._trailBuf = new Map();
    this.authenticated = false;
    // How often the feed itself updates; the poll interval follows this
    // rather than a hard-coded number, so they cannot drift apart.
    this.resolutionSec = 10;
    this.dropped = 0;
    // Route geometry lives in its own source so clearing a selected flight's
    // route never disturbs the live aircraft entities.
    this.routeSource = new Cesium.CustomDataSource('flight-routes');
    viewer.dataSources.add(this.routeSource);
  }

  setEnabled(on) {
    super.setEnabled(on);
    this.routeSource.show = on;
    if (!on) this.clearRoute();
  }

  clearRoute() { this.routeSource.entities.removeAll(); }

  clearCache() {
    super.clearCache();
    // Anchors and tails are per-contact state. Left behind on a flush they
    // would keep extrapolating aircraft that are no longer drawn.
    this.dr.clear();
    this.trails.clear();
    this._trailBuf.clear();
  }

  /**
   * The reported track, with the aircraft's current position on the end.
   *
   * The trail is a history of real fixes and stays that way — those are
   * ground truth and are not extrapolated. But the aircraft is drawn at its
   * dead-reckoned position, which is ahead of the last fix by however stale
   * that fix was plus however long ago it arrived. Ending the line at the
   * last fix therefore left the tail floating behind the aircraft, detached
   * by anything up to a few kilometres — which is what "the trails don't
   * work" looked like. Where it has been includes where it is.
   *
   * The scratch array is reused: this runs for every aircraft on every frame,
   * and at a few hundred contacts a fresh array each time is a lot of garbage
   * for no gain.
   */
  trailWithHead(id) {
    const t = this.trails.get(id);
    if (!t || !t.pos.length) return EMPTY_TRAIL;

    // Trimmed here rather than at poll time: this runs every frame, so a
    // segment disappears when it actually reaches the age limit instead of at
    // the next fetch, which could be seven seconds later or — with the feed
    // paused — never. The loop almost always does nothing.
    const cutoff = Date.now() - this.trailMaxAgeMs;
    let drop = 0;
    while (drop < t.at.length && t.at[drop] < cutoff) drop++;
    if (drop) { t.pos.splice(0, drop); t.at.splice(0, drop); }
    if (!t.pos.length) return EMPTY_TRAIL;

    const head = this.deadReckon(id);
    const last = t.pos[t.pos.length - 1];
    // A contact that is not moving sits on its last fix; a zero-length final
    // segment there is just noise for the tessellator.
    if (last && Cesium.Cartesian3.distance(last, head) < 1) return t.pos;

    let buf = this._trailBuf.get(id);
    if (!buf || buf.length !== t.pos.length + 1) {
      buf = new Array(t.pos.length + 1);
      this._trailBuf.set(id, buf);
    }
    for (let i = 0; i < t.pos.length; i++) buf[i] = t.pos[i];
    buf[t.pos.length] = head;
    return buf;
  }

  /**
   * Where an aircraft is *now*, carried forward from its last reported fix.
   *
   * Reported: "planes are not moving at all". They were — the layer was
   * healthy, the feed live, 33 of 40 contacts changed position between
   * samples. They moved in eight-second hops, because that is how often the
   * poll ran, and an icon that sits still and then teleports does not read as
   * movement. Tying the picture to the poll interval was the mistake: it also
   * meant every saving on API spend had to be paid for in apparent frames.
   *
   * So position is a function of time instead. The report is the anchor and
   * the aircraft's own velocity and heading carry it between polls, which the
   * next poll then corrects. Motion is continuous at frame rate however
   * slowly the feed is being asked.
   *
   * What it will not do is invent. A contact on the ground, one with no
   * velocity, or one already stale when it arrived is left exactly where it
   * was reported, and extrapolation stops after DR_MAX_SEC rather than flying
   * a lost contact off across the map.
   */
  deadReckon(id) {
    const a = this.dr.get(id);
    if (!a) return Cesium.Cartesian3.fromDegrees(0, 0, 0);
    if (!a.move) return a.fix;

    // Two different clocks, and folding them together froze contacts.
    //
    // `ageSec` is how stale the fix already was when it arrived, and it is a
    // real offset: a 30-second-old report genuinely is 30 seconds behind, so
    // it is added. DR_MAX_SEC bounds something else — how long we keep
    // extrapolating *after the last report*, so a contact that has dropped
    // out comes to a halt. Capping the sum meant a fix that arrived 45s stale
    // was pinned at the ceiling from its very first frame and never moved
    // again, which was 23 of 325 aircraft on the running install.
    const since = Math.min(DR_MAX_SEC, (Date.now() - a.atMs) / 1000);
    const dt = since + a.ageSec;
    if (dt <= 0) return a.fix;

    const [lat, lon] = offsetLatLon(a.lat, a.lon, a.heading, a.velocity * dt);
    const alt = Math.max(0, a.alt + (a.verticalRate || 0) * dt);
    return Cesium.Cartesian3.fromDegrees(lon, lat, alt);
  }

  async load({ bbox }) {
    const data = await this.fetch('/api/flights', { bbox });
    // The server works out how often to ask from what is left of the daily
    // credit bucket; the poll timer follows it rather than a constant.
    this.pollSec = data.pollSec || (data.resolutionSec || 10) + 1;
    this.credits = data.credits ?? null;
    this.creditFloor = data.creditFloor ?? null;
    this.coveredBbox = data.covered || null;
    this.authenticated = data.authenticated;
    this.feed = data.feed || null;
    this.problems = data.problems || {};

    const live = new Set();
    const shown = this.militaryOnly ? data.aircraft.filter((a) => a.military) : data.aircraft;

    for (const a of shown) {
      live.add(a.icao24);
      const alt = a.onGround ? 0 : (a.altitude || 0);
      const pos = Cesium.Cartesian3.fromDegrees(a.lon, a.lat, alt);

      // Re-anchor the dead reckoning on every report, so the extrapolation is
      // corrected by each poll rather than compounded. `move` is the
      // judgement about whether this contact may be carried forward at all.
      this.dr.set(a.icao24, {
        fix: pos,
        lat: a.lat, lon: a.lon, alt,
        heading: a.heading || 0,
        velocity: a.velocity || 0,
        verticalRate: a.onGround ? 0 : (a.verticalRate || 0),
        ageSec: a.ageSec || 0,
        atMs: Date.now(),
        move: !a.onGround && (a.velocity || 0) > 1 && (a.ageSec ?? 0) < 60,
      });

      // Keep a short position history so aircraft draw a tail. Each fix is
      // stamped, because the trail is trimmed by age rather than by count.
      if (this.showTrails) {
        let t = this.trails.get(a.icao24);
        if (!t) { t = { pos: [], at: [] }; this.trails.set(a.icao24, t); }
        const last = t.pos[t.pos.length - 1];
        if (!last || Cesium.Cartesian3.distance(last, pos) > 30) {
          t.pos.push(pos);
          t.at.push(Date.now());
        }
        // The count ceiling is only a backstop; age is what governs. It is
        // sized so the configured age fits at the fastest poll.
        const maxPoints = Math.min(TRAIL_MAX_POINTS, Math.ceil(this.trailMaxAgeMs / TRAIL_MIN_POLL_MS) + 2);
        while (t.pos.length > maxPoints) { t.pos.shift(); t.at.shift(); }
      }

      const emergency = !!a.alert;
      const climbing = (a.verticalRate || 0) > 1.5;
      const descending = (a.verticalRate || 0) < -1.5;
      const tint = emergency ? '#ff2d55'
        : a.military ? '#c77dff'
        : a.onGround ? '#8b949e'
        : climbing ? '#7ee787'
        : descending ? '#ffa657'
        : '#58d3ff';

      let ent = this.source.entities.getById(a.icao24);
      if (!ent) {
        ent = this.source.entities.add({
          id: a.icao24,
          // Not the fix itself: a callback, re-read every frame, so the
          // aircraft glides between polls instead of teleporting on each one.
          //
          // CallbackPositionProperty, not CallbackProperty. `entity.position`
          // has to be a PositionProperty — the renderer asks it for
          // getValueInReferenceFrame, which a plain CallbackProperty does not
          // implement. Assigning one leaves the entity drawn at whatever it
          // first picked up and never updated again, while getValue() keeps
          // returning correct, moving coordinates to anyone who asks from JS.
          // That is exactly how this was missed: the property was verified,
          // the renderer was not.
          position: positionCallback(() => this.deadReckon(a.icao24)),
          billboard: {
            image: planeSprite(tint),
            width: 26,
            height: 26,
            rotation: 0,
            alignedAxis: Cesium.Cartesian3.ZERO,
            disableDepthTestDistance: DEPTH_FREE_M,
            scaleByDistance: new Cesium.NearFarScalar(1e4, 1.3, 1.2e6, 0.45),
          },
          label: {
            text: '',
            font: '600 11px "JetBrains Mono", ui-monospace, monospace',
            fillColor: Cesium.Color.fromCssColorString(tint),
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            outlineColor: Cesium.Color.BLACK.withAlpha(0.85),
            outlineWidth: 3,
            pixelOffset: new Cesium.Cartesian2(16, -14),
            horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
            disableDepthTestDistance: DEPTH_FREE_M,
            distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 9e5),
          },
          polyline: {
            positions: new Cesium.CallbackProperty(
              () => this.trailWithHead(a.icao24), false),
            width: 1.5,
            material: new Cesium.PolylineGlowMaterialProperty({
              glowPower: 0.22,
              color: Cesium.Color.fromCssColorString(tint).withAlpha(0.55),
            }),
            arcType: Cesium.ArcType.NONE,
          },
        });
      }
      // Nothing to reassign on an existing entity — the callback already
      // reads the anchor that was just updated above.

      ent.billboard.image = planeSprite(tint);
      ent.billboard.rotation = Cesium.Math.toRadians(-(a.heading || 0));
      ent.billboard.alignedAxis = Cesium.Cartesian3.ZERO;
      ent.polyline.show = this.showTrails;

      const ftLabel = a.altitude ? `${Math.round(a.altitude * 3.28084 / 100) * 100}ft` : 'GND';
      const ktLabel = a.velocity ? `${Math.round(a.velocity * 1.94384)}kt` : '';
      ent.label.show = this.showLabels;
      ent.label.text = `${a.callsign || a.icao24.toUpperCase()}${a.military ? ' · MIL' : ''}\n${ftLabel} ${ktLabel}`
        + (emergency ? `\n⚠ ${a.alert}` : '');
      ent.label.fillColor = Cesium.Color.fromCssColorString(tint);
      ent.properties = new Cesium.PropertyBag({ layer: 'flights', record: a });
    }

    // Retire contacts that dropped out of the box.
    for (const ent of [...this.source.entities.values]) {
      if (!live.has(ent.id)) {
        this.source.entities.remove(ent);
        this.trails.delete(ent.id);
        this.dr.delete(ent.id);
        this._trailBuf.delete(ent.id);
      }
    }

    this.count = shown.length;
    this.military = data.aircraft.filter((a) => a.military).length;
    this.resolutionSec = data.resolutionSec || this.resolutionSec;
    this.dropped = data.dropped || 0;
  }

  detail(rec) {
    const fpm = rec.verticalRate ? Math.round(rec.verticalRate * 196.85) : 0;
    const integrity = rec.nic != null || rec.nacp != null
      ? `NIC ${rec.nic ?? '?'} · NACp ${rec.nacp ?? '?'}${(rec.nic != null && rec.nic < 7) || (rec.nacp != null && rec.nacp < 8) ? ' — degraded, possible GNSS interference' : ''}`
      : null;
    return {
      kind: rec.military ? 'AIR CONTACT · MILITARY' : 'AIR CONTACT',
      title: rec.callsign || rec.icao24.toUpperCase(),
      accent: rec.alert ? '#ff2d55' : rec.military ? '#c77dff' : '#58d3ff',
      html: `
        ${rec.alert ? `<div class="alarm">SQUAWK ${rec.squawk} — ${esc(rec.alert)}</div>` : ''}
        <div data-slot="routehead"></div>
        <div data-slot="photo"></div>
        <div data-slot="inset"></div>
        <table>${rows([
          ['ICAO24', rec.icao24.toUpperCase()],
          ['Registration', rec.registration],
          ['Type', [rec.aircraftType, rec.typeDescription].filter(Boolean).join(' · ') || null],
          ['Registered', rec.country],
          ['Category', rec.category],
          ['Military', rec.military ? 'yes (aggregator database flag)' : null],
          ['Privacy list', rec.privacyBlocked ? 'LADD / PIA — hidden on filtered trackers' : null],
          ['Position', `${rec.lat.toFixed(4)}, ${rec.lon.toFixed(4)}`],
          ['Altitude', rec.onGround ? 'on ground'
            : `${Math.round((rec.altitude || 0) * 3.28084).toLocaleString()} ft`],
          ['Ground speed', rec.velocity ? `${Math.round(rec.velocity * 1.94384)} kt` : null],
          ['Track', rec.heading != null ? `${Math.round(rec.heading)}°` : null],
          ['Vertical rate', fpm ? `${fpm > 0 ? '+' : ''}${fpm.toLocaleString()} fpm` : 'level'],
          ['Squawk', rec.squawk],
          ['Special ident', rec.spi ? 'yes' : null],
          // Worth showing: a contact can be in the feed but not recently
          // heard from, and then its position is a memory, not a fix.
          ['Position age', rec.ageSec == null ? 'unknown'
            : rec.ageSec < 10 ? 'live' : `${rec.ageSec}s ago`],
          ['Nav integrity', integrity],
          ['Heard by', Array.isArray(rec.sources) ? rec.sources.join(', ') + (rec.mlat ? ' (MLAT)' : '') : null],
        ])}</table>
        <div data-slot="route"><p class="hint pending">Looking up route and airframe…</p></div>
        <a class="ext" href="https://globe.adsbexchange.com/?icao=${encodeURIComponent(rec.icao24)}"
           target="_blank" rel="noopener">Track on ADS-B Exchange ↗</a>`,
    };
  }

  /**
   * Called after the detail panel renders. Resolves the callsign to its
   * scheduled origin/destination and the hex to an airframe, fills the
   * placeholder, and draws the route on the globe.
   */
  async enrich(rec, root) {
    // The panel is re-rendered on every pick, so the placeholder captured now
    // may be a detached node by the time the round-trip lands — writing to it
    // would silently do nothing and leave "Looking up…" on screen forever.
    // Re-query the live slot after the await instead, and only write if this
    // call is still the most recent one.
    const seq = ++this.enrichSeq;
    const liveSlot = () => (this.enrichSeq === seq ? root.querySelector('[data-slot="route"]') : null);
    const photoSlot = () => (this.enrichSeq === seq ? root.querySelector('[data-slot="photo"]') : null);
    const headSlot = () => (this.enrichSeq === seq ? root.querySelector('[data-slot="routehead"]') : null);

    this.clearRoute();

    let routeRes, acRes;
    try {
      [routeRes, acRes] = await Promise.allSettled([
        // The schedule is looked up live on every pick.
        //
        // It is the one thing in this panel that changes between legs: a
        // callsign is a service on a given day, and a stored answer for one
        // has already shown yesterday's route for today's aircraft. A pick is
        // a deliberate act on a single flight, so it is worth the round trip
        // to be certain — and adsbdb is free and unmetered.
        //
        // The fetch still writes through the server's cache, so a pick also
        // corrects whatever stale answer was stored for that callsign.
        //
        // The airframe is keyed by the aircraft's own hex and does not change,
        // so it is served from cache as normal.
        rec.callsign
          ? api('/api/route', { callsign: rec.callsign, fresh: 1 })
          : Promise.resolve(null),
        api('/api/aircraft', { icao24: rec.icao24 }),
      ]);
    } catch (e) {
      const s = liveSlot();
      if (s) s.innerHTML = `<p class="hint">Lookup failed: ${esc(e.message)}</p>`;
      return;
    }

    const route = routeRes.status === 'fulfilled' ? routeRes.value : null;
    const ac = acRes.status === 'fulfilled' ? acRes.value : null;
    const slot = liveSlot();
    if (!slot) return;

    const parts = [];

    if (ac?.known) {
      parts.push(`<h4>Airframe</h4><table>${rows([
        ['Registration', ac.registration],
        ['Type', ac.type],
        ['ICAO type', ac.icaoType],
        ['Manufacturer', ac.manufacturer],
        ['Operator', ac.owner],
        ['Registered in', ac.ownerCountry],
      ])}</table>`);
      // The photo leads the panel rather than sitting under the airframe
      // table, so it is the first thing seen on a pick.
      const ps = photoSlot();
      const full = safeUrl(ac.photo);
      const thumb = safeUrl(ac.photoThumb);
      if (full && ps) {
        // Thumbnail first, as it arrives at once; the full-size photo
        // replaces it when it has loaded, and if it never does the thumbnail
        // stays rather than the slot going blank.
        const first = thumb && thumb !== full ? thumb : full;
        ps.innerHTML = `<img class="cam" src="${esc(first)}" alt="aircraft" data-hide-on-error>`;
        if (first !== full && typeof Image === 'function') {
          const img = ps.querySelector('img');
          const pre = new Image();
          pre.onload = () => { if (img?.isConnected !== false) img.src = full; };
          pre.src = full;
        }
      }
    }

    if (route?.known && route.origin && route.destination) {
      const o = route.origin;
      const d = route.destination;
      // Origin → destination leads the panel, above the photo and map: it is
      // the first question asked of any airliner. The full detail stays below.
      const head = headSlot();
      if (head) {
        head.innerHTML = `
        <div class="route">
          <div class="ap"><b>${esc(o.iata || o.icao || '???')}</b>
            <span>${esc(o.city || o.name || '')}</span></div>
          <div class="arrow">→</div>
          <div class="ap"><b>${esc(d.iata || d.icao || '???')}</b>
            <span>${esc(d.city || d.name || '')}</span></div>
        </div>`;
      }
      parts.push(`<h4>Route</h4>
        <table>${rows([
          ['Airline', route.airline?.name],
          ['Radio callsign', route.airline?.radioCallsign],
          ['IATA flight', route.callsignIata],
          ['Departs', [o.name, o.country].filter(Boolean).join(', ')],
          ['Arrives', [d.name, d.country].filter(Boolean).join(', ')],
          ['Great-circle', `${greatCircleKm(o.lat, o.lon, d.lat, d.lon).toFixed(0)} km`],
        ])}</table>`);

      const warn = routeMismatch(rec, route);
      if (warn) parts.push(`<div class="verdict warn">${esc(warn)}</div>`);

      this.drawRoute(route);
    } else if (route && !route.known) {
      parts.push('<p class="hint">No published schedule for this callsign — '
        + 'common for general aviation, military and charter traffic.</p>');
    }

    if (!parts.length) {
      // Say *why* there is nothing: an upstream that timed out reads very
      // differently to an aircraft that genuinely has no published record.
      const failed = [
        routeRes.status === 'rejected' ? `route (${routeRes.reason?.message || 'failed'})` : null,
        acRes.status === 'rejected' ? `airframe (${acRes.reason?.message || 'failed'})` : null,
      ].filter(Boolean);
      parts.push(failed.length
        ? `<p class="hint">Lookup unavailable — ${esc(failed.join('; '))}.</p>`
        : '<p class="hint">No route or airframe record found.</p>');
    }
    slot.innerHTML = parts.join('');
  }

  /**
   * Mark where a selected flight came from and where it is going.
   *
   * Endpoints only — no line between them.
   *
   * On anything longer than a short hop, route lines would cross half the
   * globe, and a flight's own track could not be told apart from where it is
   * merely supposed to be going. Marking the two airports says the same thing without drawing
   * over everything else, and the panel gives the great-circle distance as a
   * number.
   */
  drawRoute(route) {
    const { origin: o, destination: d } = route;

    for (const [ap, label, color] of [[o, 'DEP', '#7ee787'], [d, 'ARR', '#ff9f1c']]) {
      this.routeSource.entities.add({
        position: Cesium.Cartesian3.fromDegrees(ap.lon, ap.lat, 0),
        point: {
          pixelSize: 11,
          color: Cesium.Color.fromCssColorString(color).withAlpha(0.9),
          outlineColor: Cesium.Color.fromCssColorString(color),
          outlineWidth: 2,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        },
        label: {
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          text: `${label} ${ap.iata || ap.icao || ''}\n${ap.city || ''}`,
          font: '600 12px "JetBrains Mono", ui-monospace, monospace',
          fillColor: Cesium.Color.fromCssColorString(color),
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          outlineColor: Cesium.Color.BLACK.withAlpha(0.85),
          outlineWidth: 3,
          pixelOffset: new Cesium.Cartesian2(0, -22),
          disableDepthTestDistance: DEPTH_FREE_M,
        },
      });
    }
  }
}

/**
 * Does this schedule plausibly belong to the aircraft in front of us?
 *
 * A callsign is reused across days and legs, so a lookup can hand back a real
 * route that is simply not the flight being watched — and it looks completely
 * authoritative on screen. The aircraft's own position is the check: a
 * contact descending over New York does not belong to a route ending in San
 * Jose, and sitting on top of the route's *origin* while low is the signature
 * of yesterday's leg, or the return one.
 *
 * Returns a sentence to show, or null when nothing looks wrong. Deliberately
 * conservative: this warns, it does not hide the data.
 */
function routeMismatch(rec, route) {
  const o = route?.origin;
  const d = route?.destination;
  if (!o || !d || !Number.isFinite(rec?.lat) || !Number.isFinite(rec?.lon)) return null;
  if (!Number.isFinite(o.lat) || !Number.isFinite(d.lat)) return null;

  const toOrigin = greatCircleKm(rec.lat, rec.lon, o.lat, o.lon);
  const toDest = greatCircleKm(rec.lat, rec.lon, d.lat, d.lon);
  const leg = greatCircleKm(o.lat, o.lon, d.lat, d.lon);

  // Only meaningful for a real city pair; circuits and short hops say little.
  if (leg < 150) return null;

  const lowAndSlow = !rec.onGround && (rec.altitude ?? 0) < 3000;
  if (!lowAndSlow && !rec.onGround) return null;

  if (toOrigin < 50 && toDest > 300) {
    return `This aircraft is on the ground or in approach at ${o.iata || o.icao || 'the origin'}, `
      + `not ${d.iata || d.icao || 'the destination'}. Callsigns are reused between legs and `
      + 'days, so this is most likely a different leg\u2019s schedule rather than this flight\u2019s.';
  }
  if (toDest > 300 && toOrigin > 300) {
    return `This aircraft is low but ${Math.round(toDest)} km from ${d.iata || d.icao || 'the destination'} `
      + `and ${Math.round(toOrigin)} km from ${o.iata || o.icao || 'the origin'}, so this schedule `
      + 'probably belongs to a different flight with the same callsign.';
  }
  return null;
}

function greatCircleKm(lat1, lon1, lat2, lon2) {
  const r = (d) => (d * Math.PI) / 180;
  const dLat = r(lat2 - lat1);
  const dLon = r(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

let spriteCache = new Map();
function planeSprite(color) {
  if (spriteCache.has(color)) return spriteCache.get(color);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
    <path d="M16 2 L19 13 L30 18 L30 21 L19 18.5 L18.2 26 L22 29 L22 30.5 L16 29 L10 30.5
             L10 29 L13.8 26 L13 18.5 L2 21 L2 18 L13 13 Z"
          fill="${color}" stroke="rgba(0,0,0,.65)" stroke-width="1"/></svg>`;
  const uri = `data:image/svg+xml;base64,${btoa(svg)}`;
  spriteCache.set(color, uri);
  return uri;
}

/* ================================================================== */
/* SATELLITES — SGP4 propagation from CelesTrak elements               */
/* ================================================================== */

export class SatelliteLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'satellites', 'Orbital assets');
    this.group = 'stations';
    this.limit = 250;
    this.records = [];
    this.satrecs = [];
    this.points = null;
    this.orbit = null;
    this.selectedIdx = -1;
    this.showFootprint = true;
    // Orbits are propagated from elements, not queried for the view, so the
    // altitude gate does not apply — and this is the layer you actually want
    // when you are looking down from 400km.
    this.viewportBound = false;
    this.stale = false;
    this.elementsAt = null;
  }

  async load() {
    if (typeof satellite === 'undefined') {
      throw new Error('satellite.js not loaded — check the server console');
    }
    const data = await this.fetch('/api/satellites', { group: this.group, limit: this.limit });

    this.clear();
    if (this.points) { this.viewer.scene.primitives.remove(this.points); this.points = null; }
    this.records = [];
    this.satrecs = [];

    for (const s of data.satellites) {
      let rec;
      try { rec = satellite.twoline2satrec(s.tle1, s.tle2); } catch { continue; }
      if (!rec || rec.error) continue;
      this.satrecs.push(rec);
      this.records.push(s);
    }

    // A PointPrimitiveCollection keeps a few thousand objects at 60fps in a
    // way that individual entities would not.
    this.points = this.viewer.scene.primitives.add(new Cesium.PointPrimitiveCollection());
    for (const s of this.records) {
      this.points.add({
        position: Cesium.Cartesian3.ZERO,
        pixelSize: 5,
        color: orbitColor(s),
        outlineColor: Cesium.Color.BLACK.withAlpha(0.5),
        outlineWidth: 1,
        id: { layer: 'satellites', record: s },
      });
    }
    this.points.show = this.enabled;
    this.count = this.records.length;
    this.groupLabel = data.label;
    // CelesTrak declines to re-send a group it has not regenerated, so these
    // elements may have come off the local copy. They are still the current
    // ones — the refusal is how CelesTrak says so — but worth showing.
    this.stale = !!data.stale;
    this.elementsAt = data.elementsAt || null;
    // 'spacetrack' when CelesTrak could not answer and the server fell back.
    this.elementsSource = data.source || 'celestrak';
    this.approximate = !!data.approximate;
    this.tick(Cesium.JulianDate.now());
  }

  setEnabled(on) {
    super.setEnabled(on);
    if (this.points) this.points.show = on;
    if (!on && this.orbit) { this.source.entities.remove(this.orbit); this.orbit = null; }
  }

  /** Propagate every element set to `time` and move its point. */
  tick(julian) {
    if (!this.points || !this.enabled || !this.satrecs.length) return;
    const date = Cesium.JulianDate.toDate(julian);
    const gmst = satellite.gstime(date);

    for (let i = 0; i < this.satrecs.length; i++) {
      const pv = satellite.propagate(this.satrecs[i], date);
      const p = this.points.get(i);
      if (!pv || !pv.position) { p.show = false; continue; }
      const geo = satellite.eciToGeodetic(pv.position, gmst);
      const lat = satellite.degreesLat(geo.latitude);
      const lon = satellite.degreesLong(geo.longitude);
      const h = geo.height * 1000;
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(h)) {
        p.show = false; continue;
      }
      p.show = true;
      p.position = Cesium.Cartesian3.fromDegrees(lon, lat, h);
      this.records[i].live = { lat, lon, altKm: geo.height };
    }
  }

  /** Draw one full revolution as a ground-relative polyline. */
  showOrbit(record) {
    const idx = this.records.indexOf(record);
    if (idx < 0) return;
    if (this.orbit) this.source.entities.remove(this.orbit);

    const rec = this.satrecs[idx];
    const periodMin = (2 * Math.PI) / rec.no;   // minutes per revolution
    const now = Cesium.JulianDate.toDate(this.viewer.clock.currentTime);
    const pts = [];
    const steps = 240;

    for (let i = 0; i <= steps; i++) {
      const t = new Date(now.getTime() + (i / steps) * periodMin * 60_000);
      const pv = satellite.propagate(rec, t);
      if (!pv?.position) continue;
      const geo = satellite.eciToGeodetic(pv.position, satellite.gstime(t));
      const lat = satellite.degreesLat(geo.latitude);
      const lon = satellite.degreesLong(geo.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      pts.push(Cesium.Cartesian3.fromDegrees(lon, lat, geo.height * 1000));
    }

    this.orbit = this.source.entities.add({
      polyline: {
        positions: pts,
        width: 2,
        arcType: Cesium.ArcType.NONE,
        material: new Cesium.PolylineGlowMaterialProperty({
          glowPower: 0.25,
          color: Cesium.Color.fromCssColorString('#ffd166').withAlpha(0.75),
        }),
      },
    });
    return periodMin;
  }

  detail(rec) {
    const live = rec.live || {};
    const periodMin = rec.meanMotion ? 1440 / rec.meanMotion : null;
    const period = this.showOrbit(rec) ?? periodMin;
    // Circular-orbit ground velocity from altitude.
    const r = 6371 + (live.altKm || 0);
    const v = Math.sqrt(398600.4418 / r);

    return {
      kind: 'ORBITAL ASSET',
      title: rec.name,
      accent: '#ffd166',
      html: `
        <table>${rows([
          ['NORAD ID', rec.norad],
          ['Int’l designator', rec.intlDes],
          ['Sub-point', live.lat != null
            ? `${live.lat.toFixed(3)}, ${live.lon.toFixed(3)}` : null],
          ['Altitude', live.altKm != null ? `${live.altKm.toFixed(1)} km` : null],
          ['Orbital velocity', `${v.toFixed(2)} km/s`],
          ['Period', period ? `${period.toFixed(1)} min` : null],
          ['Inclination', `${rec.inclination.toFixed(2)}°`],
          ['Eccentricity', rec.eccentricity.toFixed(6)],
          ['RAAN', `${rec.raan.toFixed(2)}°`],
          ['Revolutions', rec.revNum?.toLocaleString()],
          ['Classification', rec.classification === 'U' ? 'Unclassified' : rec.classification],
        ])}</table>
        <p class="hint">Ground track for one revolution is drawn on the globe.</p>
        <a class="ext" href="https://celestrak.org/satcat/table-satcat.php?CATNR=${rec.norad}"
           target="_blank" rel="noopener">CelesTrak SATCAT ↗</a>`,
    };
  }
}

function orbitColor(s) {
  const n = s.meanMotion || 15;
  if (n > 14.5) return Cesium.Color.fromCssColorString('#ffd166');  // LEO
  if (n > 2.5) return Cesium.Color.fromCssColorString('#4cc9f0');   // MEO
  return Cesium.Color.fromCssColorString('#c77dff');                // GEO / HEO
}

/* ================================================================== */
/* OVERPASS — OSM infrastructure                                       */
/* ================================================================== */

// The server's VIEW_CELL_DEG.overpass. Tiles must sit on the same grid, or
// each request would straddle cells and pay for its neighbours.
const OSM_CELL_DEG = 0.125;
const OSM_TILE_DEG = 0.25;     // 2 x 2 cells per request
const OSM_TILE_LIMIT = 3000;   // the most the server sends per answer
// Widest view filled tile by tile. Each tile is its own short request, so
// the browser's timeout no longer bounds this; Overpass load does.
const OSM_MAX_SPAN = 1.0;
const OSM_REDRAW_MS = 800;     // repaint at most this often while tiles arrive
const OSM_PAD = 0.25;          // margin beyond each edge of the view, as a share of its span

/* ------------------------------------------------------------------ */
/* Cameras drawn twice                                                 */
/*                                                                     */
/* A licence-plate reader mapped in OSM is a man_made=surveillance node, */
/* so the OSM layer and the ALPR layer both draw it. Where the ALPR     */
/* layer draws it with a view cone, that pin and cone say more, and the */
/* OSM pin underneath is only clutter, so the OSM layer leaves it out.  */
/* Matched by OSM id, or by position for the same camera mapped twice.  */
/* ------------------------------------------------------------------ */

// Two camera records this close are the same camera.
const SAME_SPOT_M = 2;
const spotCell = (lat, lon) => `${Math.round(lat * 1e4)},${Math.round(lon * 1e4)}`;

/** Ids and a position grid for a set of cameras, for spotTaken(). */
export function cameraSpots(cams) {
  const ids = new Set();
  const grid = new Map();
  for (const c of cams) {
    if (c?.id) ids.add(c.id);
    if (!Number.isFinite(c?.lat) || !Number.isFinite(c?.lon)) continue;
    const k = spotCell(c.lat, c.lon);
    const list = grid.get(k);
    if (list) list.push([c.lat, c.lon]); else grid.set(k, [[c.lat, c.lon]]);
  }
  return { ids, grid, size: ids.size || grid.size };
}

/** Whether a feature is the same camera as one in `spots`: same OSM id, or within SAME_SPOT_M. */
export function spotTaken(spots, f) {
  if (!spots || !f) return false;
  if (f.id && spots.ids.has(f.id)) return true;
  if (!Number.isFinite(f.lat) || !Number.isFinite(f.lon)) return false;
  const y = Math.round(f.lat * 1e4);
  const x = Math.round(f.lon * 1e4);
  const k = Math.cos((f.lat * Math.PI) / 180);
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (const [la, lo] of spots.grid.get(`${y + dy},${x + dx}`) || []) {
        const m = Math.hypot((la - f.lat) * 111_320, (lo - f.lon) * 111_320 * k);
        if (m <= SAME_SPOT_M) return true;
      }
    }
  }
  return false;
}

export class OverpassLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'overpass', 'OSM infrastructure');
    // Mapped infrastructure changes over weeks. Held for 72 hours, refreshed on demand.
    this.coverageTtlMs = INVENTORY_COVERAGE_MS;
    // The view plus 25% of its span beyond each edge: enough slack that a
    // small pan stays inside what is held. Requests are clipped to this box
    // rather than snapped out to whole tiles, which over a wide view loaded
    // thousands of features nobody could see.
    this.padFactor = OSM_PAD;
    this.accumulate = true;
    this.presets = new Set(['surveillance']);
    this.available = {};
    this.byPreset = {};
    this.labels = {};
    this.truncated = false;
    // Coverage is recorded per tile, so a dense city needs far more entries
    // than the 40 whole-view boxes other layers keep, and far more features
    // than the default store holds: evicting from ground marked as fetched
    // left holes that were never asked for again.
    this.coverMax = 600;
    this.cacheCap = 40000;
  }

  settingsSig() { return [...this.presets].sort().join(','); }

  /**
   * The box as tiles of the server's fixed grid, each clipped to the box,
   * nearest the middle first, trimmed to OSM_MAX_SPAN around the centre.
   *
   * One answer for the whole view was cut to the features nearest its
   * middle, yet the whole view was marked as fetched, so the rest of it was
   * never asked for: a dense city showed one blob and nothing pending.
   * Asking tile by tile keeps every answer small enough to arrive complete,
   * and lets coverage be claimed only for tiles that actually did.
   */
  tilesFor(bbox) {
    const p = String(bbox).split(',').map(Number);
    if (p.length !== 4 || p.some((v) => !Number.isFinite(v))) return { tiles: [], trimmed: false };
    let [s, w, n, e] = p;
    const r = (v) => Number(v.toFixed(4));
    const lat = (s + n) / 2, lon = (w + e) / 2;
    let trimmed = false;
    if (n - s > OSM_MAX_SPAN) { s = lat - OSM_MAX_SPAN / 2; n = lat + OSM_MAX_SPAN / 2; trimmed = true; }
    if (e - w > OSM_MAX_SPAN) { w = lon - OSM_MAX_SPAN / 2; e = lon + OSM_MAX_SPAN / 2; trimmed = true; }
    const t = OSM_TILE_DEG;
    const tiles = [];
    for (let ty = Math.floor(s / t); ty * t < n; ty++) {
      for (let tx = Math.floor(w / t); tx * t < e; tx++) {
        const south = r(Math.max(-85, s, ty * t)), north = r(Math.min(85, n, (ty + 1) * t));
        const west = r(Math.max(-180, w, tx * t)), east = r(Math.min(180, e, (tx + 1) * t));
        if (north <= south || east <= west) continue;
        tiles.push({ south, west, north, east, key: `${south},${west},${north},${east}` });
      }
    }
    const k = Math.cos((lat * Math.PI) / 180);
    const d = (c) => ((c.south + c.north) / 2 - lat) ** 2 + (((c.west + c.east) / 2 - lon) * k) ** 2;
    tiles.sort((a, b) => d(a) - d(b));
    return { tiles, trimmed, view: { south: s, west: w, north: n, east: e } };
  }

  /**
   * Covered when the part of every grid cell inside the view is. Checked
   * per cell because a dense tile is recorded as its cells.
   */
  isCovered(bbox) {
    const { tiles } = this.tilesFor(bbox);
    return tiles.length > 0 && tiles.every((t) => this.partCovered(t));
  }

  /** A tile or cell held whole, or as all of its cells. */
  partCovered(part) {
    if (super.isCovered(part.key)) return true;
    const cells = OverpassLayer.cellsOf(part);
    return cells.length > 1 && cells.every((c) => super.isCovered(c.key));
  }

  /** Features evicted from the store: their tiles are no longer complete. */
  onEvict(recs) {
    if (!recs.length || !this.covered?.length) return;
    this.covered = this.covered.filter((c) => !recs.some((f) =>
      f && f.lat >= c.south && f.lat <= c.north && f.lon >= c.west && f.lon <= c.east));
  }

  /** Split a (clipped) tile into the server grid cells it touches, clipped the same way. */
  static cellsOf(tile) {
    const r = (v) => Number(v.toFixed(4));
    const g = OSM_CELL_DEG;
    const out = [];
    for (let y = Math.floor(tile.south / g + 1e-9); y * g < tile.north - 1e-9; y++) {
      for (let x = Math.floor(tile.west / g + 1e-9); x * g < tile.east - 1e-9; x++) {
        const c = {
          south: r(Math.max(tile.south, y * g)), north: r(Math.min(tile.north, (y + 1) * g)),
          west: r(Math.max(tile.west, x * g)), east: r(Math.min(tile.east, (x + 1) * g)),
        };
        if (c.north <= c.south || c.east <= c.west) continue;
        c.key = `${c.south},${c.west},${c.north},${c.east}`;
        out.push(c);
      }
    }
    return out;
  }

  async load(ctx) {
    if (!this.presets.size) { this.clear(); this.count = 0; this.byPreset = {}; return; }

    const box = this.padBbox(ctx.bbox);
    this.lastFetchedBbox = box;
    this.coveredBbox = false;   // recorded per tile below
    const { tiles, trimmed } = this.tilesFor(box);
    this.trimmed = trimmed;
    let truncated = false;
    let lastDraw = 0;
    const draw = (final) => {
      if (!final && Date.now() - lastDraw < OSM_REDRAW_MS) return;
      lastDraw = Date.now();
      this.redraw();
      ctx.onStatus?.();
    };

    // Tiles one at a time, nearest the middle first: Overpass allows ~2
    // slots per IP and the server queues behind them anyway, so parallel
    // requests would only wait in line and time out together.
    // `cachedOnly` asks the server for what it already holds, in memory or
    // on disk, without queueing for Overpass.
    const fetchPart = async (part, cachedOnly = false) => {
      if (this.partCovered(part)) return;
      const d = await this.fetch('/api/overpass', {
        bbox: part.key, presets: [...this.presets].join(','), limit: OSM_TILE_LIMIT,
        ...(cachedOnly ? { cached: 1 } : {}),
      });
      // The server answers for whole grid cells; keep only what falls in
      // the part asked for, so nothing past the padded view is loaded.
      this.remember((d.features || []).filter((f) => f.lat >= part.south && f.lat <= part.north
        && f.lon >= part.west && f.lon <= part.east));
      if (d.partial) {
        if (cachedOnly) return;   // the rest is fetched in the second pass
        draw(true);
        throw partialAnswer(d);
      }
      // Cut to the draw limit: the server holds the rest, so ask for it
      // cell by cell. A single cell over the limit is as fine as it gets.
      const cells = OverpassLayer.cellsOf(part);
      if (d.capped && cells.length > 1) {
        for (const c of cells) await fetchPart(c, cachedOnly);
      } else {
        if (d.truncated) truncated = true;
        this.markCovered(part.key);
      }
      draw(false);
    };

    try {
      // First everything the server already holds, over the whole view. The
      // second pass goes to Overpass tile by tile and stops at the first
      // refusal, so without this a view whose middle tile was not cached
      // drew nothing at all, even with the rest of it on disk (as after a
      // restart, when the browser's own copy is gone too). A forced refresh
      // skips it: the server ignores its cache for those.
      if (!this._forced) {
        for (const tile of tiles) {
          if (this._viewBbox !== ctx.bbox) break;
          await fetchPart(tile, true);
        }
        draw(true);
      }
      for (const tile of tiles) {
        // The camera has moved on: stop here. What is in hand stays, and
        // refresh() asks for the new view as soon as this returns.
        if (this._viewBbox !== ctx.bbox) break;
        await fetchPart(tile);
      }
    } finally {
      this.truncated = truncated;
      draw(true);
    }
  }

  /** Cached features are filtered by the currently selected classes here,
   *  so ticking a chip off repaints instantly instead of refetching. */
  draw(features) {
    // Cameras the ALPR layer is drawing with a view cone are left to it (see
    // "Cameras drawn twice"): same OSM id, or the same spot. Only cameras:
    // a mast or a substation at the same point stays.
    const coned = this.hiddenBy?.() || null;
    let suppressed = 0;
    const visible = features.filter((f) => {
      if (!this.presets.has(f.preset)) return false;
      const camera = f.preset === 'surveillance' || (f.presets || []).includes('surveillance');
      if (coned && camera && spotTaken(coned, f)) { suppressed++; return false; }
      return true;
    });
    this.suppressed = suppressed;
    const byPreset = {};
    for (const f of visible) byPreset[f.preset] = (byPreset[f.preset] || 0) + 1;
    this.byPreset = byPreset;

    for (const f of visible) {
      const color = Cesium.Color.fromCssColorString(f.color || '#a0e548');
      this.source.entities.add({
        position: Cesium.Cartesian3.fromDegrees(f.lon, f.lat, 0),
        point: {
          pixelSize: 6,
          color: color.withAlpha(0.9),
          outlineColor: Cesium.Color.BLACK.withAlpha(0.6),
          outlineWidth: 1,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e3, 1.5, 3e5, 0.4),
        },
        properties: { layer: 'overpass', record: f },
      });
    }
    return visible.length;
  }

  detail(rec) {
    const t = rec.tags || {};
    const notable = ['operator', 'surveillance', 'surveillance:type', 'surveillance:zone',
      'camera:type', 'camera:mount', 'camera:direction', 'height', 'operator:type',
      'military', 'power', 'voltage', 'output:electricity', 'aeroway', 'icao', 'iata',
      'ele', 'tower:type', 'telecom', 'start_date', 'website', 'opening_hours'];

    // A feature can satisfy several selected classes — a military airfield is
    // both. Say so rather than silently showing only the first.
    const alsoIn = (rec.presets || []).slice(1)
      .map((p) => this.labels?.[p] || p);

    return {
      kind: rec.presetLabel?.toUpperCase() || 'OSM FEATURE',
      title: rec.name || rec.kind || rec.id,
      accent: rec.color || '#a0e548',
      html: `
        <table>${rows([
          ['Type', rec.kind],
          ['Also matches', alsoIn.length ? alsoIn.join(', ') : null],
          ['Coordinates', `${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}`],
          ...notable.filter((k) => t[k]).map((k) => [k, t[k]]),
        ])}</table>
        <details><summary>All OSM tags (${Object.keys(t).length})</summary>
          <table>${rows(Object.entries(t))}</table></details>
        <a class="ext" href="https://www.openstreetmap.org/${rec.id}"
           target="_blank" rel="noopener">View on OpenStreetMap ↗</a>`,
    };
  }
}

/* ================================================================== */
/* ALPR — licence-plate readers (Flock Safety and friends)             */
/* ================================================================== */

const EARTH_R = 6378137;

/** Offset a lat/lon by a bearing and distance. Equirectangular is exact
 *  enough at the ~60m scale of a camera's field of view. */
/**
 * A per-frame position for an entity.
 *
 * Cesium 1.109 added CallbackPositionProperty for exactly this: a position
 * that changes every frame. The older CallbackProperty satisfies the plain
 * Property interface but not PositionProperty, so the renderer's
 * reference-frame lookup throws and the entity silently stops moving. The
 * fallback keeps an older build drawing rather than crashing.
 */
function positionCallback(fn) {
  return typeof Cesium.CallbackPositionProperty === 'function'
    ? new Cesium.CallbackPositionProperty(fn, false)
    : new Cesium.CallbackProperty(fn, false);
}

function offsetLatLon(lat, lon, bearingDeg, metres) {
  const br = (bearingDeg * Math.PI) / 180;
  const dLat = (metres * Math.cos(br)) / EARTH_R;
  const dLon = (metres * Math.sin(br)) / (EARTH_R * Math.cos((lat * Math.PI) / 180));
  return [lat + (dLat * 180) / Math.PI, lon + (dLon * 180) / Math.PI];
}

/** A wedge from the camera position out along `bearing`. */
function coneRing(lat, lon, bearing, rangeM = 55, halfAngle = 20, steps = 10) {
  // Apex, then the arc. Cesium closes a polygon itself — repeating the first
  // vertex at the end leaves a zero-length edge, which produces degenerate
  // triangles and throws during re-tessellation when the camera tilts.
  const flat = [lon, lat];
  for (let i = 0; i <= steps; i++) {
    const a = bearing - halfAngle + (2 * halfAngle * i) / steps;
    const [la, lo] = offsetLatLon(lat, lon, a, rangeM);
    flat.push(lo, la);
  }
  return flat;
}

export class AlprLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'alpr', 'ALPR / Flock');
    // OSM-sourced, and changes over weeks. Held for 72 hours, refreshed on demand.
    this.coverageTtlMs = INVENTORY_COVERAGE_MS;
    // Modest, unlike Shodan's: the server snaps this outward onto a fixed
    // grid anyway, so the slack that keeps small pans inside coverage comes
    // from the cell rather than from padding. At 0.6 the padded box was 2.2x
    // the view in each axis — nearly five times the area — and for an
    // Overpass query that is paid for in seconds, not credits.
    this.padFactor = 0.15;
    this.accumulate = true;
    this.vendorFilter = new Set();   // empty = all vendors
    this.showCones = true;
    this.onlyWithDirection = false;
    this.vendors = [];
    this.byVendor = {};
    this.byOperator = {};
    this.withDirection = 0;
    this.total = 0;
  }

  // The fetch always asks for every vendor and filters in draw(), so the
  // vendor chips are a display option — they repaint, they don't refetch.
  settingsSig() { return 'all'; }

  async load({ bbox }) {
    // Always fetch every vendor; the vendor chips filter at draw time so the
    // cache stays useful when you change your mind about which to show.
    const box = this.padBbox(bbox);
    this.lastFetchedBbox = box;
    const data = await this.fetch('/api/alpr', { bbox: box, vendor: 'all' });
    this.coveredBbox = data.covered || null;
    this.trimmed = !!data.trimmed;

    this.vendors = data.vendors;
    this.byOperator = data.byOperator;
    this.total = data.total;
    this.remember(data.cameras);
    this.redraw();    if (data.partial) throw partialAnswer(data);
  }

  draw(cameras) {
    const colorFor = Object.fromEntries((this.vendors || []).map((v) => [v.key, v.color]));
    const wanted = this.vendorFilter.size
      ? cameras.filter((c) => this.vendorFilter.has(c.vendor))
      : cameras;

    const byVendor = {};
    for (const c of wanted) byVendor[c.vendor] = (byVendor[c.vendor] || 0) + 1;
    this.byVendor = byVendor;
    this.withDirection = wanted.filter((c) => c.directions.length).length;

    let shown = 0;
    const coned = [];
    for (const c of wanted) {
      if (this.onlyWithDirection && !c.directions.length) continue;
      shown++;
      if (this.showCones && c.directions.length) coned.push(c);

      const css = colorFor[c.vendor] || '#8b949e';
      const color = Cesium.Color.fromCssColorString(css);

      // One wedge per bearing — dual-lens units legitimately have two.
      if (this.showCones) {
        for (const bearing of c.directions) {
          this.source.entities.add({
            polygon: {
              hierarchy: new Cesium.PolygonHierarchy(
                Cesium.Cartesian3.fromDegreesArray(coneRing(c.lat, c.lon, bearing)),
              ),
              material: color.withAlpha(0.18),
              outline: true,
              outlineColor: color.withAlpha(0.55),
              classificationType: Cesium.ClassificationType.TERRAIN,
            },
            properties: { layer: 'alpr', record: c },
          });
        }
      }

      this.source.entities.add({
        position: Cesium.Cartesian3.fromDegrees(c.lon, c.lat, 0),
        billboard: {
          image: alprSprite(css, c.directions.length > 0),
          width: 20,
          height: 20,
          // The glyph is a camera on a pole: stand the pole's foot on the
          // camera's position, where the field-of-view wedge starts, rather
          // than centring the icon over it.
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          pixelOffset: new Cesium.Cartesian2(0, 2),
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(500, 1.6, 2.5e5, 0.35),
        },
        properties: { layer: 'alpr', record: c },
      });
    }

    this.setConed(coned);
    return shown;
  }

  /**
   * The cameras drawn with a view cone, for the OSM layer to leave out. Tells
   * the app only when the set changes, so the OSM layer (which can hold tens
   * of thousands of features) is not redrawn for nothing.
   */
  setConed(cams) {
    const sig = cams.map((c) => c.id || `${c.lat},${c.lon}`).sort().join('|');
    this.conedSpots = cams.length ? cameraSpots(cams) : null;
    if (sig === this._conedSig) return;
    this._conedSig = sig;
    this.onConedChange?.();
  }

  setEnabled(on) {
    super.setEnabled(on);
    // Switched off, its cones are gone, so the OSM pins come back.
    if (!on) this.setConed([]);
  }

  /**
   * Field-of-view wedges for the detail panel's close-up map — the same
   * nominal range and spread the globe draws, one per lens.
   */
  insetCones(rec) {
    return (rec?.directions || [])
      .filter((b) => Number.isFinite(Number(b)))
      .map((b) => ({ bearing: Number(b), rangeM: 55, halfAngle: 20 }));
  }

  detail(rec) {
    const vendorLabel = this.vendors.find((v) => v.key === rec.vendor)?.label || 'Unknown';
    const accent = this.vendors.find((v) => v.key === rec.vendor)?.color || '#8b949e';
    const bearings = rec.directions.length
      ? rec.directions.map((d) => `${d.toFixed(0)}° ${compassOf(d)}`).join(', ')
      : null;
    const dropped = rec.directionRaw && rec.directions.length === 0
      ? `tagged "${rec.directionRaw}" — not a valid bearing`
      : null;

    return {
      kind: 'LICENCE PLATE READER',
      title: rec.operator || rec.manufacturer || vendorLabel,
      accent,
      html: `
        ${safeUrl(rec.image) ? `<img class="cam" src="${esc(safeUrl(rec.image))}" alt="camera" data-hide-on-error>` : ''}
        <table>${rows([
          ['Vendor', vendorLabel],
          ['Manufacturer', rec.manufacturer],
          ['Model', rec.model],
          ['Operator', rec.operator],
          ['Operator type', rec.operatorType],
          ['Facing', bearings || dropped],
          ['Zone', rec.zone],
          ['Surveillance', rec.surveillance],
          ['Mount', rec.mount],
          ['Power', rec.power],
          ['Reference', rec.ref],
          ['Coordinates', `${rec.lat.toFixed(6)}, ${rec.lon.toFixed(6)}`],
        ])}</table>
        <details><summary>All OSM tags (${Object.keys(rec.tags || {}).length})</summary>
          <table>${rows(Object.entries(rec.tags || {}))}</table></details>
        <a class="ext" href="https://www.openstreetmap.org/${rec.osmType}/${rec.osmId}"
           target="_blank" rel="noopener">View on OpenStreetMap ↗</a>
        <a class="ext" href="https://deflock.org/?lat=${rec.lat}&lon=${rec.lon}&zoom=17"
           target="_blank" rel="noopener">Open in DeFlock ↗</a>
        <p class="hint">Crowdsourced via DeFlock and stored in OpenStreetMap.
        Coverage is uneven — an empty area means nobody has mapped it, not that
        there are no cameras.</p>`,
    };
  }
}

const COMPASS_POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compassOf = (deg) => COMPASS_POINTS[Math.round(((deg % 360) / 22.5)) % 16];

const alprCache = new Map();
function alprSprite(color, hasDirection) {
  const key = `${color}:${hasDirection}`;
  if (alprCache.has(key)) return alprCache.get(key);
  // A plate-reader glyph: camera body on a pole, with a tick when the
  // bearing is known so unmapped orientation is visible at a glance.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
    <rect x="6" y="7" width="20" height="12" rx="2.5" fill="${color}"
          stroke="rgba(0,0,0,.7)" stroke-width="1.4"/>
    <rect x="9" y="10.5" width="14" height="5" rx="1" fill="rgba(0,0,0,.62)"/>
    <rect x="14.6" y="19" width="2.8" height="9" fill="${color}"
          stroke="rgba(0,0,0,.7)" stroke-width="1"/>
    ${hasDirection ? `<circle cx="16" cy="5" r="2.4" fill="${color}" stroke="rgba(0,0,0,.7)" stroke-width="1"/>` : ''}
  </svg>`;
  const uri = `data:image/svg+xml;base64,${btoa(svg)}`;
  alprCache.set(key, uri);
  return uri;
}

/** Small status chip overlaid on a live camera view. */
/** How long a camera stream gets to start before the panel shows the still. */
const CAM_STREAM_START_MS = 15_000;

function liveBadge(text) {
  const b = document.createElement('span');
  b.className = 'cam-badge';
  b.textContent = text;
  return b;
}

/* ================================================================== */
/* EVENTS — live hazard and disaster situational awareness             */
/* ================================================================== */

const SEVERITY_STYLE = {
  red:    { color: '#ff2d55', size: 15, label: 'Red' },
  orange: { color: '#ff9f1c', size: 12, label: 'Orange' },
  green:  { color: '#7ee787', size: 9,  label: 'Green' },
  info:   { color: '#4cc9f0', size: 8,  label: 'Info' },
};

export class EventLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'events', 'Situational awareness');
    this.wideArea = true;
    // Hazards resolve, so keep them a shorter time than static infrastructure.
    this.accumulate = true;
    this.cacheTtlMs = CURRENT_COVERAGE_MS;
    // The keyless official feeds.
    this.sources = new Set(['gdacs', 'eonet', 'usgs', 'nws', 'emsc', 'tfr', 'meteoalarm', 'cems', 'odin', 'acled']);
    this.minSeverity = 'info';
    this.showPolygons = true;
    this.bySource = {};
    this.problems = {};
    this.zoneOnly = 0;
  }

  settingsSig() { return `${[...this.sources].sort().join(',')}|${this.minSeverity}`; }

  async load({ bbox }) {
    const box = this.padBbox(bbox);
    this.lastFetchedBbox = box;
    const data = await this.fetch('/api/events', {
      bbox: box,
      sources: [...this.sources].join(','),
      minSeverity: this.minSeverity,
    });
    this.problems = data.problems || {};
    this.zoneOnly = data.zoneOnlyAlerts || 0;
    this.remember(data.events);
    this.redraw();
    // The layer has failed only when no source answered. One source down in
    // a quiet view (nothing else to draw there) is a note in the count's
    // tooltip, not an error naming that source as if the layer were broken.
    const answered = Object.keys(data.bySource || {}).length;
    if (Object.keys(this.problems).length && !answered) {
      throw new Error(Object.values(this.problems)[0]);
    }
  }

  draw(events) {
    const floor = { info: 0, green: 1, orange: 2, red: 3 }[this.minSeverity] ?? 0;
    const rank = { info: 0, green: 1, orange: 2, red: 3 };
    const visible = events.filter((e) =>
      this.sources.has(e.source) && (rank[e.severity] ?? 0) >= floor);

    const bySource = {};
    for (const e of visible) bySource[e.source] = (bySource[e.source] || 0) + 1;
    this.bySource = bySource;

    for (const e of visible) {
      const style = SEVERITY_STYLE[e.severity] || SEVERITY_STYLE.info;
      const color = Cesium.Color.fromCssColorString(style.color);

      // A flight restriction is an area, not a point: its outline and one
      // pin at the middle, with no fill or halo to swamp the map.
      if (e.source === 'tfr') {
        if (this.showPolygons && e.polygon?.length > 2) {
          this.source.entities.add({
            polyline: {
              positions: Cesium.Cartesian3.fromDegreesArray([...e.polygon, e.polygon[0]].flat()),
              width: 2,
              material: color.withAlpha(0.85),
              clampToGround: true,
            },
            properties: { layer: 'events', record: e },
          });
        }
        this.source.entities.add({
          position: Cesium.Cartesian3.fromDegrees(e.lon, e.lat, 0),
          billboard: {
            image: pinSprite(style.color),
            width: 22,
            height: 30,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            disableDepthTestDistance: DEPTH_FREE_M,
          },
          properties: { layer: 'events', record: e },
        });
        continue;
      }

      // Affected-area polygon, where the source provides one.
      if (this.showPolygons && e.polygon?.length > 2) {
        this.source.entities.add({
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(
              Cesium.Cartesian3.fromDegreesArray(e.polygon.flat()),
            ),
            material: color.withAlpha(0.16),
            outline: true,
            outlineColor: color.withAlpha(0.75),
            outlineWidth: 2,
            classificationType: Cesium.ClassificationType.TERRAIN,
          },
          properties: { layer: 'events', record: e },
        });
      }

      this.source.entities.add({
        position: Cesium.Cartesian3.fromDegrees(e.lon, e.lat, 0),
        point: {
          pixelSize: style.size,
          color: color.withAlpha(0.9),
          outlineColor: color,
          outlineWidth: 2,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e4, 1.4, 4e6, 0.55),
        },
        // A pulsing halo makes red-level alerts findable at a glance.
        ellipse: e.severity === 'red' ? {
          semiMinorAxis: new Cesium.CallbackProperty(
            () => 6000 + 3500 * Math.sin(Date.now() / 450), false),
          semiMajorAxis: new Cesium.CallbackProperty(
            () => 6000 + 3500 * Math.sin(Date.now() / 450), false),
          material: color.withAlpha(0.14),
          outline: true,
          outlineColor: color.withAlpha(0.5),
          classificationType: Cesium.ClassificationType.TERRAIN,
        } : undefined,
        properties: { layer: 'events', record: e },
      });
    }

    return visible.length;
  }

  detail(rec) {
    const style = SEVERITY_STYLE[rec.severity] || SEVERITY_STYLE.info;
    const when = (t) => (t ? String(t).replace('T', ' ').replace(/(\.\d+)?Z?$/, '').slice(0, 16) : null);
    const ago = rec.time ? relTime(rec.time) : null;

    return {
      kind: `${rec.source.toUpperCase()} · ${rec.kind || 'EVENT'}`,
      title: rec.title,
      accent: style.color,
      html: `
        ${rec.severity === 'red'
          ? `<div class="alarm">${esc(rec.severityLabel || 'RED ALERT')}</div>` : ''}
        <table>${rows([
          ['Severity', rec.severityLabel || style.label],
          ['Magnitude', rec.magnitudeText || (rec.magnitude != null
            ? `${rec.magnitude} ${rec.magnitudeUnit || ''}`.trim() : null)],
          ['Location', rec.country],
          ['Coordinates', `${rec.lat.toFixed(4)}, ${rec.lon.toFixed(4)}`],
          ['Onset', when(rec.time) + (ago ? ` (${ago})` : '')],
          ['Ends', when(rec.endTime)],
          ['Affected area', rec.polygon?.length ? `polygon, ${rec.polygon.length} vertices` : null],
        ])}</table>
        ${rec.approximate ? '<p class="hint">Placed approximately: the source gave a region, not a shape.</p>' : ''}
        ${rec.description ? `<h4>Detail</h4><p class="body">${esc(rec.description)}</p>` : ''}
        ${rec.instruction ? `<h4>Instruction</h4><p class="body">${esc(rec.instruction)}</p>` : ''}
        ${safeUrl(rec.url) ? `<a class="ext" href="${esc(safeUrl(rec.url))}" target="_blank" rel="noopener noreferrer">Open source report ↗</a>` : ''}`,
    };
  }
}

function relTime(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const s = (Date.now() - t) / 1000;
  if (s < 0) return 'upcoming';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/* ================================================================== */
/* WEBCAMS — intentionally public cameras                              */
/* ================================================================== */

export class WebcamLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'webcams', 'Public cameras');
    // Slow-moving: held for 72 hours, refreshed on demand.
    this.coverageTtlMs = INVENTORY_COVERAGE_MS;
    this.accumulate = true;
    this.windyConfigured = false;
    this.owcdbConfigured = false;
    this.bySource = {};
    this.problems = {};
  }

  async load({ bbox }) {
    const box = this.padBbox(bbox);
    this.lastFetchedBbox = box;
    const data = await this.fetch('/api/webcams', { bbox: box });
    this.windyConfigured = data.windyConfigured;
    this.owcdbConfigured = data.owcdbConfigured;
    this.problems = data.problems || {};
    this.remember(data.webcams);
    this.redraw();
  }

  draw(cams) {
    const bySource = {};
    for (const c of cams) bySource[c.source] = (bySource[c.source] || 0) + 1;
    this.bySource = bySource;

    for (const c of cams) {
      this.source.entities.add({
        position: Cesium.Cartesian3.fromDegrees(c.lon, c.lat, 0),
        billboard: {
          image: camSprite(CAM_COLOR[c.source] || '#ffd166'),
          width: 22,
          height: 22,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e3, 1.4, 4e5, 0.4),
        },
        properties: { layer: 'webcams', record: c },
      });
    }
    return cams.length;
  }

  /**
   * Mount the live view once the panel is on screen. Operators publish these
   * two different ways: an embeddable player (Windy) or a single frame that
   * is overwritten in place (DOT and wildfire cameras). The first goes in an
   * iframe, the second is re-fetched on a timer with a cache-busting param,
   * which is what makes a still image behave like a feed.
   */
  async enrich(rec, root) {
    const stage = root.querySelector('[data-slot="camstage"]');
    if (!stage) return;
    this.stopLive();

    // A YouTube live camera: the thumbnail, and YouTube's player only when
    // asked for. Opening the panel must not be what connects to Google.
    const ytEmbed = safeUrl(rec.youtubeEmbed, { httpsOnly: true });
    if (ytEmbed && /^https:\/\/www\.youtube-nocookie\.com\/embed\/[\w-]{11}$/.test(ytEmbed)) {
      const shown = [];
      const thumb = safeUrl(rec.image, { httpsOnly: true });
      if (thumb) {
        const img = document.createElement('img');
        img.className = 'cam-live';
        img.alt = `${rec.title || 'Camera'} thumbnail`;
        img.referrerPolicy = 'no-referrer';
        img.setAttribute('data-hide-on-error', '');
        img.src = thumb;
        stage.append(img);
        shown.push(img);
      }
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'yt-play';
      play.textContent = '▶ Play live';
      stage.append(play);
      shown.push(play);
      this.liveEls = shown;
      play.onclick = () => {
        play.onclick = null;
        for (const el of shown) el.remove();
        const frame = document.createElement('iframe');
        frame.className = 'cam-frame';
        frame.src = `${ytEmbed}?autoplay=1&mute=1&rel=0`;
        // As in the YouTube layer: YouTube refuses an embed that sends no
        // referrer, so this one sends the origin and no more.
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-popups');
        frame.setAttribute('referrerpolicy', 'strict-origin');
        frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; picture-in-picture');
        frame.setAttribute('allowfullscreen', '');
        stage.append(frame, liveBadge('live on YouTube'));
        this.liveEls = [frame];
      };
      return;
    }

    // Agency cameras that stream rather than publish stills: a motion JPEG
    // plays in an <img> as it arrives, an MP4 clip in a muted <video>, and
    // HLS through hls.js (natively only where there is no hls.js).
    const mjpeg = safeUrl(rec.mjpeg, { httpsOnly: true });
    const video = safeUrl(rec.video, { httpsOnly: true });
    const hls = safeUrl(rec.hls, { httpsOnly: true });
    if (mjpeg && !globalThis.OP_DEMO) {
      const img = document.createElement('img');
      img.className = 'cam-live';
      img.alt = `${rec.title || 'Camera'} live stream`;
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => { img.replaceWith(Object.assign(document.createElement('p'),
        { className: 'hint', textContent: 'The stream is not answering right now.' })); };
      img.src = mjpeg;
      stage.append(img, liveBadge('live stream'));
      this.liveEls = [img];
      return;
    }
    // A <video> with the still as its poster. Whatever plays in it, a stream
    // that errors, or never starts, gives way to the refreshing still: a
    // spinner over nothing is the one outcome the panel must not settle on.
    const poster = safeUrl(rec.image, { httpsOnly: true });
    const startVideo = (label) => {
      const v = document.createElement('video');
      v.className = 'cam-live';
      v.muted = true;
      v.autoplay = true;
      v.playsInline = true;
      v.controls = true;
      v.setAttribute('referrerpolicy', 'no-referrer');
      if (poster) v.poster = poster;
      const badge = liveBadge(label);
      stage.append(v, badge);
      this.liveEls = [v, badge];
      const current = () => this.liveEls?.includes(v);
      const fallback = (why) => {
        if (!current()) return;
        this.stopLive();
        if (rec.image) { this.enrich({ ...rec, hls: null, video: null }, root); return; }
        stage.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: why }));
      };
      // Long enough for a slow first segment, short enough that someone
      // looking at the panel is not left waiting on a dead stream.
      clearTimeout(this.liveWatchdog);
      this.liveWatchdog = setTimeout(() => fallback('The live stream did not start.'), CAM_STREAM_START_MS);
      v.onplaying = () => {
        v.onplaying = null;
        clearTimeout(this.liveWatchdog);
        if (current()) badge.textContent = 'live video';
      };
      v.onerror = () => fallback('The live stream is not answering right now.');
      return { v, badge, current, fallback };
    };

    if (video && !globalThis.OP_DEMO) {
      startVideo('live video').v.src = video;
      return;
    }
    // HLS plays through hls.js wherever the browser has Media Source
    // Extensions, which is every desktop browser. Chrome now also answers
    // "maybe" to canPlayType for HLS, but its own player refuses streams
    // hls.js plays, so the native player is only for browsers that have no
    // MSE at all (iPhone Safari). hls.js is loaded the first time a stream
    // is opened.
    if (hls && !globalThis.OP_DEMO) {
      const { v, badge, current, fallback } = startVideo('connecting…');
      loadHlsJs().then((Hls) => {
        if (!current()) return;
        if (!Hls?.isSupported?.()) {
          if (v.canPlayType?.('application/vnd.apple.mpegurl')) { v.src = hls; return; }
          fallback('This browser cannot play the live stream.');
          return;
        }
        const player = new Hls({ maxBufferLength: 10, liveSyncDurationCount: 2, enableWorker: true });
        this.hlsPlayer = player;
        player.on(Hls.Events.MANIFEST_PARSED, () => {
          if (!current()) return;
          v.play?.()?.catch?.(() => {});
        });
        player.on(Hls.Events.ERROR, (_, data) => {
          if (data?.fatal) fallback('The live stream is not answering right now.');
        });
        player.loadSource(hls);
        player.attachMedia(v);
      });
      return;
    }

    const embed = safeUrl(rec.embed, { httpsOnly: true });
    const still = safeUrl(rec.image);
    if (embed) {
      const frame = document.createElement('iframe');
      frame.className = 'cam-frame';
      frame.src = embed;
      frame.loading = 'lazy';
      // sandbox is a DOMTokenList and referrerPolicy reflects an attribute —
      // setting these through setAttribute is the form every browser honours.
      // The player is third-party content: it gets what a video player needs
      // and nothing that would let it touch this page.
      frame.setAttribute('sandbox',
        'allow-scripts allow-same-origin allow-presentation allow-popups');
      // YouTube refuses an embed that sends no referrer ("Error 153"); it
      // gets the origin and no more. Every other player gets nothing.
      const youtube = /^(www\.)?youtube(-nocookie)?\.com$/.test(new URL(embed).hostname);
      frame.setAttribute('referrerpolicy', youtube ? 'strict-origin' : 'no-referrer');
      frame.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture');
      stage.append(frame);
      stage.append(liveBadge('live player'));
      this.liveEls = [frame];
      return;
    }

    if (!still) {
      stage.innerHTML = hls
        ? '<p class="hint">This camera streams HLS, which this browser cannot play here — use the link below.</p>'
        : '<p class="hint">This camera publishes no still frame or player.</p>';
      return;
    }

    const img = document.createElement('img');
    img.className = 'cam-live';
    img.alt = `${rec.title} live view`;
    img.referrerPolicy = 'no-referrer';

    // The demo holds one frame per camera, captured with the snapshot.
    if (globalThis.OP_DEMO) {
      img.alt = `${rec.title} snapshot`;
      img.onerror = () => { img.replaceWith(Object.assign(document.createElement('p'),
        { className: 'hint', textContent: 'No frame was captured for this camera.' })); };
      img.src = still;
      stage.append(img, liveBadge('snapshot'));
      return;
    }
    const stamp = liveBadge('updating\u2026');
    stage.append(img, stamp);
    this.liveEls = [img];

    let fails = 0;
    const tick = () => {
      const sep = still.includes('?') ? '&' : '?';
      img.src = `${still}${sep}_t=${Date.now()}`;
    };
    img.onload = () => {
      fails = 0;
      stamp.textContent = `updated ${new Date().toLocaleTimeString()}`;
    };
    img.onerror = () => {
      // Some cameras go offline for long stretches; stop rather than hammer.
      if (++fails >= 3) {
        this.stopRefresh();
        stamp.textContent = 'camera not responding';
        img.style.display = 'none';
      }
    };

    // Refetch only while the page is on screen: a frame nobody can see is
    // a download and an image decode for nothing.
    const period = rec.source === 'nycdot' ? 3000 : 8000;
    const run = () => {
      clearInterval(this.liveTimer);
      tick();
      this.liveTimer = setInterval(tick, period);
    };
    this.onLiveVisibility = () => {
      if (document.visibilityState === 'visible') run();
      else { clearInterval(this.liveTimer); this.liveTimer = null; }
    };
    document.addEventListener?.('visibilitychange', this.onLiveVisibility);
    run();
  }

  /** Stop refetching the still, leaving what is on the page in place. */
  stopRefresh() {
    clearInterval(this.liveTimer);
    this.liveTimer = null;
    if (this.onLiveVisibility) {
      document.removeEventListener?.('visibilitychange', this.onLiveVisibility);
      this.onLiveVisibility = null;
    }
  }

  /**
   * End the live view and take the player or frame off the page. Closing the
   * detail panel only hides it, so a player left in place would go on
   * decoding video, and a still left in place would keep its last frame in
   * memory.
   */
  stopLive() {
    this.stopRefresh();
    clearTimeout(this.liveWatchdog);
    this.liveWatchdog = null;
    // Stops its downloads, not only the picture.
    try { this.hlsPlayer?.destroy(); } catch { /* already gone */ }
    this.hlsPlayer = null;
    const els = this.liveEls || [];
    this.liveEls = null;
    for (const el of els) {
      el.onload = null;
      el.onerror = null;
      // Blanking the player first stops its video and audio at once, rather
      // than whenever the detached frame is collected.
      if (el.tagName === 'IFRAME') el.src = 'about:blank';
      else el.removeAttribute?.('src');
      el.remove();
    }
  }

  detail(rec) {
    return {
      kind: 'PUBLIC CAMERA',
      title: rec.title,
      accent: CAM_COLOR[rec.source] || '#00d9a3',
      html: `
        <div class="cam-stage" data-slot="camstage"></div>
        <div data-slot="inset"></div>
        <table>${rows([
          ['Source', CAM_SOURCE_LABEL[rec.source] || rec.source],
          ['Publisher', rec.publisher],
          ['Channel', rec.channel],
          ['Category', rec.category],
          ['Pointing', rec.pan != null ? `${Math.round(rec.pan)}° pan, ${rec.tilt}° tilt` : null],
          ['Location', rec.place],
          ['View', rec.description],
          ['Coordinates', `${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}`],
          ['Status', rec.status],
          [rec.source === 'ytlive' ? 'Live since' : 'Updated', rec.updated],
          ['Placed by', CAM_PLACEMENT[rec.placement] || null],
        ])}</table>
        ${safeUrl(rec.link) ? `<a class="ext" href="${esc(safeUrl(rec.link))}" target="_blank" rel="noopener noreferrer">Open source page ↗</a>` : ''}
        ${camFeedLink(rec)}
        ${safeUrl(rec.channelLink) ? `<a class="ext" href="${esc(safeUrl(rec.channelLink))}" target="_blank" rel="noopener noreferrer">Channel ↗</a>` : ''}
        ${camCredit(rec)}
        <p class="hint">Cameras published for public viewing by their operators.</p>`,
    };
  }
}

const CAM_PLACEMENT = {
  geotag: 'the location its owner set',
  named: 'a place named in its title or channel (approximate)',
  area: 'the town it was found under (approximate)',
  listed: 'the place its operator names it for (approximate)',
};

const CAM_COLOR = {
  agency: '#e9c46a',
  ytlive: '#ff4d6d',
  caltrans: '#f4d35e',
  tfl: '#3a86ff',
  digitraffic: '#bde0fe',
  drivebc: '#90be6d',
  windy: '#00d9a3',
  nycdot: '#ffd166',
  openwebcamdb: '#8ac6ff',
  alertca: '#ff6b35',
  usgs: '#4ea8de',
  geonet: '#e76f51',
  phenocam: '#80b918',
  vegvesen: '#c8b6ff',
  mlitriver: '#48cae4',
  jma: '#f28482',
  wra: '#5fa8d3',
  sct: '#ffb703',
  tenerife: '#fb8500',
  vitoria: '#a7c957',
  gipuzkoa: '#6a994e',
  aemet: '#9d4edd',
  loireatl: '#ff99c8',
};

const CAM_SOURCE_LABEL = {
  agency: 'Road agency / public camera (OSIRIS catalogue)',
  windy: 'Windy Webcams',
  nycdot: 'NYC DOT traffic camera',
  openwebcamdb: 'OpenWebcamDB (curated)',
  alertca: 'ALERTCalifornia (wildfire PTZ)',
  ytlive: 'YouTube live camera',
  caltrans: 'Caltrans highway camera',
  tfl: 'TfL JamCam (London)',
  digitraffic: 'Digitraffic road weather camera (Finland)',
  drivebc: 'DriveBC highway camera (British Columbia)',
  usgs: 'USGS HIVIS streamgage camera',
  geonet: 'GeoNet volcano camera (New Zealand)',
  phenocam: 'PhenoCam Network vegetation camera',
  vegvesen: 'Statens vegvesen road camera (Norway)',
  mlitriver: 'MLIT river camera (Japan, river.go.jp)',
  jma: 'JMA volcano monitoring camera (Japan)',
  wra: 'Water Resources Agency river camera (Taiwan)',
  sct: 'Servei Català de Trànsit road camera',
  tenerife: 'Cabildo de Tenerife road camera',
  vitoria: 'Vitoria-Gasteiz traffic camera',
  gipuzkoa: 'Diputación Foral de Gipuzkoa camera',
  aemet: 'AEMET Izaña observatory camera',
  loireatl: 'Loire-Atlantique bridge and ferry camera',
};

/** The publisher's credit line and licence link, for cameras that carry one. */
function camCredit(rec) {
  if (!rec.credit) return '';
  const url = safeUrl(rec.licence?.url, { httpsOnly: true });
  const name = rec.licence?.name ? esc(rec.licence.name) : null;
  const lic = name ? (url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${name}</a>` : name) : '';
  return `<p class="hint cam-credit">${esc(rec.credit)}${lic ? ` (${lic})` : ''}</p>`;
}

let camCache = new Map();
/**
 * A link to the picture or stream itself, from its operator, when that is
 * not the page already linked: the one address that always shows what the
 * camera sees now. Not for YouTube (the watch page is the source link) or
 * this server's own frame route.
 */
let hlsLoading = null;
/** hls.js, from this server, loaded once and only when a stream needs it. */
function loadHlsJs() {
  if (globalThis.Hls) return Promise.resolve(globalThis.Hls);
  if (!document.head?.appendChild) return Promise.resolve(null);
  hlsLoading ||= new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = new URL('../providers/hls.light.min.js', import.meta.url).href;
    s.onload = () => resolve(globalThis.Hls || null);
    s.onerror = () => { hlsLoading = null; resolve(null); };
    document.head.appendChild(s);
  });
  return hlsLoading;
}

function camFeedLink(rec) {
  if (rec.youtubeEmbed) return '';
  const feed = [rec.hls, rec.video, rec.mjpeg, rec.image]
    .map((u) => (u && /^https?:\/\//.test(u) ? safeUrl(u) : null)).find(Boolean);
  if (!feed || feed === safeUrl(rec.link)) return '';
  return `<a class="ext" href="${esc(feed)}" target="_blank" rel="noopener noreferrer">Open feed ↗</a>`;
}

const pinCache = new Map();
/** A map pin in this colour, tip at the bottom centre. */
function pinSprite(color) {
  if (pinCache.has(color)) return pinCache.get(color);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 30">
    <path d="M11 29 C11 29 2 17.5 2 11 A9 9 0 0 1 20 11 C20 17.5 11 29 11 29 Z" fill="${color}"
          stroke="rgba(0,0,0,.65)" stroke-width="1.4"/>
    <circle cx="11" cy="11" r="3.4" fill="rgba(0,0,0,.55)"/></svg>`;
  const uri = `data:image/svg+xml;base64,${btoa(svg)}`;
  pinCache.set(color, uri);
  return uri;
}

function camSprite(color) {
  if (camCache.has(color)) return camCache.get(color);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
    <rect x="4" y="10" width="16" height="12" rx="2" fill="${color}"
          stroke="rgba(0,0,0,.6)" stroke-width="1.2"/>
    <path d="M20 14 L28 9 L28 23 L20 18 Z" fill="${color}"
          stroke="rgba(0,0,0,.6)" stroke-width="1.2"/>
    <circle cx="9" cy="16" r="2.2" fill="rgba(0,0,0,.55)"/></svg>`;
  const uri = `data:image/svg+xml;base64,${btoa(svg)}`;
  camCache.set(color, uri);
  return uri;
}

/* ================================================================== */
/* YOUTUBE — geotagged uploads                                         */
/* ================================================================== */

/** "PT1H2M3S" as 1:02:03. */
function ytDuration(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(iso || ''));
  if (!m || iso === 'P0D') return null;
  const h = Number(m[1] || 0) * 24 + Number(m[2] || 0);
  const mm = Number(m[3] || 0);
  const ss = String(Number(m[4] || 0)).padStart(2, '0');
  return h ? `${h}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

const YT_COLOR = { none: '#ff3b30', live: '#ff2d95', upcoming: '#ffd166' };
const YT_LIVE_LABEL = { live: 'Live now', upcoming: 'Upcoming stream' };

export class YoutubeLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'youtube', 'YouTube geotags');
    // Each search is paid for in API quota and the server holds it for
    // 72 hours (cache.conf [youtube] videos); the browser follows that from
    // /api/config so it does not re-ask about ground the server still holds.
    this.coverageTtlMs = 72 * 60 * 60_000;
    this.accumulate = true;
    this.window = null;
    this.after = null;
    this.found = 0;
  }

  async load({ bbox }) {
    const box = this.padBbox(bbox);
    this.lastFetchedBbox = box;
    const data = await this.fetch('/api/youtube', { bbox: box });
    this.window = data.window || this.window;
    this.after = data.after || this.after;
    this.found = data.found ?? 0;
    this.remember(data.videos || []);
    this.redraw();
  }

  draw(videos) {
    for (const v of videos) {
      this.source.entities.add({
        position: Cesium.Cartesian3.fromDegrees(v.lon, v.lat, 0),
        billboard: {
          image: ytSprite(YT_COLOR[v.live] || YT_COLOR.none),
          width: 22,
          height: 16,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e3, 1.4, 4e5, 0.4),
        },
        properties: { layer: 'youtube', record: v },
      });
    }
    return videos.length;
  }

  /**
   * Show the thumbnail, and load YouTube's player only when asked to. The
   * player is third-party script and a connection to Google, so opening the
   * panel to read the details must not be what starts it.
   */
  async enrich(rec, root) {
    const stage = root.querySelector('[data-slot="ytstage"]');
    if (!stage) return;
    this.stopLive();
    const thumb = safeUrl(rec.thumb, { httpsOnly: true });
    const embed = safeUrl(rec.embed, { httpsOnly: true });

    const shown = [];
    if (thumb) {
      const img = document.createElement('img');
      img.className = 'cam-live';
      img.alt = `${rec.title || 'Video'} thumbnail`;
      img.referrerPolicy = 'no-referrer';
      img.setAttribute('data-hide-on-error', '');
      img.src = thumb;
      stage.append(img);
      shown.push(img);
    }
    this.liveEls = shown;
    if (!embed) return;
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'yt-play';
    play.textContent = '\u25B6 Play here';
    stage.append(play);
    shown.push(play);

    play.onclick = () => {
      play.onclick = null;
      for (const el of shown) el.remove();
      const frame = document.createElement('iframe');
      frame.className = 'cam-frame';
      frame.src = `${embed}?autoplay=1&rel=0`;
      // Sandboxed like the webcam players. YouTube refuses to play an embed
      // that sends no referrer, so this one sends the origin and no more.
      frame.setAttribute('sandbox',
        'allow-scripts allow-same-origin allow-presentation allow-popups');
      frame.setAttribute('referrerpolicy', 'strict-origin');
      frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; picture-in-picture');
      frame.setAttribute('allowfullscreen', '');
      stage.append(frame);
      this.liveEls = [frame];
    };
  }

  /** Take the player off the page, so a closed panel stops playing. */
  stopLive() {
    const els = this.liveEls || [];
    this.liveEls = null;
    for (const el of els) {
      el.onclick = null;
      if (el.tagName === 'IFRAME') el.src = 'about:blank';
      el.remove();
    }
  }

  detail(rec) {
    const ago = relTime(rec.published);
    const link = safeUrl(rec.link);
    const channel = safeUrl(rec.channelLink);
    return {
      kind: 'YOUTUBE VIDEO',
      title: rec.title || rec.videoId,
      accent: YT_COLOR[rec.live] || YT_COLOR.none,
      html: `
        ${YT_LIVE_LABEL[rec.live] ? `<div class="alarm">${esc(YT_LIVE_LABEL[rec.live])}</div>` : ''}
        <div class="cam-stage" data-slot="ytstage"></div>
        <div data-slot="inset"></div>
        <table>${rows([
          ['Channel', rec.channel],
          ['Published', rec.published ? `${rec.published}${ago ? ` (${ago})` : ''}` : null],
          ['Recorded', rec.recorded],
          ['Length', ytDuration(rec.duration)],
          ['Views', rec.views != null ? rec.views.toLocaleString() : null],
          ['Likes', rec.likes != null ? rec.likes.toLocaleString() : null],
          ['Comments', rec.comments != null ? rec.comments.toLocaleString() : null],
          ['Location', rec.place],
          ['Geotag', `${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}`],
        ])}</table>
        ${rec.description ? `<p class="yt-desc">${esc(rec.description)}</p>` : ''}
        ${link ? `<a class="ext" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Watch on YouTube ↗</a>` : ''}
        ${channel ? `<a class="ext" href="${esc(channel)}" target="_blank" rel="noopener noreferrer">Channel ↗</a>` : ''}
        <p class="hint">The geotag is whatever the uploader set, not a measured
        position. Only uploads that carry one are found.</p>`,
    };
  }
}

const ytSpriteCache = new Map();
function ytSprite(color) {
  if (ytSpriteCache.has(color)) return ytSpriteCache.get(color);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 32">
    <rect x="2" y="2" width="40" height="28" rx="8" fill="${color}"
          stroke="rgba(0,0,0,.6)" stroke-width="1.5"/>
    <path d="M18 10 L30 16 L18 22 Z" fill="#fff"/></svg>`;
  const uri = `data:image/svg+xml;base64,${btoa(svg)}`;
  ytSpriteCache.set(color, uri);
  return uri;
}

/* ================================================================== */
/* VESSELS — live AIS ship positions                                   */
/* ================================================================== */

const VESSEL_COLORS = {
  Cargo: '#4cc9f0', Tanker: '#ff9f1c', Passenger: '#7ee787', Fishing: '#c77dff',
  Tug: '#f9c74f', 'Law enforcement': '#ff2d55', 'Search & rescue': '#ff2d55',
  'Pleasure craft': '#90be6d', Sailing: '#90be6d', 'High-speed craft': '#00d9a3',
  'Pilot vessel': '#f9c74f', Military: '#ff2d55',
};
const vesselColor = (t) => VESSEL_COLORS[t] || '#8ac6ff';

export class VesselLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'vessels', 'Vessels (AIS)');
    this.wideArea = true;
    this.byType = {};
    this.stream = {};
    this.showNames = true;
    this.movingOnly = false;
    this.tracked = 0;
  }

  async load({ bbox }) {
    const data = await this.fetch('/api/vessels', { bbox });
    this.byType = data.byType || {};
    this.stream = data.stream || {};
    this.tracked = data.tracked || 0;
    this.clear();

    for (const v of data.vessels) {
      if (this.movingOnly && (v.sog ?? 0) < 0.5) continue;
      const css = vesselColor(v.shipTypeName);
      const color = Cesium.Color.fromCssColorString(css);
      // Heading is the hull's true heading; course over ground is where it's
      // actually going. Prefer heading, fall back to COG.
      const bearing = v.heading ?? v.cog ?? 0;
      const moving = (v.sog ?? 0) >= 0.5;

      this.source.entities.add({
        id: `v${v.mmsi}`,
        position: Cesium.Cartesian3.fromDegrees(v.lon, v.lat, 0),
        billboard: {
          image: vesselSprite(css, moving),
          width: 22, height: 22,
          rotation: Cesium.Math.toRadians(-bearing),
          alignedAxis: Cesium.Cartesian3.ZERO,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e4, 1.3, 2e6, 0.4),
        },
        label: {
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          text: v.name || v.mmsi,
          font: '600 10px "JetBrains Mono", ui-monospace, monospace',
          fillColor: color,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          outlineColor: Cesium.Color.BLACK.withAlpha(0.85),
          outlineWidth: 3,
          pixelOffset: new Cesium.Cartesian2(14, -10),
          horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
          disableDepthTestDistance: DEPTH_FREE_M,
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 4e5),
          show: this.showNames,
        },
        properties: { layer: 'vessels', record: v },
      });
    }
    this.count = this.source.entities.values.length;
  }

  detail(rec) {
    const kn = (n) => (n == null ? null : `${Number(n).toFixed(1)} kn`);
    return {
      kind: 'VESSEL',
      title: rec.name || `MMSI ${rec.mmsi}`,
      accent: vesselColor(rec.shipTypeName),
      html: `
        <div data-slot="photo"></div>
        <div data-slot="inset"></div>
        <table>${rows([
          ['MMSI', rec.mmsi],
          ['IMO', rec.imo || null],
          ['Call sign', rec.callSign],
          ['Type', rec.shipTypeName],
          ['Navigation', rec.navStatus],
          ['Position', `${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}`],
          ['Speed', kn(rec.sog)],
          ['Course', rec.cog != null ? `${Number(rec.cog).toFixed(0)}°` : null],
          ['Heading', rec.heading != null ? `${rec.heading}°` : null],
          ['Destination', rec.destination],
          ['Draught', rec.draught ? `${rec.draught} m` : null],
          ['Length × beam', rec.length ? `${rec.length} × ${rec.beam || '?'} m` : null],
          ['Transponder', rec.classB ? 'Class B' : 'Class A'],
          ['Last report', rec.ageSeconds != null ? `${rec.ageSeconds}s ago` : null],
        ])}</table>
        ${vesselLinks(rec)}
        <p class="hint">Positions are self-reported over AIS. Transponders can be
        switched off or spoofed, so absence is not evidence of absence.</p>`,
    };
  }

  /**
   * After the panel renders: a freely licensed photo from Wikimedia Commons,
   * found by IMO or MMSI. Most small craft have none, and then the slot
   * simply stays empty; the links below lead to the tracking sites' photos.
   */
  async enrich(rec, root) {
    const seq = ++this.enrichSeq;
    const imo = /^[1-9]\d{6}$/.test(String(rec.imo || '')) ? String(rec.imo) : null;
    const mmsi = /^\d{9}$/.test(String(rec.mmsi || '')) ? String(rec.mmsi) : null;
    if (!imo && !mmsi) return;
    let p;
    try { p = await api('/api/vessel-photo', { imo, mmsi }); } catch { return; }
    const slot = this.enrichSeq === seq ? root.querySelector('[data-slot="photo"]') : null;
    if (!slot || !p?.known || !safeUrl(p.photo)) return;
    slot.innerHTML = vesselPhotoHtml(p);
  }
}

/**
 * Photos on the tracking sites themselves. Their photos belong to the
 * photographers and need their permission to reuse, so they are linked to
 * rather than shown here. The old link searched VesselFinder by MMSI as a
 * ship name, which finds nothing; a ship's page is keyed by IMO when it has
 * one, by MMSI otherwise.
 */
function vesselLinks(rec) {
  const mmsi = /^\d{9}$/.test(String(rec.mmsi || '')) ? String(rec.mmsi) : null;
  const imo = /^[1-9]\d{6}$/.test(String(rec.imo || '')) ? String(rec.imo) : null;
  const links = [];
  if (mmsi) {
    links.push(['MarineTraffic', `https://www.marinetraffic.com/en/ais/details/ships/mmsi:${mmsi}`]);
  }
  if (imo || mmsi) {
    links.push(['VesselFinder', `https://www.vesselfinder.com/vessels/details/${imo || mmsi}`]);
  }
  return links.map(([label, href]) => `<a class="ext" href="${esc(href)}" target="_blank"
    rel="noopener">Photos &amp; details on ${label} ↗</a>`).join(' ');
}

/** The photo slot's contents: a Commons photo, always with its credit. */
function vesselPhotoHtml(p) {
  const by = esc(p.credit || 'Unknown author');
  const lic = p.license
    ? (safeUrl(p.licenseUrl)
      ? `<a href="${esc(safeUrl(p.licenseUrl))}" target="_blank" rel="noopener">${esc(p.license)}</a>`
      : esc(p.license))
    : null;
  const src = safeUrl(p.page)
    ? `<a href="${esc(safeUrl(p.page))}" target="_blank" rel="noopener">Wikimedia Commons</a>`
    : 'Wikimedia Commons';
  return `<figure class="photo">
      <img class="cam" src="${esc(safeUrl(p.photo) || '')}" alt="${esc(p.subject || 'vessel')}" data-hide-on-error>
      <figcaption>Photo: ${by}${lic ? ` · ${lic}` : ''} · ${src}</figcaption>
    </figure>`;
}

const vesselCache = new Map();
function vesselSprite(color, moving) {
  const key = `${color}:${moving}`;
  if (vesselCache.has(key)) return vesselCache.get(key);
  // A hull outline pointing "up" so billboard rotation reads as heading.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
    <path d="M16 2 L23 12 L23 27 L16 24 L9 27 L9 12 Z" fill="${color}"
          stroke="rgba(0,0,0,.7)" stroke-width="1.5" stroke-linejoin="round"
          opacity="${moving ? 1 : 0.55}"/>
    ${moving ? '' : '<circle cx="16" cy="17" r="3" fill="rgba(0,0,0,.5)"/>'}
  </svg>`;
  const uri = `data:image/svg+xml;base64,${btoa(svg)}`;
  vesselCache.set(key, uri);
  return uri;
}

/* ================================================================== */
/* NETWORK INFRASTRUCTURE — probes, cells, wireless, Tor, mesh       */
/* ================================================================== */

export class NetInfraLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'netinfra', 'Network infrastructure');
    // Slow-moving: held for 72 hours, refreshed on demand.
    this.coverageTtlMs = INVENTORY_COVERAGE_MS;
    this.accumulate = true;
    this.sources = new Set(['atlas']);
    this.bySource = {};
    this.problems = {};
    this.sourceMeta = {};
    this.showRanges = true;
  }

  settingsSig() { return [...this.sources].sort().join(','); }

  async load({ bbox }) {
    const box = this.padBbox(bbox);
    this.lastFetchedBbox = box;
    const data = await this.fetch('/api/netinfra', { bbox: box, sources: [...this.sources].join(',') });
    this.problems = data.problems || {};
    this.sourceMeta = data.sources || {};
    this.remember(data.nodes);
    this.redraw();
  }

  draw(nodes) {
    const colorFor = Object.fromEntries(
      Object.entries(this.sourceMeta).map(([k, v]) => [k, v.color]));
    const visible = nodes.filter((n) => this.sources.has(n.source));

    const bySource = {};
    for (const n of visible) bySource[n.source] = (bySource[n.source] || 0) + 1;
    this.bySource = bySource;

    for (const n of visible) {
      const css = colorFor[n.source] || '#8b949e';
      const color = Cesium.Color.fromCssColorString(css);

      // Cell towers carry an estimated range — drawing it is more honest than
      // a point, since the position is a centroid of observations.
      if (this.showRanges && n.radius && n.radius > 20) {
        this.source.entities.add({
          position: Cesium.Cartesian3.fromDegrees(n.lon, n.lat, 0),
          ellipse: {
            semiMinorAxis: Math.min(n.radius, 20000),
            semiMajorAxis: Math.min(n.radius, 20000),
            material: color.withAlpha(0.08),
            outline: true,
            outlineColor: color.withAlpha(0.4),
            classificationType: Cesium.ClassificationType.TERRAIN,
          },
          properties: { layer: 'netinfra', record: n },
        });
      }

      this.source.entities.add({
        position: Cesium.Cartesian3.fromDegrees(n.lon, n.lat, 0),
        point: {
          // Country aggregates scale with relay count; everything else is fixed.
          pixelSize: n.aggregate
            ? Math.min(26, 7 + Math.log10(Math.max(1, n.weight || 1)) * 8)
            : 7,
          color: color.withAlpha(0.9),
          outlineColor: color,
          outlineWidth: n.aggregate ? 2 : 1,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e3, 1.4, 3e6, 0.5),
        },
        properties: { layer: 'netinfra', record: n },
      });
    }
    return visible.length;
  }

  detail(rec) {
    const meta = this.sourceMeta[rec.source] || {};
    return {
      kind: (meta.label || rec.source).toUpperCase(),
      title: rec.title,
      accent: meta.color || '#8b949e',
      html: `
        ${rec.aggregate ? '<div class="alarm agg">Country-level aggregate</div>' : ''}
        <table>${rows([
          ['Detail', rec.subtitle],
          ['ASN', rec.asn ? `AS${rec.asn}` : null],
          ['Country', rec.country],
          ['Coordinates', `${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}`],
          ['Last heard', rec.heard ? new Date(rec.heard).toLocaleString() : null],
          ...Object.entries(rec.detail || {}),
          ['Tags', rec.tags],
        ])}</table>
        ${rec.source === 'atlas' ? `<a class="ext" href="https://atlas.ripe.net/probes/${encodeURIComponent(rec.id.split(':')[1] ?? '')}/"
           target="_blank" rel="noopener">Open in RIPE Atlas ↗</a>` : ''}
        ${rec.source === 'mesh' ? `<a class="ext" href="${rec.network === 'MeshCore'
          ? `https://map.meshcore.io/?lat=${rec.lat.toFixed(4)}&lon=${rec.lon.toFixed(4)}&zoom=14`
          : 'https://meshmap.net/'}" target="_blank" rel="noopener noreferrer">Open in ${esc(rec.network === 'MeshCore' ? 'MeshCore map' : 'MeshMap')} ↗</a>
          <p class="hint">Positions are what each node broadcasts about itself. Meshtastic nodes often
          blur theirs on purpose; the circle is that blur.</p>` : ''}
        ${rec.source === 'wigle' ? '<p class="hint">Wireless survey data is contributed by volunteers '
          + 'and reflects where a network was observed, not who owns it.</p>' : ''}`,
    };
  }
}

/* ================================================================== */
/* IOT SENSORS — Sensor.Community                                      */
/* ================================================================== */

export class IotLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'iot', 'IoT sensors');
    // Slow-moving: held for 72 hours, refreshed on demand.
    this.coverageTtlMs = INVENTORY_COVERAGE_MS;
    // Readings go stale faster than positions, but the position is the point.
    this.accumulate = true;
    this.cacheTtlMs = CURRENT_COVERAGE_MS;
    this.includeIndoor = false;
    this.colorBy = 'air';    // 'air' | 'noise' | 'model'
    this.byModel = {};
    this.labels = {};
    this.units = {};
    this.withAir = 0;
    this.withNoise = 0;
  }

  // Indoor sensors are always fetched and filtered in draw(), so this is a
  // display option too.
  settingsSig() { return 'all'; }

  async load({ bbox }) {
    // Always ask for indoor sensors too; the toggle filters at draw time.
    const box = this.padBbox(bbox);
    this.lastFetchedBbox = box;
    const data = await this.fetch('/api/iot', { bbox: box, indoor: '1' });
    this.labels = data.labels || {};
    this.units = data.units || {};
    this.remember(data.sensors);
    this.redraw();
  }

  draw(sensors) {
    const visible = this.includeIndoor ? sensors : sensors.filter((s) => !s.indoor);

    const byModel = {};
    for (const s of visible) byModel[s.model || 'unknown'] = (byModel[s.model || 'unknown'] || 0) + 1;
    this.byModel = byModel;
    this.withAir = visible.filter((s) => s.pm25 != null).length;
    this.withNoise = visible.filter((s) => s.noise != null).length;

    for (const s of visible) {
      let css = '#4cc9f0';
      if (this.colorBy === 'air' && s.air) css = s.air.color;
      else if (this.colorBy === 'noise' && s.noise != null) css = noiseColor(s.noise);
      const color = Cesium.Color.fromCssColorString(css);

      this.source.entities.add({
        position: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, 0),
        point: {
          pixelSize: s.indoor ? 6 : 9,
          color: color.withAlpha(0.9),
          outlineColor: s.indoor ? Cesium.Color.fromCssColorString('#8b949e') : color,
          outlineWidth: s.indoor ? 1 : 2,
          disableDepthTestDistance: DEPTH_FREE_M,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new Cesium.NearFarScalar(1e3, 1.5, 3e5, 0.4),
        },
        properties: { layer: 'iot', record: s },
      });
    }
    return visible.length;
  }

  detail(rec) {
    const readings = Object.entries(rec.readings || {}).map(([k, v]) => [
      this.labels[k] || k,
      `${v} ${this.units[k] || ''}`.trim(),
    ]);
    return {
      kind: 'IOT SENSOR',
      title: rec.model ? `${rec.model} #${rec.sensorId}` : `Sensor #${rec.sensorId}`,
      accent: rec.air?.color || '#4cc9f0',
      html: `
        ${rec.air ? `<div class="alarm" style="background:${rec.air.color}22;
           border-color:${rec.air.color}88;color:${rec.air.color}">
           PM2.5 ${rec.pm25} µg/m³ — ${esc(rec.air.label)}</div>` : ''}
        <table>${rows([
          ['Hardware', rec.model],
          ['Manufacturer', rec.manufacturer],
          ['Placement', rec.indoor ? 'Indoor' : 'Outdoor'],
          ['Position', `${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}`
            + (rec.exactLocation ? '' : ' (approximate)')],
          ['Altitude', rec.altitude != null ? `${rec.altitude} m` : null],
          ['Country', rec.country],
          ['Reported', rec.timestamp],
        ])}</table>
        <h4>Live readings</h4><table>${rows(readings)}</table>
        <a class="ext" href="https://maps.sensor.community/#14/${rec.lat}/${rec.lon}"
           target="_blank" rel="noopener">Open on Sensor.Community ↗</a>
        <p class="hint">Citizen-run hardware. Positions are self-declared and some
        owners deliberately blur them, so treat placement as approximate.</p>`,
    };
  }
}

function noiseColor(db) {
  if (db < 45) return '#7ee787';
  if (db < 55) return '#ffd166';
  if (db < 65) return '#ff9f1c';
  return '#ff2d55';
}

/* ================================================================== */
/* TRAFFIC — 511 cameras and incidents                                 */
/* ================================================================== */

export class TrafficLayer extends Layer {
  constructor(viewer) {
    super(viewer, 'traffic', 'Traffic (511)');
    // Cameras are fixed, but incidents clear — keep the window short.
    this.accumulate = true;
    this.cacheTtlMs = 15 * 60_000;
    this.showCameras = true;
    this.showIncidents = true;
    this.byState = {};
    this.problems = {};
    this.configuredStates = [];
    this.hint = null;
  }

  async load({ bbox }) {
    const box = this.padBbox(bbox);
    this.lastFetchedBbox = box;
    const data = await this.fetch('/api/traffic', { bbox: box });
    this.byState = data.byState || {};
    this.problems = data.problems || {};
    this.configuredStates = data.configuredStates || [];
    this.hint = data.hint || null;
    this.remember(data.features);
    this.redraw();
  }

  draw(features) {
    let shown = 0;
    for (const f of features) {
      if (f.kind === 'camera' && !this.showCameras) continue;
      if (f.kind === 'incident' && !this.showIncidents) continue;
      shown++;

      const css = f.kind === 'camera' ? '#ffd166' : '#ff2d55';
      if (f.kind === 'camera') {
        this.source.entities.add({
          position: Cesium.Cartesian3.fromDegrees(f.lon, f.lat, 0),
          billboard: {
            image: camSprite(css), width: 20, height: 20,
            disableDepthTestDistance: DEPTH_FREE_M,
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            scaleByDistance: new Cesium.NearFarScalar(1e3, 1.4, 3e5, 0.4),
          },
          properties: { layer: 'traffic', record: f },
        });
      } else {
        this.source.entities.add({
          position: Cesium.Cartesian3.fromDegrees(f.lon, f.lat, 0),
          point: {
            pixelSize: 11,
            color: Cesium.Color.fromCssColorString(css).withAlpha(0.9),
            outlineColor: Cesium.Color.fromCssColorString(css),
            outlineWidth: 2,
            disableDepthTestDistance: DEPTH_FREE_M,
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          },
          properties: { layer: 'traffic', record: f },
        });
      }
    }
    return shown;
  }

  detail(rec) {
    if (rec.kind === 'camera') {
      return {
        kind: `TRAFFIC CAMERA · ${rec.source.toUpperCase()}`,
        title: rec.title,
        accent: '#ffd166',
        html: `
          ${safeUrl(rec.image) ? `<img class="cam" src="${esc(safeUrl(rec.image))}" alt="camera view" data-hide-on-error>` : ''}
          <table>${rows([
            ['Roadway', rec.roadway],
            ['Direction', rec.direction],
            ['Status', rec.status],
            ['Coordinates', `${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}`],
          ])}</table>
          <p class="hint">State DOT camera, published for public traffic information.</p>`,
      };
    }
    return {
      kind: `INCIDENT · ${rec.source.toUpperCase()}`,
      title: rec.title,
      accent: '#ff2d55',
      html: `
        <table>${rows([
          ['Roadway', rec.roadway],
          ['Direction', rec.direction],
          ['Severity', rec.severity],
          ['Lanes affected', rec.lanesAffected],
          ['Reported', rec.started],
          ['Updated', rec.updated],
          ['Coordinates', `${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}`],
        ])}</table>
        ${rec.description ? `<h4>Detail</h4><p class="body">${esc(rec.description)}</p>` : ''}`,
    };
  }
}

/* ================================================================== */
/* WEATHER — RainViewer radar + satellite imagery overlays             */
/* ================================================================== */

export class WeatherOverlay {
  constructor(viewer) {
    this.viewer = viewer;
    this.data = null;
    this.radarLayer = null;
    this.satLayer = null;
    this.radarOn = false;
    this.satOn = false;
    this.frameIndex = -1;     // -1 = latest
    this.animating = false;
    this.timer = null;
    this.onUpdate = null;
  }

  async refresh() {
    // A new frame list shifts every index, so the frame on screen is
    // remembered by its timestamp. Watching the newest frame means following
    // the newest frame; a frame picked on the slider stays picked until it
    // ages out of the list.
    const before = this.currentFrame();
    const followLatest = this.frameIndex < 0 || before === this.frames[this.frames.length - 1];
    this.data = await api('/api/weather', this.forced ? { fresh: 1 } : null);
    this.fetchedAt = Date.now();
    this.frameIndex = followLatest ? -1 : this.frames.findIndex((f) => f.time === before?.time);
    if (this.radarOn) this.applyRadar();
    if (this.satOn) this.applySatellite();
    this.onUpdate?.();
    return this.data;
  }

  /** Fetch the frame list again, keeping the last one if the fetch fails. */
  async update() {
    try { await this.refresh(); } catch (e) { if (!this.data) throw e; }
  }

  get frames() { return this.data?.radar?.frames || []; }

  currentFrame() {
    const f = this.frames;
    if (!f.length) return null;
    return f[this.frameIndex < 0 ? f.length - 1 : Math.min(this.frameIndex, f.length - 1)];
  }

  makeLayer(url, alpha, maximumLevel = 12) {
    const provider = new Cesium.UrlTemplateImageryProvider({
      url,
      maximumLevel,
      credit: /gibs\.earthdata/.test(url) ? 'NASA GIBS' : 'RainViewer',
    });
    const layer = new Cesium.ImageryLayer(provider);
    layer.alpha = alpha;
    return layer;
  }

  applyRadar() {
    const frame = this.currentFrame();
    if (!frame) return;
    // A refresh that brought no new frame leaves the layer alone rather than
    // re-requesting every tile on screen.
    if (this.radarLayer && this.radarUrl === frame.url) return;
    // Respect the source's real resolution ceiling; beyond it RainViewer
    // serves a "Zoom Level Not Supported" placeholder image.
    const next = this.makeLayer(frame.url, 0.78, this.data?.radar?.maxLevel ?? 7);
    this.viewer.imageryLayers.add(next);
    // Add the replacement before removing the old one so the globe never
    // flashes bare basemap between frames.
    if (this.radarLayer) this.viewer.imageryLayers.remove(this.radarLayer, true);
    this.radarLayer = next;
    this.radarUrl = frame.url;
    this.redraw();
  }

  /**
   * Ask for a frame after a layer swap. The scene draws on demand, and
   * Cesium answers an imagery change by asking for a frame only after the
   * next one, so a swap made by a timer, with nothing else moving and no
   * click to nudge it, would leave the old frame on screen until the map
   * was touched. One frame is enough: Cesium keeps drawing while the new
   * tiles load.
   */
  redraw() { this.viewer.scene?.requestRender?.(); }

  applySatellite() {
    // RainViewer advertises an infrared band but publishes no frames, so the
    // server nominates a GIBS product instead. Use whichever is actually
    // available rather than silently drawing nothing.
    const frames = this.data?.satellite?.frames || [];
    const clouds = this.data?.clouds;
    const url = frames.length ? frames[frames.length - 1].url : clouds?.url;
    if (!url) return;
    if (this.satLayer && this.satUrl === url) return;
    const next = this.makeLayer(url, 0.6, clouds?.maxLevel ?? 12);
    this.viewer.imageryLayers.add(next);
    if (this.satLayer) this.viewer.imageryLayers.remove(this.satLayer, true);
    this.satLayer = next;
    this.satUrl = url;
    this.redraw();
    this.cloudLabel = frames.length ? 'RainViewer infrared' : (clouds?.label || 'cloud imagery');
  }

  /** True when something can actually be drawn for the CLOUD toggle. */
  get cloudsAvailable() {
    return !!(this.data?.satellite?.frames?.length || this.data?.clouds?.url);
  }

  async setRadar(on) {
    this.radarOn = on;
    if (on) {
      // Switching radar on means "show me now": start from the newest frame
      // of a fresh list, not whatever was fetched when the page loaded.
      this.frameIndex = -1;
      await this.update();
      this.applyRadar();
    } else {
      this.stop();
      if (this.radarLayer) { this.viewer.imageryLayers.remove(this.radarLayer, true); this.radarLayer = null; }
      this.radarUrl = null;
      this.redraw();
    }
    this.onUpdate?.();
  }

  async setSatellite(on) {
    this.satOn = on;
    if (on) {
      await this.update();
      this.applySatellite();
    } else if (this.satLayer) {
      this.viewer.imageryLayers.remove(this.satLayer, true);
      this.satLayer = null;
      this.satUrl = null;
      this.redraw();
    }
    this.onUpdate?.();
  }

  setFrame(i) {
    this.frameIndex = i;
    if (this.radarOn) this.applyRadar();
    this.onUpdate?.();
  }

  toggleAnimation() {
    this.animating ? this.stop() : this.play();
    return this.animating;
  }

  play() {
    if (!this.radarOn || !this.frames.length) return;
    this.animating = true;
    // Reflect the state change now — waiting for the first tick leaves the
    // button showing "play" for half a second after it was pressed.
    this.onUpdate?.();
    this.timer = setInterval(() => {
      const n = this.frames.length;
      this.frameIndex = ((this.frameIndex < 0 ? n - 1 : this.frameIndex) + 1) % n;
      this.applyRadar();
      this.onUpdate?.();
    }, 550);
  }

  stop() {
    this.animating = false;
    clearInterval(this.timer);
    this.timer = null;
    this.onUpdate?.();
  }
}

/* ================================================================== */
/* IMAGERY — NASA GIBS daily global satellite tiles                    */
/* ================================================================== */

export class ImageryOverlay {
  constructor(viewer) {
    this.viewer = viewer;
    this.layer = null;
    this.on = false;
    this.layers = [];
    this.selected = 'VIIRS_SNPP_CorrectedReflectance_TrueColor';
    this.date = null;
    this.alpha = 0.85;
    this.meta = null;
    this.onUpdate = null;
  }

  async apply() {
    const data = await api('/api/imagery', { layer: this.selected, date: this.date || undefined });
    this.layers = data.layers;
    this.meta = data.selected;
    if (!this.date) this.date = data.selected.date;

    const provider = new Cesium.UrlTemplateImageryProvider({
      url: data.selected.url,
      maximumLevel: data.selected.maxLevel,
      credit: 'NASA GIBS',
    });
    const next = new Cesium.ImageryLayer(provider);
    next.alpha = this.alpha;
    this.viewer.imageryLayers.add(next);
    if (this.layer) this.viewer.imageryLayers.remove(this.layer, true);
    this.layer = next;
    this.onUpdate?.();
  }

  async set(on) {
    this.on = on;
    if (on) await this.apply();
    else if (this.layer) {
      this.viewer.imageryLayers.remove(this.layer, true);
      this.layer = null;
      this.onUpdate?.();
    }
  }

  async setLayer(key) { this.selected = key; if (this.on) await this.apply(); }
  async setDate(d) { this.date = d; if (this.on) await this.apply(); }

  setAlpha(a) {
    this.alpha = a;
    if (this.layer) this.layer.alpha = a;
  }

  /** Step the imagery date by whole days. */
  async shiftDate(days) {
    const d = new Date(`${this.date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    const today = new Date();
    if (d > today) return;
    await this.setDate(d.toISOString().slice(0, 10));
  }
}

/* ================================================================== */
/* LABELS — place and road names as a transparent tile overlay         */
/* ================================================================== */

/**
 * CARTO publishes a labels-only basemap: transparent PNG tiles carrying just
 * place names and road names. Because it is an ordinary tile pyramid the
 * detail scales itself — motorways and city names when zoomed out, then
 * arterials, then residential street names as you come in.
 *
 * Since 25 Sep 2026 CARTO wants a (free) key for raster tiles. The server
 * holds it as CARTO_API_KEY and proxies the tiles under /tiles/carto/, so the
 * key never reaches the browser. Without one the overlay stays off and says why.
 *
 * It matters most with a Cesium Ion token, where the basemap is photographic
 * imagery with no lettering at all; over plain OSM raster tiles it sharpens
 * the labels already baked into the basemap.
 */
export class LabelsOverlay {
  constructor(viewer) {
    this.viewer = viewer;
    this.layer = null;
    this.on = false;
    this.style = 'dark';       // 'dark' | 'light'
    this.alpha = 1;
    // CARTO's lettering is deliberately understated for a basemap. Over
    // imagery it needs help, so the layer is drawn with boosted contrast and
    // brightness, and optionally stacked twice — two passes of the same
    // semi-transparent glyphs is what actually makes them punch.
    this.contrast = 2.2;
    this.brightness = 1.5;
    this.gamma = 0.75;
    this.boost = true;
    this.boostLayer = null;
    this.onUpdate = null;
    // Set from /api/config: false when the server has no CARTO key.
    this.available = true;
    this.onUnavailable = null;
  }

  tune(layer) {
    layer.alpha = this.alpha;
    layer.contrast = this.contrast;
    layer.brightness = this.brightness;
    layer.gamma = this.gamma;
    return layer;
  }

  url() {
    const set = this.style === 'light' ? 'light_only_labels' : 'dark_only_labels';
    // @2x keeps lettering legible on high-DPI displays. The demo snapshot
    // holds the standard tiles only.
    const retina = !globalThis.OP_DEMO && (window.devicePixelRatio || 1) > 1.25 ? '@2x' : '';
    // Same-origin proxy; the server adds the CARTO key. Relative, so it
    // resolves under a sub-path too.
    return `tiles/carto/${set}/{z}/{x}/{y}${retina}.png`;
  }

  apply() {
    const maximumLevel = globalThis.OP_DEMO?.labelsMaxLevel ?? 18;
    const provider = new Cesium.UrlTemplateImageryProvider({
      url: this.url(),
      maximumLevel,
      credit: '\u00a9 OpenStreetMap contributors, \u00a9 CARTO',
    });
    const next = this.tune(new Cesium.ImageryLayer(provider));
    this.viewer.imageryLayers.add(next);

    // Second pass over the first, which compounds the glyph alpha.
    let boostNext = null;
    if (this.boost) {
      boostNext = this.tune(new Cesium.ImageryLayer(
        new Cesium.UrlTemplateImageryProvider({
          url: this.url(), maximumLevel, credit: '',
        })));
      boostNext.alpha = this.alpha * 0.85;
      this.viewer.imageryLayers.add(boostNext);
    }

    if (this.layer) this.viewer.imageryLayers.remove(this.layer, true);
    if (this.boostLayer) this.viewer.imageryLayers.remove(this.boostLayer, true);
    this.layer = next;
    this.boostLayer = boostNext;
    this.onUpdate?.();
  }

  removeLayers() {
    if (this.layer) { this.viewer.imageryLayers.remove(this.layer, true); this.layer = null; }
    if (this.boostLayer) { this.viewer.imageryLayers.remove(this.boostLayer, true); this.boostLayer = null; }
  }

  set(on) {
    if (on && !this.available) {
      this.on = false;
      this.removeLayers();
      this.onUnavailable?.();
      this.onUpdate?.();
      return;
    }
    this.on = on;
    if (on) this.apply();
    else { this.removeLayers(); this.onUpdate?.(); }
  }

  setStyle(style) { this.style = style; if (this.on) this.apply(); }

  setContrast(c) {
    this.contrast = c;
    // Brightness and gamma track contrast so one slider reads as "punchier".
    this.brightness = 1 + (c - 1) * 0.35;
    this.gamma = Math.max(0.5, 1 - (c - 1) * 0.18);
    if (this.layer) this.tune(this.layer);
    if (this.boostLayer) { this.tune(this.boostLayer); this.boostLayer.alpha = this.alpha * 0.85; }
    this.onUpdate?.();
  }

  setBoost(on) { this.boost = on; if (this.on) this.apply(); }

  setAlpha(a) {
    this.alpha = a;
    if (this.layer) this.layer.alpha = a;
    if (this.boostLayer) this.boostLayer.alpha = a * 0.85;
  }

  /** Keep lettering above any overlay added after it (radar, imagery). */
  bringToFront() {
    const raise = this.viewer.imageryLayers.raiseToTop;
    if (!raise) return;
    if (this.layer) this.viewer.imageryLayers.raiseToTop(this.layer);
    if (this.boostLayer) this.viewer.imageryLayers.raiseToTop(this.boostLayer);
  }
}

/* ================================================================== */
/* HOST ENRICHMENT — reputation lookup for a Shodan result             */
/* ================================================================== */

/**
 * @param {string} ip
 * @param {Element|(() => Element|null)} slot  A node, or — preferably — a
 *   function that resolves the live node at the moment of writing, so a slow
 *   lookup cannot write into a panel the operator has already clicked away
 *   from.
 */
export async function enrichHost(ip, slot) {
  const target = () => (typeof slot === 'function' ? slot() : slot);
  let d;
  try {
    d = await api('/api/enrich', { ip });
  } catch (e) {
    const s = target();
    if (s) s.innerHTML = `<p class="hint">Enrichment unavailable: ${esc(e.message)}</p>`;
    return;
  }

  const parts = [];

  const gn = d.greynoise || {};
  if (gn.error) {
    parts.push(`<h4>Scanner reputation</h4><p class="hint">GreyNoise: ${esc(gn.error)}</p>`);
  } else if (gn.seen) {
    const bad = gn.classification === 'malicious';
    parts.push(`<h4>Scanner reputation</h4>
      <div class="verdict ${bad ? 'bad' : gn.riot ? 'ok' : 'warn'}">
        ${bad ? 'Known malicious scanner'
          : gn.riot ? 'Known benign service' : 'Observed scanning the internet'}
      </div>
      <table>${rows([
        ['Classification', gn.classification],
        ['Attributed to', gn.name],
        ['Mass-scanner', gn.noise ? 'yes' : 'no'],
        ['Common business service', gn.riot ? 'yes' : 'no'],
        ['Last seen', gn.lastSeen],
      ])}</table>`);
  } else {
    parts.push('<h4>Scanner reputation</h4>'
      + '<div class="verdict ok">Not observed scanning by GreyNoise</div>');
  }

  if (d.onC2List && d.botnetC2) {
    const c = d.botnetC2;
    parts.push(`<h4>Threat intelligence</h4>
      <div class="verdict bad">Listed as active botnet C2 — ${esc(c.malware || 'unknown family')}</div>
      <table>${rows([
        ['Malware family', c.malware],
        ['C2 port', c.port],
        ['Status', c.status],
        ['Hostname', c.hostname],
        ['Network', c.asName],
        ['First seen', c.firstSeen],
        ['Last online', c.lastOnline],
      ])}</table>`);
  } else {
    parts.push('<h4>Threat intelligence</h4>'
      + '<div class="verdict ok">Not on the abuse.ch botnet C2 list</div>');
  }

  const s = target();
  if (s) s.innerHTML = parts.join('');
}

/**
 * The "Nearby photos" block of the detail panel: up to four photos, closest
 * first, each with the source, date, distance, author and licence that
 * showing it requires.
 */
const PHOTO_SOURCE_NAMES = { wikimedia: 'Wikimedia Commons', flickr: 'Flickr', mapillary: 'Mapillary' };
export function nearbyPhotosHtml(d) {
  const photos = (d?.photos || []).filter((p) => safeUrl(p.photo, { httpsOnly: true }));
  const km = (m) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.round(m)} m`);
  const src = d?.sources || {};
  const names = (pred) => Object.keys(PHOTO_SOURCE_NAMES).filter((k) => src[k] && pred(src[k])).map((k) => PHOTO_SOURCE_NAMES[k]);
  const asked = names((v) => v.status !== 'not configured');
  const failed = Object.entries(src).filter(([k, v]) => v?.status === 'error' && PHOTO_SOURCE_NAMES[k])
    .map(([k, v]) => `${PHOTO_SOURCE_NAMES[k]}: ${v.error || 'failed'}`);
  const missing = [src.flickr?.status === 'not configured' && 'FLICKR_API_KEY',
    src.mapillary?.status === 'not configured' && 'MAPILLARY_TOKEN'].filter(Boolean);
  const from = asked.length ? asked.join(', ') : 'Wikimedia Commons';
  const extra = (failed.length ? `<p class="hint">${esc(failed.join(' · '))}</p>` : '')
    + (missing.length ? `<p class="hint">Add ${esc(missing.join(' or '))} in settings to search more sources.</p>` : '');
  if (!photos.length) {
    return `<h4>Nearby photos</h4><p class="hint">No geotagged photos from the past year within ${esc(km(d?.searchedM || 1000))} on ${esc(from)}. Older ones are not shown.</p>${extra}`;
  }
  const cells = photos.map((p) => {
    const page = safeUrl(p.page);
    const img = `<img src="${esc(safeUrl(p.photo, { httpsOnly: true }))}" alt="${esc(p.title || 'photo')}" loading="lazy" referrerpolicy="no-referrer" data-hide-on-error>`;
    const lic = p.license
      ? (safeUrl(p.licenseUrl)
        ? `<a href="${esc(safeUrl(p.licenseUrl))}" target="_blank" rel="noopener noreferrer">${esc(p.license)}</a>`
        : esc(p.license))
      : null;
    const when = p.date ? `${p.dateKind === 'taken' ? '' : 'uploaded '}${esc(p.date)}` : 'undated';
    const source = PHOTO_SOURCE_NAMES[p.source] || 'photo';
    return `<figure class="np">
        ${page ? `<a href="${esc(page)}" target="_blank" rel="noopener noreferrer" title="${esc(p.title || '')}">${img}</a>` : img}
        <figcaption>${esc(km(p.distanceM || 0))} away · ${when}<br>${esc(p.credit || 'Unknown author')}${lic ? ` · ${lic}` : ''} · ${esc(source)}</figcaption>
      </figure>`;
  }).join('');
  return `<h4>Nearby photos</h4><div class="np-grid">${cells}</div>
    <p class="hint">The ${photos.length === 1 ? 'closest photo' : `${photos.length} closest photos`} from the past year within ${esc(km(d.withinM || 1000))},
    from ${esc(from)}. Positions are where each uploader says the camera stood.</p>${extra}`;
}

/** Whether a pick has a fixed place on the ground worth looking at. */
export function groundPoint(layerId, rec) {
  if (layerId === 'flights' || layerId === 'satellites') return null;
  const lat = Number(rec?.lat);
  const lon = Number(rec?.lon);
  if (rec?.lat == null || rec?.lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/** Google's own page for the panorama nearest a point. Needs no key. */
export function streetViewLink(lat, lon) {
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lon.toFixed(6)}`;
}

/** The Maps Embed API address of that panorama, or null without a key. */
export function streetViewEmbedUrl(key, lat, lon) {
  if (!/^[\w-]{20,80}$/.test(String(key || ''))) return null;
  return `https://www.google.com/maps/embed/v1/streetview?key=${encodeURIComponent(key)}`
    + `&location=${lat.toFixed(6)},${lon.toFixed(6)}`;
}

export { api };

/* ================================================================== */
/* BASE MAP — swappable ground imagery                                 */
/* ================================================================== */

/**
 * The layer under everything else.
 *
 * Cesium's base imagery is just index 0 of the imagery stack, so swapping
 * providers means adding the replacement and removing the old one — in that
 * order, so the globe is never briefly bare. Everything the other overlays
 * add (radar, cloud, GIBS, labels) sits above index 0 and is untouched.
 *
 * OSM stays the default. Satellite imagery is a deliberate choice: it costs
 * a scene search, renders more slowly, and has holes where cloud was.
 */

/** Drawn by the browser with no server round trip and no scene to pick. */
const BUILTIN_BASEMAPS = new Set(['osm', 'cesium']);

/** Providers whose imagery is a dated scene over a particular place. */
const SCENE_BASED = new Set(['sentinel2', 'gee', 'wayback']);

/** Scene searches narrowed by a date window and a cloud limit. */
const WINDOWED = new Set(['sentinel2', 'gee']);

export class BasemapOverlay {
  constructor(viewer) {
    this.viewer = viewer;
    this.provider = 'osm';
    // Which provider the boot layer actually is. With a Cesium Ion token the
    // globe starts on aerial imagery, not the street map, and the menu has to
    // say so rather than mislabel what is on screen.
    this.builtinKey = null;
    this.layer = null;            // our layer, once we have replaced the original
    this.original = null;         // the layer Cesium started with
    this.scenes = [];
    this.sceneId = null;
    this.from = null;
    this.to = null;
    this.maxCloud = 40;
    this.status = 'idle';
    this.error = null;
    this.meta = null;
    this.onUpdate = null;
  }

  /** Remember the layer Cesium booted with so returning to it is exact. */
  adopt() {
    this.original = this.viewer.imageryLayers.get(0) || null;
  }

  /**
   * Whether a camera settle should re-run the scene search.
   *
   * Only the scene-based providers: what covers Atlanta does not cover
   * Rotterdam. The builtins and the vector map are global and are applied
   * once, so re-searching on every settle would rebuild an identical layer —
   * a visible flash, and for Shortbread a whole tile pyramid thrown away and
   * fetched again. Worse for aerial, which has no scenes to find at all and
   * would keep declaring itself empty.
   */
  get active() { return SCENE_BASED.has(this.provider); }

  /** Whether the date window and cloud limit apply to this provider. */
  get windowed() { return WINDOWED.has(this.provider); }

  /** Default window: the last month, which is 2-6 Sentinel-2 passes. */
  defaultWindow() {
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 86400_000);
    return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
  }

  async setProvider(key, ctx) {
    this.provider = key;
    // The boot layer is already one of the builtins, so going back to it is
    // exact and costs no tiles. The *other* builtin has to be built.
    //
    // These two were once the same branch, on the assumption that "the layer
    // Cesium booted with" meant OSM. With an Ion token it does not — the
    // globe boots on aerial — so picking Streets handed back the boot layer
    // and quietly showed aerial under a street-map label. Two menu entries,
    // one picture, no error.
    if (key === this.builtinKey) { this.restoreBuiltin(); return; }
    if (BUILTIN_BASEMAPS.has(key)) { this.applyBuiltin(key); return; }
    if (!this.from || !this.to) Object.assign(this, this.defaultWindow());
    await this.search(ctx);
  }

  /** Build the builtin that is *not* what the globe booted with. */
  applyBuiltin(key) {
    this.sceneId = null;
    this.scenes = [];
    this.error = null;
    if (key === 'cesium') {
      // World Imagery comes from the Ion session and arrives as a ready-made
      // layer rather than a provider, so it skips applyProvider.
      this.applyLayer(Cesium.ImageryLayer.fromWorldImagery({}));
    } else {
      // The static demo carries its own copy of these tiles.
      const demo = globalThis.OP_DEMO?.osmTiles;
      this.applyProvider(new Cesium.OpenStreetMapImageryProvider({
        url: demo?.url || 'https://tile.openstreetmap.org/',
        ...(demo?.maxLevel ? { maximumLevel: demo.maxLevel } : {}),
        credit: '© OpenStreetMap contributors',
      }));
    }
    this.status = 'ok';
    this.onUpdate?.();
  }

  restoreBuiltin() {
    this.sceneId = null;
    this.scenes = [];
    this.status = 'idle';
    this.error = null;
    // Show the original again *before* removing ours, so there is never a
    // frame with no ground at all.
    if (this.original) {
      this.original.show = true;
      this.viewer.imageryLayers.lowerToBottom(this.original);
    }
    if (this.layer) {
      this.viewer.imageryLayers.remove(this.layer, true);
      this.layer = null;
    }
    this.appliedUrl = null;
    clearTimeout(this._pendingTimer);
    this.searchSeq = (this.searchSeq || 0) + 1;   // drop any reply still on its way
    this.onUpdate?.();
  }

  /**
   * Find what is available over the current view.
   *
   * `quiet` is the follow-up for a Wayback answer still being completed: it
   * keeps the status and the imagery as they are instead of flashing
   * "searching" every few seconds. A newer search makes an older one's
   * answer stale, and a stale answer is dropped, so a slow reply for a place
   * already left cannot replace the imagery for where the camera is now.
   */
  async search(ctx, { quiet = false } = {}) {
    const seq = this.searchSeq = (this.searchSeq || 0) + 1;
    clearTimeout(this._pendingTimer);
    if (!quiet) {
      this.status = 'loading';
      this.error = null;
      this.onUpdate?.();
    }
    try {
      const d = await api('/api/basemap', {
        provider: this.provider,
        bbox: ctx?.bbox || undefined,
        from: this.from, to: this.to, maxCloud: this.maxCloud,
      });
      if (seq !== this.searchSeq) return;
      this.meta = d;
      this.scenes = d.scenes || [];
      // Wayback has drawn the newest mosaic and is still finding the older
      // versions: ask again shortly, quietly, for as long as it keeps saying
      // so (about two minutes at most) and nothing newer has been asked.
      if (d.pending) {
        const provider = this.provider;
        this._pendingTries = quiet ? (this._pendingTries || 0) + 1 : 0;
        if (this._pendingTries < 30) {
          this._pendingTimer = setTimeout(() => {
            if (seq === this.searchSeq && this.provider === provider && this.active) {
              this.search(ctx, { quiet: true }).catch(() => {});
            }
          }, 4000);
        }
      }

      if (d.vector && d.url) {
        // Vector tiles are drawn in the browser, so there is no scene to
        // pick and nothing to search for — apply and done.
        this.sceneId = null;
        this.applyProvider(new ShortbreadImageryProvider({
          url: d.url, dataMaximumLevel: d.maxLevel || 14, maximumLevel: SHORTBREAD_DRAW_MAX,
          credit: d.attribution,
        }));
        this.status = 'ok';
        this.onUpdate?.();
        return;
      }
      if (d.tiles && d.url) {
        // A ready-made tile set with nothing to choose (the demo's satellite
        // mosaic): apply it as is.
        this.sceneId = null;
        this.applyTiles(d.url, d.maxLevel, d.attribution);
      } else if (this.provider === 'gee' && d.composite) {
        this.sceneId = d.composite.id;
        this.applyTiles(d.composite.url, d.maxLevel, d.attribution);
      } else if (this.scenes.length) {
        // Keep the operator's pick if it is still in range, else take the
        // newest. The clearest scene is offered in the menu, not forced.
        const keep = this.scenes.find((s) => s.id === this.sceneId);
        const pick = keep || this.scenes[0];
        this.sceneId = pick.id;
        this.applyTiles(pick.url, d.maxLevel, d.attribution);
      } else {
        this.status = 'empty';
        this.error = 'No imagery in this window — widen the dates or raise the cloud limit.';
        this.onUpdate?.();
        return;
      }
      this.status = 'ok';
    } catch (e) {
      if (seq !== this.searchSeq) return;
      // A failed follow-up leaves the newest mosaic on screen; only a search
      // the operator is waiting on reports the failure.
      if (quiet) return;
      this.status = 'error';
      this.error = e.message;
    }
    this.onUpdate?.();
  }

  async selectScene(id, ctx) {
    const s = this.scenes.find((x) => x.id === id);
    if (!s) return;
    this.sceneId = id;
    this.applyTiles(s.url, this.meta?.maxLevel, this.meta?.attribution);
    this.onUpdate?.();
    void ctx;
  }

  applyTiles(url, maxLevel, credit) {
    // The same tiles already on the globe: keep the layer as it is. Every
    // camera settle searches again, and so does each Wayback follow-up;
    // replacing an identical layer each time reloaded the imagery under you.
    if (this.layer && this.appliedUrl === url) return;
    this.applyProvider(new Cesium.UrlTemplateImageryProvider({
      url,
      maximumLevel: maxLevel || 15,
      credit: credit || '',
    }));
    this.appliedUrl = url;
  }

  /** Swap in any imagery provider, raster or self-drawn. */
  applyProvider(provider) {
    this.applyLayer(new Cesium.ImageryLayer(provider));
  }

  /** Swap in a ready-made layer. */
  applyLayer(next) {
    // applyTiles names the URL after this returns; anything else (a vector
    // map) has none.
    this.appliedUrl = null;
    this.viewer.imageryLayers.add(next);
    this.viewer.imageryLayers.lowerToBottom(next);
    // Only now drop what it replaced: adding first means no bare globe.
    if (this.layer) this.viewer.imageryLayers.remove(this.layer, true);
    else if (this.original) this.original.show = false;
    this.layer = next;
  }

  async setWindow({ from, to, maxCloud }, ctx) {
    if (from) this.from = from;
    if (to) this.to = to;
    if (maxCloud != null) this.maxCloud = maxCloud;
    if (this.active) await this.search(ctx);
    else this.onUpdate?.();
  }
}
