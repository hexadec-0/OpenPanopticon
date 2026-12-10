#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
/**
 * OPENPANOPTICON — OSINT Data Fusion
 * Zero-dependency Node server: static host + authenticated upstream proxy.
 *
 * Every credential stays in this process, with one deliberate exception: the
 * Cesium Ion token is handed to the browser (via /api/config), because Cesium
 * streams terrain and imagery from the browser by design. Scope that token to
 * read-only access on the assets you use.
 * Run:  node server.js      (Node 22+ required: global fetch and WebSocket)
 */

'use strict';

if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error(`  Node ${process.version} is too old. OpenPanopticon needs Node 22 or newer.`);
  process.exit(1);
}

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const dns = require('node:dns');
const zlib = require('node:zlib');
const { AsyncLocalStorage } = require('node:async_hooks');
const { URL } = require('node:url');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const ROOT = __dirname;
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const PUBLIC_DIR = path.join(ROOT, 'public');
// Runtime data (disk cache, TLE copies). Overridable so the test suite can
// point it at a throwaway directory instead of the real cache.
const PROVIDERS_DIR = process.env.OPENPANOPTICON_DATA_DIR || path.join(ROOT, 'providers');

// This folder used to be called vendor/. Carry an existing one over, so an
// upgrade keeps the cached answers it already paid for.
if (!process.env.OPENPANOPTICON_DATA_DIR) {
  const legacy = path.join(ROOT, 'vendor');
  try {
    if (fs.existsSync(legacy) && !fs.existsSync(PROVIDERS_DIR)) fs.renameSync(legacy, PROVIDERS_DIR);
  } catch (e) {
    console.warn(`  could not move vendor/ to providers/: ${e.message}`);
  }
}

const ENV_FILE = process.env.OPENPANOPTICON_ENV_FILE || path.join(ROOT, '.env');
// Variables that took their value from .env rather than the real environment.
// The settings menu may rewrite these; the rest are fixed from outside.
const ENV_FROM_FILE = new Set();
loadDotEnv(ENV_FILE);

const CFG = {
  port: parseInt(process.env.PORT || '8420', 10),
  host: process.env.HOST || '127.0.0.1',
  shodanKey: (process.env.SHODAN_API_KEY || '').trim(),
  windyKey: (process.env.WINDY_API_KEY || '').trim(),
  youtubeKey: (process.env.YOUTUBE_API_KEY || '').trim(),
  googleEmbedKey: (process.env.GOOGLE_MAPS_EMBED_KEY || '').trim(),
  flickrKey: (process.env.FLICKR_API_KEY || '').trim(),
  mapillaryToken: (process.env.MAPILLARY_TOKEN || '').trim(),
  cesiumIonToken: (process.env.CESIUM_ION_TOKEN || '').trim(),
  openSkyId: (process.env.OPENSKY_CLIENT_ID || '').trim(),
  openSkySecret: (process.env.OPENSKY_CLIENT_SECRET || '').trim(),
  spaceTrackUser: (process.env.SPACETRACK_USER || '').trim(),
  spaceTrackPassword: (process.env.SPACETRACK_PASSWORD || '').trim(),
  owcdbKey: (process.env.OPENWEBCAMDB_API_KEY || '').trim(),
  firmsKey: (process.env.FIRMS_MAP_KEY || '').trim(),
  edisUrl: (process.env.EDIS_API_URL || '').trim(),
  edisKey: (process.env.EDIS_API_KEY || '').trim(),
  aisKey: (process.env.AISSTREAM_API_KEY || '').trim(),
  openCellIdKey: (process.env.OPENCELLID_API_KEY || '').trim(),
  wigleName: (process.env.WIGLE_API_NAME || '').trim(),
  wigleToken: (process.env.WIGLE_API_TOKEN || '').trim(),
  greyNoiseKey: (process.env.GREYNOISE_API_KEY || '').trim(),
  eiaKey: (process.env.EIA_API_KEY || '').trim(),
  cloudflareToken: (process.env.CLOUDFLARE_API_TOKEN || '').trim(),
  cartoKey: (process.env.CARTO_API_KEY || '').trim(),
  // myACLED account login, for the OAuth password grant the ACLED API takes.
  acledEmail: (process.env.ACLED_EMAIL || '').trim(),
  acledPassword: (process.env.ACLED_PASSWORD || '').trim(),
  // YouTube channels whose live streams are cameras, checked whatever is in
  // view: @handles or UC… channel ids, comma-separated.
  ytCamChannels: parseList(process.env.YOUTUBE_CAM_CHANNELS ?? '@ncsu-sat,@caryncgovchannel'),
  // Unfiltered community ADS-B aggregator merged with OpenSky: adsb.lol,
  // airplanes.live, adsb.fi, or off. See ADSB_FEEDS.
  adsbFeed: (process.env.ADSB_FEED ?? 'adsb.lol').trim().toLowerCase() || 'off',
  // 511 state feeds: "TX:key,GA:key,NY:key" — see the 511 section below.
  fiveElevenKeys: parse511(process.env.FIVE_ELEVEN_KEYS || ''),
};

function parseList(raw) {
  return [...new Set(String(raw).split(',').map((s) => s.trim()).filter((s) => /^(@[\w.-]{3,30}|UC[\w-]{22})$/.test(s)))];
}

function parse511(raw) {
  const out = {};
  for (const pair of String(raw).split(',')) {
    const [state, key] = pair.split(':').map((s) => (s || '').trim());
    if (state && key) out[state.toUpperCase()] = key;
  }
  return out;
}

function loadDotEnv(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(m[1] in process.env)) { process.env[m[1]] = v; ENV_FROM_FILE.add(m[1]); }
  }
}

// ---------------------------------------------------------------------------
// Cache retention: cache.conf
// ---------------------------------------------------------------------------
//
// How long each kind of thing is held, in one file an operator can edit
// without reading this one: cache.conf in the project folder (or wherever
// OPENPANOPTICON_CACHE_CONF points). It is written with the defaults and an
// explanation of every setting the first time the server starts, and read
// again whenever it changes, so an edit takes effect without a restart. A
// setting that is missing, misspelt or unreadable keeps its default and is
// reported in the console.
//
// Durations are a number and a unit: 90s, 30m, 6h, 3d, 2w (no unit means
// seconds). 0 means do not keep it at all. Sizes take MB or GB.

const CACHE_CONF_FILE = process.env.OPENPANOPTICON_CACHE_CONF || path.join(ROOT, 'cache.conf');

// [section, key, default, what it holds]. Order and wording are the file's.
const CACHE_SCHEMA = [
  ['maps', 'tiles', '30d', 'Map tiles on disk in providers/tiles: aerial imagery, street and vector\n# maps, place labels, NASA imagery, Sentinel-2 scenes. A tile is fetched again\n# this long after it was downloaded, however often it is used.'],
  ['maps', 'tiles_max_size', '4096MB', 'Largest the tile folder may grow. Past it, the oldest tiles go first.'],
  ['maps', 'browser', '30d', 'How long the browser keeps its own copy of a tile, on top of the disk one.'],
  ['maps', 'scenes', '3d', 'Sentinel-2 scene searches: which scenes cover a view (not the imagery).'],
  ['shodan', 'hosts', '60d', 'Shodan search results. Every miss spends a query credit, so this is also\n# how long a view is not paid for twice.'],
  ['shodan', 'credits', '1m', 'The remaining-credit count shown in the sidebar.'],
  ['overpass', 'infrastructure', '30d', 'OSM infrastructure layer (masts, substations, cameras, military, ...).\n# Overpass is donated capacity and rate-limits hard; mapped things change\n# over weeks.'],
  ['overpass', 'alpr', '30d', 'ALPR / Flock camera layer.'],
  ['overpass', 'truncated', '1h', 'An answer that hit the item cap is incomplete, so it is held in memory\n# only, for this long, and never written to disk.'],
  ['network', 'infrastructure', '30d', 'RIPE Atlas probes, cell towers (OpenCelliD), WiFi (WiGLE), Tor relays.'],
  ['network', 'mesh_live', '15m', 'Meshtastic nodes from meshmap.net (the whole world, one file; positions move).'],
  ['network', 'mesh_directory', '2h', 'MeshCore nodes from map.meshcore.io (the whole world, one large file).'],
  ['cameras', 'directories', '14d', 'Webcam directories: NYC DOT, OpenWebcamDB, ALERTCalifornia, Caltrans,\n# TfL JamCams, Digitraffic (Finland), DriveBC, JMA volcano cameras.'],
  ['cameras', 'agency', '6h', 'Road-agency and public cameras from the OSIRIS catalogue, per region, and\n# the camera lists of USGS HIVIS, PhenoCam, Statens vegvesen, MLIT river.go.jp,\n# Taiwan WRA, Catalonia, Tenerife and Vitoria-Gasteiz: which cameras exist and\n# their addresses (the pictures are always live).'],
  ['cameras', 'youtube_live', '7d', 'YouTube live cameras found per view cell and on the listed channels:\n# which streams they are and where. Finding them costs 100-300 YouTube quota\n# units a cell, so they are held a week.'],
  ['cameras', 'youtube_live_check', '30m', 'How often the YouTube live cameras in view are checked to still be live\n# (1 quota unit per 50 cameras).'],
  ['cameras', 'windy', '6h', 'Windy webcams per view cell, every page of them. Positions and players\n# stay valid; Windy\'s preview-image links can expire sooner, which only\n# matters for a camera without a player.'],
  ['youtube', 'videos', '72h', 'YouTube geotagged-video searches. A search spends 100-300 units of the\n# 10,000-unit daily YouTube Data API quota, so a view is not paid for twice.'],
  ['youtube', 'window', '72h', 'How far back each YouTube search looks for uploads, counted from when\n# the search runs. A held search keeps showing the window it was asked for.'],
  ['satellites', 'elements', '14d', 'Orbital elements from CelesTrak. Only accurate near their epoch: older\n# elements put low-orbit objects tens of kilometres from where they are.'],
  ['aircraft', 'airframes', '3d', 'Aircraft type and registration lookups.'],
  ['vessels', 'photos', '7d', 'Ship photos found on Wikimedia Commons by IMO or MMSI, and the ships\n# found to have none (so they are not asked about again on every click).'],
  ['aircraft', 'routes', '30m', 'Flight routes by callsign. The same flight number flies different legs\n# on different days.'],
  ['aircraft', 'trails', '4m', 'How long each segment of an aircraft trail stays on screen before it\n# drops off the tail. Longer shows more of the track and more clutter; 0\n# draws no trails. At most 240 fixes are kept per aircraft.'],
  ['places', 'geocode', '3d', 'Place-name searches.'],
  ['places', 'seismic', '3d', 'Seismometer station lists.'],
  ['places', 'photos', '7d', 'Nearby-photo lookups on Wikimedia Commons, shown in the detail panel.'],
  ['current', 'events', '1h', 'Hazards, alerts and news: GDACS, EONET, USGS, EMSC, NWS, MeteoAlarm,\n# FAA TFRs, Copernicus EMS, FIRMS, EDIS. An old alert drawn as live is worse\n# than none.'],
  ['current', 'traffic', '1h', 'Traffic incidents and cameras from 511 services.'],
  ['current', 'sensors', '1h', 'Live sensor readings (Sensor.Community).'],
  ['current', 'threats', '1h', 'Feodo botnet command-and-control list.'],
  ['current', 'outages', '1h', 'Internet outages (IODA) and power outages (ODIN).'],
  ['current', 'radar', '4m', 'Weather radar frame list.'],
  ['datafeeds', 'refresh', '30m', 'How often the Datafeeds panel checks service status pages, trending searches\n# and topics, and headlines on its own, and how long each answer is held.\n# The refresh button in the panel always checks at once. 0 turns the\n# automatic checks off.'],
  ['memory', 'max_entries', '5000', 'Most answers held in memory at once. The disk copies stay; this only\n# bounds memory.'],
  ['memory', 'label_tiles', '3000', 'Place-label tiles held in memory, on top of the disk copy.'],
];

const kindOf = (name) => (name === 'maps.tiles_max_size' ? 'size' : name.startsWith('memory.') ? 'count' : 'duration');

function parseDuration(v) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?$/i.exec(String(v).trim());
  if (!m) return null;
  const unit = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[(m[2] || 's').toLowerCase()];
  return Math.round(Number(m[1]) * unit);
}
function parseSize(v) {
  const m = /^(\d+(?:\.\d+)?)\s*(kb|mb|gb|tb)?$/i.exec(String(v).trim());
  if (!m) return null;
  return Math.round(Number(m[1]) * { kb: 2 ** 10, mb: 2 ** 20, gb: 2 ** 30, tb: 2 ** 40 }[(m[2] || 'mb').toLowerCase()]);
}
function parseCount(v) {
  const m = /^\d+$/.exec(String(v).trim());
  return m ? Number(m[0]) : null;
}
function parseSetting(name, v) {
  const k = kindOf(name);
  return k === 'size' ? parseSize(v) : k === 'count' ? parseCount(v) : parseDuration(v);
}

/** Current settings, by "section.key": milliseconds, bytes or a count. */
const RETAIN = {};
/** The same settings as written (30d, 4096MB), for the settings menu. */
const RETAIN_TEXT = {};
let cacheConfProblems = [];

/** Old names still read from a hand-edited file: the panel was "Intel" before it was "Datafeeds". */
const CACHE_RENAMED = { 'intel.refresh': 'datafeeds.refresh' };

/** Read cache.conf over the defaults. Returns what it could not use. */
function loadCacheConf(file = CACHE_CONF_FILE) {
  const vals = Object.fromEntries(CACHE_SCHEMA.map(([sec, key, def]) => [`${sec}.${key}`, parseSetting(`${sec}.${key}`, def)]));
  const texts = Object.fromEntries(CACHE_SCHEMA.map(([sec, key, def]) => [`${sec}.${key}`, def]));
  const problems = [];
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* none yet: defaults */ }
  const set = new Set();
  if (text != null) {
    let sec = '';
    text.split(/\r?\n/).forEach((raw, i) => {
      const line = raw.replace(/\s+[#;].*$/, '').trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) return;
      const head = /^\[([\w.-]+)\]$/.exec(line);
      if (head) { sec = head[1].toLowerCase(); return; }
      const kv = /^([\w.-]+)\s*[=:]\s*(.+)$/.exec(line);
      if (!kv) { problems.push(`line ${i + 1}: expected "name = value"`); return; }
      const typed = sec ? `${sec}.${kv[1].toLowerCase()}` : kv[1].toLowerCase();
      const name = CACHE_RENAMED[typed] || typed;
      if (!(name in vals)) { problems.push(`line ${i + 1}: no setting called "${name}"`); return; }
      const v = parseSetting(name, kv[2]);
      if (v == null) { problems.push(`line ${i + 1}: "${kv[2].trim()}" is not a ${kindOf(name)} (${name})`); return; }
      vals[name] = v;
      texts[name] = kv[2].trim();
      set.add(name);
    });
  }
  // TILE_CACHE_MAX_MB in .env predates this file; honour it unless the file says otherwise.
  if (!set.has('maps.tiles_max_size') && Number(process.env.TILE_CACHE_MAX_MB) > 0) {
    vals['maps.tiles_max_size'] = Number(process.env.TILE_CACHE_MAX_MB) * 2 ** 20;
    texts['maps.tiles_max_size'] = `${Number(process.env.TILE_CACHE_MAX_MB)}MB`;
  }
  vals['maps.tiles_max_size'] = Math.max(64 * 2 ** 20, vals['maps.tiles_max_size']);
  Object.assign(RETAIN, vals);
  Object.assign(RETAIN_TEXT, texts);
  cacheConfProblems = problems;
  return { found: text != null, problems };
}

/** The file as first written: every setting at its default, explained. */
function cacheConfText() {
  const out = [
    '# OpenPanopticon cache retention',
    '#',
    '# How long each kind of data is kept before it is fetched again. Edit and',
    '# save: the server picks changes up within a few seconds, no restart needed',
    '# (reload the page too, so the browser follows).',
    '#',
    '# Durations: a number and a unit - 90s, 30m, 6h, 3d, 2w. 0 = do not keep.',
    '# Sizes: MB or GB. Delete a line to go back to its default.',
  ];
  let sec = null;
  for (const [s, key, def, help] of CACHE_SCHEMA) {
    if (s !== sec) { out.push('', `[${s}]`); sec = s; }
    out.push('', `# ${help}`, `${key} = ${def}`);
  }
  return out.join('\n') + '\n';
}

/** Longest any answer on disk can be served, so pruning keeps what is live. */
function diskMaxAge() {
  let max = 0;
  for (const [sec, key] of CACHE_SCHEMA) {
    const name = `${sec}.${key}`;
    if (sec === 'maps' && key !== 'scenes') continue;   // tiles are their own store
    if (name === 'aircraft.trails') continue;           // drawn in the browser, never on disk
    if (name === 'youtube.window') continue;            // a search parameter, not a lifetime
    if (kindOf(name) === 'duration') max = Math.max(max, RETAIN[name] || 0);
  }
  return max;
}

loadCacheConf();

// ---------------------------------------------------------------------------
// TTL cache + in-flight de-duplication
// ---------------------------------------------------------------------------

const cache = new Map();     // key -> { expires, value }, insertion order = LRU
const inflight = new Map();  // key -> Promise

// Most keys name a place (a snapped view cell) or something typed, so a long
// session keeps minting keys that are never asked for again. Expired entries
// are swept on a timer (see start()), and this caps what is live at once.
// Evicting a persistent entry costs a disk read, not an upstream call.
// memory.max_entries in cache.conf.
const cacheMaxEntries = () => Math.max(50, RETAIN['memory.max_entries'] || 5000);

/** Drop every expired entry. Returns how many went. */
function sweepCache(now = Date.now()) {
  let removed = 0;
  for (const [k, e] of cache) {
    if (!(e.expires > now)) { cache.delete(k); removed++; }
  }
  return removed;
}

function remember(key, entry) {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size <= cacheMaxEntries()) return;
  sweepCache();
  while (cache.size > cacheMaxEntries()) cache.delete(cache.keys().next().value);
}

/** A producer's answer that was saved at `savedAt` rather than made just now. */
class Aged {
  constructor(value, savedAt) { this.value = value; this.savedAt = savedAt; }
}

async function cached(key, ttlMs, producer) {
  // A manual refresh means the operator has decided the stored answer is not
  // good enough, so neither the memory copy nor an already-running fetch that
  // started before they asked will do.
  const fresh = wantsFresh();
  if (!fresh) {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) {
      remember(key, hit);   // most recently used goes to the back
      return hit.value;
    }
    if (hit) cache.delete(key);
    if (inflight.has(key)) return inflight.get(key);
  }

  const p = (async () => {
    try {
      const out = await producer();
      // An answer read back from disk is as old as when it was saved, not
      // when it was read: it expires on that clock in memory too.
      const aged = out instanceof Aged;
      const value = aged ? out.value : out;
      remember(key, { expires: (aged ? out.savedAt : Date.now()) + ttlMs, value });
      return value;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}



// ---------------------------------------------------------------------------
// Cache retention policy
// ---------------------------------------------------------------------------
//
// One table rather than thirty-three magic numbers scattered through the file,
// so the policy can be read and changed in one place.
//
// Inventories of fixed things are held for three days (`static`) and
// refreshed on demand: mapped infrastructure, scanned hosts, camera
// directories, airframes, place names. None of it changes meaningfully in that
// time, and several of these are metered or donated services.
//
// Present-tense data gets far shorter windows, because holding it that long
// would make the map lie rather than merely make it stale:
//
//   live    Positions. An aircraft cached for a day is not a track, it is a
//           historical record drawn as if it were current.
//   hazard  Warnings and alerts, held for an hour. A tornado warning,
//           earthquake or wildfire from yesterday, drawn as though it were
//           live, is worse than the API call it saved.
//
// SYNC and FLUSH bypass all of it — see wantsFresh().
const DAY = 24 * 60 * 60_000;

/**
 * How long each kind of answer is worth keeping.
 *
 * The axis is not importance, it is how an answer goes wrong as it ages. An
 * inventory of fixed things — where the cameras, hosts, towers and roads are
 * — is still true in three days, so holding it longer costs nothing and saves
 * every API budget here. A present-tense claim is different: a weather alert
 * has an expiry, a fire perimeter moves, an air-quality reading is about now.
 * Those do not become stale so much as false, and a false reading presented
 * as current is worse than no reading.
 */
// The retention classes below are the reasoning, and the defaults
// cache.conf starts from (see CACHE_SCHEMA); what is actually in force is
// RETAIN, read from that file.
const TTL = {
  // Where fixed things are: OSM infrastructure, ALPR and webcam directories,
  // Shodan hosts, cell and WiFi, Tor relays, seismometer stations, geocoding.
  static: 3 * DAY,

  // Orbital elements. Held apart from `static` because they are accurate only
  // near their epoch: an orbit is perturbed continuously, CelesTrak
  // republishes every two hours, and propagating three-day-old elements puts
  // a low-orbit object tens of kilometres from where it actually is. The pin
  // would still be drawn, confidently, in the wrong place.
  orbit: DAY,

  // Present-tense claims: active hazards and alerts (GDACS, EONET, USGS, NWS,
  // FIRMS, EDIS), traffic incidents, internet outages, and live sensor
  // readings. An hour is long enough that panning a region stops re-querying
  // all of them, short enough that an expired alert clears.
  hazard: 60 * 60_000,

  // A callsign is a scheduled service on a given day, not a permanent city
  // pair: the same flight number flies different legs on different days, and
  // often the reverse leg the next. Holding one for a day showed yesterday's
  // route for today's aircraft.
  schedule: 30 * 60_000,
  live: 4 * 60_000,     // radar frame index; aircraft use the feed's own rate

  // Map tiles: aerial photography, street and vector maps, label sheets,
  // dated satellite scenes. A tile at a given address is a picture of a
  // survey that changes over months or years, so a month on disk costs
  // nothing in truth and saves every re-download. Kept apart from the
  // answers above, in providers/tiles — see pruneTileCache().
  tile: 30 * DAY,
  account: 60_000,      // credit balances, shown as a number in the UI
};

/**
 * Per-request "ignore the cache" flag.
 *
 * Carried in async context rather than threaded through twenty function
 * signatures, so every cached() call site honours it without knowing it
 * exists. Set by the route dispatcher from ?fresh=1, which is what SYNC and
 * FLUSH send.
 */
const reqCtx = new AsyncLocalStorage();
const wantsFresh = () => reqCtx.getStore()?.fresh === true;

// ---------------------------------------------------------------------------
// Query-box snapping and durable caching
// ---------------------------------------------------------------------------
//
// The view is continuous but a cache key is a string, so an 11-metre pan used
// to mint a brand-new key — and a brand-new upstream query — for data that
// overlapped the previous answer almost entirely. Snapping the query box
// outward onto a grid means every view inside the same cell shares one key,
// one upstream call, and one cache entry.
//
// The cost is over-fetching: the snapped box is larger than the view. That is
// the right trade for these three sources, which are slow-moving (OSM edits
// propagate over days, Shodan rescans over days) and expensive to ask
// (Overpass is donated capacity, Shodan is metered by credit).

/**
 * Cell size per source, in degrees.
 *
 * Coarse where the upstream is generous and the features are sparse, fine
 * where it caps results hard: enlarging the queried box past a hard cap
 * means the cap starts truncating real features, so a cheaper cache would be
 * bought with a worse map. OpenCellID returns 50 rows and WiGLE 100, which
 * is why those two stay close to the view.
 */
const VIEW_CELL_DEG = {
  // Overpass is donated capacity and its cost scales with the area queried,
  // so these two stay close to the view. 0.125 degrees is ~14km.
  alpr: 0.125,
  overpass: 0.125,
  // Aircraft are the opposite case: OpenSky charges per *call*, at one credit
  // for anything up to 25 square degrees, so a generous box costs the same
  // as a tight one and returns more. Coarse cells also mean panning around a
  // city reuses one answer instead of spending a credit per nudge.
  flights: 1.0,
  // Hazard feeds and 511 are cheap per call but slow, so a coarse cell lets
  // panning around a region reuse one answer.
  events: 1.0,
  // ODIN answers with every county's boundary in the box, so a cell is a
  // handful of counties' outlines rather than a region's worth.
  odin: 1.0,
  traffic: 0.5,
  atlas: 0.5,
  shake: 0.5,
  iot: 0.25,
  cell: 0.05,
  wigle: 0.05,
  // YouTube charges 100 quota units per search page whatever the radius, so
  // a coarse cell lets panning around a city reuse one paid answer.
  youtube: 0.5,
  // A YouTube live-camera search is 100 quota units whatever its radius, so
  // a cell is a city and its suburbs.
  ytlive: 0.5,
  // Windy pages its answer 50 at a time, so the cost of a cell is the number
  // of cameras in it rather than its size: a city's cell is several pages,
  // open country one.
  windy: 0.5,
  // Photo lookups are per pin. ~200 m: pins on one block share an answer,
  // and the search still starts close enough to rank by distance.
  photos: 0.002,
};

/**
 * The widest box each source will be asked for, in degrees.
 *
 * A query far larger than the upstream can answer does not degrade, it hangs:
 * ten Overpass preset clauses over several degrees runs past every mirror's
 * timeout, the browser gives up at 180s, and the layer shows nothing at all.
 * Returning the middle of a very wide view beats returning none of it.
 */
const VIEW_MAX_DEG = {
  alpr: 1.0,
  // 0.5 degrees is 16 cells. Wider than that over a city, ten classes is a
  // run of heavy queries, each followed by its cool-down, and the browser
  // gives up long before the last one comes back.
  overpass: 0.5,
  // 5 x 5 degrees is 25 square degrees: the exact point at which OpenSky's
  // tariff steps from one credit to two. Past it a single wide view would
  // quietly cost double, or quadruple beyond 400.
  flights: 5.0,
  atlas: 4,
  shake: 4,
  iot: 2,
  cell: 0.5,
  wigle: 0.5,
  // 2 degrees is a ~160km search radius. Wider, the 150 newest uploads a
  // search returns are spread so thin over a region that a city in view
  // gets a handful of them.
  youtube: 2,
  // A wide view over Europe holds thousands of cameras: every page of them
  // would be dozens of calls for markers too dense to tell apart.
  windy: 3,
  odin: 4,
  ytlive: 1,
};

/**
 * Cover the view with whole cells of one fixed grid.
 *
 * The grid never changes size. That is the whole point, and it is what the
 * previous ladder got wrong: choosing the cell size from how much you can
 * see means zooming over one place keeps moving the grid underneath it, so
 * every zoom step mints a new cache key and pays for a new query.
 *
 * Snapping the view's edges outward onto a *fixed* grid instead gives the
 * smallest whole-cell box that contains the view. Reloading or nudging the
 * camera lands on the same cells; zooming changes the box by at most a ring
 * of cells rather than re-gridding the world.
 *
 * Expanding symmetrically from the view's centre cell would keep the key
 * stable across a zoom, but the box would be 2k+1 cells, never fewer than
 * three: at a close-in view, nine times the area being looked at. With ten
 * Overpass clauses on top that runs every mirror past its timeout. A tight
 * box that occasionally re-queries is worth more than a stable key that
 * never answers.
 */
function snapFixed(b, step, maxDeg = Infinity) {
  const r = (v) => Number(v.toFixed(4));
  // A step like 0.1 is not exact in binary, so an edge already on the grid
  // divides to just under or over a whole number (-99.8 / 0.1 is
  // -997.999...). Without the tolerance that edge snaps out a whole extra
  // cell, and a cell the browser asks for by its own corners comes back as
  // two. The browser's cellsFor() uses the same tolerance.
  const EPS = 1e-9;
  const out = {
    south: r(clamp(Math.floor(b.south / step + EPS) * step, -85, 85)),
    west: r(clamp(Math.floor(b.west / step + EPS) * step, -180, 180)),
    north: r(clamp(Math.ceil(b.north / step - EPS) * step, -85, 85)),
    east: r(clamp(Math.ceil(b.east / step - EPS) * step, -180, 180)),
  };
  // Rounding at the clamps can collapse an edge to zero width.
  if (out.north <= out.south) out.north = r(out.south + step);
  if (out.east <= out.west) out.east = r(out.west + step);

  // Too wide to answer: keep the grid, but trim back towards the view's
  // centre cell so the query is one the upstream can actually complete.
  const cells = Math.max(1, Math.floor(maxDeg / step));
  const trim = (lo, hi, centre) => {
    if (r(hi - lo) <= cells * step) return [lo, hi];
    const c = Math.floor(centre / step);
    const half = Math.floor(cells / 2);
    return [
      r(clamp((c - half) * step, lo, hi)),
      r(clamp((c - half + cells) * step, lo, hi)),
    ];
  };
  [out.south, out.north] = trim(out.south, out.north, (b.south + b.north) / 2);
  [out.west, out.east] = trim(out.west, out.east, (b.west + b.east) / 2);
  if (out.north <= out.south) out.north = r(out.south + step);
  if (out.east <= out.west) out.east = r(out.west + step);

  out.step = step;
  out.trimmed = r(Math.max(b.north - b.south, b.east - b.west)) > cells * step;
  return out;
}

/**
 * The canonical region for a view, and the string that names it.
 *
 * Every view-scoped source goes through this, and it returns the key as well
 * as the box for one reason: the upstream query and the cache key have to
 * describe the same ground. Built separately from the raw view box, they
 * would not.
 *
 * A key built from the unsnapped box records a camera position rather than a
 * region, so every small pan or reload mints a new entry that can never be
 * hit again. A ladder of cell sizes chosen from the view span has the same
 * problem one zoom step at a time. A fixed grid per source makes the key name
 * a region, and nearby views land on the same cells.
 */
function viewCell(b, kind) {
  const step = VIEW_CELL_DEG[kind];
  if (!step) throw new Error(`no view cell size defined for "${kind}"`);
  const q = snapFixed(b, step, VIEW_MAX_DEG[kind] ?? Infinity);
  q.key = `${q.south},${q.west},${q.north},${q.east}`;
  return q;
}

/**
 * Cache that survives a restart.
 *
 * Results that took a donated Overpass slot or a metered Shodan credit are
 * worth more than the memory they sit in, and throwing them away because the
 * process restarted means paying for them twice. Memory stays the fast path;
 * disk is what makes a three-day TTL actually mean three days.
 */
const DISK_CACHE_DIR = path.join(PROVIDERS_DIR, 'cache');
const diskName = (key) => `${crypto.createHash('sha1').update(key).digest('hex')}.json`;

// A cache key can be something the operator typed (a custom Shodan query), so
// it is never written in clear. The record carries a hash of it instead,
// which is still enough to tell a filename collision from a hit.
const diskKeyHash = (key) => crypto.createHash('sha256').update(`openpanopticon:${key}`).digest('hex');

// Nothing reads the disk tier with a TTL longer than this, so a file older
// than it can never be served again and is only a record of where the map
// was pointed. pruneDiskCache() removes those.
// (diskMaxAge(), from cache.conf.)

async function readDiskCache(key, ttlMs) {
  return (await readDiskRecord(key, ttlMs))?.value;
}

/** A live disk record as { value, savedAt }, or undefined. */
async function readDiskRecord(key, ttlMs) {
  if (wantsFresh()) return undefined;
  const file = path.join(DISK_CACHE_DIR, diskName(key));
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const rec = JSON.parse(raw);
    // A collision, unless it is a record from before keys were hashed that
    // pruneDiskCache() has not rewritten yet.
    if (rec.keyHash !== diskKeyHash(key) && rec.key !== key) return undefined;
    const savedAt = Number(rec.savedAt);
    if (!Number.isFinite(savedAt) || Date.now() - savedAt > ttlMs) {   // expired
      if (!(Date.now() - savedAt <= diskMaxAge())) await fsp.unlink(file).catch(() => {});
      return undefined;
    }
    return { value: rec.value, savedAt: Math.min(savedAt, Date.now()) };
  } catch {
    return undefined;
  }
}

async function writeDiskCache(key, value) {
  try {
    await fsp.mkdir(DISK_CACHE_DIR, { recursive: true });
    const file = path.join(DISK_CACHE_DIR, diskName(key));
    // Write then rename, so a crash mid-write cannot leave a half file that
    // later parses as valid JSON.
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ keyHash: diskKeyHash(key), savedAt: Date.now(), value }), 'utf8');
    await fsp.rename(tmp, file);
  } catch (e) {
    log('warn', `could not persist cache entry: ${e.message}`);
  }
}

/**
 * Delete what the disk tier can no longer serve.
 *
 * Without this, expired answers stay in providers/cache until FLUSH, and
 * together they are a history of every place looked at. Runs at startup and
 * every few hours. Files written before keys were hashed carry the key in
 * clear: still-live ones are rewritten without it (they may have cost a
 * Shodan credit), expired ones are deleted.
 */
/**
 * Run `fn` over `items`, at most `limit` at a time. File walks over thousands
 * of entries are dominated by per-file latency (a network or synced drive
 * especially), which one-at-a-time stat calls pay in full.
 */
async function forEachLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
const PRUNE_CONCURRENCY = 16;

async function pruneDiskCache({ now = Date.now() } = {}) {
  let names;
  try { names = await fsp.readdir(DISK_CACHE_DIR); } catch { return { removed: 0, rewritten: 0 }; }
  let removed = 0; let rewritten = 0;
  await forEachLimit(names, PRUNE_CONCURRENCY, async (name) => {
    const file = path.join(DISK_CACHE_DIR, name);
    try {
      const st = await fsp.stat(file);
      if (!st.isFile()) return;
      const age = now - st.mtimeMs;
      if (name.endsWith('.tmp')) {
        // A write that never got renamed; give a live one an hour to finish.
        if (age > 60 * 60_000) { await fsp.unlink(file); removed++; }
        return;
      }
      if (!name.endsWith('.json')) return;
      if (age > diskMaxAge()) { await fsp.unlink(file); removed++; return; }

      const fh = await fsp.open(file, 'r');
      const head = Buffer.alloc(16);
      try { await fh.read(head, 0, 16, 0); } finally { await fh.close(); }
      if (!head.toString('utf8').startsWith('{"key":')) return;

      const rec = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (typeof rec.key !== 'string' || !(now - rec.savedAt <= diskMaxAge())) {
        await fsp.unlink(file); removed++; return;
      }
      const tmp = `${file}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ keyHash: diskKeyHash(rec.key), savedAt: rec.savedAt, value: rec.value }), 'utf8');
      await fsp.rename(tmp, file);
      // Keep the original age, which the mtime check above prunes by.
      const saved = new Date(rec.savedAt);
      await fsp.utimes(file, saved, saved).catch(() => {});
      rewritten++;
    } catch { /* unreadable or already gone: leave it for FLUSH */ }
  });
  return { removed, rewritten };
}

/** cached(), plus a disk tier underneath it. */
async function cachedPersistent(key, ttlMs, producer) {
  return cached(key, ttlMs, async () => {
    const hit = await readDiskRecord(key, ttlMs);
    if (hit !== undefined) return new Aged(hit.value, hit.savedAt);
    const value = await producer();
    // Awaited, not fired and forgotten. An answer that cost a donated
    // Overpass slot or a Shodan credit must be on disk before the caller is
    // told about it — otherwise a restart moments later pays for it twice.
    // The write is a few milliseconds against an upstream call of seconds.
    await writeDiskCache(key, value);
    return value;
  });
}

/** Drop everything on disk; wired to the FLUSH control. */
async function clearDiskCache() {
  try {
    const files = await fsp.readdir(DISK_CACHE_DIR);
    await Promise.all(files.map((f) => fsp.unlink(path.join(DISK_CACHE_DIR, f)).catch(() => {})));
    return files.length;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Upstream fetch helper
// ---------------------------------------------------------------------------

/** Shorten to at most `max` characters on a word boundary, marking the cut. */
function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, '')}…`;
}

const htmlText = (h) => h
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&#?[a-z0-9]{1,8};/gi, ' ')
  .replace(/\s+/g, ' ')
  .replace(/\s+([:;,.])/g, '$1')
  .trim();

/**
 * The useful sentence out of an upstream's refusal body.
 *
 * Most APIs explain a refusal ("too many queries today", "invalid key"),
 * which is far more useful in the sidebar than a bare status code. JSON
 * bodies give it as a field. HTML error pages bury it in boilerplate, and
 * flattening the whole page gives the title twice and the useful part cut
 * mid-word. So for HTML take the title and the first paragraph, drop
 * anything repeated, and cut on a word boundary.
 */
function refusalReason(body, max = 220) {
  if (!body) return '';
  try {
    const j = JSON.parse(body);
    // Graph-style APIs (Mapillary, Google) nest it: {"error":{"message":…}}.
    const msg = j.message || (typeof j.error === 'object' ? j.error?.message : j.error)
      || j.detail || j.error_message || j.remark
      || (typeof j.errors?.[0] === 'string' ? j.errors[0] : j.errors?.[0]?.message);
    return typeof msg === 'string' && msg.trim() ? clip(msg.trim().replace(/\s+/g, ' '), max) : '';
  } catch { /* not JSON */ }

  if (/<[a-z!][^>]*>/i.test(body)) {
    const pick = (re) => { const m = re.exec(body); return m ? htmlText(m[1]) : ''; };
    const parts = [];
    // A title like "OSM3S Response" says nothing; keep it only if it names
    // the failure.
    const title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const telling = /\b\d{3}\b|error|denied|forbidden|limit|unavailable|timeout|too many|busy/i;
    for (const t of [
      telling.test(title) ? title : '',
      pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i),
      // Overpass reports its own errors in <p><strong>Error</strong>: … </p>
      pick(/<p[^>]*>((?:(?!<\/p>)[\s\S])*?(?:error|rate|timeout|load|busy)(?:(?!<\/p>)[\s\S])*?)<\/p>/i)
        || pick(/<p[^>]*>([\s\S]*?)<\/p>/i),
    ]) {
      if (!t) continue;
      const low = t.toLowerCase();
      // Skip a piece that repeats one already kept ("Internal Server Error"
      // under a title of "500 Internal Server Error"); replace a kept piece
      // that this one contains.
      if (parts.some((p) => p.toLowerCase().includes(low))) continue;
      for (let i = parts.length - 1; i >= 0; i--) {
        if (low.includes(parts[i].toLowerCase())) parts.splice(i, 1);
      }
      parts.push(t);
    }
    const out = parts.join(' — ') || htmlText(body);
    return out ? clip(out, max) : '';
  }
  return clip(body.replace(/\s+/g, ' ').trim(), max);
}

class UpstreamError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
    this.retryAfter = null;   // seconds, when the upstream told us
  }
}

/**
 * Identify ourselves on every outbound request.
 *
 * Node's fetch sends no User-Agent at all. Several of the volunteer-run
 * services here refuse an anonymous client outright — CelesTrak answers 403,
 * Nominatim's policy requires a contactable agent — and the refusal looks
 * like an outage rather than a missing header. Setting it once in grab()
 * covers every call site; a per-call `headers` entry still wins, since the
 * spread below comes last.
 */
const USER_AGENT = `OpenPanopticon (self-hosted OSINT viewer; +${PKG.homepage})`;

/**
 * Why a request never got an answer, in words.
 *
 * Node's fetch reports every network failure as the same "fetch failed" and
 * keeps the real reason (no DNS answer, refused, reset, a certificate it will
 * not trust) in err.cause, sometimes one level further down. Those need
 * different fixes, so the message names the one that happened.
 */
const NET_REASONS = {
  __proto__: null,
  ENOTFOUND: 'no DNS answer for the host',
  EAI_AGAIN: 'DNS lookup timed out',
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset (often a firewall, filter or block on this IP)',
  ETIMEDOUT: 'connection timed out',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  UND_ERR_CONNECT_TIMEOUT: 'connection timed out',
  UND_ERR_SOCKET: 'connection dropped',
  CERT_HAS_EXPIRED: 'its TLS certificate has expired',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'TLS certificate not trusted (an antivirus or proxy intercepting HTTPS?)',
  SELF_SIGNED_CERT_IN_CHAIN: 'TLS certificate not trusted (an antivirus or proxy intercepting HTTPS?)',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'TLS certificate not trusted (an antivirus or proxy intercepting HTTPS?)',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate not trusted (an antivirus or proxy intercepting HTTPS?)',
};
function networkReason(err) {
  let c = err?.cause;
  // AggregateError (IPv4 and IPv6 both tried) and nested causes.
  if (c?.errors?.length) c = c.errors[0];
  if (c?.cause && !c.code) c = c.cause;
  const code = c?.code;
  if (!code) return c?.message || err?.message || 'unknown network error';
  return `${NET_REASONS[code] || c.message || 'network error'} [${code}]`;
}

async function grab(url, opts = {}, { as = 'json', timeoutMs = 25000, label = 'upstream', onHeaders } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      ...opts,
      headers: { 'User-Agent': USER_AGENT, ...(opts.headers || {}) },
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const why = err.name === 'AbortError'
      ? `${label} timed out after ${timeoutMs / 1000}s`
      : `${label} unreachable: ${networkReason(err)}`;
    throw new UpstreamError(504, why);
  }
  clearTimeout(timer);

  // Before anything else, including the error path: a refusal carries the
  // rate-limit state that explains it, and that is exactly when it matters.
  try { onHeaders?.(res.headers, res.status); } catch { /* never fail a fetch on bookkeeping */ }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    // Most of these APIs explain a refusal in the body ("too many queries
    // today", "invalid key"). That is far more useful in the sidebar than a
    // bare status code, so surface it when there is one.
    const reason = refusalReason(body);
    const err = new UpstreamError(res.status,
      `${label} returned HTTP ${res.status}${reason ? `: ${reason}` : ''}`, body.slice(0, 400));
    err.reason = reason;   // the explanation alone, for callers that summarise
    // Retry-After is the standard; OpenSky uses a header of its own and
    // would otherwise have its answer thrown away, leaving the client to
    // guess and keep hammering the limit it had just been told about.
    const ra = res.headers?.get?.('retry-after')
      || res.headers?.get?.('x-rate-limit-retry-after-seconds');
    if (ra) {
      const secs = /^\d+$/.test(String(ra).trim())
        ? Number(String(ra).trim())
        : Math.max(0, Math.round((Date.parse(ra) - Date.now()) / 1000));
      if (Number.isFinite(secs)) err.retryAfter = secs;
    }
    throw err;
  }
  if (as === 'text') return res.text();
  if (as === 'buffer') return Buffer.from(await res.arrayBuffer());
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new UpstreamError(502, `${label} returned malformed JSON`, text.slice(0, 300));
  }
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

function parseBbox(str) {
  // "south,west,north,east"
  const p = String(str || '').split(',').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) return null;
  let [s, w, n, e] = p;
  if (s > n) [s, n] = [n, s];
  return {
    south: clamp(s, -85, 85), west: clamp(w, -180, 180),
    north: clamp(n, -85, 85), east: clamp(e, -180, 180),
  };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Approximate country centroids, [lat, lon] by ISO 3166-1 alpha-2.
 * Used only to place country-scale aggregates (Tor relay counts, IODA
 * outage scores) somewhere sensible on the globe — these are label anchors,
 * not geometry, and the UI says so.
 */
const COUNTRY_CENTROIDS = {
  __proto__: null,
  AD: [42.5, 1.5], AE: [24.0, 54.0], AF: [33.0, 65.0], AL: [41.0, 20.0], AM: [40.0, 45.0],
  AO: [-12.5, 18.5], AR: [-34.0, -64.0], AT: [47.3, 13.3], AU: [-25.0, 133.0], AZ: [40.5, 47.5],
  BA: [44.0, 18.0], BD: [24.0, 90.0], BE: [50.8, 4.0], BF: [13.0, -2.0], BG: [43.0, 25.0],
  BH: [26.0, 50.5], BI: [-3.5, 30.0], BJ: [9.5, 2.25], BN: [4.5, 114.7], BO: [-17.0, -65.0],
  BR: [-10.0, -55.0], BS: [24.25, -76.0], BT: [27.5, 90.5], BW: [-22.0, 24.0], BY: [53.0, 28.0],
  BZ: [17.25, -88.75], CA: [60.0, -95.0], CD: [0.0, 25.0], CF: [7.0, 21.0], CG: [-1.0, 15.0],
  CH: [47.0, 8.0], CI: [8.0, -5.0], CL: [-30.0, -71.0], CM: [6.0, 12.0], CN: [35.0, 105.0],
  CO: [4.0, -72.0], CR: [10.0, -84.0], CU: [21.5, -80.0], CY: [35.0, 33.0], CZ: [49.75, 15.5],
  DE: [51.0, 9.0], DJ: [11.5, 43.0], DK: [56.0, 10.0], DO: [19.0, -70.7], DZ: [28.0, 3.0],
  EC: [-2.0, -77.5], EE: [59.0, 26.0], EG: [27.0, 30.0], ER: [15.0, 39.0], ES: [40.0, -4.0],
  ET: [8.0, 38.0], FI: [64.0, 26.0], FJ: [-18.0, 175.0], FR: [46.0, 2.0], GA: [-1.0, 11.75],
  GB: [54.0, -2.0], GE: [42.0, 43.5], GH: [8.0, -2.0], GM: [13.47, -16.57], GN: [11.0, -10.0],
  GQ: [2.0, 10.0], GR: [39.0, 22.0], GT: [15.5, -90.25], GW: [12.0, -15.0], GY: [5.0, -59.0],
  HN: [15.0, -86.5], HR: [45.17, 15.5], HT: [19.0, -72.42], HU: [47.0, 20.0], ID: [-5.0, 120.0],
  IE: [53.0, -8.0], IL: [31.5, 34.75], IN: [20.0, 77.0], IQ: [33.0, 44.0], IR: [32.0, 53.0],
  IS: [65.0, -18.0], IT: [42.83, 12.83], JM: [18.25, -77.5], JO: [31.0, 36.0], JP: [36.0, 138.0],
  KE: [1.0, 38.0], KG: [41.0, 75.0], KH: [13.0, 105.0], KP: [40.0, 127.0], KR: [37.0, 127.5],
  KW: [29.34, 47.66], KZ: [48.0, 68.0], LA: [18.0, 105.0], LB: [33.83, 35.83], LK: [7.0, 81.0],
  LR: [6.5, -9.5], LT: [56.0, 24.0], LU: [49.75, 6.17], LV: [57.0, 25.0], LY: [25.0, 17.0],
  MA: [32.0, -5.0], MD: [47.0, 29.0], ME: [42.0, 19.0], MG: [-20.0, 47.0], MK: [41.83, 22.0],
  ML: [17.0, -4.0], MM: [22.0, 98.0], MN: [46.0, 105.0], MR: [20.0, -12.0], MT: [35.83, 14.58],
  MU: [-20.28, 57.55], MW: [-13.5, 34.0], MX: [23.0, -102.0], MY: [2.5, 112.5], MZ: [-18.25, 35.0],
  NA: [-22.0, 17.0], NE: [16.0, 8.0], NG: [10.0, 8.0], NI: [13.0, -85.0], NL: [52.5, 5.75],
  NO: [62.0, 10.0], NP: [28.0, 84.0], NZ: [-41.0, 174.0], OM: [21.0, 57.0], PA: [9.0, -80.0],
  PE: [-10.0, -76.0], PG: [-6.0, 147.0], PH: [13.0, 122.0], PK: [30.0, 70.0], PL: [52.0, 20.0],
  PR: [18.25, -66.5], PS: [32.0, 35.25], PT: [39.5, -8.0], PY: [-23.0, -58.0], QA: [25.5, 51.25],
  RO: [46.0, 25.0], RS: [44.0, 21.0], RU: [60.0, 100.0], RW: [-2.0, 30.0], SA: [25.0, 45.0],
  SD: [15.0, 30.0], SE: [62.0, 15.0], SG: [1.37, 103.8], SI: [46.12, 14.82], SK: [48.67, 19.5],
  SL: [8.5, -11.5], SN: [14.0, -14.0], SO: [10.0, 49.0], SS: [8.0, 30.0], SV: [13.83, -88.92],
  SY: [35.0, 38.0], TD: [15.0, 19.0], TG: [8.0, 1.17], TH: [15.0, 100.0], TJ: [39.0, 71.0],
  TM: [40.0, 60.0], TN: [34.0, 9.0], TR: [39.0, 35.0], TT: [11.0, -61.0], TW: [23.5, 121.0],
  TZ: [-6.0, 35.0], UA: [49.0, 32.0], UG: [1.0, 32.0], US: [39.5, -98.35], UY: [-33.0, -56.0],
  UZ: [41.0, 64.0], VE: [8.0, -66.0], VN: [16.17, 107.83], YE: [15.0, 48.0], ZA: [-29.0, 24.0],
  ZM: [-15.0, 30.0], ZW: [-20.0, 30.0],
};

function bboxCenter(b) {
  return { lat: (b.south + b.north) / 2, lon: (b.west + b.east) / 2 };
}

/** Approximate radius in km that covers the bbox from its centre. */
function bboxRadiusKm(b) {
  const c = bboxCenter(b);
  const dLat = (b.north - b.south) / 2 * 111.32;
  const dLon = (b.east - b.west) / 2 * 111.32 * Math.cos(c.lat * Math.PI / 180);
  return Math.min(500, Math.max(1, Math.round(Math.hypot(dLat, dLon))));
}

// ---------------------------------------------------------------------------
// SHODAN
// ---------------------------------------------------------------------------

// Lookup tables keyed by request parameters or upstream values are built with
// `__proto__: null`, so only their own keys answer. On an ordinary object a key
// such as "constructor" or "toString" finds an inherited value instead: a
// preset of "constructor" would send Shodan the query "undefined geo:…" and
// spend a credit on it.
const SHODAN_PRESETS = {
  __proto__: null,
  all: {
    label: 'Everything in view',
    query: '',
    note: 'No type filter: every service Shodan places in this area, drawn from '
      + 'the first search pages as one marker per machine, coloured by category.',
  },
  ics: {
    label: 'ICS / SCADA',
    query: 'tag:ics',
    note: 'Industrial control systems reachable from the public internet.',
  },
  rdp: {
    label: 'Exposed RDP',
    query: 'port:3389 has_screenshot:false',
    note: 'Remote Desktop endpoints — a top ransomware entry vector.',
  },
  vnc: {
    label: 'Unauthenticated VNC',
    query: 'port:5900 "RFB 003" -"authentication"',
    note: 'VNC services advertising no authentication handshake.',
  },
  databases: {
    label: 'Open databases',
    query: 'product:MongoDB OR product:Elasticsearch OR product:Redis',
    note: 'Document stores and caches answering on the open internet.',
  },
  vulnerable: {
    label: 'Known-CVE hosts',
    query: 'has_vuln:true',
    note: 'Hosts whose banners map to published CVEs.',
  },
  iot: {
    label: 'IoT / embedded',
    query: 'tag:iot',
    note: 'Consumer and embedded devices with a public listener.',
  },
  network: {
    label: 'Network edge gear',
    query: 'product:"MikroTik RouterOS" OR product:"Cisco IOS" OR product:Fortinet',
    note: 'Routers, firewalls and VPN concentrators at the network edge.',
  },
  maritime: {
    label: 'Maritime / AIS',
    query: 'port:10110 OR "AIS" port:2000',
    note: 'AIS receivers and NMEA feeds.',
  },
};

async function shodanSearch({ bbox, preset, custom, minGeo = true }) {
  if (!CFG.shodanKey) {
    throw new UpstreamError(412, 'SHODAN_API_KEY is not set in .env');
  }
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  // The view itself, not a grid cell around it: every query is the ground
  // on screen, so its pages are spent there and nothing is drawn beyond it.
  // A view wider than SHODAN_MAX_DEG keeps its middle.
  const view = shodanView(b);

  // With the "all" preset the base is empty and the geo filter stands alone,
  // which Shodan accepts as a valid (credit-consuming) filtered query.
  const presetDef = SHODAN_PRESETS[preset] || SHODAN_PRESETS.all;
  const base = custom && custom.trim() ? custom.trim() : presetDef.query;

  // Ground already bought for this filter that still answers for this view.
  // Shodan's geo filter takes a point and radius or one rectangle, never a
  // polygon, so what is left over is bought as rectangles, one search each.
  const held = wantsFresh() ? [] : await heldShodanBoxes(view, base);
  let pieces = subtractBoxes(view, held, SHODAN_MIN_PIECE_DEG);
  // A view chopped into many slivers by earlier ones costs a credit per
  // sliver; past a few, one rectangle around them all is cheaper.
  if (pieces.length > SHODAN_MAX_PIECES) pieces = [boundingBox(pieces)];

  const bought = [];
  let stopped = null;
  for (const piece of pieces) {
    try {
      bought.push(await buyShodanBox(piece, base));
    } catch (e) {
      // Nothing in hand at all: the view failed. Otherwise keep what was
      // bought (it is remembered, so a retry does not pay for it again) and
      // say why the rest is missing.
      if (!bought.length && !held.length) throw e;
      stopped = e.message;
      break;
    }
  }

  // Every banner on the ground in view, from the boxes already held and the
  // ones just bought. Boxes overlap at their edges, so one banner is kept once.
  const sources = [
    ...await Promise.all(held.map(async (box) => ({ box, pages: await heldShodanPages(shodanBoxQuery(base, box)) }))),
    ...bought,
  ];
  const seen = new Set();
  const matches = sources.flatMap((s) => s.pages.flatMap((p) => p.matches || []))
    .filter((m) => {
      const k = `${m.ip_str}:${m.port}/${m.transport || 'tcp'}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map((m) => {
      const loc = m.location || {};
      if (minGeo && (loc.latitude == null || loc.longitude == null)) return null;
      return {
        ip: m.ip_str,
        lat: loc.latitude,
        lon: loc.longitude,
        city: loc.city || null,
        country: loc.country_name || loc.country_code || null,
        port: m.port,
        transport: m.transport || 'tcp',
        org: m.org || m.isp || null,
        asn: m.asn || null,
        product: m.product || null,
        version: m.version || null,
        os: m.os || null,
        hostnames: m.hostnames || [],
        vulns: m.vulns ? Object.keys(m.vulns) : [],
        tags: m.tags || [],
        timestamp: m.timestamp || null,
        banner: typeof m.data === 'string' ? m.data.slice(0, 900) : null,
        category: serviceCategory(m.port, m.product, m.data),
      };
    })
    .filter(Boolean)
    // Only what is on screen. A held box can reach past the view's edge.
    .filter((m) => !Number.isFinite(m.lat) || !Number.isFinite(m.lon)
      || (m.lat >= view.south && m.lat <= view.north && m.lon >= view.west && m.lon <= view.east));

  // The view's own totals, from the count endpoint, which spends no query
  // credit. A failure here costs the legend its totals, not the answer.
  const query = shodanBoxQuery(base, view);
  let area = null;
  try { area = await shodanAreaCount(query); } catch { area = null; }

  const byCategory = {};
  for (const m of matches) byCategory[m.category] = (byCategory[m.category] || 0) + 1;
  const complete = !stopped && sources.every((s) => s.complete);

  return {
    query,
    // The ground this answer speaks for: the view, trimmed if it was too
    // wide. The browser records this as covered.
    queried: { south: view.south, west: view.west, north: view.north, east: view.east },
    // How many rectangles were bought for it (0: all held already), and how
    // many held ones it was answered from.
    bought: bought.length,
    held: held.length,
    radiusKm: bboxRadiusKm(view),
    total: area?.total ?? sources.reduce((n, s) => n + (Number(s.pages[0]?.total) || 0), 0),
    returned: matches.length,
    // Whether every match on this ground is here, or only the first pages
    // of some of it.
    complete,
    pages: Math.max(1, ...sources.map((s) => s.pages.length)),
    pagesMax: SHODAN_PAGES,
    partial: stopped || sources.map((s) => s.partial).find(Boolean) || null,
    area,
    note: custom ? null : presetDef.note,
    byCategory,
    vulnerable: matches.filter((m) => m.vulns.length).length,
    matches,
  };
}

/** The view a search covers: rounded, and trimmed to SHODAN_MAX_DEG around its middle. */
function shodanView(b) {
  const r = (v) => Number(v.toFixed(4));
  let { south, west, north, east } = b;
  const span = SHODAN_MAX_DEG;
  if (north - south > span) { const c = (south + north) / 2; south = c - span / 2; north = c + span / 2; }
  if (east - west > span) { const c = (west + east) / 2; west = c - span / 2; east = c + span / 2; }
  const v = { south: r(south), west: r(west), north: r(north), east: r(east) };
  // A degenerate view (a point) still needs some ground to ask about.
  if (v.north - v.south < SHODAN_MIN_PIECE_DEG) v.north = r(v.south + SHODAN_MIN_PIECE_DEG);
  if (v.east - v.west < SHODAN_MIN_PIECE_DEG) v.east = r(v.west + SHODAN_MIN_PIECE_DEG);
  return v;
}

/**
 * Shodan's geo filter as a bounding box: four values, top-left lat,lon then
 * bottom-right lat,lon, i.e. north,west,south,east. It asks for exactly the
 * box. The filter has no polygon form; anything else is several boxes.
 */
function shodanBoxQuery(base, box) {
  const g = `geo:"${box.north.toFixed(4)},${box.west.toFixed(4)},`
    + `${box.south.toFixed(4)},${box.east.toFixed(4)}"`;
  return `${base} ${g}`.trim();
}

/**
 * Buy one rectangle: up to SHODAN_PAGES pages of 100, each a credit and each
 * cached on its own, so raising the page count later buys only the pages
 * not yet held. A later page that cannot be bought (the credit reserve, an
 * upstream refusal) ends the run and keeps the pages already in hand. A
 * first page that cannot be bought throws.
 */
async function buyShodanBox(box, base) {
  const query = shodanBoxQuery(base, box);
  let fetched = false;
  const buyPage = (page) => cachedPersistent(shodanPageKey(query, page), RETAIN['shodan.hosts'], async () => {
    // About to spend a credit. Stop short of the wall rather than through
    // it: running out mid-session leaves the layer dead until the month
    // rolls over, and the reserve is what a deliberate lookup draws on.
    await assertShodanCredit();
    takeShodanDailyCredit();
    let out;
    try {
      out = await shodanGrab(shodanSearchUrl(query, page));
    } catch (e) {
      giveBackShodanDailyCredit();
      throw e;
    }
    fetched = true;
    return out;
  });
  const pages = [await buyPage(1)];
  const upstreamTotal = Number(pages[0].total) || 0;
  let have = (pages[0].matches || []).length;
  let partial = null;
  for (let page = 2; page <= SHODAN_PAGES && have < upstreamTotal
      && (pages[pages.length - 1].matches || []).length >= SHODAN_PAGE_SIZE; page++) {
    try {
      const raw = await buyPage(page);
      pages.push(raw);
      have += (raw.matches || []).length;
    } catch (e) {
      partial = e.message;
      break;
    }
  }
  const complete = have >= upstreamTotal;
  await rememberShodanBox(box, base, fetched, complete);
  return { box, pages, complete, partial };
}

/** The cached pages of a query bought earlier, in order, as far as they go. */
async function heldShodanPages(query) {
  const ttl = RETAIN['shodan.hosts'];
  const pages = [];
  for (let page = 1; page <= 10; page++) {
    const raw = await peekCached(shodanPageKey(query, page), ttl);
    if (!raw) break;
    pages.push(raw);
  }
  return pages;
}

/**
 * Coarse service category for a banner, so the "everything" preset can be
 * colour-coded by what the service *is* rather than only by whether it is
 * known-vulnerable. Port first, then product name.
 */
const PORT_CATEGORY = {
  __proto__: null,
  21: 'file', 22: 'remote', 23: 'remote', 25: 'mail', 53: 'infra',
  80: 'web', 110: 'mail', 143: 'mail', 443: 'web', 445: 'file',
  465: 'mail', 587: 'mail', 993: 'mail', 995: 'mail',
  1433: 'database', 1521: 'database', 3306: 'database', 5432: 'database',
  6379: 'database', 27017: 'database', 9200: 'database', 11211: 'database',
  3389: 'remote', 5900: 'remote', 5901: 'remote', 23023: 'remote',
  102: 'ics', 502: 'ics', 20000: 'ics', 44818: 'ics', 47808: 'ics', 1911: 'ics',
  554: 'camera', 8554: 'camera', 37777: 'camera',
  161: 'infra', 123: 'infra', 179: 'infra', 500: 'infra',
  8080: 'web', 8443: 'web', 8000: 'web',
};

const PRODUCT_CATEGORY = [
  [/modbus|s7|bacnet|dnp3|ethernet\/ip|niagara|codesys|iec-?60870/i, 'ics'],
  [/rtsp|hikvision|dahua|webcam|ip camera|nvr|dvr/i, 'camera'],
  [/mongo|elastic|redis|mysql|postgres|mssql|couch|memcach|cassandra/i, 'database'],
  [/rdp|vnc|ssh|telnet|teamviewer|anydesk/i, 'remote'],
  [/smtp|imap|pop3|exchange|postfix|exim/i, 'mail'],
  [/ftp|smb|samba|nfs|rsync/i, 'file'],
  [/router|switch|mikrotik|cisco|fortinet|pfsense|openwrt|ubiquiti|juniper/i, 'network'],
  [/http|nginx|apache|iis|lighttpd|caddy|tomcat/i, 'web'],
];

function serviceCategory(port, product, data) {
  const hay = `${product || ''} ${String(data || '').slice(0, 200)}`;
  for (const [re, cat] of PRODUCT_CATEGORY) if (re.test(hay)) return cat;
  return PORT_CATEGORY[port] || 'other';
}

// One search page is 100 banners and one query credit.
const SHODAN_PAGE_SIZE = 100;

// How many pages a new area buys: up to 100 banners and one credit each.
const SHODAN_PAGES = (() => {
  const v = Number(process.env.SHODAN_PAGES);
  return clamp(Number.isFinite(v) && v >= 1 ? Math.round(v) : 3, 1, 10);
})();

// Page 1 keeps the key it has always had, so answers bought before paging
// existed still count as page 1.
const shodanPageKey = (query, page) => (page === 1 ? `shodan:${query}` : `shodan:${query}#p${page}`);

function shodanSearchUrl(query, page) {
  const url = new URL('https://api.shodan.io/shodan/host/search');
  url.searchParams.set('key', CFG.shodanKey);
  url.searchParams.set('query', query);
  url.searchParams.set('minify', 'true');
  if (page > 1) url.searchParams.set('page', String(page));
  return url;
}

/**
 * Whether the cached answer for a query lists every match it reported.
 *
 * Read from the answers themselves rather than a flag in the index, so boxes
 * bought before this check existed are judged the same way.
 */
async function shodanAnswerComplete(query) {
  const ttl = RETAIN['shodan.hosts'];
  const first = await peekCached(shodanPageKey(query, 1), ttl);
  if (!first) return false;
  const total = Number(first.total) || 0;
  let held = (first.matches || []).length;
  for (let page = 2; held < total && page <= 10; page++) {
    const raw = await peekCached(shodanPageKey(query, page), ttl);
    if (!raw) break;
    held += (raw.matches || []).length;
  }
  return held >= total;
}

/**
 * Totals for a whole search area, from Shodan's count endpoint.
 *
 * The count endpoint returns no banners and spends no query credit, so it
 * describes everything Shodan places in the area while the search pages
 * hold only the first few hundred. Its totals count services (one per open
 * port), not machines. Categories come from the port breakdown alone, which
 * is coarser than the per-banner category that also reads the product.
 */
async function shodanAreaCount(query) {
  const url = new URL('https://api.shodan.io/shodan/host/count');
  url.searchParams.set('key', CFG.shodanKey);
  url.searchParams.set('query', query);
  url.searchParams.set('facets', 'port:100,ip:10,org:10');
  const raw = await cachedPersistent(`shodan:count:${query}`, RETAIN['shodan.hosts'], () => shodanGrab(url));
  const total = Number(raw?.total) || 0;
  const facets = raw?.facets || {};
  const byCategory = {};
  let counted = 0;
  for (const row of facets.port || []) {
    const n = Number(row?.count) || 0;
    const cat = PORT_CATEGORY[Number(row?.value)] || 'other';
    byCategory[cat] = (byCategory[cat] || 0) + n;
    counted += n;
  }
  // Services on ports outside the top hundred.
  if (total > counted) byCategory.other = (byCategory.other || 0) + (total - counted);
  const top = (rows, name) => (rows || []).slice(0, 10)
    .map((r) => ({ [name]: String(r?.value ?? ''), count: Number(r?.count) || 0 }))
    .filter((r) => r[name]);
  return {
    total,
    byCategory,
    topIps: top(facets.ip, 'ip'),
    topOrgs: top(facets.org, 'org'),
  };
}

// Most notable first: a machine is coloured by the most notable category
// among its services.
const CATEGORY_RANK = ['ics', 'database', 'remote', 'camera', 'file', 'mail', 'network', 'infra', 'web', 'other'];

function topCategory(cats) {
  let best = null;
  for (const c of cats) {
    const r = CATEGORY_RANK.indexOf(c);
    if (r >= 0 && (best === null || r < CATEGORY_RANK.indexOf(best))) best = c;
  }
  return best || 'other';
}

// A host lookup can list over a thousand services on one address. The
// summary keeps this many, lowest ports first; the full count is reported.
const SHODAN_HOST_SERVICES_MAX = 300;

/**
 * Everything Shodan holds on one address: every open port, not only the one
 * that matched a search.
 *
 * /shodan/host/{ip} spends no query credit. Cached for as long as search
 * results, as a summary rather than the full banners.
 */
async function shodanHost({ ip }) {
  if (!CFG.shodanKey) throw new UpstreamError(412, 'SHODAN_API_KEY is not set in .env');
  const addr = String(ip || '').trim();
  if (!net.isIP(addr)) throw new UpstreamError(400, 'ip must be an IPv4 or IPv6 address');
  return cachedPersistent(`shodan:host:${addr}`, RETAIN['shodan.hosts'], async () => {
    const url = new URL(`https://api.shodan.io/shodan/host/${encodeURIComponent(addr)}`);
    url.searchParams.set('key', CFG.shodanKey);
    let raw;
    try {
      raw = await shodanGrab(url);
    } catch (e) {
      // Shodan answers 404 for an address it holds nothing on. That is an
      // answer, and is kept like one.
      if (e?.status === 404) return { ip: addr, found: false };
      throw e;
    }
    return summariseShodanHost(addr, raw);
  });
}

function summariseShodanHost(ip, raw) {
  const data = Array.isArray(raw?.data) ? raw.data : [];
  const services = data
    .map((m) => ({
      port: Number(m.port),
      transport: m.transport || 'tcp',
      product: m.product || null,
      version: m.version || null,
      category: serviceCategory(m.port, m.product, m.data),
      vulns: m.vulns && typeof m.vulns === 'object' ? Object.keys(m.vulns) : [],
      timestamp: m.timestamp || null,
      banner: typeof m.data === 'string' ? m.data.slice(0, 300) : null,
    }))
    .filter((v) => Number.isFinite(v.port))
    .sort((a, b) => a.port - b.port)
    .slice(0, SHODAN_HOST_SERVICES_MAX);
  const vulns = Array.isArray(raw?.vulns)
    ? raw.vulns.map(String)
    : [...new Set(services.flatMap((v) => v.vulns))];
  const ports = Array.isArray(raw?.ports)
    ? [...new Set(raw.ports.map(Number).filter(Number.isFinite))].sort((a, b) => a - b)
    : [...new Set(services.map((v) => v.port))];
  const lat = Number(raw?.latitude);
  const lon = Number(raw?.longitude);
  return {
    ip,
    found: true,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
    city: raw?.city || null,
    country: raw?.country_name || raw?.country_code || null,
    org: raw?.org || raw?.isp || null,
    asn: raw?.asn || null,
    os: raw?.os || null,
    hostnames: Array.isArray(raw?.hostnames) ? raw.hostnames.map(String) : [],
    tags: Array.isArray(raw?.tags) ? raw.tags.map(String) : [],
    ports,
    servicesTotal: data.length,
    services,
    vulns,
    category: topCategory(services.map((v) => v.category)),
    lastUpdate: raw?.last_update || null,
  };
}

async function shodanCredits() {
  if (!CFG.shodanKey) throw new UpstreamError(412, 'SHODAN_API_KEY is not set in .env');
  const url = new URL('https://api.shodan.io/api-info');
  url.searchParams.set('key', CFG.shodanKey);
  return cached('shodan:apiinfo', RETAIN['shodan.credits'], () => shodanGrab(url));
}


// The widest view one search covers, trimmed around the view's middle. A
// tilted camera's view rectangle runs out to the horizon; this keeps that
// from becoming one query spread thin over a region.
const SHODAN_MAX_DEG = (() => {
  const v = Number(process.env.SHODAN_MAX_DEG);
  return Number.isFinite(v) && v > 0 ? v : 0.8;
})();

// Leftover ground narrower than this (about 1km) is not bought: a sliver
// along the edge of ground already held is a whole credit for a strip.
const SHODAN_MIN_PIECE_DEG = 0.01;

// The most rectangles one view's leftover ground is bought as. Past this,
// one rectangle around them all.
const SHODAN_MAX_PIECES = 4;

// A held box whose answer is only a sample (the first pages of more matches
// than that) answers for a view only while the view is at least this
// fraction of its area. Zoom in further and the smaller view is asked about,
// so a city is not shown a few hits from the wider area's sample.
const SHODAN_SAMPLE_MIN_SHARE = 0.25;

// Stop spending when the account gets this low, leaving a reserve for
// deliberate lookups rather than map panning.
const SHODAN_CREDIT_FLOOR = Number(process.env.SHODAN_CREDIT_FLOOR || '5');

// The most query credits spent in one day (this machine's local date). A
// month's credits can otherwise go in one evening of flying between cities.
// 0 turns the limit off.
const SHODAN_DAILY_LIMIT = (() => {
  const v = Number(process.env.SHODAN_DAILY_LIMIT);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 10;
})();

// Today's spend, kept in its own small file so a restart does not hand out a
// fresh day's allowance. Read directly rather than through the disk cache,
// which a SYNC request bypasses.
const SHODAN_SPEND_FILE = path.join(PROVIDERS_DIR, 'shodan-spend.json');
const shodanSpend = { day: null, n: 0, loaded: false };

/** Local calendar date, YYYY-MM-DD. */
function localDay(t = new Date()) {
  const p = (v) => String(v).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

/** Credits spent today, rolling over at local midnight. */
function shodanSpentToday() {
  if (!shodanSpend.loaded) {
    shodanSpend.loaded = true;
    try {
      const rec = JSON.parse(fs.readFileSync(SHODAN_SPEND_FILE, 'utf8'));
      if (rec && typeof rec.day === 'string' && Number.isFinite(rec.n)) {
        shodanSpend.day = rec.day;
        shodanSpend.n = rec.n;
      }
    } catch { /* no file yet */ }
  }
  const today = localDay();
  if (shodanSpend.day !== today) { shodanSpend.day = today; shodanSpend.n = 0; }
  return shodanSpend.n;
}

function saveShodanSpend() {
  try {
    fs.mkdirSync(PROVIDERS_DIR, { recursive: true });
    fs.writeFileSync(SHODAN_SPEND_FILE, JSON.stringify({ day: shodanSpend.day, n: shodanSpend.n }));
  } catch (e) {
    log('warn', `could not save the Shodan daily spend: ${e.message}`);
  }
}

/**
 * Take one credit from today's allowance, or refuse. Taken before the call
 * rather than after it, so searches waiting on the request gate cannot all
 * pass the check at once; giveBack() returns it if the call fails.
 */
function takeShodanDailyCredit() {
  if (!SHODAN_DAILY_LIMIT) return;
  const spent = shodanSpentToday();
  if (spent >= SHODAN_DAILY_LIMIT) {
    const err = new UpstreamError(429,
      `Today's Shodan budget of ${SHODAN_DAILY_LIMIT} query credits is spent. `
      + 'Ground already bought still draws normally; new ground is bought again '
      + 'after midnight. Change the limit with SHODAN_DAILY_LIMIT in .env (0 turns it off).');
    err.retryAfter = null;
    throw err;
  }
  shodanSpend.n = spent + 1;
  saveShodanSpend();
}

function giveBackShodanDailyCredit() {
  if (!SHODAN_DAILY_LIMIT) return;
  shodanSpentToday();
  if (shodanSpend.n > 0) { shodanSpend.n -= 1; saveShodanSpend(); }
}

// Shodan allows about one request a second per key and answers a faster
// burst with refusals. Every call to it, search or credit check, waits its
// turn here, at least this far apart. The demo capture's cell sweep used to
// fire them back to back, well over the limit.
const shodanGate = {
  chain: Promise.resolve(),
  lastDoneAt: 0,
  minGapMs: (() => {
    const v = Number(process.env.SHODAN_MIN_GAP_MS || '1100');
    return Number.isFinite(v) && v >= 0 ? v : 1100;
  })(),
};

/** grab() for api.shodan.io, one at a time and spaced by shodanGate.minGapMs. */
function shodanGrab(url) {
  const run = shodanGate.chain.then(async () => {
    const wait = shodanGate.lastDoneAt + shodanGate.minGapMs - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await grab(url, {}, { label: 'Shodan' });
    } finally {
      // Counted from the end of the call, not its start: a slow answer is
      // no reason to send the next one sooner.
      shodanGate.lastDoneAt = Date.now();
    }
  });
  shodanGate.chain = run.then(() => {}, () => {});
  return run;
}

/**
 * Refuse to spend a credit when the account is nearly out.
 *
 * Shodan answers a query with data or with nothing; it does not warn you on
 * the way down. Checking first turns "the layer silently stopped working
 * three weeks ago" into a message that says what happened and what to do.
 */
async function assertShodanCredit() {
  let info;
  try {
    info = await shodanCredits();
  } catch {
    return;   // cannot tell: let the query through rather than block on a hiccup
  }
  const left = Number(info?.query_credits);
  if (!Number.isFinite(left)) return;
  if (left <= SHODAN_CREDIT_FLOOR) {
    const err = new UpstreamError(429,
      `Shodan query credits are down to ${left}, at or below the reserve of `
      + `${SHODAN_CREDIT_FLOOR}. Cached areas still draw normally; new ones are `
      + 'paused so a deliberate lookup still has credits. Raise or clear the '
      + 'reserve with SHODAN_CREDIT_FLOOR in .env.');
    err.retryAfter = null;
    throw err;
  }
}


/** Is the view entirely inside this box? */
function boxContains(outer, b) {
  return outer.south <= b.south && outer.north >= b.north
      && outer.west <= b.west && outer.east >= b.east;
}

/**
 * The boxes Shodan has already been paid for, per query filter.
 *
 * Each search is one view, or the part of a view not already held. A later
 * view is answered from the boxes it overlaps, and only the ground none of
 * them covers is bought. The list lives in memory and
 * on disk, so it outlasts a restart just as the answers themselves do; an
 * entry is only used while its answer is still cached.
 */
const SHODAN_INDEX_KEY = 'shodan:index';
// Every view bought is one entry, so this is a few weeks of browsing.
const SHODAN_INDEX_MAX = 3000;
let shodanIdx = null;

async function shodanIndex() {
  if (!shodanIdx) {
    const stored = await readDiskCache(SHODAN_INDEX_KEY, RETAIN['shodan.hosts']);
    // The filter can be a query the operator typed, so the index keeps only
    // a hash of it. Entries saved before that carry it in clear: convert them.
    shodanIdx = (Array.isArray(stored) ? stored : []).map((e) => {
      if (!e || typeof e.base !== 'string') return e;
      const { base, ...rest } = e;
      return { ...rest, baseHash: diskKeyHash(base) };
    });
  }
  const cutoff = Date.now() - RETAIN['shodan.hosts'];
  shodanIdx = shodanIdx.filter((e) => e && e.savedAt > cutoff);
  return shodanIdx;
}

const boxArea = (b) => Math.max(0, b.north - b.south) * Math.max(0, b.east - b.west);
const boxesOverlap = (a, b) => a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;

/**
 * The boxes bought for this filter that still answer for part of this view:
 * overlapping it, still cached, and either complete or not so much larger
 * than the view that their sample says little about it.
 */
async function heldShodanBoxes(view, base) {
  const baseHash = diskKeyHash(base);
  const out = [];
  for (const e of await shodanIndex()) {
    if (e.baseHash !== baseHash || !boxesOverlap(e, view)) continue;
    const box = { south: e.south, west: e.west, north: e.north, east: e.east };
    const query = shodanBoxQuery(base, box);
    // Entries saved before the flag existed are judged from the answer.
    const complete = typeof e.complete === 'boolean' ? e.complete : await shodanAnswerComplete(query);
    if (!complete && boxArea(view) < SHODAN_SAMPLE_MIN_SHARE * boxArea(box)) continue;
    if (!(await peekCached(shodanPageKey(query, 1), RETAIN['shodan.hosts']))) continue;
    out.push({ ...box, complete });
  }
  return out;
}

/** Record a box as bought. `fresh` means its answer was just fetched. */
async function rememberShodanBox(q, base, fresh, complete) {
  const idx = await shodanIndex();
  const baseHash = diskKeyHash(base);
  const i = idx.findIndex((e) => e.baseHash === baseHash && e.south === q.south && e.west === q.west
    && e.north === q.north && e.east === q.east);
  if (i >= 0 && !fresh && idx[i].complete === complete) return;   // already known
  if (i >= 0) idx.splice(i, 1);
  idx.push({ south: q.south, west: q.west, north: q.north, east: q.east, complete, baseHash, savedAt: Date.now() });
  if (idx.length > SHODAN_INDEX_MAX) idx.splice(0, idx.length - SHODAN_INDEX_MAX);
  await writeDiskCache(SHODAN_INDEX_KEY, idx);
}

/**
 * A box minus every box in `holes`, as rectangles. Each hole cuts a piece
 * into at most four: the full-width strips above and below it, and the parts
 * left and right of it between them. Pieces thinner than minDeg either way
 * are dropped. The browser's ShodanLayer does the same sum to tell whether a
 * view is already held.
 */
function subtractBoxes(box, holes, minDeg = 0) {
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

/** The smallest box around all of these. */
function boundingBox(boxes) {
  return {
    south: Math.min(...boxes.map((b) => b.south)), west: Math.min(...boxes.map((b) => b.west)),
    north: Math.max(...boxes.map((b) => b.north)), east: Math.max(...boxes.map((b) => b.east)),
  };
}

/** Is this key already answered, in memory or on disk? */
async function isCached(key, ttlMs) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return true;
  return (await readDiskCache(key, ttlMs)) !== undefined;
}

// ---------------------------------------------------------------------------
// OPENSKY — live aircraft
// ---------------------------------------------------------------------------

let openSkyToken = { value: null, expires: 0 };

async function openSkyAuthHeader() {
  if (!CFG.openSkyId || !CFG.openSkySecret) return {};
  if (openSkyToken.value && openSkyToken.expires > Date.now() + 30_000) {
    return { Authorization: `Bearer ${openSkyToken.value}` };
  }
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: CFG.openSkyId,
    client_secret: CFG.openSkySecret,
  });
  const tok = await grab(
    'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body },
    { label: 'OpenSky auth' },
  );
  openSkyToken = {
    value: tok.access_token,
    expires: Date.now() + (tok.expires_in || 1800) * 1000,
  };
  return { Authorization: `Bearer ${openSkyToken.value}` };
}

// Squawk codes worth flagging on the HUD.
const SQUAWK_ALERTS = { __proto__: null, '7500': 'HIJACK', '7600': 'RADIO FAIL', '7700': 'EMERGENCY' };

/**
 * OpenSky's credit budget, as the API reports it.
 *
 * The allowance is a daily bucket, not a rate: 400 credits anonymous, 4000
 * authenticated, refilled at UTC midnight. A /states/all call inside 25
 * square degrees costs one. That arithmetic is what caused the 429 — polling
 * every 6 seconds is 600 calls an hour, so a 4000-credit day was spent in
 * under seven hours of having the terminal open, and once spent the layer is
 * dead until the next UTC day.
 *
 * Every response carries X-Rate-Limit-Remaining, so none of this needs
 * guessing: the poll interval is derived from what is actually left and how
 * long it has to last.
 */
const openSky = { remaining: null, limit: null, checkedAt: 0, blockedUntil: 0 };

// Leave this much unspent, so a deliberate look at an area still works after
// a day of the map being left open.
const OPENSKY_FLOOR = Number(process.env.OPENSKY_CREDIT_FLOOR || '60');

/** Seconds until the daily bucket refills (UTC midnight). */
function openSkyRefillSec() {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(60, Math.round((next - now.getTime()) / 1000));
}

function noteOpenSkyHeaders(headers) {
  // A response without the header (an error page, a proxy's 503) says
  // nothing about the budget. Number(null) is 0, which would read as "spent"
  // and block every automatic poll until a manual SYNC.
  const raw = headers?.get?.('x-rate-limit-remaining');
  if (raw == null || String(raw).trim() === '') return;
  const left = Number(raw);
  if (Number.isFinite(left)) {
    openSky.remaining = left;
    openSky.checkedAt = Date.now();
    if (openSky.limit == null || left > openSky.limit) openSky.limit = left;
  }
}

/**
 * How often the browser should ask, given what is left in the bucket.
 *
 * Spreading the remaining credits over the time they have to cover turns "it
 * worked all morning and then stopped" into a map that stays alive all day,
 * updating more slowly as the budget tightens. The feed's own resolution is
 * the floor — polling faster than OpenSky publishes only returns the same
 * positions — and five minutes the ceiling, past which the layer is not
 * really live any more.
 */
function openSkyPollSec(resolutionSec) {
  const floor = resolutionSec + 1;
  const left = openSky.remaining;
  if (!Number.isFinite(left)) return floor;
  const spendable = left - OPENSKY_FLOOR;
  if (spendable <= 0) return 300;
  return clamp(Math.ceil(openSkyRefillSec() / spendable), floor, 300);
}

/**
 * Refuse to spend the last of the budget on an automatic poll.
 *
 * Shodan taught this one: an API that answers with data or with nothing, and
 * never warns you on the way down, turns "the layer stopped working" into a
 * mystery. Saying so costs nothing and keeps a reserve for a deliberate look.
 */
function assertOpenSkyCredit() {
  if (openSky.blockedUntil > Date.now()) {
    const secs = Math.ceil((openSky.blockedUntil - Date.now()) / 1000);
    const err = new UpstreamError(429,
      `OpenSky is rate-limiting this account — ${secs}s to go. `
      + 'Credits refill at 00:00 UTC.');
    err.retryAfter = secs;
    throw err;
  }
  if (Number.isFinite(openSky.remaining) && openSky.remaining <= OPENSKY_FLOOR && !wantsFresh()) {
    const mins = Math.ceil(openSkyRefillSec() / 60);
    const err = new UpstreamError(429,
      `OpenSky credits nearly spent (${openSky.remaining} left, holding ${OPENSKY_FLOOR} `
      + `in reserve). Refills in ${mins} min. SYNC still forces a lookup.`);
    err.retryAfter = Math.min(600, openSkyRefillSec());
    throw err;
  }
}

// ---------------------------------------------------------------------------
// UNFILTERED ADS-B — community aggregators, merged with OpenSky
//
// adsb.lol, airplanes.live and adsb.fi are volunteer receiver networks that
// publish everything their feeders hear: military aircraft and the business
// jets on the FAA's LADD/PIA block lists included. All three speak the
// ADS-B Exchange v2 schema, so one adapter covers them. They also carry the
// navigation-integrity fields (NIC, NACp) that show GPS interference.
//
// They are keyless and asked per point and radius (nautical miles, 250 at
// most). airplanes.live allows about one request a second; the 5s cache per
// cell keeps well under that for one browser and under it for a few.
// ---------------------------------------------------------------------------

const ADSB_FEEDS = {
  __proto__: null,
  'adsb.lol': {
    label: 'adsb.lol', licence: 'ODbL',
    url: (lat, lon, nm) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${nm}`,
  },
  'airplanes.live': {
    label: 'airplanes.live', licence: 'non-commercial',
    url: (lat, lon, nm) => `https://api.airplanes.live/v2/point/${lat}/${lon}/${nm}`,
  },
  'adsb.fi': {
    label: 'adsb.fi', licence: 'non-commercial',
    url: (lat, lon, nm) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${nm}`,
  },
};

const adsbFeed = () => ADSB_FEEDS[CFG.adsbFeed] || null;

// ADS-B emitter categories (DO-260B) to the words OpenSky uses for them.
const ADSB_CATEGORY = {
  __proto__: null,
  A1: 'Light', A2: 'Small', A3: 'Large', A4: 'High-vortex large', A5: 'Heavy',
  A6: 'High performance', A7: 'Rotorcraft', B1: 'Glider', B2: 'Lighter-than-air',
  B3: 'Parachutist', B4: 'Ultralight', B6: 'UAV', B7: 'Space vehicle',
  C1: 'Emergency vehicle', C2: 'Service vehicle', C3: 'Point obstacle',
  C4: 'Cluster obstacle', C5: 'Line obstacle',
};

const FT = 0.3048;            // feet to metres
const KT = 0.514444;          // knots to m/s
const FPM = 0.00508;          // feet per minute to m/s

/** One aircraft from an ADSBx-v2 feed, in the shape /api/flights returns. */
function normaliseAdsb(a, feedName) {
  const lat = Number(a.lat ?? a.lastPosition?.lat);
  const lon = Number(a.lon ?? a.lastPosition?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !a.hex) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const onGround = a.alt_baro === 'ground';
  const baro = onGround ? 0 : num(a.alt_baro);
  const geom = onGround ? null : num(a.alt_geom);
  const rate = num(a.geom_rate) ?? num(a.baro_rate);
  const flags = Number(a.dbFlags) || 0;
  const squawk = a.squawk ? String(a.squawk) : null;
  const age = num(a.seen_pos) ?? num(a.seen);
  return {
    // A leading ~ marks an address that is not an ICAO 24-bit one (TIS-B).
    icao24: String(a.hex).toLowerCase(),
    timePosition: null,
    ageSec: age != null ? Math.round(age) : null,
    callsign: (a.flight || '').trim() || null,
    country: null,
    lon, lat,
    baroAlt: baro != null ? baro * FT : null,
    onGround,
    velocity: num(a.gs) != null ? a.gs * KT : null,
    heading: num(a.track) ?? num(a.true_heading) ?? num(a.mag_heading),
    verticalRate: rate != null ? rate * FPM : null,
    geoAlt: geom != null ? geom * FT : null,
    squawk,
    alert: SQUAWK_ALERTS[squawk] || (a.emergency && a.emergency !== 'none' ? String(a.emergency).toUpperCase() : null),
    spi: !!a.spi,
    category: ADSB_CATEGORY[a.category] || null,
    altitude: geom != null ? geom * FT : baro != null ? baro * FT : 0,
    registration: a.r || null,
    aircraftType: a.t || null,
    typeDescription: a.desc || null,
    military: !!(flags & 1),
    privacyBlocked: !!(flags & 8) || !!(flags & 4),
    nic: num(a.nic),
    nacp: num(a.nac_p),
    mlat: Array.isArray(a.mlat) && a.mlat.length > 0,
    sources: [feedName],
  };
}

/** Aircraft the configured feed hears inside the cell, or [] when it is off. */
async function adsbAircraft(q) {
  const feed = adsbFeed();
  if (!feed) return null;
  const lat = Number(((q.south + q.north) / 2).toFixed(4));
  const lon = Number(((q.west + q.east) / 2).toFixed(4));
  // Half the cell's diagonal, so the circle covers every corner of the box.
  const nm = Math.min(250, Math.ceil(bboxRadiusKm(q) / 1.852) + 1);
  const raw = await cached(`adsb:${CFG.adsbFeed}:${q.key}`, 5000, () =>
    grab(feed.url(lat, lon, nm), {}, { label: feed.label, timeoutMs: 15000 }));
  const list = raw.ac || raw.aircraft || [];
  return list.map((a) => normaliseAdsb(a, CFG.adsbFeed)).filter((a) => a && inBox(q, a.lat, a.lon));
}

/**
 * One contact per airframe from both feeds. The fresher position wins; the
 * identity fields only one side carries (OpenSky's registration country,
 * the aggregator's registration, type and military flag) are kept from
 * whichever has them.
 */
function mergeAircraft(primary, extra) {
  const byHex = new Map(primary.map((a) => [a.icao24, { ...a, sources: a.sources || ['opensky'] }]));
  for (const b of extra) {
    const a = byHex.get(b.icao24);
    if (!a) { byHex.set(b.icao24, b); continue; }
    const fresher = (b.ageSec ?? Infinity) < (a.ageSec ?? Infinity) ? b : a;
    const other = fresher === a ? b : a;
    const merged = { ...other, ...Object.fromEntries(Object.entries(fresher).filter(([, v]) => v != null)) };
    merged.country = a.country ?? b.country;
    merged.registration = b.registration ?? a.registration ?? null;
    merged.aircraftType = b.aircraftType ?? a.aircraftType ?? null;
    merged.military = !!(a.military || b.military);
    merged.privacyBlocked = !!(a.privacyBlocked || b.privacyBlocked);
    merged.alert = a.alert || b.alert || null;
    merged.sources = [...new Set([...(a.sources || []), ...(b.sources || [])])];
    byHex.set(b.icao24, merged);
  }
  return [...byHex.values()];
}

async function flights({ bbox }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  // Snapped, like every other view-scoped source. Keyed on the raw box this
  // spent a credit on every camera nudge: a 4dp bounding box names a camera
  // position, and no two of them are ever the same.
  const q = viewCell(b, 'flights');
  const feed = adsbFeed();

  const [sky, agg] = await Promise.allSettled([
    feed ? openSkyBudgeted(q) : openSkyFlights(q),
    adsbAircraft(q),
  ]);

  // With no aggregator, OpenSky failing is the layer failing, 429 and all.
  if (!feed) {
    if (sky.status === 'rejected') throw sky.reason;
    return sky.value;
  }
  if (sky.status === 'rejected' && agg.status === 'rejected') throw sky.reason;

  const problems = {};
  if (sky.status === 'rejected') problems.opensky = sky.reason?.message || String(sky.reason);
  if (agg.status === 'rejected') problems[CFG.adsbFeed] = agg.reason?.message || String(agg.reason);

  const base = sky.status === 'fulfilled' ? sky.value : null;
  const extra = agg.status === 'fulfilled' ? agg.value : [];
  const STALE_AFTER = 120;
  const all = mergeAircraft(base?.aircraft || [], extra);
  const live = all.filter((a) => a.ageSec == null || a.ageSec <= STALE_AFTER);
  const aggOk = agg.status === 'fulfilled';

  return {
    time: base?.time ?? Math.floor(Date.now() / 1000),
    count: live.length,
    dropped: (base?.dropped || 0) + (all.length - live.length),
    staleAfter: STALE_AFTER,
    // The aggregator publishes every second or so; OpenSky's slower budgeted
    // answers are folded in whenever they come round.
    resolutionSec: aggOk ? 5 : base.resolutionSec,
    pollSec: aggOk ? 6 : base.pollSec,
    credits: Number.isFinite(openSky.remaining) ? openSky.remaining : null,
    creditFloor: OPENSKY_FLOOR,
    covered: q.key,
    authenticated: !!(CFG.openSkyId && CFG.openSkySecret),
    feed: {
      name: CFG.adsbFeed,
      label: feed.label,
      licence: feed.licence,
      ok: aggOk,
      count: extra.length,
      military: live.filter((a) => a.military).length,
    },
    problems,
    aircraft: live,
  };
}

/**
 * OpenSky as a contributor beside an aggregator: asked at the pace its
 * credit budget allows, with the previous answer reused in between (its
 * positions aged by how long it has been held). A spent budget or a 429 is
 * then a reason to skip OpenSky, not to fail the layer.
 */
async function openSkyBudgeted(q) {
  const res = (CFG.openSkyId && CFG.openSkySecret) ? 5 : 10;
  // Held in the shared cache, so FLUSH and SYNC reach it like everything else.
  const held = await cached(`opensky:held:${q.key}`, openSkyPollSec(res) * 1000,
    async () => ({ at: Date.now(), value: await openSkyFlights(q) }));
  const sec = Math.round((Date.now() - held.at) / 1000);
  if (sec <= 0) return held.value;
  return { ...held.value, aircraft: held.value.aircraft.map((a) => ({ ...a, ageSec: a.ageSec != null ? a.ageSec + sec : null })) };
}

async function openSkyFlights(q) {
  const url = new URL('https://opensky-network.org/api/states/all');
  url.searchParams.set('lamin', q.south.toFixed(4));
  url.searchParams.set('lomin', q.west.toFixed(4));
  url.searchParams.set('lamax', q.north.toFixed(4));
  url.searchParams.set('lomax', q.east.toFixed(4));
  url.searchParams.set('extended', '1');

  const key = `flights:${q.key}`;
  // OpenSky publishes new state vectors every 5s to authenticated callers and
  // every 10s otherwise. The cache must not outlive that: holding results for
  // longer than the feed's own resolution means a client polling at the right
  // rate still gets the same positions back, and the aircraft appear to crawl.
  const authed = !!(CFG.openSkyId && CFG.openSkySecret);
  const resolutionSec = authed ? 5 : 10;
  const raw = await cached(key, resolutionSec * 1000, async () => {
    assertOpenSkyCredit();
    const headers = await openSkyAuthHeader();
    try {
      return await grab(url, { headers },
        { label: 'OpenSky', onHeaders: noteOpenSkyHeaders });
    } catch (e) {
      // Hold off for as long as OpenSky asked, rather than letting the live
      // poll keep arriving every few seconds into a closed door.
      if (e.status === 429) {
        openSky.remaining = 0;
        openSky.blockedUntil = Date.now() + Math.max(60, (e.retryAfter || 600)) * 1000;
        if (!e.retryAfter) e.retryAfter = 600;
      }
      throw e;
    }
  });

  const CATEGORY = [
    'No info', 'No ADS-B info', 'Light', 'Small', 'Large', 'High-vortex large',
    'Heavy', 'High performance', 'Rotorcraft', 'Glider', 'Lighter-than-air',
    'Parachutist', 'Ultralight', 'Reserved', 'UAV', 'Space vehicle',
    'Emergency vehicle', 'Service vehicle', 'Point obstacle', 'Cluster obstacle',
    'Line obstacle',
  ];

  // OpenSky keeps returning the last known position of an aircraft it has
  // stopped hearing from, so a contact that has landed or dropped out sits
  // frozen on the map looking live. s[3] is when that position was actually
  // measured; the age of it is the only way to tell the two apart.
  const now = raw.time || Math.floor(Date.now() / 1000);
  const STALE_AFTER = 120;      // seconds; beyond this it is not a live track

  const aircraft = (raw.states || [])
    .filter((s) => s[5] != null && s[6] != null)
    .map((s) => ({
      icao24: s[0],
      timePosition: s[3] ?? null,
      ageSec: s[3] != null ? Math.max(0, now - s[3]) : null,
      callsign: (s[1] || '').trim() || null,
      country: s[2],
      lon: s[5],
      lat: s[6],
      baroAlt: s[7],
      onGround: !!s[8],
      velocity: s[9],          // m/s
      heading: s[10],          // deg from north
      verticalRate: s[11],     // m/s
      geoAlt: s[13],
      squawk: s[14],
      alert: SQUAWK_ALERTS[s[14]] || null,
      spi: !!s[15],
      category: CATEGORY[s[17]] || null,
      altitude: s[13] ?? s[7] ?? 0,
    }));

  const live = aircraft.filter((a) => a.ageSec == null || a.ageSec <= STALE_AFTER);

  return {
    time: raw.time,
    count: live.length,
    dropped: aircraft.length - live.length,
    staleAfter: STALE_AFTER,
    // How often it is worth asking again. The client polls on this rather
    // than a hard-coded interval, so the two can never drift apart — and it
    // now reflects the credit budget as well as the feed's resolution, so a
    // long session slows down instead of stopping dead.
    resolutionSec,
    pollSec: openSkyPollSec(resolutionSec),
    credits: Number.isFinite(openSky.remaining) ? openSky.remaining : null,
    creditFloor: OPENSKY_FLOOR,
    covered: q.key,
    authenticated: authed,
    aircraft: live,
  };
}

// ---------------------------------------------------------------------------
// CELESTRAK — orbital elements
// ---------------------------------------------------------------------------

const SAT_GROUPS = {
  __proto__: null,
  'stations': 'Space stations',
  'visual': 'Brightest / naked-eye',
  'last-30-days': 'Recent launches',
  'gps-ops': 'GPS operational',
  'galileo': 'Galileo (EU)',
  'glo-ops': 'GLONASS (RU)',
  'beidou': 'BeiDou (CN)',
  'starlink': 'Starlink',
  'oneweb': 'OneWeb',
  'planet': 'Planet Labs (imaging)',
  'spire': 'Spire (RF / weather)',
  'weather': 'Weather',
  'noaa': 'NOAA',
  'goes': 'GOES',
  'resource': 'Earth resources / imaging',
  'sarsat': 'Search & rescue',
  'dmc': 'Disaster monitoring',
  'tdrss': 'Tracking & data relay',
  'geo': 'Geostationary belt',
  'military': 'Miscellaneous military',
  'radar': 'Radar calibration',
  'cubesat': 'CubeSats',
  'science': 'Space & Earth science',
  'active': 'All active (large)',
};

// CelesTrak refuses a repeat download of a group it has not regenerated yet,
// and signals that with a 403 rather than a 304. That is a "you already have
// the current data" answer, not an outage — so the elements are kept on disk
// and served back when it comes.
const TLE_DIR = path.join(PROVIDERS_DIR, 'tle');
const TLE_STALE_RE = /(has not updated since your last successful download|already have the current data)/i;

function tleCachePath(group) {
  // Group names come from SAT_GROUPS, but build the path defensively anyway.
  return path.join(TLE_DIR, `${group.replace(/[^a-z0-9_-]/gi, '_')}.txt`);
}

async function readCachedTle(group) {
  try {
    const file = tleCachePath(group);
    const [text, stat] = await Promise.all([fsp.readFile(file, 'utf8'), fsp.stat(file)]);
    return text.trim() ? { text, savedAt: stat.mtime.toISOString() } : null;
  } catch {
    return null;
  }
}

async function writeCachedTle(group, text) {
  try {
    await fsp.mkdir(TLE_DIR, { recursive: true });
    await fsp.writeFile(tleCachePath(group), text, 'utf8');
  } catch (e) {
    log('warn', `could not cache TLEs for ${group}: ${e.message}`);
  }
}

/**
 * Fetch a group's elements, falling back to the last good copy.
 *
 * Returns { text, stale, savedAt }. `stale` means CelesTrak declined to
 * re-send and this came off disk — normal, and the elements are still the
 * current ones, since a refusal is precisely their way of saying so.
 */
// CelesTrak publishes each group every two hours and asks clients to fetch
// no more often than that, and to stop at once when a request fails: a
// client that keeps retrying is what gets an address firewalled. So a copy
// saved within the cycle is served without asking, and after a failure the
// server leaves CelesTrak alone for a full cycle. The hold is kept on disk
// so that restarting the server does not reset it.
const CELESTRAK_CYCLE_MS = 2 * 60 * 60_000;
const celestrakHoldFile = () => path.join(TLE_DIR, '_celestrak-hold.json');

async function celestrakHold(now = Date.now()) {
  try {
    const h = JSON.parse(await fsp.readFile(celestrakHoldFile(), 'utf8'));
    return Number(h.until) > now ? { until: Number(h.until), reason: String(h.reason || '') } : null;
  } catch {
    return null;
  }
}

async function holdCelestrak(reason) {
  try {
    await fsp.mkdir(TLE_DIR, { recursive: true });
    await fsp.writeFile(celestrakHoldFile(),
      JSON.stringify({ until: Date.now() + CELESTRAK_CYCLE_MS, reason }), 'utf8');
  } catch (e) {
    log('warn', `could not record the CelesTrak hold: ${e.message}`);
  }
}

async function fetchTle(group) {
  const url = new URL('https://celestrak.org/NORAD/elements/gp.php');
  url.searchParams.set('GROUP', group);
  url.searchParams.set('FORMAT', 'tle');

  const saved = await readCachedTle(group);
  if (saved && Date.now() - Date.parse(saved.savedAt) < CELESTRAK_CYCLE_MS) {
    return { text: saved.text, stale: true, savedAt: saved.savedAt };
  }
  const hold = await celestrakHold();
  if (hold) {
    if (saved) return { text: saved.text, stale: true, savedAt: saved.savedAt };
    const e = new UpstreamError(503,
      `CelesTrak is not being asked again until ${new Date(hold.until).toISOString().slice(11, 16)} UTC: `
      + `the last request failed (${hold.reason}). Retrying sooner is what gets an address blocked.`);
    e.retryAfter = Math.max(60, Math.round((hold.until - Date.now()) / 1000));
    throw e;
  }

  try {
    const text = await grab(url, {}, { as: 'text', label: 'CelesTrak', timeoutMs: 30000 });
    if (text.trim() && !/^\s*(No GP data found|Invalid query)/i.test(text)) {
      await writeCachedTle(group, text);
      return { text, stale: false, savedAt: new Date().toISOString() };
    }
    // An empty or "no data" answer: prefer the last good copy, marked stale.
    // With none on disk, pass the answer through and let the caller report it.
    const disk = await readCachedTle(group);
    if (disk) return { text: disk.text, stale: true, savedAt: disk.savedAt };
    return { text, stale: false, savedAt: null };
  } catch (err) {
    const disk = await readCachedTle(group);
    const refusedAsUnchanged = err.status === 403
      && (TLE_STALE_RE.test(err.message || '') || TLE_STALE_RE.test(err.detail || ''));

    // A "nothing new yet" refusal is CelesTrak working as intended. Anything
    // else (unreachable, blocked, broken) stops all CelesTrak requests for a
    // cycle.
    if (!refusedAsUnchanged) {
      log('warn', `CelesTrak failed (${err.message}); holding off for two hours`);
      await holdCelestrak(err.message);
    }
    if (disk) {
      return { text: disk.text, stale: true, savedAt: disk.savedAt };
    }
    // Nothing on disk: a throttle refusal with no cache is genuinely useless
    // to the caller, so say what it actually means rather than "403", and
    // work out when it is worth asking again.
    if (refusedAsUnchanged) {
      // Their message names the last successful download; the next refresh
      // is two hours after it.
      const when = (`${err.message} ${err.detail || ''}`)
        .match(/(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})\s*UTC/i);
      let retryAfter = null;
      if (when) {
        const last = Date.parse(`${when[1].replace(' ', 'T')}Z`);
        if (Number.isFinite(last)) {
          retryAfter = Math.max(60, Math.round((last + 2 * 60 * 60_000 - Date.now()) / 1000));
        }
      }
      const mins = retryAfter ? Math.ceil(retryAfter / 60) : null;
      const e = new UpstreamError(503,
        `CelesTrak is holding the "${group}" elements until its next two-hourly refresh`
        + (mins ? ` (about ${mins} min away)` : '')
        + ', and no local copy has been saved yet. Once one download succeeds this '
        + 'is cached on disk and stops mattering.');
      e.retryAfter = retryAfter;
      throw e;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// SPACE-TRACK — the source CelesTrak redistributes, as a fallback
// ---------------------------------------------------------------------------
//
// Space-Track.org (US Space Force, 18th Space Defense Squadron) needs a free
// account and has no groups: CelesTrak curates those. Space-Track's guidance
// is to take the whole current catalogue in one request, at most hourly, and
// select from it locally, which is what this does. Constellations that are
// named consistently (Starlink, GPS, Galileo...) come out the same as
// CelesTrak's groups; curated ones (brightest, military, science) are
// approximated from names, orbits and radar size, and are labelled so.

const SPACETRACK = 'https://www.space-track.org';
const SPACETRACK_CATALOG = `${SPACETRACK}/basicspacedata/query/class/gp/decay_date/null-val/epoch/%3Enow-30/orderby/norad_cat_id/format/json`;
let spaceTrackCookie = null;

const spaceTrackConfigured = () => !!(CFG.spaceTrackUser && CFG.spaceTrackPassword);

async function spaceTrackLogin() {
  let cookies = [];
  const body = await grab(`${SPACETRACK}/ajaxauth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ identity: CFG.spaceTrackUser, password: CFG.spaceTrackPassword }).toString(),
  }, {
    as: 'text', label: 'Space-Track login', timeoutMs: 30000,
    onHeaders: (h) => { cookies = h.getSetCookie?.() || []; },
  });
  if (/"Login"\s*:\s*"Failed"/i.test(body) || !cookies.length) {
    throw new UpstreamError(401, 'Space-Track login failed: check SPACETRACK_USER and SPACETRACK_PASSWORD');
  }
  spaceTrackCookie = cookies.map((c) => c.split(';')[0]).join('; ');
}

/** The current catalogue, slimmed to what the groups and the globe need. */
async function spaceTrackCatalog() {
  // At least an hour between downloads (Space-Track's rule), at most half a
  // day (elements older than that put low-orbit objects visibly off).
  const ttl = clamp(RETAIN['satellites.elements'], 3600e3, 12 * 3600e3);
  return cachedPersistent('spacetrack:catalog:v1', ttl, async () => {
    if (!spaceTrackCookie) await spaceTrackLogin();
    const get = () => grab(SPACETRACK_CATALOG, { headers: { Cookie: spaceTrackCookie } },
      { label: 'Space-Track', timeoutMs: 120000 });
    let rows;
    try {
      rows = await get();
    } catch (e) {
      if (e.status !== 401) throw e;
      await spaceTrackLogin();           // the session expired; once more
      rows = await get();
    }
    if (!Array.isArray(rows)) throw new UpstreamError(502, 'Space-Track returned no catalogue');
    return rows.filter((r) => r?.TLE_LINE1 && r?.TLE_LINE2).map((r) => ({
      name: String(r.OBJECT_NAME || r.TLE_LINE0 || '').replace(/^0 /, '').trim(),
      type: r.OBJECT_TYPE || null,
      rcs: r.RCS_SIZE || null,
      launch: r.LAUNCH_DATE || null,
      mm: Number(r.MEAN_MOTION),
      ecc: Number(r.ECCENTRICITY),
      l1: r.TLE_LINE1,
      l2: r.TLE_LINE2,
    }));
  });
}

const payload = (r) => r.type === 'PAYLOAD';
const named = (re) => (r) => payload(r) && re.test(r.name);
const between = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;

/** How each CelesTrak group is picked out of the Space-Track catalogue. */
const SPACETRACK_GROUPS = {
  __proto__: null,
  'stations': { approx: true, pick: named(/^(ISS|CSS|TIANGONG|SOYUZ[- ]MS|PROGRESS[- ]MS|CREW DRAGON|DRAGON|CYGNUS|SHENZHOU|TIANZHOU|HTV|STARLINER|AXIOM)/) },
  'visual': { approx: true, pick: (r) => r.type !== 'DEBRIS' && r.rcs === 'LARGE' && r.mm > 11 },
  'last-30-days': { approx: false, pick: (r) => r.launch && Date.parse(r.launch) >= Date.now() - 30 * 86400e3 },
  'gps-ops': { approx: true, pick: (r) => named(/^NAVSTAR/)(r) && between(r.mm, 1.95, 2.05) },
  'galileo': { approx: false, pick: named(/^GALILEO/) },
  'glo-ops': { approx: true, pick: (r) => named(/^COSMOS/)(r) && between(r.mm, 2.10, 2.16) && r.ecc < 0.01 },
  'beidou': { approx: false, pick: named(/^BEIDOU/) },
  'starlink': { approx: false, pick: named(/^STARLINK/) },
  'oneweb': { approx: false, pick: named(/^ONEWEB/) },
  'planet': { approx: false, pick: named(/^(FLOCK|SKYSAT|PELICAN|TANAGER|DOVE)/) },
  'spire': { approx: false, pick: named(/^LEMUR/) },
  'weather': { approx: true, pick: named(/^(NOAA \d|GOES|METEOSAT|MSG|METOP|FENGYUN|FY-|HIMAWARI|DMSP|METEOR|ELEKTRO|INSAT-3D|GEO-KOMPSAT|SUOMI NPP|NPP|JPSS|ARKTIKA-M)/) },
  'noaa': { approx: false, pick: named(/^NOAA \d/) },
  'goes': { approx: false, pick: named(/^GOES/) },
  'resource': { approx: true, pick: named(/^(LANDSAT|SENTINEL|TERRA|AQUA|SPOT|PLEIADES|WORLDVIEW|RESURS|CBERS|ZIYUAN|GAOFEN|KOMPSAT|RADARSAT|CARTOSAT|RESOURCESAT|ALOS|KANOPUS|TERRASAR|TANDEM|COSMO-SKYMED|ICEYE|CAPELLA)/) },
  'sarsat': { approx: true, pick: named(/^(NOAA \d|METOP|GOES|MSG|METEOSAT|ELEKTRO|LUCH|INSAT-3D)/) },
  'dmc': { approx: true, pick: named(/^(DMC|UK-DMC|NIGERIASAT|ALSAT|DEIMOS|BEIJING-1|TSINGHUA)/) },
  'tdrss': { approx: false, pick: named(/^TDRS/) },
  'geo': { approx: true, pick: (r) => payload(r) && between(r.mm, 0.98, 1.02) && r.ecc < 0.01 },
  'military': { approx: true, pick: named(/^(USA \d|NROL|COSMOS|YAOGAN|SHIYAN|OFEQ|SKYNET|SICRAL|SYRACUSE|MUOS|WGS|AEHF|MILSTAR|DSP|SBIRS|GSSAP|CSO|HELIOS|SAR-LUPE|SARAH|IGS)/) },
  'radar': { approx: true, pick: (r) => /^(CALSPHERE|LCS|RADAR CAL|STARSHINE|PAGEOS|TEMPSAT|SURCAL)/.test(r.name) },
  'cubesat': { approx: true, pick: (r) => payload(r) && r.rcs === 'SMALL' },
  'science': { approx: true, pick: named(/^(HST|CHANDRA|FERMI|SWIFT|NUSTAR|TESS|XMM|INTEGRAL|GAIA|SPEKTR|ICESAT|GRACE|CRYOSAT|SMAP|OCO|CALIPSO|CLOUDSAT|IXPE|AGILE|ASTROSAT|HXMT|EINSTEIN PROBE|SVOM|NEOWISE|AIM|IRIS|HINODE|PROBA|SDO|THEMIS|MMS|VAN ALLEN|CHEOPS|XRISM|AQUARIUS|SWOT|PACE)/) },
  // Space-Track has no notion of "active": every payload still in orbit,
  // working or not.
  'active': { approx: true, pick: payload },
};

/** One group from Space-Track, as the same 3LE text CelesTrak would send. */
async function spaceTrackGroup(group) {
  const rule = SPACETRACK_GROUPS[group];
  if (!rule) throw new UpstreamError(404, `no Space-Track selection for group "${group}"`);
  const rows = await spaceTrackCatalog();
  const text = rows.filter(rule.pick).map((r) => `${r.name}\n${r.l1}\n${r.l2}`).join('\n');
  return { text, approximate: rule.approx };
}

/**
 * Elements for a group: CelesTrak, or its saved copy, and Space-Track when
 * CelesTrak cannot answer. A saved CelesTrak copy is preferred while it is
 * young (it is CelesTrak's exact group); once it is days old, Space-Track's
 * fresh elements are worth more than CelesTrak's curation.
 */
const SAVED_COPY_MAX_MS = 3 * 86400e3;
async function orbitalElements(group) {
  let first;
  try {
    const r = await fetchTle(group);
    const old = r.stale && r.savedAt && Date.now() - Date.parse(r.savedAt) > SAVED_COPY_MAX_MS;
    if (!old || !spaceTrackConfigured()) return { ...r, source: 'celestrak', approximate: false };
    first = new Error('saved copy is over three days old');
  } catch (e) {
    if (!spaceTrackConfigured()) {
      if (e.status >= 500 || e.status === 403) {
        e.message += '. Add a free Space-Track.org login (SPACETRACK_USER / SPACETRACK_PASSWORD) in settings as a fallback.';
      }
      throw e;
    }
    first = e;
  }
  try {
    const st = await spaceTrackGroup(group);
    return { text: st.text, stale: false, savedAt: new Date().toISOString(), source: 'spacetrack', approximate: st.approximate };
  } catch (e) {
    throw new UpstreamError(e.status || 502, `CelesTrak: ${first.message}; Space-Track: ${e.message}`);
  }
}

async function satellites({ group, limit }) {
  const g = SAT_GROUPS[group] ? group : 'stations';
  const cap = clamp(parseInt(limit || '300', 10) || 300, 1, 2000);

  // Memory only, deliberately. TLEs already have their own disk cache in
  // providers/tle, which does something cachedPersistent cannot: when CelesTrak
  // refuses a repeat download it serves the stored elements back and says
  // they are stale. A second disk tier on top would shadow that.
  const { text, stale, savedAt, source, approximate } = await cached(`sat:${g}`, RETAIN['satellites.elements'],
    () => orbitalElements(g));

  if (/^\s*(No GP data found|Invalid query)/i.test(text)) {
    throw new UpstreamError(404, `CelesTrak has no group "${g}"`);
  }

  // 3LE: name line, then "1 ..." and "2 ..." — the browser feeds these
  // straight into satellite.js twoline2satrec().
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.length);
  const sats = [];
  for (let i = 0; i + 2 < lines.length; i += 3) {
    const [name, l1, l2] = [lines[i], lines[i + 1], lines[i + 2]];
    if (!l1 || !l2 || l1[0] !== '1' || l2[0] !== '2') continue;
    sats.push({
      name: name.trim(),
      norad: parseInt(l2.slice(2, 7), 10),
      classification: l1[7],
      intlDes: l1.slice(9, 17).trim(),
      inclination: parseFloat(l2.slice(8, 16)),
      raan: parseFloat(l2.slice(17, 25)),
      eccentricity: parseFloat(`0.${l2.slice(26, 33).trim()}`),
      meanMotion: parseFloat(l2.slice(52, 63)),
      revNum: parseInt(l2.slice(63, 68), 10),
      tle1: l1,
      tle2: l2,
    });
    if (sats.length >= cap) break;
  }

  return {
    group: g,
    label: SAT_GROUPS[g],
    total: Math.floor(lines.length / 3),
    returned: sats.length,
    stale,
    elementsAt: savedAt,
    source,
    approximate,
    satellites: sats,
  };
}

// ---------------------------------------------------------------------------
// OVERPASS — OpenStreetMap infrastructure
// ---------------------------------------------------------------------------

// Public instances, in order of preference. overpass.kumi.systems and
// overpass.private.coffee are the same operator and the same machines under
// two names, so listing both only asked one server twice. A self-hosted
// instance, or one you pay for, goes in OVERPASS_URL (comma-separated, tried
// in order) and replaces these.
const OVERPASS_ENDPOINTS = (process.env.OVERPASS_URL || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
if (!OVERPASS_ENDPOINTS.length) {
  OVERPASS_ENDPOINTS.push(
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  );
}

// ---------------------------------------------------------------------------
// Overpass is a donated, shared service with a small number of execution
// slots per IP. How it counts them is what this code is shaped around:
//
//   - a query holds its slot for its run time PLUS a cool-down afterwards,
//     proportional to that run time (a fraction of it when the server is
//     quiet, a multiple of it when busy);
//   - a request that finds no free slot waits up to 15 s on the server, then
//     gets a 429;
//   - /api/status says exactly when each blocked slot frees up, and asking it
//     costs no slot.
//
// So a fixed 1 s gap between queries was a guaranteed 429 after any heavy
// one, and rotating every mirror on each retry spent 15 s per mirror and
// spread the load the operators ask clients not to spread. Instead each
// mirror carries its own "free at" time: modelled from the run time after a
// success, and read from /api/status after a refusal. The queue waits for
// the first free mirror, briefly, or answers 429 with the real wait at once.
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const overpassGate = {
  chain: Promise.resolve(),
  lastStartedAt: 0,
  minGapMs: 1100,
  cooldownUntil: 0,        // global: nobody asks any mirror before this
  consecutive429: 0,       // all mirrors refused, this many times in a row
  mirrors: new Map(),      // endpoint -> { freeAt, strikes }
  // Cool-down modelled after a success, as a multiple of the run time.
  // Overpass's own ratio varies with load; 1.0 matches it under moderate
  // load, and /api/status corrects us whenever we guess short.
  coolFactor: 1.0,
  // After a success, ask the mirror's /api/status when it next has a slot
  // instead of guessing. Off only in tests that count upstream calls.
  probeAfterSuccess: true,
  // Longest a request waits in the queue for a mirror to free up before it
  // is answered with a 429 instead. Kept short: a parked request holds one
  // of the browser's six connections to this server.
  maxInlineWaitMs: 20_000,
};

function overpassMirror(endpoint) {
  let m = overpassGate.mirrors.get(endpoint);
  // strikes: refusals in a row (429/504). downs: hard failures in a row
  // (5xx, unreachable, our timeout) — a mirror that is down, not busy.
  if (!m) { m = { freeAt: 0, strikes: 0, downs: 0 }; overpassGate.mirrors.set(endpoint, m); }
  return m;
}

/** When the first mirror is free, in preference order, as a timestamp. */
function overpassNextFree() {
  return Math.min(...OVERPASS_ENDPOINTS.map((e) => overpassMirror(e).freeAt));
}

/** Cooldown after the nth refusal in a row: 15 s doubling, capped at 5 min. */
function overpassBackoffMs(n) {
  return Math.min(300_000, 15_000 * 2 ** Math.max(0, n - 1));
}

/**
 * Rest after the nth hard failure in a row: 30 s doubling, capped at 10 min.
 * A flat 30 s meant a mirror that stayed down was free again sooner than a
 * healthy one finishing its post-query cool-down, so every retry went to the
 * dead mirror and skipped the live one — for hours.
 */
function overpassDownMs(n) {
  return Math.min(600_000, 30_000 * 2 ** Math.max(0, n - 1));
}

/** A few seconds of spread, so two retries never land on the same instant. */
const jitterMs = () => Math.floor(Math.random() * 3000);

/**
 * Seconds until a slot is free, from an /api/status page; null if the page
 * is not one (some mirrors don't serve it, or serve something else).
 *
 *   Rate limit: 2
 *   2 slots available now.
 * or
 *   Rate limit: 2
 *   Slot available after: 2026-11-05T20:31:12Z, in 23 seconds.
 */
function parseOverpassStatus(text) {
  if (typeof text !== 'string' || !/Rate limit:/i.test(text)) return null;
  const now = /(\d+)\s+slots?\s+available\s+now/i.exec(text);
  if (now && Number(now[1]) > 0) return 0;
  const waits = [...text.matchAll(/Slot available after:[^\n]*?in\s+(-?\d+)\s+seconds?/gi)]
    .map((m) => Math.max(0, Number(m[1])));
  return waits.length ? Math.min(...waits) : null;
}

/** Ask a mirror how long until it has a slot for us. Never throws. */
async function overpassSlotWait(endpoint) {
  if (!/\/interpreter$/.test(endpoint)) return null;
  try {
    const text = await grab(endpoint.replace(/\/interpreter$/, '/status'), {},
      { as: 'text', timeoutMs: 8000, label: 'Overpass status' });
    return parseOverpassStatus(text);
  } catch {
    return null;
  }
}

/** Run `fn` on the shared Overpass queue, one at a time. */
function overpassQueued(fn) {
  // Captured now, while still inside the request's context.
  const signal = reqCtx.getStore()?.signal;
  const run = overpassGate.chain.then(async () => {
    // The browser gave up (moved on, timed out) while this waited its turn.
    // Its answer would go nowhere, and running it would spend a slot that a
    // view somebody IS looking at needs. Queries already running are left
    // to finish: their results are cached, so those are not wasted.
    if (signal?.aborted) {
      throw new UpstreamError(499, 'Overpass request dropped: the browser stopped waiting for it.');
    }
    const now = Date.now();
    const freeAt = Math.max(overpassGate.cooldownUntil, overpassNextFree());
    // Too long to wait here: answer at once with how long is left rather
    // than parking the request. A request parked for minutes held one of the
    // browser's six connections to this server the whole time, and map
    // tiles queued behind it. The layer's own backoff brings it back.
    if (freeAt - now > overpassGate.maxInlineWaitMs) {
      const secs = Math.ceil((freeAt - now) / 1000);
      const err = new UpstreamError(429,
        `Overpass is cooling down after rate limits — trying again in ${secs}s.`);
      err.retryAfter = secs;
      throw err;
    }
    const wait = Math.max(freeAt - now, overpassGate.lastStartedAt + overpassGate.minGapMs - now, 0);
    if (wait > 0) await sleep(wait);
    if (signal?.aborted) {
      throw new UpstreamError(499, 'Overpass request dropped: the browser stopped waiting for it.');
    }
    overpassGate.lastStartedAt = Date.now();
    return fn();
  });
  // Keep the chain alive regardless of this call's outcome.
  overpassGate.chain = run.then(() => {}, () => {});
  return run;
}

/**
 * POST an Overpass QL query to the first mirror that is free.
 *
 * A mirror still cooling down is skipped, not asked. A 429 asks that
 * mirror's /api/status how long its slots are held and books exactly that,
 * so the next attempt lands when a slot is actually free instead of on an
 * exponential guess. Every mirror is asked at most once per call.
 */
async function overpassQuery(ql, label = 'Overpass') {
  return overpassQueued(async () => {
    let rateLimited = 0;
    let lastErr;
    const failures = [];   // one short line per mirror, for the summary

    // Mirrors that are answering go first, in preference order; mirrors that
    // have been failing go last, so a dead one is never asked ahead of a live
    // one that is merely cooling down.
    const order = OVERPASS_ENDPOINTS
      .map((e, i) => ({ e, i, downs: overpassMirror(e).downs }))
      .sort((a, b) => (a.downs > 0) - (b.downs > 0) || a.i - b.i)
      .map((x) => x.e);
    const healthy = order.filter((e) => overpassMirror(e).downs === 0);

    for (const endpoint of order) {
      const m = overpassMirror(endpoint);
      let cooling = m.freeAt - Date.now();
      // A live mirror that frees up shortly is worth waiting for when the
      // only alternative is one that has been failing: skipping it and
      // asking the broken one instead is what kept a whole area empty.
      if (cooling > 1000 && m.downs === 0 && cooling <= overpassGate.maxInlineWaitMs
          && healthy.length === 1) {
        await sleep(cooling);
        cooling = 0;
      }
      if (cooling > 1000) {
        if (m.downs > 0) {
          failures.push(`${hostOf(endpoint)}: failing, resting ${Math.ceil(cooling / 1000)}s`);
        } else {
          rateLimited++;
          failures.push(`${hostOf(endpoint)}: cooling down ${Math.ceil(cooling / 1000)}s`);
        }
        continue;
      }
      if (cooling > 0) await sleep(cooling);

      const t0 = Date.now();
      try {
        const out = await grab(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT,
          },
          body: new URLSearchParams({ data: ql }),
        }, { label, timeoutMs: (overpassLimits.timeoutSec + 30) * 1000 });
        // Giving up before Overpass does (it may wait 15 s for a slot, then
        // run for the whole [timeout:]) threw away answers seconds from done,
        // while the query kept running there and kept the slot.

        // The slot is held for a cool-down after we are done with it. Ask
        // the mirror when it next has a slot: it usually allows two per IP,
        // so the other one is often free at once. Guessing "as long as the
        // query ran" left a working mirror idle for 40 s after every heavy
        // query, and the next request went to a dead mirror instead.
        const ran = Date.now() - t0;
        const free = overpassGate.probeAfterSuccess ? await overpassSlotWait(endpoint) : null;
        m.freeAt = Date.now() + (free != null
          ? free * 1000
          : Math.min(60_000, Math.round(ran * overpassGate.coolFactor)));
        m.strikes = 0;
        m.downs = 0;
        overpassGate.consecutive429 = 0;
        return out;
      } catch (e) {
        lastErr = e;
        failures.push(mirrorFailure(endpoint, e));
        if (e.status === 429) {
          rateLimited++;
          m.strikes++;
          // How long, according to the mirror itself. Retry-After if it sent
          // one, else its status page, else the exponential ladder.
          let secs = e.retryAfter;
          if (secs == null) secs = await overpassSlotWait(endpoint);
          const ms = secs != null ? secs * 1000 + 1000 : overpassBackoffMs(m.strikes);
          m.freeAt = Math.max(m.freeAt, Date.now() + ms + jitterMs());
        } else if (e.status === 504 || /timed out/i.test(e.message || '')) {
          // Overpass's own 504 is "server too busy for a query this size";
          // ours is a timeout, after which the query still runs there and
          // still holds the slot. Either way that mirror wants a rest — but
          // it is busy, not down, so it keeps its place in the order.
          rateLimited++;
          m.strikes++;
          m.freeAt = Math.max(m.freeAt, Date.now() + overpassBackoffMs(m.strikes) + jitterMs());
        } else {
          // Down or erroring: rest it, longer each time it fails again, so a
          // mirror that stays down gets out of the way of the others.
          m.downs++;
          m.freeAt = Math.max(m.freeAt, Date.now() + overpassDownMs(m.downs) + jitterMs());
        }
      }
    }

    // Nobody would take it. Report when the first of them is free again.
    const retryIn = Math.max(1, Math.ceil((overpassNextFree() - Date.now()) / 1000));

    if (rateLimited === OVERPASS_ENDPOINTS.length) {
      overpassGate.consecutive429++;
      const backoffMs = retryIn * 1000;
      overpassGate.cooldownUntil = Math.max(overpassGate.cooldownUntil, Date.now() + backoffMs);
      const secs = Math.ceil(backoffMs / 1000);
      const err = new UpstreamError(429,
        `Overpass is rate-limiting every mirror — retrying in ${secs}s. `
        + 'Selecting fewer feature classes, or zooming in, reduces the load.',
        failures.join('; '));
      err.retryAfter = secs;
      throw err;
    }

    // Mixed or server-side failures. Saying only what the last mirror said
    // hid the others and made an outage read like a rate limit; list each
    // one briefly instead. These are their faults, not ours, so this is a
    // 502 with a retry rather than a bare 500.
    if (rateLimited) overpassGate.consecutive429++;
    const retry = Math.max(30, lastErr?.retryAfter || 0, retryIn);
    const err = new UpstreamError(502,
      `No Overpass mirror could answer (${failures.join('; ')}). `
      + `This is on their side — retrying in ${retry}s.`,
      lastErr?.detail || null);
    err.retryAfter = retry;
    throw err;
  });
}

function hostOf(endpoint) {
  try { return new URL(endpoint).hostname; } catch { return endpoint; }
}

/** "overpass-api.de: HTTP 500 Internal Server Error", kept short. */
function mirrorFailure(endpoint, e) {
  let host = endpoint;
  try { host = new URL(endpoint).hostname; } catch { /* keep as is */ }
  let what;
  if (/timed out/i.test(e.message)) what = 'timed out';
  else if (/unreachable/i.test(e.message)) what = 'unreachable';
  else if (e.status) {
    // First clause of the reason only; the full text is in the detail.
    // Overpass's own errors are long internal traces; name the gist.
    const r = e.status === 429 ? 'rate-limited'
      : /too busy|timeout|load/i.test(e.reason || '') ? 'server busy'
      : (e.reason || '').split(/ — |\. /)[0].replace(/^\d{3}\s+/, '');
    what = `HTTP ${e.status}${r ? ` ${clip(r, 60)}` : ''}`;
  } else what = clip(e.message, 60);
  return `${host}: ${what}`;
}

// Each preset carries both its Overpass clauses and a predicate over the
// returned tags. The clauses are unioned into a single query; the predicate
// is what assigns each returned element back to the class it came from.
const OVERPASS_PRESETS = {
  __proto__: null,
  surveillance: {
    label: 'Surveillance cameras',
    color: '#ff4d6d',
    body: (bb) => `nwr["man_made"="surveillance"](${bb});`,
    match: (t) => t.man_made === 'surveillance',
  },
  military: {
    label: 'Military sites',
    color: '#ff9f1c',
    body: (bb) => `nwr["landuse"="military"](${bb});nwr["military"](${bb});`,
    match: (t) => t.landuse === 'military' || t.military != null,
  },
  comms: {
    label: 'Comms towers',
    color: '#4cc9f0',
    body: (bb) => `nwr["man_made"="communications_tower"](${bb});nwr["tower:type"="communication"](${bb});`,
    match: (t) => t.man_made === 'communications_tower' || t['tower:type'] === 'communication',
  },
  power: {
    label: 'Power infrastructure',
    color: '#ffd166',
    body: (bb) => `nwr["power"="plant"](${bb});nwr["power"="substation"](${bb});`,
    match: (t) => t.power === 'plant' || t.power === 'substation',
  },
  aviation: {
    label: 'Airfields & helipads',
    color: '#a0e548',
    body: (bb) => `nwr["aeroway"="aerodrome"](${bb});nwr["aeroway"="helipad"](${bb});`,
    match: (t) => t.aeroway === 'aerodrome' || t.aeroway === 'helipad',
  },
  maritime: {
    label: 'Ports & harbours',
    color: '#00b4d8',
    body: (bb) => `nwr["industrial"="port"](${bb});nwr["harbour"="yes"](${bb});nwr["landuse"="harbour"](${bb});`,
    match: (t) => t.industrial === 'port' || t.harbour === 'yes' || t.landuse === 'harbour',
  },
  government: {
    label: 'Government & diplomatic',
    color: '#c77dff',
    body: (bb) => `nwr["office"="government"](${bb});nwr["amenity"="embassy"](${bb});nwr["office"="diplomatic"](${bb});`,
    match: (t) => t.office === 'government' || t.amenity === 'embassy' || t.office === 'diplomatic',
  },
  emergency: {
    label: 'Police, fire & hospital',
    color: '#ef476f',
    body: (bb) => `nwr["amenity"="police"](${bb});nwr["amenity"="fire_station"](${bb});nwr["amenity"="hospital"](${bb});`,
    match: (t) => t.amenity === 'police' || t.amenity === 'fire_station' || t.amenity === 'hospital',
  },
  datacenter: {
    label: 'Data centres',
    color: '#06d6a0',
    body: (bb) => `nwr["telecom"="data_center"](${bb});nwr["building"="data_center"](${bb});`,
    match: (t) => t.telecom === 'data_center' || t.building === 'data_center',
  },
  fuel: {
    label: 'Fuel & storage tanks',
    color: '#f4a261',
    body: (bb) => `nwr["man_made"="storage_tank"](${bb});nwr["landuse"="depot"](${bb});`,
    match: (t) => t.man_made === 'storage_tank' || t.landuse === 'depot',
  },
};

/**
 * Overpass elements for a snapped box, cached per grid cell and per class.
 *
 * Keying the cache on the whole view box meant an answer was only reused for
 * exactly that box: any other zoom or pan after a restart made a new key,
 * and ground already fetched (and on disk) was asked for again. Instead the
 * box is split into its 0.125° cells, and each (class, cell) pair is stored
 * on its own. A view is assembled from whatever pairs are already held, in
 * memory or on disk, and only the missing ones are queried: one query, over
 * the smallest box around the missing cells, for the missing classes. Every
 * cell inside that box is then complete for those classes and is stored.
 *
 * An answer the cap truncated is incomplete, so its cells are kept in memory
 * for an hour only and never written to disk, where they would stand in for
 * the full answer for days.
 */
function overpassCellsOf(box) {
  const step = box.step;
  const r = (v) => Number(v.toFixed(4));
  const cells = [];
  for (let s = box.south; s < box.north - 1e-9; s = r(s + step)) {
    for (let w = box.west; w < box.east - 1e-9; w = r(w + step)) {
      const c = { south: s, west: w, north: r(s + step), east: r(w + step) };
      c.key = `${c.south},${c.west},${c.north},${c.east}`;
      cells.push(c);
    }
  }
  return cells;
}

const overpassCellKey = (cls, cell) => `overpass-cell:${cls}:${cell.key}`;

/** A cached value without producing one: memory, then disk. */
async function peekCached(key, ttlMs) {
  if (wantsFresh()) return undefined;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) { remember(key, hit); return hit.value; }
  const disk = await readDiskRecord(key, ttlMs);
  if (disk === undefined) return undefined;
  remember(key, { expires: disk.savedAt + ttlMs, value: disk.value });
  return disk.value;
}

/**
 * `classes` is a list of { key, body(bbox) -> QL clauses, match(tags) }: the
 * infrastructure presets, or the ALPR layer's single class. `key` names the
 * class in the cache, so it must be unique across every caller.
 */
// The most elements one Overpass query may return. Generous on purpose: an
// answer that reaches it is incomplete, cannot be stored for long, and gets
// asked for again, so a cap sized for drawing (the browser's 800) made dense
// areas re-query every hour. Past this the area is split and asked in parts.
const overpassLimits = {   // an object so tests can lower it
  queryCap: 4000,
  cellBudget: 32,      // cells x classes one query may cover (see overpassMaxCells)
  minCells: 4,
  timeoutSec: 30,
  maxsize: 128 * 1024 * 1024,
};

async function overpassCells(box, classes, cap, label = 'Overpass', ttl = RETAIN['overpass.infrastructure'], centre = null, { cachedOnly = false } = {}) {
  const byKey = new Map(classes.map((c) => [c.key, c]));
  const chosen = classes.map((c) => c.key);
  const cells = overpassCellsOf(box);
  const held = new Map();   // pair key -> { elements, truncated }
  const missing = [];
  let partial = null;
  await Promise.all(chosen.flatMap((p) => cells.map(async (c) => {
    const k = overpassCellKey(p, c);
    const v = await peekCached(k, ttl);
    if (v && Array.isArray(v.elements)) held.set(k, v);
    else missing.push({ p, c });
  })));

  if (missing.length && cachedOnly) {
    // Asked for what is already held, without waiting on Overpass: the
    // missing cells are reported, not fetched.
    partial = { error: new UpstreamError(200, 'Not fetched yet.'), retryAfter: 0 };
  } else if (missing.length) {
    const presets = chosen.filter((p) => missing.some((m) => m.p === p));
    const need = [...new Map(missing.map((m) => [m.c.key, m.c])).values()];
    log('info', `${label}: ${need.length} of ${cells.length} cells not cached (${presets.join(', ')}) — querying`);
    const at = centre || { lat: (box.south + box.north) / 2, lon: (box.west + box.east) / 2 };
    try {
      await overpassFetchCells(need, presets, byKey, box.step, label, ttl, held, at);
    } catch (e) {
      // A view is fetched in parts, one after another, and a refusal can
      // land part-way through. Throwing then discarded every part already in
      // hand — and the cells that were cached before this request even
      // started — so a busy Overpass showed nothing at all. Return what there
      // is, say it is partial, and let the browser ask for the rest later.
      if (!(e instanceof UpstreamError)) throw e;
      if (held.size === 0) throw e;
      partial = { error: e, retryAfter: e.retryAfter ?? 30 };
    }
  }

  // Assemble the view, each element once however many classes or cells
  // brought it in.
  const seen = new Set();
  const elements = [];
  let truncated = false;
  for (const p of chosen) {
    for (const c of cells) {
      const v = held.get(overpassCellKey(p, c));
      if (!v) continue;
      if (v.truncated) truncated = true;
      for (const el of v.elements) {
        const id = `${el.type}/${el.id}`;
        if (seen.has(id)) continue;
        seen.add(id);
        elements.push(el);
      }
    }
  }
  if (!partial) return { elements, truncated };
  const pending = cells.filter((c) => chosen.some((p) => !held.has(overpassCellKey(p, c)))).length;
  return {
    elements, truncated,
    partial: true,
    cells: cells.length,
    missing: pending,
    retryAfter: partial.retryAfter,
    reason: partial.error.message,
  };
}

/**
 * Query a set of cells for some classes, and store each cell. If the answer
 * reaches overpassLimits.queryCap it is incomplete, so the cells are split in two
 * along the longer side and each half asked separately, down to single
 * cells. Every complete part is stored as soon as it arrives, so a rate
 * limit part-way through keeps what was already fetched, and the next
 * request only asks for the rest.
 */
/**
 * Cells known to be too dense to share a query: an answer that covered them
 * reached the cap. Asking for them again in a group would run the same
 * heavy query, hit the same cap and be thrown away before the split — the
 * most expensive way to get nothing, and over somewhere like Manhattan it is
 * what tipped every retry into a 429. Remembered per class set, in memory.
 */
const overpassDense = new Map();   // `${presets}|${cell}` -> expires
const OVERPASS_DENSE_MS = 24 * 60 * 60_000;
const denseKey = (presets, c) => `${presets.join(',')}|${c.key}`;
function isDense(presets, c) {
  const t = overpassDense.get(denseKey(presets, c));
  if (t && t > Date.now()) return true;
  if (t) overpassDense.delete(denseKey(presets, c));
  return false;
}

/**
 * The most cells one query may cover. Cost on the server scales with area
 * times the number of classes, so the more classes, the smaller the box:
 * one class (ALPR) may take 32 cells, all ten take 4.
 */
function overpassMaxCells(presets) {
  return Math.max(overpassLimits.minCells, Math.floor(overpassLimits.cellBudget / Math.max(1, presets.length)));
}

/** Two halves along the longer side; null if they cannot be separated. */
function splitCells(need) {
  const s = Math.min(...need.map((c) => c.south)), n = Math.max(...need.map((c) => c.north));
  const w = Math.min(...need.map((c) => c.west)), e = Math.max(...need.map((c) => c.east));
  const wide = e - w >= n - s;
  const mid = wide ? (w + e) / 2 : (s + n) / 2;
  const a = need.filter((c) => (wide ? c.west < mid : c.south < mid));
  const b = need.filter((c) => !a.includes(c));
  return a.length && b.length ? [a, b] : null;
}

/** Parts nearest a point first: the middle of the view arrives first. */
function nearestPartsFirst(parts, at) {
  if (!at) return parts;
  const d = (part) => {
    const lat = part.reduce((a, c) => a + (c.south + c.north) / 2, 0) / part.length;
    const lon = part.reduce((a, c) => a + (c.west + c.east) / 2, 0) / part.length;
    return (lat - at.lat) ** 2 + ((lon - at.lon) * Math.cos((at.lat * Math.PI) / 180)) ** 2;
  };
  return [...parts].sort((a, b) => d(a) - d(b));
}

async function overpassFetchCells(need, presets, byKey, step, label, ttl, held, at = null) {
  // Split BEFORE asking when the box is bigger than one query should cover,
  // or holds a cell already known to overflow the cap.
  if (need.length > 1
      && (need.length > overpassMaxCells(presets) || need.some((c) => isDense(presets, c)))) {
    const parts = splitCells(need);
    if (parts) {
      for (const part of nearestPartsFirst(parts, at)) {
        await overpassFetchCells(part, presets, byKey, step, label, ttl, held, at);
      }
      return;
    }
  }

  const qb = {
    south: Math.min(...need.map((c) => c.south)), west: Math.min(...need.map((c) => c.west)),
    north: Math.max(...need.map((c) => c.north)), east: Math.max(...need.map((c) => c.east)),
    step,
  };
  const bb = `${qb.south},${qb.west},${qb.north},${qb.east}`;
  const clauses = presets.map((k) => byKey.get(k).body(bb)).join('');
  // Declared limits are what Overpass admits a query on: it must fit in half
  // the server's remaining time and memory, else a 504. The defaults (180 s,
  // 512 MiB) are far more than a few cells need, and a smaller claim gets in
  // when the server is busy and a large one does not.
  const ql = `[out:json][timeout:${overpassLimits.timeoutSec}][maxsize:${overpassLimits.maxsize}];`
    + `(${clauses});out center ${overpassLimits.queryCap};`;
  // Memory-only, briefly: joins a duplicate request already in flight.
  const raw = await cached(`overpass-q:${ql}`, 60_000, () => overpassQuery(ql, label));
  const elements = raw.elements || [];
  // Overpass answers a query that ran out of time or memory with 200, the
  // elements it had so far, and a remark. Stored as is, that partial answer
  // stood in for the full one for 30 days. Treat it like an overflow: these
  // cells are too heavy to share a query, so split and ask again; a single
  // cell that still runs out is kept in memory only, as truncated.
  const aborted = typeof raw.remark === 'string' && /runtime error|timed out|out of memory/i.test(raw.remark);
  if (aborted) log('warn', `${label}: Overpass stopped the query early (${clip(raw.remark, 120)}) — ${need.length > 1 ? 'asking in smaller parts' : 'not storing it'}`);
  const full = aborted || elements.length >= overpassLimits.queryCap;

  if (full) {
    for (const c of need) overpassDense.set(denseKey(presets, c), Date.now() + OVERPASS_DENSE_MS);
  }
  if (full && need.length > 1) {
    const parts = splitCells(need);
    // Degenerate split (all on one side): fall through and store as truncated.
    if (parts) {
      if (!aborted) log('info', `${label}: ${need.length} cells came back over ${overpassLimits.queryCap} elements — asking in two parts`);
      for (const part of nearestPartsFirst(parts, at)) {
        await overpassFetchCells(part, presets, byKey, step, label, ttl, held, at);
      }
      return;
    }
  }

  // Sort the answer into cells by each element's point (its centre, for
  // ways), and into every class it belongs to. Every cell inside the query
  // box is complete for these classes, so all of them are stored.
  const inBox = overpassCellsOf(qb);
  const bucket = new Map(presets.flatMap((p) => inBox.map((c) => [overpassCellKey(p, c), []])));
  const cols = Math.round((qb.east - qb.west) / qb.step);
  for (const el of elements) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const iy = Math.floor((lat - qb.south) / qb.step);
    const ix = Math.floor((lon - qb.west) / qb.step);
    const c = inBox[iy * cols + ix];
    if (!c || ix < 0 || ix >= cols) continue;
    const t = el.tags || {};
    for (const p of presets) {
      let ok = false;
      try { ok = byKey.get(p).match(t); } catch { /* not this class */ }
      if (ok) bucket.get(overpassCellKey(p, c)).push(el);
    }
  }
  for (const [k, list] of bucket) {
    // Only a single cell can still be full here; it is held in memory only.
    const value = { elements: list, truncated: full };
    if (full) {
      remember(k, { expires: Date.now() + RETAIN['overpass.truncated'], value });
    } else {
      remember(k, { expires: Date.now() + ttl, value });
      await writeDiskCache(k, value);
    }
    held.set(k, value);
  }
}

/** What a partly fetched answer tells the browser, or nothing if complete. */
function partialFields(raw) {
  if (!raw.partial) return {};
  return {
    partial: true,
    cells: raw.cells,
    missing: raw.missing,
    retryAfter: raw.retryAfter,
    partialReason: raw.reason,
  };
}

/**
 * Keep the `cap` features nearest the middle of a box, for drawing. The
 * cache holds everything; this only limits what one answer sends.
 */
function nearestFirst(items, b, cap) {
  if (items.length <= cap) return items;
  const lat = (b.south + b.north) / 2;
  const lon = (b.west + b.east) / 2;
  const k = Math.cos((lat * Math.PI) / 180);
  const d = (f) => (f.lat - lat) ** 2 + ((f.lon - lon) * k) ** 2;
  return items.map((f) => [d(f), f]).sort((x, y) => x[0] - y[0]).slice(0, cap).map((x) => x[1]);
}

/**
 * Fetch several feature classes in ONE Overpass query.
 *
 * One request per class would mean ten simultaneous requests to a service
 * that allows about two, a guaranteed 429. Overpass unions natively, so all
 * selected classes go out as one query and are partitioned on the way back
 * using each preset's tag predicate.
 */
async function overpass({ bbox, presets, preset, limit, cachedOnly = false }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  const requested = (presets || preset || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (!requested.length) throw new UpstreamError(400, 'presets required');

  const unknown = requested.filter((p) => !OVERPASS_PRESETS[p]);
  if (unknown.length) throw new UpstreamError(400, `unknown preset "${unknown[0]}"`);

  // Order by the canonical preset list, not alphabetically and not by the
  // order the client happened to send. That keeps the cache key stable AND
  // makes "primary class" predictable: a military airfield attributes to
  // military because military is defined before aviation.
  const order = Object.keys(OVERPASS_PRESETS);
  const chosen = [...new Set(requested)].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const cap = clamp(parseInt(limit || '800', 10) || 800, 1, 3000);
  // Query the snapped cell, not the literal view: neighbouring views then
  // share one Overpass slot instead of each taking their own.
  const q = viewCell(b, 'overpass');
  const bb = q.key;

  // TTL.static. Mapped infrastructure — masts, substations, cameras — changes
  // on the order of weeks, and Overpass is donated capacity.
  const raw = await overpassCells(q,
    chosen.map((k) => ({ key: k, body: OVERPASS_PRESETS[k].body, match: OVERPASS_PRESETS[k].match })), cap,
    'Overpass', RETAIN['overpass.infrastructure'],
    { lat: (b.south + b.north) / 2, lon: (b.west + b.east) / 2 }, { cachedOnly });

  const byPreset = Object.fromEntries(chosen.map((k) => [k, 0]));
  const features = [];

  for (const el of raw.elements || []) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const t = el.tags || {};

    // An element can satisfy more than one class (a military airfield, say).
    // Attribute it to the first selected class that claims it, but record
    // them all so the detail panel can be honest about it.
    const matched = chosen.filter((k) => {
      try { return OVERPASS_PRESETS[k].match(t); } catch { return false; }
    });
    if (!matched.length) continue;

    const primary = matched[0];
    byPreset[primary]++;
    features.push({
      id: `${el.type}/${el.id}`,
      lat, lon,
      name: t.name || t['name:en'] || null,
      tags: t,
      preset: primary,
      presets: matched,
      presetLabel: OVERPASS_PRESETS[primary].label,
      color: OVERPASS_PRESETS[primary].color,
      kind: t.man_made || t.military || t.power || t.aeroway || t.amenity
            || t.office || t.telecom || t.landuse || el.type,
    });
  }

  // The cache holds everything; one answer sends at most `cap` to draw, the
  // ones nearest the middle of the view.
  const shown = nearestFirst(features, b, cap);
  if (shown.length < features.length) {
    for (const k of chosen) byPreset[k] = 0;
    for (const f of shown) byPreset[f.preset]++;
  }

  return {
    presets: chosen,
    byPreset,
    colors: Object.fromEntries(chosen.map((k) => [k, OVERPASS_PRESETS[k].color])),
    labels: Object.fromEntries(chosen.map((k) => [k, OVERPASS_PRESETS[k].label])),
    count: shown.length,
    truncated: raw.truncated || shown.length < features.length,
    // Cut to the draw limit here, as opposed to by Overpass's own cap. The
    // cache holds the rest, so the browser can ask for it in smaller tiles;
    // without this the two cases look the same from outside.
    capped: shown.length < features.length,
    total: features.length,
    // The ground this answer actually covers, which is the snapped cell and
    // not the box the browser asked for. Telling it lets it record coverage
    // from what was fetched instead of guessing from what it requested — and
    // the cell is the larger of the two, so panning stays inside it.
    // A partial answer covers only some of the cell, so it claims none of
    // it: the browser must come back for the rest.
    covered: raw.partial ? null : bb,
    ...partialFields(raw),
    trimmed: q.trimmed || false,
    features: shown,
  };
}

// ---------------------------------------------------------------------------
// AIS — live vessel positions
//
// AISStream is a websocket feed, not a request/response API, and it forbids
// direct browser connections. So this process holds one socket, keeps an
// in-memory table of the most recent report per MMSI, and serves that table
// over REST like every other layer. The subscription follows the camera:
// when the view moves far enough, the bounding box is re-sent.
//
// Node 22 has a global WebSocket, so this still needs no dependencies.
// ---------------------------------------------------------------------------

const VESSEL_TTL_MS = 15 * 60_000;   // drop a vessel after 15 min of silence

const SHIP_TYPES = [
  [20, 29, 'Wing in ground'], [30, 30, 'Fishing'], [31, 32, 'Towing'],
  [33, 35, 'Dredging / military ops'], [36, 36, 'Sailing'], [37, 37, 'Pleasure craft'],
  [40, 49, 'High-speed craft'], [50, 50, 'Pilot vessel'], [51, 51, 'Search & rescue'],
  [52, 52, 'Tug'], [53, 53, 'Port tender'], [54, 54, 'Anti-pollution'],
  [55, 55, 'Law enforcement'], [58, 58, 'Medical transport'], [59, 59, 'Special craft'],
  [60, 69, 'Passenger'], [70, 79, 'Cargo'], [80, 89, 'Tanker'], [90, 99, 'Other'],
];

const shipTypeName = (n) => {
  if (!Number.isFinite(n) || n <= 0) return null;
  for (const [lo, hi, label] of SHIP_TYPES) if (n >= lo && n <= hi) return label;
  return 'Unknown';
};

const NAV_STATUS = [
  'Under way (engine)', 'At anchor', 'Not under command', 'Restricted manoeuvrability',
  'Constrained by draught', 'Moored', 'Aground', 'Fishing', 'Under way (sailing)',
  'Reserved (HSC)', 'Reserved (WIG)', 'Towing astern', 'Pushing ahead',
  'Reserved', 'AIS-SART', 'Undefined',
];

const ais = {
  socket: null,
  status: 'idle',          // idle | connecting | open | error | disabled
  error: null,
  vessels: new Map(),      // mmsi -> record
  bbox: null,
  connectedAt: null,
  messages: 0,
  unreadable: 0,           // frames that could not be decoded as JSON
  views: new Map(),        // box key -> { b, at }: every view asking lately
  reconnectDelay: 2000,
  reconnectTimer: null,
};

// The subscription is one per process, but several browsers (or tabs) can be
// watching different places. Following whichever asked last made two viewers
// steal it from each other on every poll, and each got almost nothing.
// AISStream takes several boxes in one subscription, so keep every view
// that asked recently and subscribe to all of them.
const AIS_VIEW_TTL_MS = 3 * 60_000;
const AIS_MAX_BOXES = 8;

/** Note a view that wants vessels. True if the subscription should change. */
function aisNoteView(b) {
  const now = Date.now();
  let changed = false;
  for (const [k, v] of ais.views) {
    if (now - v.at > AIS_VIEW_TTL_MS) { ais.views.delete(k); changed = true; }
  }
  const same = [...ais.views.values()].find((v) => !boxMovedEnough(v.b, b));
  if (same) { same.at = now; return changed; }
  ais.views.set(`${b.south},${b.west},${b.north},${b.east}`, { b, at: now });
  while (ais.views.size > AIS_MAX_BOXES) ais.views.delete(ais.views.keys().next().value);
  return true;
}

function aisBoxesFor(b) {
  // AISStream wants [[[north, west], [south, east]]].
  return [[[b.north, b.west], [b.south, b.east]]];
}

function aisSubscribe(b) {
  if (!ais.socket || ais.socket.readyState !== 1) return;
  const views = [...ais.views.values()].map((v) => v.b);
  const boxes = views.length ? views : [b || ais.bbox || { south: -90, west: -180, north: 90, east: 180 }];
  ais.socket.send(JSON.stringify({
    APIKey: CFG.aisKey,
    BoundingBoxes: boxes.flatMap(aisBoxesFor),
    FilterMessageTypes: ['PositionReport', 'ShipStaticData', 'StandardClassBPositionReport'],
  }));
  ais.bbox = b || boxes[boxes.length - 1];
}

// AISStream sends its JSON in *binary* frames. Node's WebSocket hands those
// over as a Blob unless told otherwise, and String(blob) is "[object Blob]",
// so every message was counted, failed to parse, and was dropped without a
// word: a live stream that never produced a single vessel. Asking for
// ArrayBuffers and decoding them fixes that; text frames and Blobs (another
// runtime, a changed default) are still handled.
const aisDecoder = new TextDecoder();

function aisHandleFrame(data) {
  if (typeof data === 'string') return aisHandleText(data);
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return aisHandleText(aisDecoder.decode(data));
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return data.text().then(aisHandleText, () => { ais.unreadable++; });
  }
  ais.unreadable++;
}

function aisHandleText(text) {
  let msg;
  try { msg = JSON.parse(text); } catch {
    ais.unreadable++;
    // Say so once, loudly, rather than counting silently forever.
    if (ais.unreadable === 20 && ais.vessels.size === 0) {
      log('warn', `AIS: 20 messages could not be read (first: ${clip(String(text), 80)})`);
    }
    return;
  }
  // A refused subscription (bad key, malformed box) is a JSON {"error": ...}
  // followed by a close. It has no MMSI, so it used to vanish in aisIngest.
  if (msg && typeof msg.error === 'string') {
    ais.error = `AISStream: ${msg.error}`;
    log('warn', ais.error);
    return;
  }
  aisIngest(msg);
}

function aisConnect(b) {
  if (!CFG.aisKey) { ais.status = 'disabled'; return; }
  const changed = b ? aisNoteView(b) : false;
  if (ais.socket && (ais.socket.readyState === 0 || ais.socket.readyState === 1)) {
    // Already up — resubscribe only if the set of views changed materially.
    if (changed) aisSubscribe(b);
    return;
  }
  if (typeof WebSocket === 'undefined') {
    ais.status = 'error';
    ais.error = 'this Node build has no global WebSocket (needs Node 22+)';
    return;
  }

  ais.status = 'connecting';
  ais.error = null;
  const ws = new WebSocket('wss://stream.aisstream.io/v0/stream');
  ws.binaryType = 'arraybuffer';
  ais.socket = ws;

  ws.addEventListener('open', () => {
    ais.status = 'open';
    ais.connectedAt = Date.now();
    ais.reconnectDelay = 2000;
    aisSubscribe(b || ais.bbox || { south: -90, west: -180, north: 90, east: 180 });
    log('info', 'AIS stream connected');
  });

  ws.addEventListener('message', (ev) => {
    ais.messages++;
    aisHandleFrame(ev.data);
  });

  ws.addEventListener('error', () => {
    ais.status = 'error';
    ais.error = 'websocket error (check AISSTREAM_API_KEY)';
  });

  ws.addEventListener('close', () => {
    ais.socket = null;
    if (ais.status !== 'disabled') {
      ais.status = 'closed';
      clearTimeout(ais.reconnectTimer);
      // Back off so a bad key doesn't turn into a reconnect storm.
      ais.reconnectTimer = setTimeout(() => aisConnect(ais.bbox), ais.reconnectDelay);
      ais.reconnectDelay = Math.min(ais.reconnectDelay * 2, 60_000);
    }
  });
}

function boxMovedEnough(a, b) {
  return Math.abs(a.south - b.south) > 0.25 || Math.abs(a.west - b.west) > 0.25
      || Math.abs(a.north - b.north) > 0.25 || Math.abs(a.east - b.east) > 0.25;
}

function aisIngest(msg) {
  const meta = msg.MetaData || {};
  const mmsi = String(meta.MMSI ?? meta.MMSI_String ?? '').trim();
  if (!mmsi) return;

  const prev = ais.vessels.get(mmsi) || { mmsi };
  const type = msg.MessageType;
  const body = msg.Message?.[type] || {};

  if (type === 'PositionReport' || type === 'StandardClassBPositionReport') {
    const lat = body.Latitude ?? meta.latitude;
    const lon = body.Longitude ?? meta.longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    Object.assign(prev, {
      lat, lon,
      sog: body.Sog ?? null,                       // speed over ground, knots
      cog: body.Cog ?? null,                       // course over ground
      heading: body.TrueHeading != null && body.TrueHeading < 360 ? body.TrueHeading : null,
      rot: body.RateOfTurn ?? null,
      navStatus: Number.isInteger(body.NavigationalStatus)
        ? (NAV_STATUS[body.NavigationalStatus] || null) : prev.navStatus ?? null,
      classB: type === 'StandardClassBPositionReport',
      updated: Date.now(),
    });
  } else if (type === 'ShipStaticData') {
    Object.assign(prev, {
      name: (body.Name || '').trim() || prev.name || null,
      callSign: (body.CallSign || '').trim() || prev.callSign || null,
      imo: body.ImoNumber || prev.imo || null,
      shipType: body.Type ?? prev.shipType ?? null,
      shipTypeName: shipTypeName(body.Type) || prev.shipTypeName || null,
      destination: (body.Destination || '').trim() || prev.destination || null,
      draught: body.MaximumStaticDraught ?? prev.draught ?? null,
      dimension: body.Dimension || prev.dimension || null,
      eta: body.Eta || prev.eta || null,
      updated: Date.now(),
    });
  } else return;

  if (!prev.name && meta.ShipName) prev.name = String(meta.ShipName).trim();
  ais.vessels.set(mmsi, prev);
}

/** Drop stale contacts so a long-running session doesn't grow without bound. */
setInterval(() => {
  const cutoff = Date.now() - VESSEL_TTL_MS;
  for (const [mmsi, v] of ais.vessels) if ((v.updated || 0) < cutoff) ais.vessels.delete(mmsi);
}, 60_000).unref?.();

async function vessels({ bbox }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  if (!CFG.aisKey) {
    throw new UpstreamError(412,
      'AISSTREAM_API_KEY is not set in .env — get a free key at aisstream.io');
  }

  aisConnect(b);

  const list = [];
  for (const v of ais.vessels.values()) {
    if (v.lat == null || !inBox(b, v.lat, v.lon)) continue;
    const dim = v.dimension || {};
    list.push({
      ...v,
      length: (dim.A ?? 0) + (dim.B ?? 0) || null,
      beam: (dim.C ?? 0) + (dim.D ?? 0) || null,
      ageSeconds: Math.round((Date.now() - (v.updated || 0)) / 1000),
    });
  }
  list.sort((a, b2) => (b2.sog || 0) - (a.sog || 0));

  const byType = {};
  for (const v of list) byType[v.shipTypeName || 'Unidentified'] =
    (byType[v.shipTypeName || 'Unidentified'] || 0) + 1;

  return {
    count: list.length,
    tracked: ais.vessels.size,
    byType,
    stream: {
      status: ais.status,
      error: ais.error,
      messages: ais.messages,
      unreadable: ais.unreadable,
      watching: ais.views.size,
      uptimeSeconds: ais.connectedAt ? Math.round((Date.now() - ais.connectedAt) / 1000) : 0,
      // The feed needs a moment after subscribing before anything arrives.
      warmingUp: ais.status === 'open' && list.length === 0 && ais.messages < 5,
    },
    vessels: list.slice(0, 2000),
  };
}

// ---------------------------------------------------------------------------
// ALPR — automated licence-plate readers (Flock Safety and friends)
//
// DeFlock (deflock.org) is the crowdsourced project that maps these, and it
// stores its data *in OpenStreetMap* rather than a private database, so the
// authoritative source is Overpass — no key, no scraping, and community edits
// show up here as soon as they are accepted upstream.
//
// Tagging per the OSM wiki: man_made=surveillance + surveillance:type=ALPR,
// with manufacturer="Flock Safety" (wikidata Q108485435), direction in
// degrees clockwise from north, surveillance:zone, camera:mount, electricity.
// ---------------------------------------------------------------------------

const ALPR_VENDORS = [
  { key: 'flock',    label: 'Flock Safety',        color: '#ff3b6b', match: /flock/i },
  { key: 'motorola', label: 'Motorola / Vigilant', color: '#ffa657', match: /motorola|vigilant|pips/i },
  { key: 'genetec',  label: 'Genetec / AutoVu',    color: '#7ee787', match: /genetec|autovu/i },
  { key: 'leonardo', label: 'Leonardo / Elsag',    color: '#c77dff', match: /leonardo|elsag|selex/i },
  { key: 'axis',     label: 'Axis Communications', color: '#4cc9f0', match: /axis/i },
  { key: 'neology',  label: 'Neology / PIPS',      color: '#f9c74f', match: /neology/i },
  { key: 'other',    label: 'Other / unlabelled',  color: '#8b949e', match: null },
];

const COMPASS = {
  __proto__: null,
  N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5,
  S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5,
};

/**
 * OSM `direction` is messy in the wild: plain degrees ("265"), compass points
 * ("NNE"), and semicolon-separated multi-value for dual-lens units ("350;500")
 * — where out-of-range members like 500 are simply bad data. Return every
 * valid bearing and drop the rest rather than rendering a cone pointing at a
 * number nobody meant.
 */
function parseDirections(raw) {
  if (raw == null) return [];
  return String(raw).split(/[;,]/).map((part) => {
    const s = part.trim().toUpperCase();
    if (!s) return null;
    if (s in COMPASS) return COMPASS[s];
    const n = Number.parseFloat(s);
    if (!Number.isFinite(n)) return null;
    if (n < 0 || n > 360) return null;      // 500° is not a bearing
    return n % 360;
  }).filter((n) => n !== null);
}

function vendorOf(tags) {
  const hay = `${tags.manufacturer || ''} ${tags.brand || ''} ${tags['camera:model'] || ''} ${tags.name || ''}`;
  for (const v of ALPR_VENDORS) if (v.match && v.match.test(hay)) return v.key;
  return 'other';
}

async function alpr({ bbox, vendor, limit }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');
  const cap = clamp(parseInt(limit || '1200', 10) || 1200, 1, 4000);
  const q = viewCell(b, 'alpr');
  const bb = q.key;

  // Three clauses: the canonical ALPR/ANPR tag, plus Flock units that carry
  // only a manufacturer or brand. Overlaps are de-duplicated by OSM id below.
  //
  // Cached per grid cell like the infrastructure layer, for the same reason:
  // a cache keyed on the whole view box was only ever reused for exactly that
  // box, so every other zoom or pan queried Overpass again. It shares the
  // Overpass queue with that layer, so both on can't put two concurrent
  // queries on the same mirror. TTL.static: OSM-sourced and slow-moving.
  const raw = await overpassCells(q, [{
    key: 'alpr-layer',
    body: (box) => `nwr["surveillance:type"~"^(ALPR|ANPR)$",i](${box});`
      + `nwr["man_made"="surveillance"]["manufacturer"~"flock",i](${box});`
      + `nwr["man_made"="surveillance"]["brand"~"flock",i](${box});`,
    match: () => true,   // the query is the filter
  }], cap, 'Overpass (ALPR)', RETAIN['overpass.alpr'],
  { lat: (b.south + b.north) / 2, lon: (b.west + b.east) / 2 });

  const seen = new Set();
  let cameras = [];

  for (const el of raw.elements || []) {
    const id = `${el.type}/${el.id}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;

    const t = el.tags || {};
    const directions = parseDirections(t.direction ?? t['camera:direction']);

    cameras.push({
      id,
      osmId: el.id,
      osmType: el.type,
      lat, lon,
      vendor: vendorOf(t),
      manufacturer: t.manufacturer || t.brand || null,
      model: t['camera:model'] || null,
      operator: t.operator || null,
      operatorType: t['operator:type'] || null,
      directions,
      directionRaw: t.direction ?? t['camera:direction'] ?? null,
      zone: t['surveillance:zone'] || null,
      surveillance: t.surveillance || null,
      mount: t['camera:mount'] || null,
      power: t.electricity || null,
      ref: t.ref || null,
      name: t.name || null,
      image: safeUrl(t.image),
      tags: t,
    });
  }

  const byVendor = {};
  const byOperator = {};
  for (const c of cameras) {
    byVendor[c.vendor] = (byVendor[c.vendor] || 0) + 1;
    if (c.operator) byOperator[c.operator] = (byOperator[c.operator] || 0) + 1;
  }

  // The unfiltered, plottable population — not `seen.size`, which also counts
  // elements that were de-duplicated away or had no usable geometry.
  const total = cameras.length;

  if (vendor && vendor !== 'all') {
    const want = new Set(String(vendor).split(',').map((s) => s.trim()));
    cameras = cameras.filter((c) => want.has(c.vendor));
  }
  const filtered = cameras.length;
  cameras = nearestFirst(cameras, b, cap);

  return {
    count: cameras.length,
    total,
    byVendor,
    byOperator: Object.fromEntries(
      Object.entries(byOperator).sort((a, b) => b[1] - a[1]).slice(0, 12)),
    withDirection: cameras.filter((c) => c.directions.length).length,
    vendors: ALPR_VENDORS.map(({ key, label, color }) => ({ key, label, color })),
    covered: raw.partial ? null : bb,
    ...partialFields(raw),
    trimmed: q.trimmed || false,
    truncated: raw.truncated || cameras.length < filtered,
    cameras,
  };
}

// ---------------------------------------------------------------------------
// NETWORK INFRASTRUCTURE — geolocated network and wireless hardware
// ---------------------------------------------------------------------------

const NETINFRA_SOURCES = {
  atlas: { label: 'RIPE Atlas probes', color: '#4cc9f0', keyed: false,
    note: 'Volunteer network measurement probes, with ASN and connection type.' },
  cell:  { label: 'Cell towers', color: '#ff9f1c', keyed: 'OPENCELLID_API_KEY',
    note: 'OpenCelliD: GSM/UMTS/LTE/NR cells with estimated position and range.' },
  wigle: { label: 'WiFi / Bluetooth', color: '#c77dff', keyed: 'WIGLE_API_NAME',
    note: 'WiGLE wardriving survey. Free accounts are heavily rate-limited.' },
  tor:   { label: 'Tor relays (by country)', color: '#7ee787', keyed: false,
    note: 'Onionoo stopped publishing per-relay coordinates, so this is country-level.' },
  mesh:  { label: 'Mesh / LoRa', color: '#f15bb5', keyed: false,
    note: 'Meshtastic (meshmap.net) and MeshCore (map.meshcore.io) radio nodes that publish their position.' },
};

/* --- Mesh / LoRa ------------------------------------------------------ */
// Both maps publish their whole network as one file and take no area
// filter, so each is fetched once for the world, slimmed to what the layer
// draws, and held; a view is then a filter over that copy. Meshtastic
// (meshmap.net, ~10k nodes, refreshed by its operator every minute) is held
// for [network] mesh_live, MeshCore (map.meshcore.io, ~75k nodes, adverts
// that change over days) for [network] mesh_directory.
const MESHTASTIC_URL = 'https://meshmap.net/nodes.json';
const MESHCORE_URL = 'https://map.meshcore.io/api/v1/nodes';
const MESHCORE_TYPES = { __proto__: null, 1: 'Companion', 2: 'Repeater', 3: 'Room server', 4: 'Sensor' };
// MeshCore keeps every node ever advertised; one silent this long is gone.
const MESHCORE_MAX_AGE_MS = 30 * 86_400_000;

const titleCaseRole = (r) => String(r).toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

/**
 * One meshmap.net node, or null. Positions are integers of 1e-7 degrees,
 * truncated by the node to `precision` bits: the radius is that rounding,
 * drawn so a deliberately blurred position is not read as exact.
 */
function normaliseMeshtastic(num, n) {
  const lat = Number(n?.latitude) / 1e7;
  const lon = Number(n?.longitude) / 1e7;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const bits = Number(n.precision);
  const radius = bits > 0 && bits < 32 ? Math.round(2 ** (32 - bits) * 1e-7 * 111_320 / 2) : null;
  const heard = Math.max(0, ...Object.values(n.seenBy || {}).map(Number).filter(Number.isFinite),
    Number(n.lastMapReport) || 0);
  const id = Number(num);
  return {
    source: 'mesh',
    id: `meshtastic:${Number.isFinite(id) ? id : clip(String(num), 20)}`,
    lat, lon,
    title: clip(String(n.longName || n.shortName || `!${id.toString(16).padStart(8, '0')}`).trim(), 80),
    subtitle: ['Meshtastic', n.role ? titleCaseRole(n.role) : null, n.hwModel ? String(n.hwModel) : null]
      .filter(Boolean).join(' · '),
    network: 'Meshtastic',
    radius,
    heard: heard ? new Date(heard * 1000).toISOString() : null,
    detail: {
      'Node ID': Number.isFinite(id) ? `!${id.toString(16).padStart(8, '0')}` : null,
      'Short name': n.shortName ? clip(String(n.shortName), 8) : null,
      Region: n.region ? String(n.region) : null,
      'Modem preset': n.modemPreset ? titleCaseRole(n.modemPreset) : null,
      Firmware: n.fwVersion ? clip(String(n.fwVersion), 40) : null,
      'Nodes it hears': Number.isFinite(n.onlineLocalNodes) ? n.onlineLocalNodes : null,
      'Heard via MQTT': Object.keys(n.seenBy || {}).length || null,
      'Position blurred to': radius ? `±${radius >= 1000 ? `${(radius / 1000).toFixed(1)} km` : `${radius} m`}` : null,
    },
  };
}

/** One map.meshcore.io node, or null if unplaced or silent too long. */
function normaliseMeshcore(n, now = Date.now()) {
  const lat = Number(n?.adv_lat);
  const lon = Number(n?.adv_lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const heard = Date.parse(n.last_advert || n.updated_date || '');
  if (!Number.isFinite(heard) || now - heard > MESHCORE_MAX_AGE_MS) return null;
  const key = /^[0-9a-f]{64}$/i.test(n.public_key || '') ? n.public_key.toLowerCase() : null;
  if (!key) return null;
  const type = MESHCORE_TYPES[n.type] || null;
  const p = n.params || {};
  return {
    source: 'mesh',
    id: `meshcore:${key.slice(0, 16)}`,
    lat, lon,
    title: clip(String(n.adv_name || `MeshCore ${key.slice(0, 8)}`).trim(), 80),
    subtitle: ['MeshCore', type].filter(Boolean).join(' · '),
    network: 'MeshCore',
    radius: null,
    heard: new Date(heard).toISOString(),
    detail: {
      'Public key': `${key.slice(0, 16)}…`,
      Radio: Number.isFinite(p.freq)
        ? `${p.freq} MHz, BW ${p.bw} kHz, SF${p.sf}, CR 4/${p.cr}` : null,
      'Listed since': n.inserted_date ? String(n.inserted_date).slice(0, 10) : null,
    },
  };
}

async function meshtasticWorld() {
  return cachedPersistent('mesh:meshtastic:world', RETAIN['network.mesh_live'], async () => {
    const raw = await grab(MESHTASTIC_URL, {}, { label: 'meshmap.net', timeoutMs: 60000 });
    if (!raw || typeof raw !== 'object') throw new UpstreamError(502, 'meshmap.net returned no node list');
    return Object.entries(raw).map(([k, v]) => normaliseMeshtastic(k, v)).filter(Boolean);
  });
}

async function meshcoreWorld() {
  return cachedPersistent('mesh:meshcore:world', RETAIN['network.mesh_directory'], async () => {
    const raw = await grab(MESHCORE_URL, {}, { label: 'MeshCore map', timeoutMs: 120000 });
    if (!Array.isArray(raw)) throw new UpstreamError(502, 'map.meshcore.io returned no node list');
    const now = Date.now();
    return raw.map((n) => normaliseMeshcore(n, now)).filter(Boolean);
  });
}

async function meshNodes(b) {
  const nets = [['Meshtastic', meshtasticWorld], ['MeshCore', meshcoreWorld]];
  const settled = await Promise.allSettled(nets.map(([, f]) => f()));
  const out = [];
  const failed = [];
  settled.forEach((s, i) => {
    if (s.status === 'rejected') { failed.push(`${nets[i][0]}: ${s.reason?.message || s.reason}`); return; }
    for (const n of s.value) if (inBox(b, n.lat, n.lon)) out.push(n);
  });
  if (failed.length === nets.length) throw new UpstreamError(502, failed.join('; '));
  // Most recently heard first, so the cap on the answer drops the stalest.
  out.sort((x, y) => String(y.heard || '').localeCompare(String(x.heard || '')));
  if (failed.length) out.problem = failed.join('; ');
  return out;
}

/* --- RIPE Atlas ------------------------------------------------------ */
async function atlasProbes(raw_b) {
  // Query the cell, not the view, so the key names a region rather than a
  // camera position — see viewCell().
  const b = viewCell(raw_b, 'atlas');
  const url = new URL('https://atlas.ripe.net/api/v2/probes/');
  url.searchParams.set('latitude__gte', b.south.toFixed(4));
  url.searchParams.set('latitude__lte', b.north.toFixed(4));
  url.searchParams.set('longitude__gte', b.west.toFixed(4));
  url.searchParams.set('longitude__lte', b.east.toFixed(4));
  url.searchParams.set('status', '1');          // connected only
  url.searchParams.set('format', 'json');
  url.searchParams.set('page_size', '500');

  const raw = await cachedPersistent(`atlas:${b.key}`, RETAIN['network.infrastructure'],
    () => grab(url, {}, { label: 'RIPE Atlas', timeoutMs: 25000 }));

  return (raw.results || []).map((p) => {
    // Coordinates come as GeoJSON [lon, lat].
    const c = p.geometry?.coordinates;
    const lon = c?.[0] ?? p.longitude;
    const lat = c?.[1] ?? p.latitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return {
      source: 'atlas',
      id: `atlas:${p.id}`,
      lat, lon,
      title: `RIPE Atlas probe #${p.id}`,
      subtitle: p.description || null,
      asn: p.asn_v4 ?? p.asn_v6 ?? null,
      country: p.country_code || null,
      status: p.status?.name || null,
      isAnchor: !!p.is_anchor,
      prefix: p.prefix_v4 || null,
      tags: (p.tags || []).map((t) => t.name),
      detail: { 'First connected': p.first_connected
        ? new Date(p.first_connected * 1000).toISOString().slice(0, 10) : null },
    };
  }).filter(Boolean);
}

/* --- OpenCelliD ------------------------------------------------------ */
const RADIO_LABEL = { __proto__: null, GSM: '2G GSM', UMTS: '3G UMTS', LTE: '4G LTE', NR: '5G NR', CDMA: 'CDMA' };

async function cellTowers(raw_b) {
  if (!CFG.openCellIdKey) return [];
  const b = viewCell(raw_b, 'cell');
  const url = new URL('https://opencellid.org/cell/getInArea');
  url.searchParams.set('key', CFG.openCellIdKey);
  url.searchParams.set('BBOX', `${b.south},${b.west},${b.north},${b.east}`);
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', '50');       // API hard cap per request

  const raw = await cachedPersistent(`cell:${b.key}`, RETAIN['network.infrastructure'],
    () => grab(url, {}, { label: 'OpenCelliD', timeoutMs: 20000 }));

  if (raw?.error) throw new UpstreamError(502, `OpenCelliD: ${raw.error}`);

  return (raw.cells || []).map((c) => ({
    source: 'cell',
    id: `cell:${c.mcc}-${c.mnc}-${c.lac}-${c.cellid}`,
    lat: Number(c.lat), lon: Number(c.lon),
    title: `${RADIO_LABEL[c.radio] || c.radio || 'Cell'} ${c.cellid}`,
    subtitle: `MCC ${c.mcc} · MNC ${c.mnc} · LAC ${c.lac}`,
    asn: null,
    country: null,
    radius: Number(c.range) || null,
    samples: c.samples ?? null,
    detail: {
      Radio: RADIO_LABEL[c.radio] || c.radio,
      'Cell ID': c.cellid, MCC: c.mcc, MNC: c.mnc, LAC: c.lac,
      'Est. range': c.range ? `${c.range} m` : null,
      Samples: c.samples,
      'Avg signal': c.averageSignalStrength,
    },
  })).filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lon));
}

/* --- WiGLE ----------------------------------------------------------- */
async function wigleNetworks(raw_b) {
  if (!CFG.wigleName || !CFG.wigleToken) return [];
  const b = viewCell(raw_b, 'wigle');
  const url = new URL('https://api.wigle.net/api/v2/network/search');
  url.searchParams.set('latrange1', b.south.toFixed(5));
  url.searchParams.set('latrange2', b.north.toFixed(5));
  url.searchParams.set('longrange1', b.west.toFixed(5));
  url.searchParams.set('longrange2', b.east.toFixed(5));
  url.searchParams.set('resultsPerPage', '100');

  const auth = Buffer.from(`${CFG.wigleName}:${CFG.wigleToken}`).toString('base64');
  const raw = await cachedPersistent(`wigle:${b.key}`, RETAIN['network.infrastructure'],
    () => grab(url, { headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' } },
      { label: 'WiGLE', timeoutMs: 25000 }));

  if (raw?.success === false) {
    throw new UpstreamError(429, `WiGLE: ${raw.message || 'query refused (free tier is throttled)'}`);
  }

  return (raw.results || []).map((n) => ({
    source: 'wigle',
    id: `wigle:${n.netid}`,
    lat: n.trilat, lon: n.trilong,
    title: n.ssid || '(hidden SSID)',
    subtitle: n.netid,
    asn: null,
    country: n.country || null,
    detail: {
      BSSID: n.netid,
      Encryption: n.encryption,
      Channel: n.channel,
      Type: n.type,
      'First seen': n.firsttime,
      'Last seen': n.lasttime,
      'Last update': n.lastupdt,
      QoS: n.qos,
    },
  })).filter((n) => Number.isFinite(n.lat) && Number.isFinite(n.lon));
}

/* --- Tor relays (country aggregate) ---------------------------------- */
// Onionoo used to publish per-relay latitude/longitude. It no longer does —
// the fields are gone from the live details document even when requested —
// so the finest honest resolution is per country.
async function torRelays(b) {
  const url = new URL('https://onionoo.torproject.org/details');
  url.searchParams.set('type', 'relay');
  url.searchParams.set('running', 'true');
  url.searchParams.set('fields', 'country,country_name,as_name,observed_bandwidth,flags');

  const raw = await cachedPersistent('tor:relays', RETAIN['network.infrastructure'],
    () => grab(url, {}, { label: 'Onionoo', timeoutMs: 40000 }));

  const byCountry = new Map();
  for (const r of raw.relays || []) {
    const cc = (r.country || '').toUpperCase();
    if (!cc) continue;
    const e = byCountry.get(cc) || {
      cc, name: r.country_name || cc, relays: 0, exits: 0, guards: 0, bandwidth: 0,
    };
    e.relays++;
    if ((r.flags || []).includes('Exit')) e.exits++;
    if ((r.flags || []).includes('Guard')) e.guards++;
    e.bandwidth += r.observed_bandwidth || 0;
    byCountry.set(cc, e);
  }

  const out = [];
  for (const e of byCountry.values()) {
    const c = COUNTRY_CENTROIDS[e.cc];
    // Deliberately NOT bbox-filtered. These are country-scale markers placed
    // at centroids, and a centroid is almost never inside a city-sized view —
    // filtering them would make the layer look empty exactly when someone is
    // zoomed in. Cesium culls whatever is off-screen anyway.
    if (!c) continue;
    out.push({
      source: 'tor',
      id: `tor:${e.cc}`,
      lat: c[0], lon: c[1],
      title: `${e.name}: ${e.relays.toLocaleString()} Tor relays`,
      subtitle: `${(e.bandwidth / 1e9 * 8).toFixed(1)} Gbit/s observed`,
      country: e.cc,
      aggregate: true,
      weight: e.relays,
      detail: {
        Relays: e.relays.toLocaleString(),
        'Exit nodes': e.exits.toLocaleString(),
        'Guard nodes': e.guards.toLocaleString(),
        'Observed bandwidth': `${(e.bandwidth / 1e9 * 8).toFixed(2)} Gbit/s`,
        Resolution: 'country centroid — Onionoo no longer publishes relay coordinates',
      },
    });
  }
  return out.sort((x, y) => y.weight - x.weight).slice(0, 120);
}

const NETINFRA_FETCHERS = {
  __proto__: null,
  atlas: atlasProbes, cell: cellTowers, wigle: wigleNetworks, tor: torRelays, mesh: meshNodes,
};

async function netinfra({ bbox, sources }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  const want = String(sources || 'atlas,cell,wigle,tor,mesh')
    .split(',').map((s) => s.trim()).filter((s) => NETINFRA_FETCHERS[s]);
  if (!want.length) throw new UpstreamError(400, 'no valid sources requested');

  const settled = await Promise.allSettled(want.map((s) => NETINFRA_FETCHERS[s](b)));
  const nodes = [];
  const problems = {};
  const bySource = {};

  settled.forEach((r, i) => {
    const name = want[i];
    if (r.status === 'rejected') { problems[name] = r.reason?.message || String(r.reason); return; }
    bySource[name] = r.value.length;
    if (r.value.problem) problems[name] = r.value.problem;
    nodes.push(...r.value);
  });

  return {
    count: nodes.length,
    bySource,
    problems,
    sources: Object.fromEntries(Object.entries(NETINFRA_SOURCES).map(([k, v]) => [k, {
      label: v.label, color: v.color, note: v.note,
      available: !v.keyed || !!(v.keyed === 'OPENCELLID_API_KEY' ? CFG.openCellIdKey : CFG.wigleName),
    }])),
    nodes: nodes.slice(0, 2000),
  };
}

// ---------------------------------------------------------------------------
// IOT SENSORS — Sensor.Community citizen air / noise network
// ---------------------------------------------------------------------------

const VALUE_LABELS = {
  P0: 'PM1', P1: 'PM10', P2: 'PM2.5', P4: 'PM4',
  temperature: 'Temperature', humidity: 'Humidity', pressure: 'Pressure',
  pressure_at_sealevel: 'Pressure (MSL)',
  noise_LAeq: 'Noise LAeq', noise_LA_min: 'Noise min', noise_LA_max: 'Noise max',
};
const VALUE_UNITS = {
  P0: 'µg/m³', P1: 'µg/m³', P2: 'µg/m³', P4: 'µg/m³',
  temperature: '°C', humidity: '%', pressure: 'Pa', pressure_at_sealevel: 'Pa',
  noise_LAeq: 'dB(A)', noise_LA_min: 'dB(A)', noise_LA_max: 'dB(A)',
};

/** WHO 2021 24-hour guideline is 15 µg/m³ for PM2.5; colour against that. */
function airQualityBand(pm25) {
  if (pm25 == null) return null;
  if (pm25 <= 15) return { band: 'good', label: 'Within WHO guideline', color: '#7ee787' };
  if (pm25 <= 35) return { band: 'moderate', label: 'Above WHO guideline', color: '#ffd166' };
  if (pm25 <= 75) return { band: 'poor', label: 'Poor', color: '#ff9f1c' };
  return { band: 'severe', label: 'Severe', color: '#ff2d55' };
}

async function iotSensors({ bbox, includeIndoor }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  // Sensor.Community asks for a descriptive user agent so they can get in
  // touch about heavy use rather than just blocking.
  const q = viewCell(b, 'iot');
  const url = `https://data.sensor.community/airrohr/v1/filter/`
    + `box=${q.south.toFixed(4)},${q.west.toFixed(4)},${q.north.toFixed(4)},${q.east.toFixed(4)}`;

  // TTL.hazard, not TTL.static: this payload is readings with timestamps, and
  // the UI colours each sensor against the WHO PM2.5 guideline. Held for days
  // it would state three-day-old air quality as the current figure.
  const raw = await cachedPersistent(`iot:${q.key}`, RETAIN['current.sensors'],
    () => grab(url, { headers: { 'User-Agent': USER_AGENT } },
      { label: 'Sensor.Community', timeoutMs: 25000 }));

  if (!Array.isArray(raw)) throw new UpstreamError(502, 'Sensor.Community returned unexpected payload');

  // One device can post several readings in the window; keep the newest per sensor.
  const bySensor = new Map();
  for (const r of raw) {
    const id = r.sensor?.id;
    if (id == null) continue;
    const prev = bySensor.get(id);
    if (!prev || String(r.timestamp) > String(prev.timestamp)) bySensor.set(id, r);
  }

  const sensors = [];
  for (const r of bySensor.values()) {
    const loc = r.location || {};
    const lat = Number(loc.latitude);
    const lon = Number(loc.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const indoor = loc.indoor === 1 || loc.indoor === '1';
    if (indoor && !includeIndoor) continue;

    const readings = {};
    for (const v of r.sensordatavalues || []) {
      const n = Number(v.value);
      if (Number.isFinite(n)) readings[v.value_type] = n;
    }
    const pm25 = readings.P2 ?? null;

    sensors.push({
      id: `sc:${r.sensor.id}`,
      sensorId: r.sensor.id,
      lat, lon,
      model: r.sensor?.sensor_type?.name || null,
      manufacturer: r.sensor?.sensor_type?.manufacturer || null,
      country: loc.country || null,
      altitude: loc.altitude != null ? Number(loc.altitude) : null,
      indoor,
      exactLocation: loc.exact_location === 1,
      timestamp: r.timestamp || null,
      readings,
      pm25,
      air: airQualityBand(pm25),
      noise: readings.noise_LAeq ?? null,
      kinds: Object.keys(readings),
    });
  }

  const byModel = {};
  for (const s of sensors) byModel[s.model || 'unknown'] = (byModel[s.model || 'unknown'] || 0) + 1;

  return {
    count: sensors.length,
    byModel,
    withAir: sensors.filter((s) => s.pm25 != null).length,
    withNoise: sensors.filter((s) => s.noise != null).length,
    labels: VALUE_LABELS,
    units: VALUE_UNITS,
    sensors,
  };
}

// ---------------------------------------------------------------------------
// HOST ENRICHMENT — reputation and cross-references for one IP
// ---------------------------------------------------------------------------

/** abuse.ch Feodo Tracker: currently-active botnet command-and-control servers. */
//
// The disk cache stores JSON, and a Map serialises to {}. So the list is
// cached as a plain array and the Map is built after reading it back. The list
// names servers that are active now, so it takes the `hazard` TTL.
let feodoIndex = { rows: null, map: null };
async function feodoSet() {
  const rows = await cachedPersistent('feodo:rows', RETAIN['current.threats'], async () => {
    const list = await grab('https://feodotracker.abuse.ch/downloads/ipblocklist.json',
      {}, { label: 'Feodo Tracker', timeoutMs: 25000 });
    return (Array.isArray(list) ? list : []).filter((r) => r && r.ip_address);
  });
  if (feodoIndex.rows !== rows) {
    feodoIndex = { rows, map: new Map((Array.isArray(rows) ? rows : []).map((r) => [r.ip_address, r])) };
  }
  return feodoIndex.map;
}

async function greyNoiseLookup(ip) {
  const headers = { Accept: 'application/json' };
  if (CFG.greyNoiseKey) headers.key = CFG.greyNoiseKey;
  try {
    const j = await grab(`https://api.greynoise.io/v3/community/${encodeURIComponent(ip)}`,
      { headers }, { label: 'GreyNoise', timeoutMs: 12000 });
    return {
      seen: j.noise === true || j.riot === true,
      noise: j.noise ?? null,
      riot: j.riot ?? null,
      classification: j.classification || null,
      name: j.name || null,
      lastSeen: j.last_seen || null,
      link: safeUrl(j.link),
      message: j.message || null,
    };
  } catch (e) {
    if (e.status === 404) return { seen: false, message: 'not observed by GreyNoise' };
    if (e.status === 429) return { error: 'rate limit reached (10/day unauthenticated)' };
    return { error: e.message };
  }
}

async function enrich({ ip }) {
  const addr = String(ip || '').trim();
  if (!net.isIP(addr)) {
    throw new UpstreamError(400, 'a valid IP address is required');
  }

  const [gn, feodo] = await Promise.allSettled([
    greyNoiseLookup(addr),
    feodoSet().then((m) => m.get(addr) || null),
  ]);

  const c2 = feodo.status === 'fulfilled' ? feodo.value : null;

  return {
    ip: addr,
    greynoise: gn.status === 'fulfilled' ? gn.value : { error: gn.reason?.message },
    botnetC2: c2 ? {
      malware: c2.malware || null,
      firstSeen: c2.first_seen_utc || null,
      lastOnline: c2.last_online || null,
      port: c2.port ?? null,
      status: c2.status || null,
      hostname: c2.hostname || null,
      asName: c2.as_name || null,
      country: c2.country || null,
    } : null,
    onC2List: !!c2,
  };
}

// ---------------------------------------------------------------------------
// SIGNALS — region-scale telemetry with no useful point geometry
// ---------------------------------------------------------------------------

/** IODA's dashboard page for an entity (country/IR, region/1234, asn/12345). */
function iodaDashboardUrl(type, code) {
  return /^(country|region|asn)$/.test(type) && /^[A-Za-z0-9-]{1,16}$/.test(String(code ?? ''))
    ? `https://ioda.inetintel.cc.gatech.edu/${type}/${code}`
    : 'https://ioda.inetintel.cc.gatech.edu/';
}

async function iodaOutages() {
  const now = Math.floor(Date.now() / 1000);
  const url = new URL('https://api.ioda.inetintel.cc.gatech.edu/v2/outages/summary');
  url.searchParams.set('from', String(now - 86400));
  url.searchParams.set('until', String(now));
  url.searchParams.set('entityType', 'country');
  url.searchParams.set('limit', '40');

  const raw = await cached('ioda:summary', RETAIN['current.outages'],
    () => grab(url, {}, { label: 'IODA', timeoutMs: 25000 }));

  return (raw.data || [])
    .filter((d) => (d.event_cnt || 0) > 0)
    .map((d) => {
      const cc = d.entity?.code;
      const centroid = COUNTRY_CENTROIDS[cc] || null;
      return {
        code: cc,
        name: d.entity?.name || cc,
        url: iodaDashboardUrl('country', cc),
        events: d.event_cnt,
        score: d.scores?.overall ?? null,
        lat: centroid?.[0] ?? null,
        lon: centroid?.[1] ?? null,
        signals: {
          bgp: d.scores?.['bgp.median'] ?? null,
          activeProbing: d.scores?.['ping-slash24.median'] ?? null,
          darknet: d.scores?.['merit-nt.median'] ?? null,
        },
      };
    })
    .sort((a, b) => b.events - a.events);
}

/**
 * IODA's outage events over the last day, one per stretch of time in which a
 * country, region or network (ASN) fell below its usual signal level. The
 * summary above only counts them per country; this lists each one, so
 * regional and single-network outages show too. The score is IODA's own
 * measure of how large the drop was.
 */
async function iodaEvents() {
  const now = Math.floor(Date.now() / 1000);
  const url = new URL('https://api.ioda.inetintel.cc.gatech.edu/v2/outages/events');
  url.searchParams.set('from', String(now - 86400));
  url.searchParams.set('until', String(now));
  url.searchParams.set('format', 'ioda');
  url.searchParams.set('limit', '200');

  const raw = await cached('ioda:events', RETAIN['current.outages'],
    () => grab(url, {}, { label: 'IODA events', timeoutMs: 25000 }));

  const seen = new Set();
  return (Array.isArray(raw?.data) ? raw.data : []).map((e) => {
    // The ioda format names the entity "country/IR"; codf nests it.
    const [type, code] = typeof e?.location === 'string'
      ? e.location.split('/') : [e?.entity?.type, e?.entity?.code];
    const start = Number(e?.start ?? e?.from);
    if (!type || code == null || code === '' || !Number.isFinite(start)) return null;
    const key = `${type}/${code}@${start}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const dur = Number(e.duration ?? (Number(e.until) - start));
    const end = Number.isFinite(dur) && dur > 0 ? start + dur : null;
    // IODA lags a few minutes, so an event running to the edge of the window is still on.
    const ongoing = end == null || end >= now - 1800;
    const centroid = type === 'country' ? COUNTRY_CENTROIDS[String(code).toUpperCase()] : null;
    const score = Number(e.score);
    return {
      type: String(type), code: String(code),
      name: intelText(e.location_name || e.entity?.name || code, 120),
      started: new Date(start * 1000).toISOString(),
      ended: ongoing ? null : new Date(end * 1000).toISOString(),
      durationS: end ? end - start : null,
      ongoing,
      score: Number.isFinite(score) ? score : null,
      url: iodaDashboardUrl(String(type), code),
      lat: centroid?.[0] ?? null,
      lon: centroid?.[1] ?? null,
    };
  }).filter(Boolean)
    .sort((a, b) => (b.ongoing - a.ongoing) || ((b.score ?? 0) - (a.score ?? 0)))
    .slice(0, 40);
}

async function eiaGrid() {
  if (!CFG.eiaKey) return null;
  const url = new URL('https://api.eia.gov/v2/electricity/rto/region-data/data/');
  url.searchParams.set('api_key', CFG.eiaKey);
  url.searchParams.set('frequency', 'hourly');
  url.searchParams.append('data[]', 'value');
  url.searchParams.set('facets[type][]', 'D');            // demand
  url.searchParams.set('sort[0][column]', 'period');
  url.searchParams.set('sort[0][direction]', 'desc');
  url.searchParams.set('length', '60');

  const raw = await grab(url, {}, { label: 'EIA', timeoutMs: 25000 });
  const rows = raw?.response?.data || [];
  const byRegion = new Map();
  for (const r of rows) {
    if (byRegion.has(r.respondent)) continue;
    byRegion.set(r.respondent, {
      code: r.respondent, name: r['respondent-name'] || r.respondent,
      demandMW: Number(r.value) || null, period: r.period,
      units: r['value-units'] || 'MWh',
    });
  }
  return [...byRegion.values()].sort((a, b) => (b.demandMW || 0) - (a.demandMW || 0)).slice(0, 12);
}

async function cloudflareRadar() {
  if (!CFG.cloudflareToken) return null;
  const url = 'https://api.cloudflare.com/client/v4/radar/annotations/outages?limit=15&format=json';
  const raw = await grab(url, {
    headers: { Authorization: `Bearer ${CFG.cloudflareToken}`, Accept: 'application/json' },
  }, { label: 'Cloudflare Radar', timeoutMs: 20000 });

  return (raw?.result?.annotations || []).map((a) => ({
    id: a.id, locations: a.locations || [], asns: a.asns || [],
    scope: a.scope || null, eventType: a.eventType || null,
    startDate: a.startDate || null, endDate: a.endDate || null,
    description: a.description || null, linkedUrl: safeUrl(a.linkedUrl),
  }));
}

/** Raspberry Shake: citizen seismograph network, keyless station list. */
async function shakeStations(raw_b) {
  const b = viewCell(raw_b, 'shake');
  const url = 'https://data.raspberryshake.org/fdsnws/station/1/query'
    + `?level=station&format=text&minlatitude=${b.south.toFixed(3)}`
    + `&maxlatitude=${b.north.toFixed(3)}&minlongitude=${b.west.toFixed(3)}`
    + `&maxlongitude=${b.east.toFixed(3)}`;

  const text = await cachedPersistent(`shake:${b.key}`, RETAIN['places.seismic'],
    () => grab(url, {}, { as: 'text', label: 'Raspberry Shake', timeoutMs: 25000 }));

  // FDSN text format: #Network|Station|Latitude|Longitude|Elevation|SiteName|...
  return text.split(/\r?\n/)
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const [net, sta, lat, lon, elev, site, start] = l.split('|');
      if (!Number.isFinite(Number(lat))) return null;
      return {
        id: `shake:${net}.${sta}`, network: net, station: sta,
        lat: Number(lat), lon: Number(lon),
        elevation: Number(elev) || null, site: (site || '').trim() || null,
        since: (start || '').slice(0, 10) || null,
      };
    }).filter(Boolean);
}

async function signals({ bbox }) {
  const b = parseBbox(bbox);

  const [ioda, eia, cf, shake] = await Promise.allSettled([
    iodaOutages(),
    eiaGrid(),
    cloudflareRadar(),
    b ? shakeStations(b) : Promise.resolve([]),
  ]);

  const unwrap = (r) => (r.status === 'fulfilled' ? r.value : null);
  const err = (r) => (r.status === 'rejected' ? (r.reason?.message || String(r.reason)) : null);

  return {
    outages: unwrap(ioda) || [],
    grid: unwrap(eia),
    cloudflare: unwrap(cf),
    seismographs: unwrap(shake) || [],
    configured: {
      ioda: true,
      eia: !!CFG.eiaKey,
      cloudflare: !!CFG.cloudflareToken,
      seismographs: true,
    },
    problems: {
      ioda: err(ioda), eia: err(eia), cloudflare: err(cf), seismographs: err(shake),
    },
  };
}

// ---------------------------------------------------------------------------
// INTEL — service status, trending topics and headlines for the intel panel
//
// Nothing here has a place on the globe; the panel lists it beside the map.
// Service status comes from each provider's own status page. Those are the
// providers' statements, not user reports: Downdetector publishes no API, so
// a service that is failing without saying so reads as operational until its
// page catches up. Internet outages by country (IODA, Cloudflare Radar) cover
// whole networks, which no status page speaks for.
// ---------------------------------------------------------------------------

/**
 * Pages on Atlassian Statuspage, which answers the same /api/v2/summary.json
 * everywhere. [id, name, host, category]
 */
const INTEL_STATUSPAGES = [
  ['cloudflare', 'Cloudflare', 'www.cloudflarestatus.com', 'Cloud & CDN'],
  ['akamai', 'Akamai', 'www.akamaistatus.com', 'Cloud & CDN'],
  ['digitalocean', 'DigitalOcean', 'status.digitalocean.com', 'Cloud & CDN'],
  ['vercel', 'Vercel', 'www.vercel-status.com', 'Cloud & CDN'],
  ['netlify', 'Netlify', 'www.netlifystatus.com', 'Cloud & CDN'],
  ['mongodb', 'MongoDB Cloud', 'status.mongodb.com', 'Cloud & CDN'],
  ['snowflake', 'Snowflake', 'status.snowflake.com', 'Cloud & CDN'],
  ['github', 'GitHub', 'www.githubstatus.com', 'Developer'],
  ['npm', 'npm', 'status.npmjs.org', 'Developer'],
  ['atlassian', 'Atlassian', 'status.atlassian.com', 'Developer'],
  ['hashicorp', 'HashiCorp', 'status.hashicorp.com', 'Developer'],
  ['sentry', 'Sentry', 'status.sentry.io', 'Developer'],
  ['newrelic', 'New Relic', 'status.newrelic.com', 'Developer'],
  ['openai', 'OpenAI', 'status.openai.com', 'AI'],
  ['discord', 'Discord', 'discordstatus.com', 'Social & comms'],
  ['reddit', 'Reddit', 'www.redditstatus.com', 'Social & comms'],
  ['twitch', 'Twitch', 'status.twitch.com', 'Social & comms'],
  ['twilio', 'Twilio', 'status.twilio.com', 'Social & comms'],
  ['dropbox', 'Dropbox', 'status.dropbox.com', 'Productivity'],
  ['box', 'Box', 'status.box.com', 'Productivity'],
  ['figma', 'Figma', 'status.figma.com', 'Productivity'],
  ['miro', 'Miro', 'status.miro.com', 'Productivity'],
  ['trello', 'Trello', 'status.trello.com', 'Productivity'],
  ['asana', 'Asana', 'status.asana.com', 'Productivity'],
  ['zapier', 'Zapier', 'status.zapier.com', 'Productivity'],
  ['1password', '1Password', 'status.1password.com', 'Productivity'],
  ['hubspot', 'HubSpot', 'status.hubspot.com', 'Commerce & finance'],
  ['shopify', 'Shopify', 'www.shopifystatus.com', 'Commerce & finance'],
  ['squarespace', 'Squarespace', 'status.squarespace.com', 'Commerce & finance'],
  ['coinbase', 'Coinbase', 'status.coinbase.com', 'Commerce & finance'],
  ['epicgames', 'Epic Games', 'status.epicgames.com', 'Gaming'],
  ['ubiquiti', 'Ubiquiti', 'status.ui.com', 'Network'],
  // From the top 500 of the Tranco list of 2026-12-08, each read live as a
  // Statuspage summary that day.
  ['linkedin', 'LinkedIn', 'www.linkedin-status.com', 'Social & comms'],
  ['pinterest', 'Pinterest', 'www.pintereststatus.com', 'Social & comms'],
  ['zoom', 'Zoom', 'www.zoomstatus.com', 'Social & comms'],
  ['vimeo', 'Vimeo', 'www.vimeostatus.com', 'Social & comms'],
  ['intuit', 'Intuit', 'status.intuit.com', 'Commerce & finance'],
  ['digicert', 'DigiCert', 'status.digicert.com', 'Network'],
  ['gandi', 'Gandi', 'status.gandi.net', 'Network'],
  ['apache', 'Apache Software Foundation', 'status.apache.org', 'Developer'],
  // Second pass over the same list, 2026-12-09, each read live as a
  // Statuspage summary. Where a company's status address forwards elsewhere,
  // the host is where it lands.
  ['anthropic', 'Anthropic (Claude)', 'status.claude.com', 'AI'],
  ['canva', 'Canva', 'www.canvastatus.com', 'Productivity'],
  ['calendly', 'Calendly', 'calendlystatus.com', 'Productivity'],
  ['teamviewer', 'TeamViewer', 'status.teamviewer.com', 'Productivity'],
  ['bitly', 'Bitly', 'status.bitly.com', 'Productivity'],
  ['duolingo', 'Duolingo', 'status.duolingo.com', 'Productivity'],
  ['wikimedia', 'Wikimedia (Wikipedia)', 'www.wikimediastatus.net', 'Media'],
  ['medium', 'Medium', 'status.medium.com', 'Media'],
  ['plex', 'Plex', 'status.plex.tv', 'Media'],
  ['unsplash', 'Unsplash', 'status.unsplash.com', 'Media'],
  ['etsy', 'Etsy', 'www.etsystatus.com', 'Commerce & finance'],
  ['square', 'Square (Weebly)', 'www.issquareup.com', 'Commerce & finance'],
  ['wix', 'Wix', 'status.wix.com', 'Commerce & finance'],
  ['launchdarkly', 'LaunchDarkly', 'status.launchdarkly.com', 'Developer'],
  ['statsig', 'Statsig', 'status.statsig.com', 'Developer'],
  ['appsflyer', 'AppsFlyer', 'status.appsflyer.com', 'Developer'],
  ['branch', 'Branch', 'status.branch.io', 'Developer'],
  ['braze', 'Braze', 'braze.statuspage.io', 'Developer'],
  ['bunny', 'bunny.net', 'status.bunny.net', 'Cloud & CDN'],
  ['godaddy', 'GoDaddy', 'status.godaddy.com', 'Network'],
  ['cpanel', 'cPanel', 'status.cpanel.net', 'Network'],
  ['imperva', 'Imperva', 'status.imperva.com', 'Network'],
  ['paloalto', 'Palo Alto Networks', 'status.paloaltonetworks.com', 'Network'],
  ['hcaptcha', 'hCaptcha', 'www.hcaptchastatus.com', 'Network'],
  ['geforcenow', 'NVIDIA GeForce NOW', 'status.geforcenow.com', 'Gaming'],
  // From the operator's top-1,000 list by search traffic, 2026-12-09: every
  // domain was tried at status.<domain>, <name>status.com and
  // www.<name>status.com; these answered as Statuspage summaries.
  ['trustpilot', 'Trustpilot', 'status.trustpilot.com', 'Commerce & finance'],
  ['wise', 'Wise', 'status.wise.com', 'Commerce & finance'],
  ['toast', 'Toast', 'status.toasttab.com', 'Commerce & finance'],
  ['doordash', 'DoorDash', 'www.doordashstatus.com', 'Commerce & finance'],
  ['mercari', 'Mercari', 'status.mercari.com', 'Commerce & finance'],
  ['poshmark', 'Poshmark', 'status.poshmark.com', 'Commerce & finance'],
  ['xe', 'Xe', 'status.xe.com', 'Commerce & finance'],
  ['morningstar', 'Morningstar', 'status.morningstar.com', 'Commerce & finance'],
  ['goodrx', 'GoodRx', 'status.goodrx.com', 'Commerce & finance'],
  ['bbb', 'Better Business Bureau', 'status.bbb.org', 'Commerce & finance'],
  ['coursera', 'Coursera', 'status.coursera.org', 'Education'],
  ['khanacademy', 'Khan Academy', 'status.khanacademy.org', 'Education'],
  ['ck12', 'CK-12', 'status.ck12.org', 'Education'],
  ['libretexts', 'LibreTexts', 'status.libretexts.org', 'Education'],
  ['brainly', 'Brainly', 'status.brainly.com', 'Education'],
  ['ebsco', 'EBSCO', 'status.ebsco.com', 'Education'],
  ['niche', 'Niche', 'status.niche.com', 'Education'],
  ['ucdavis', 'UC Davis', 'status.ucdavis.edu', 'Education'],
  ['dailymotion', 'Dailymotion', 'status.dailymotion.com', 'Media'],
  ['wattpad', 'Wattpad', 'status.wattpad.com', 'Media'],
  ['giphy', 'GIPHY', 'status.giphy.com', 'Media'],
  ['pbs', 'PBS', 'status.pbs.org', 'Media'],
  ['vocal', 'Vocal', 'status.vocal.media', 'Media'],
  ['substack', 'Substack', 'substack.statuspage.io', 'Media'],
  ['vecteezy', 'Vecteezy', 'status.vecteezy.com', 'Media'],
  ['accuweather', 'AccuWeather', 'status.accuweather.com', 'Media'],
  ['cookpad', 'Cookpad', 'www.cookpadstatus.com', 'Media'],
  ['ancestry', 'Ancestry', 'status.ancestry.com', 'Media'],
  ['prezi', 'Prezi', 'www.prezistatus.com', 'Productivity'],
  ['zoominfo', 'ZoomInfo', 'status.zoominfo.com', 'Productivity'],
  ['rocketreach', 'RocketReach', 'status.rocketreach.co', 'Productivity'],
  ['birdeye', 'Birdeye', 'status.birdeye.com', 'Productivity'],
  ['virgilio', 'Virgilio Mail', 'status.virgilio.it', 'Social & comms'],
  ['dev', 'DEV Community', 'status.dev.to', 'Developer'],
];

/**
 * Outages that began longer ago than this are left out. Some providers leave
 * an event open for months (AWS has kept regional events listed most of a
 * year); by then it says nothing about whether the service works today.
 */
const INTEL_MAX_AGE_MS = 90 * 86400_000;
/** Incidents that began (or, with no start, were last updated) within INTEL_MAX_AGE_MS. */
function intelRecent(incidents, now = Date.now()) {
  return incidents.filter((i) => {
    const t = Date.parse(i.started || i.updated || '');
    return !Number.isFinite(t) || now - t <= INTEL_MAX_AGE_MS;
  });
}

/** Worst first. 'unknown' is a page that could not be read. */
const INTEL_RANK = { critical: 5, major: 4, minor: 3, maintenance: 2, unknown: 1, ok: 0 };
const intelWorse = (a, b) => ((INTEL_RANK[a] ?? 0) >= (INTEL_RANK[b] ?? 0) ? a : b);

/** Plain text, whitespace collapsed, cut to a length the panel can show. */
function intelText(s, max = 280) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** An ISO time from a date string or epoch seconds/ms, or null. */
function intelTime(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const n = /^\d+$/.test(s) ? Number(s) * (s.length <= 10 ? 1000 : 1) : Date.parse(s);
  return Number.isFinite(n) ? new Date(n).toISOString() : null;
}

/** Promise.allSettled over fn(item), with no more than `limit` running at once. */
async function inBatches(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { status: 'fulfilled', value: await fn(items[i], i) }; } catch (reason) { out[i] = { status: 'rejected', reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// --- RSS / Atom ---------------------------------------------------------------
// The feeds are small and regular, so a few patterns read them without an XML
// parser (there is none without a dependency). Everything comes out as plain
// text; the browser escapes it like any other upstream text.

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function xmlDecode(s) {
  return String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
      }
      return XML_ENTITIES[e.toLowerCase()] ?? m;
    })
    // Feeds that escape their HTML once (&lt;p&gt;) decode into tags here.
    .replace(/<[^>]*>/g, ' ');
}
const xmlTagRe = (tag) => tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Text of the first <tag> in a block, or null. Namespaced tags (ht:x) work. */
function xmlField(block, tag) {
  const t = xmlTagRe(tag);
  const m = new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, 'i').exec(block);
  if (!m) return null;
  return intelText(xmlDecode(m[1]), 600) || null;
}
/** Every <tag>…</tag> inside a block. */
function xmlBlocks(block, tag) {
  const t = xmlTagRe(tag);
  return String(block).match(new RegExp(`<${t}(?:\\s[^>]*)?>[\\s\\S]*?</${t}>`, 'gi')) || [];
}
/** An attribute of the first <tag>, decoded, or null. */
function xmlAttr(block, tag, attr) {
  const m = new RegExp(`<${xmlTagRe(tag)}\\s[^>]*?\\b${attr}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(block);
  return m ? xmlDecode(m[2] ?? m[3]).trim() : null;
}

/** RSS 2.0, RDF and Atom items as { title, url, published, summary, source, block }. */
function feedItems(xml) {
  const text = String(xml || '');
  const items = xmlBlocks(text, 'item');
  return (items.length ? items : xmlBlocks(text, 'entry')).map((b) => ({
    title: xmlField(b, 'title'),
    url: safeUrl(xmlField(b, 'link') || xmlAttr(b, 'link', 'href')),
    published: intelTime(xmlField(b, 'pubDate') || xmlField(b, 'dc:date') || xmlField(b, 'updated') || xmlField(b, 'published')),
    summary: xmlField(b, 'description') || xmlField(b, 'summary'),
    source: xmlField(b, 'source'),
    block: b,
  })).filter((i) => i.title);
}

// --- Service status -------------------------------------------------------------

/**
 * Parts of a status page left out, by service id: components with a matching
 * name, and incidents whose title matches or whose every component does.
 * cPanel's page carries its web store, which says nothing about whether
 * cPanel itself works.
 */
const INTEL_IGNORE = {
  cpanel: /store\.cpanel\.net/i,
};

/** Statuspage summary.json as one service record. */
function statuspageRecord([id, name, host, category], raw) {
  let state = { none: 'ok', minor: 'minor', major: 'major', critical: 'critical', maintenance: 'maintenance' }[raw?.status?.indicator] || 'ok';
  const ignore = INTEL_IGNORE[id];
  const ignored = (i) => !!ignore && (ignore.test(i?.name || '')
    || (Array.isArray(i?.components) && i.components.length > 0 && i.components.every((c) => ignore.test(c?.name || ''))));
  let dropped = 0;
  const keep = (i) => (ignored(i) ? (dropped++, false) : true);
  const incidents = (raw?.incidents || [])
    .filter((i) => i && i.status !== 'resolved' && i.status !== 'postmortem' && i.status !== 'completed')
    .filter(keep)
    .map((i) => ({
      title: intelText(i.name, 160),
      status: i.status || null,
      impact: i.impact || null,
      started: intelTime(i.started_at || i.created_at),
      updated: intelTime(i.updated_at),
      detail: intelText(i.incident_updates?.[0]?.body, 280) || null,
      url: safeUrl(i.shortlink) || `https://${host}`,
    }));
  const maint = (raw?.scheduled_maintenances || []).filter((m) => m?.status === 'in_progress').filter(keep).map((m) => ({
    title: intelText(m.name, 160), status: 'in progress', impact: 'maintenance',
    started: intelTime(m.scheduled_for || m.started_at), updated: intelTime(m.updated_at),
    detail: intelText(m.incident_updates?.[0]?.body, 280) || null,
    url: safeUrl(m.shortlink) || `https://${host}`,
  }));
  const affected = (raw?.components || [])
    .filter((c) => c && !c.group && c.status && c.status !== 'operational')
    .filter(keep)
    .map((c) => `${intelText(c.name, 60)} (${String(c.status).replace(/_/g, ' ')})`)
    .slice(0, 8);
  const recent = intelRecent(incidents);
  let summary = intelText(raw?.status?.description, 120) || null;
  // A page whose only trouble is an incident left open past INTEL_MAX_AGE_MS,
  // or something in INTEL_IGNORE, with every other component working, is
  // treated as working.
  if ((incidents.length || dropped) && !recent.length && !maint.length && !affected.length) {
    state = 'ok';
    summary = incidents.length ? 'No recent incidents' : 'All Systems Operational';
  }
  if (maint.length) state = intelWorse(state, 'maintenance');
  for (const i of recent) state = intelWorse(state, i.impact === 'critical' ? 'critical' : i.impact === 'major' ? 'major' : 'minor');
  return {
    id, name, category, url: `https://${host}`, state, summary,
    incidents: [...recent, ...maint].slice(0, 6), affected,
  };
}

async function statuspageService(entry) {
  const [id, name, host] = entry;
  const raw = await cached(`intel:sp:${id}`, RETAIN['datafeeds.refresh'],
    () => grab(`https://${host}/api/v2/summary.json`, { headers: { Accept: 'application/json' } },
      { label: name, timeoutMs: 12000 }));
  return statuspageRecord(entry, raw);
}

/** A service record whose state is the worst of its incidents. */
function intelService(id, name, category, url, all, quiet, affected = []) {
  const incidents = intelRecent(all);
  let state = 'ok';
  for (const i of incidents) state = intelWorse(state, i.impact === 'major' ? 'major' : i.impact === 'maintenance' ? 'maintenance' : 'minor');
  const n = incidents.length;
  return {
    id, name, category, url, state,
    summary: n ? `${n} open incident${n > 1 ? 's' : ''}` : quiet,
    incidents: incidents.slice(0, 6), affected,
  };
}

/** AWS Health's public list of current events. It is served as UTF-16. */
async function awsService() {
  const events = await cached('intel:aws', RETAIN['datafeeds.refresh'], async () => {
    const buf = await grab('https://health.aws.amazon.com/public/currentevents', {}, { as: 'buffer', label: 'AWS Health', timeoutMs: 15000 });
    let text;
    if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le');
    else if (buf[0] === 0xfe && buf[1] === 0xff) text = Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
    else if (buf.length > 1 && buf[1] === 0) text = buf.toString('utf16le');
    else text = buf.toString('utf8').replace(/^﻿/, '');
    try { return JSON.parse(text.trim() || '[]'); } catch { throw new UpstreamError(502, 'AWS Health returned malformed JSON'); }
  });
  const incidents = (Array.isArray(events) ? events : []).map((e) => {
    const last = (e.event_log || []).at(-1) || {};
    return {
      title: intelText(`${e.service_name || e.service || 'AWS'}${e.region_name ? ` (${e.region_name})` : ''}: ${last.summary || e.summary || 'event'}`, 160),
      status: null,
      impact: Number(e.status) >= 3 ? 'major' : 'minor',
      started: intelTime(e.date), updated: intelTime(last.timestamp),
      detail: intelText(last.message, 280) || null,
      url: 'https://health.aws.amazon.com/health/status',
    };
  });
  return intelService('aws', 'Amazon Web Services', 'Cloud & CDN', 'https://health.aws.amazon.com/health/status', incidents, 'No open events');
}

/** Google Cloud's incident history; an incident with no end is still open. */
async function gcpService() {
  const list = await cached('intel:gcp', RETAIN['datafeeds.refresh'],
    () => grab('https://status.cloud.google.com/incidents.json', {}, { label: 'Google Cloud status', timeoutMs: 20000 }));
  const open = (Array.isArray(list) ? list : []).filter((i) => i && !i.end);
  const incidents = open.map((i) => ({
    title: intelText(i.external_desc, 160),
    status: i.status_impact ? String(i.status_impact).replace(/_/g, ' ').toLowerCase() : null,
    impact: i.severity === 'high' ? 'major' : 'minor',
    started: intelTime(i.begin), updated: intelTime(i.modified),
    detail: intelText(i.most_recent_update?.text, 280) || null,
    url: (i.uri && safeUrl(`https://status.cloud.google.com/${String(i.uri).replace(/^\/+/, '')}`)) || 'https://status.cloud.google.com/',
  }));
  const affected = [...new Set(open.flatMap((i) => (i.affected_products || []).map((p) => intelText(p.title, 60))))].slice(0, 8);
  return intelService('gcp', 'Google Cloud', 'Cloud & CDN', 'https://status.cloud.google.com/', incidents, 'No open incidents', affected);
}

/** Azure posts an RSS item for each active incident and nothing otherwise. */
async function azureService() {
  const xml = await cached('intel:azure', RETAIN['datafeeds.refresh'],
    () => grab('https://azure.status.microsoft/en-us/status/feed/', {}, { as: 'text', label: 'Azure status', timeoutMs: 15000 }));
  const incidents = feedItems(xml).map((i) => ({
    title: intelText(i.title, 160), status: null, impact: 'major', started: i.published, updated: i.published,
    detail: i.summary ? intelText(i.summary, 280) : null, url: i.url || 'https://azure.status.microsoft/en-us/status',
  }));
  return intelService('azure', 'Microsoft Azure', 'Cloud & CDN', 'https://azure.status.microsoft/en-us/status', incidents, 'No active incidents');
}

async function slackService() {
  const raw = await cached('intel:slack', RETAIN['datafeeds.refresh'],
    () => grab('https://slack-status.com/api/v2.0.0/current', {}, { label: 'Slack status', timeoutMs: 12000 }));
  const incidents = (raw?.active_incidents || []).map((i) => ({
    title: intelText(i.title, 160),
    status: i.status || null,
    impact: i.type === 'outage' ? 'major' : i.type === 'notice' ? 'maintenance' : 'minor',
    started: intelTime(i.date_created), updated: intelTime(i.date_updated),
    detail: intelText(i.notes?.[0]?.body, 280) || (Array.isArray(i.services) && i.services.length ? intelText(`Affects ${i.services.join(', ')}`, 280) : null),
    url: safeUrl(i.url) || 'https://slack-status.com/',
  }));
  return intelService('slack', 'Slack', 'Social & comms', 'https://slack-status.com/', incidents, 'All systems go');
}

async function intelStatus() {
  const jobs = [
    { id: 'aws', name: 'Amazon Web Services', category: 'Cloud & CDN', url: 'https://health.aws.amazon.com/health/status', run: awsService },
    { id: 'gcp', name: 'Google Cloud', category: 'Cloud & CDN', url: 'https://status.cloud.google.com/', run: gcpService },
    { id: 'azure', name: 'Microsoft Azure', category: 'Cloud & CDN', url: 'https://azure.status.microsoft/en-us/status', run: azureService },
    { id: 'slack', name: 'Slack', category: 'Social & comms', url: 'https://slack-status.com/', run: slackService },
    ...INTEL_STATUSPAGES.map((e) => ({ id: e[0], name: e[1], category: e[3], url: `https://${e[2]}`, run: () => statuspageService(e) })),
  ];
  const settle = (p) => p.then((v) => ({ v }), (e) => ({ e }));
  const [results, ioda, iodaEv, radar] = await Promise.all([
    // ~100 pages: enough at once that a slow one does not hold up the rest.
    inBatches(jobs, 20, (j) => j.run()),
    settle(iodaOutages()),
    settle(iodaEvents()),
    CFG.cloudflareToken ? settle(cached('intel:cfradar', RETAIN['datafeeds.refresh'], () => cloudflareRadar())) : Promise.resolve({ v: null }),
  ]);

  const problems = {};
  const services = results.map((r, i) => {
    const j = jobs[i];
    if (r.status === 'fulfilled') return r.value;
    problems[j.id] = r.reason?.message || String(r.reason);
    return { id: j.id, name: j.name, category: j.category, url: j.url, state: 'unknown', summary: 'Status page unreachable', incidents: [], affected: [] };
  });
  services.sort((a, b) => (INTEL_RANK[b.state] ?? 0) - (INTEL_RANK[a.state] ?? 0) || a.name.localeCompare(b.name));
  if (ioda.e) problems.ioda = ioda.e.message;
  if (iodaEv.e) problems.iodaEvents = iodaEv.e.message;
  if (radar.e) problems.cloudflare = radar.e.message;

  return {
    checkedAt: new Date().toISOString(),
    services,
    counts: Object.fromEntries(Object.keys(INTEL_RANK).map((k) => [k, services.filter((s) => s.state === k).length])),
    internet: (ioda.v || []).slice(0, 20),
    internetEvents: iodaEv.v || [],
    radar: radar.v && radar.v.filter((a) => {
      const t = Date.parse(a.startDate || '');
      return !Number.isFinite(t) || Date.now() - t <= INTEL_MAX_AGE_MS;
    }),
    maxAgeDays: INTEL_MAX_AGE_MS / 86400_000,
    configured: { cloudflare: !!CFG.cloudflareToken },
    problems,
  };
}

// --- Trending and headlines -----------------------------------------------------

/** Countries with both a Google Trends feed and an English Google News edition. */
const INTEL_GEOS = ['US', 'GB', 'CA', 'AU', 'IN', 'IE', 'NZ', 'SG', 'ZA', 'NG', 'PH'];

async function googleTrends(geo) {
  const xml = await cached(`intel:trends:${geo}`, RETAIN['datafeeds.refresh'],
    () => grab(`https://trends.google.com/trending/rss?geo=${geo}`, {}, { as: 'text', label: 'Google Trends', timeoutMs: 15000 }));
  return feedItems(xml).slice(0, 20).map((i) => ({
    title: intelText(i.title, 120),
    traffic: xmlField(i.block, 'ht:approx_traffic'),
    published: i.published,
    url: `https://www.google.com/search?q=${encodeURIComponent(i.title)}`,
    news: xmlBlocks(i.block, 'ht:news_item').slice(0, 3).map((n) => ({
      title: xmlField(n, 'ht:news_item_title'),
      url: safeUrl(xmlField(n, 'ht:news_item_url')),
      source: xmlField(n, 'ht:news_item_source'),
    })).filter((n) => n.title && n.url),
  }));
}

/** Bluesky's trending topics: the nearest open stand-in for X trends, which need a paid API. */
async function blueskyTrends() {
  const raw = await cached('intel:bsky', RETAIN['datafeeds.refresh'],
    () => grab('https://public.api.bsky.app/xrpc/app.bsky.unspecced.getTrendingTopics?limit=20', {}, { label: 'Bluesky', timeoutMs: 12000 }));
  return (raw?.topics || []).slice(0, 20).map((t) => ({
    title: intelText(t.displayName || t.topic, 100),
    detail: intelText(t.description, 200) || null,
    url: (typeof t.link === 'string' && t.link.startsWith('/') && safeUrl(`https://bsky.app${t.link}`))
      || `https://bsky.app/search?q=${encodeURIComponent(t.topic || '')}`,
  })).filter((t) => t.title);
}

/** [id, name, url for a geo] */
const INTEL_NEWS_FEEDS = [
  ['gnews', 'Google News', (geo) => `https://news.google.com/rss?hl=en-${geo}&gl=${geo}&ceid=${geo}:en`],
  ['bbc', 'BBC News', () => 'https://feeds.bbci.co.uk/news/world/rss.xml'],
  ['aje', 'Al Jazeera', () => 'https://www.aljazeera.com/xml/rss/all.xml'],
];

async function newsFeed([id, name, urlFor], geo) {
  const url = urlFor(geo);
  const xml = await cached(`intel:news:${url}`, RETAIN['datafeeds.refresh'],
    () => grab(url, {}, { as: 'text', label: name, timeoutMs: 15000 }));
  return feedItems(xml).slice(0, 30).map((i) => {
    let title = i.title;
    // Google News repeats the outlet after the headline as well as in <source>.
    if (i.source && title.endsWith(` - ${i.source}`)) title = title.slice(0, -(i.source.length + 3));
    return { title: intelText(title, 200), url: i.url, published: i.published, source: i.source || name, feed: id };
  }).filter((i) => i.url && i.title);
}

/**
 * The video a news channel is live with now, for the Datafeeds screens.
 *
 * YouTube's channel embed (embed/live_stream?channel=) shows "This video is
 * unavailable" while the channel has more than one stream live at once (a
 * 24/7 news stream plus a hearing, say), so the screens embed the live video
 * itself. The channel's public /live page names the stream YouTube features;
 * with a YouTube key, search.list (100 quota units) is the fallback. No video
 * is an answer too: the screen then falls back to the channel embed.
 */
const INTEL_LIVE_TTL_MS = 10 * 60_000;
async function intelLive({ channel }) {
  const ch = String(channel || '');
  if (!/^UC[\w-]{22}$/.test(ch)) throw new UpstreamError(400, 'channel must be a YouTube channel id (UC…)');
  return cached(`intel:live:${ch}`, INTEL_LIVE_TTL_MS, async () => {
    let problem = null;
    try {
      const html = await grab(`https://www.youtube.com/channel/${ch}/live`, { headers: { 'Accept-Language': 'en' } },
        { as: 'text', label: 'YouTube', timeoutMs: 12000 });
      const id = (/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/.exec(html) || [])[1];
      // A channel that is not live answers /live with its own page, or with
      // its last stream, which is no longer live.
      if (id && /"isLive(?:Now)?":true/.test(html)) {
        const title = intelText(xmlDecode((/<meta name="title" content="([^"]*)"/.exec(html) || [])[1] || ''), 160) || null;
        return { channel: ch, videoId: id, title, via: 'page' };
      }
    } catch (e) { problem = e.message; }
    if (CFG.youtubeKey) {
      try {
        const [id] = await ytLiveSearch({ channelId: ch });
        if (id) return { channel: ch, videoId: id, title: null, via: 'api' };
      } catch (e) { problem = problem || e.message; }
    }
    return { channel: ch, videoId: null, title: null, via: null, problem };
  });
}

async function intelFeeds({ geo }) {
  const g = String(geo || 'US').toUpperCase();
  if (!INTEL_GEOS.includes(g)) throw new UpstreamError(400, `geo must be one of ${INTEL_GEOS.join(', ')}`);
  const [trends, social, ...news] = await Promise.allSettled([
    googleTrends(g), blueskyTrends(), ...INTEL_NEWS_FEEDS.map((f) => newsFeed(f, g)),
  ]);
  const problems = {};
  const why = (r) => r.reason?.message || String(r.reason);
  if (trends.status === 'rejected') problems.trends = why(trends);
  if (social.status === 'rejected') problems.bluesky = why(social);
  const all = [];
  news.forEach((r, i) => {
    if (r.status === 'rejected') problems[INTEL_NEWS_FEEDS[i][0]] = why(r);
    else all.push(...r.value);
  });
  // Newest first, then one copy of each story: the same headline from two
  // feeds keeps its newest telling.
  all.sort((a, b) => (Date.parse(b.published || 0) || 0) - (Date.parse(a.published || 0) || 0));
  const seen = new Set();
  const headlines = all.filter((h) => {
    const k = h.title.toLowerCase().replace(/\W+/g, ' ').trim();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return {
    geo: g, geos: INTEL_GEOS, checkedAt: new Date().toISOString(),
    trends: trends.status === 'fulfilled' ? trends.value : [],
    social: social.status === 'fulfilled' ? social.value : [],
    headlines: headlines.slice(0, 60),
    feeds: INTEL_NEWS_FEEDS.map(([id, name]) => ({ id, name })),
    problems,
  };
}

// ---------------------------------------------------------------------------
// TRAFFIC — state 511 camera and incident feeds
//
// Most US state 511 sites run the same vendor platform, which exposes
// /api/v2/get/cameras and /api/v2/get/event with a per-state key. Add states
// to FIVE_ELEVEN_KEYS in .env as "TX:key,GA:key"; each one you add appears
// in the traffic layer.
// ---------------------------------------------------------------------------

const FIVE_ELEVEN_HOSTS = {
  __proto__: null,
  GA: 'https://511ga.org', LA: 'https://www.511la.org', AZ: 'https://www.az511.com',
  NY: 'https://511ny.org', FL: 'https://fl511.com', IA: 'https://511ia.org',
  NE: 'https://511.nebraska.gov', KY: 'https://goky.ky.gov', MA: 'https://mass511.com',
  NH: 'https://newengland511.org', VT: 'https://newengland511.org', ME: 'https://newengland511.org',
  WI: 'https://511wi.gov', IN: 'https://511in.org', MD: 'https://chart.maryland.gov',
  UT: 'https://www.udottraffic.utah.gov', CO: 'https://maps.cotrip.org',
  NV: 'https://www.nvroads.com', WY: 'https://www.wyoroad.info', MT: 'https://www.511mt.net',
  SD: 'https://sd511.org', ND: 'https://travel.dot.nd.gov', KS: 'https://www.kandrive.gov',
};

async function fiveElevenState(state, key, b) {
  const host = FIVE_ELEVEN_HOSTS[state];
  if (!host) throw new UpstreamError(400, `no known 511 host for "${state}"`);

  const [camsRes, eventsRes] = await Promise.allSettled([
    grab(`${host}/api/v2/get/cameras?key=${encodeURIComponent(key)}&format=json`,
      {}, { label: `511 ${state} cameras`, timeoutMs: 25000 }),
    grab(`${host}/api/v2/get/event?key=${encodeURIComponent(key)}&format=json`,
      {}, { label: `511 ${state} events`, timeoutMs: 25000 }),
  ]);

  const cams = camsRes.status === 'fulfilled' && Array.isArray(camsRes.value)
    ? camsRes.value.map((c) => ({
      kind: 'camera',
      source: `511-${state}`,
      id: `511:${state}:cam:${c.Id ?? c.id}`,
      lat: Number(c.Latitude ?? c.latitude),
      lon: Number(c.Longitude ?? c.longitude),
      title: c.Name ?? c.name ?? 'Traffic camera',
      roadway: c.RoadwayName ?? c.roadway ?? null,
      direction: c.DirectionOfTravel ?? null,
      image: safeUrl(c.Url ?? c.url ?? c.ImageUrl),
      status: c.Status ?? null,
    })).filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lon) && inBox(b, c.lat, c.lon))
    : [];

  const events = eventsRes.status === 'fulfilled' && Array.isArray(eventsRes.value)
    ? eventsRes.value.map((e) => ({
      kind: 'incident',
      source: `511-${state}`,
      id: `511:${state}:evt:${e.ID ?? e.id}`,
      lat: Number(e.Latitude ?? e.latitude),
      lon: Number(e.Longitude ?? e.longitude),
      title: e.EventType ?? e.eventType ?? 'Incident',
      roadway: e.RoadwayName ?? e.roadwayName ?? null,
      direction: e.DirectionOfTravel ?? null,
      description: e.Description ?? e.description ?? null,
      severity: e.Severity ?? null,
      lanesAffected: e.LanesAffected ?? null,
      started: e.Reported ?? e.StartDate ?? null,
      updated: e.LastUpdated ?? null,
    })).filter((e) => Number.isFinite(e.lat) && Number.isFinite(e.lon) && inBox(b, e.lat, e.lon))
    : [];

  const problems = [];
  if (camsRes.status === 'rejected') problems.push(camsRes.reason?.message);
  if (eventsRes.status === 'rejected') problems.push(eventsRes.reason?.message);

  return { cams, events, problems };
}

async function traffic({ bbox }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  const states = Object.entries(CFG.fiveElevenKeys);
  if (!states.length) {
    return {
      count: 0, cameras: 0, incidents: 0, byState: {}, problems: {},
      configuredStates: [],
      hint: 'No 511 states configured. Add FIVE_ELEVEN_KEYS to .env as "GA:yourkey,NY:yourkey" '
        + `— free keys per state. Known hosts: ${Object.keys(FIVE_ELEVEN_HOSTS).join(', ')}`,
      features: [],
    };
  }

  const cell = viewCell(b, 'traffic');
  const settled = await Promise.allSettled(
    states.map(([state, key]) =>
      cached(`511:${state}:${cell.key}`, RETAIN['current.traffic'],
        () => fiveElevenState(state, key, cell))),
  );

  const features = [];
  const problems = {};
  const byState = {};

  settled.forEach((r, i) => {
    const state = states[i][0];
    if (r.status === 'rejected') { problems[state] = r.reason?.message || String(r.reason); return; }
    const { cams, events, problems: p } = r.value;
    if (p?.length) problems[state] = p.join('; ');
    byState[state] = { cameras: cams.length, incidents: events.length };
    features.push(...cams, ...events);
  });

  return {
    count: features.length,
    cameras: features.filter((f) => f.kind === 'camera').length,
    incidents: features.filter((f) => f.kind === 'incident').length,
    byState,
    problems,
    configuredStates: states.map(([s]) => s),
    features,
  };
}

// ---------------------------------------------------------------------------
// GEOIP — where is this machine, roughly
// ---------------------------------------------------------------------------

async function geoip() {
  // Resolved server-side, so it describes the machine running OpenPanopticon
  // rather than whatever browser happens to be pointed at it. Held in memory
  // only, for 30 minutes: the app opens over wherever the machine is now, so
  // a laptop that moved must not reopen over yesterday's city, and the
  // answer (city, postal code, ISP) is not written to disk.
  return cached('geoip', 30 * 60_000, async () => {
    const j = await grab('https://ipwho.is/', {}, { label: 'ipwho.is', timeoutMs: 12000 });
    if (!j || j.success === false || !Number.isFinite(j.latitude)) {
      throw new UpstreamError(502, `geoip lookup failed: ${j?.message || 'no coordinates'}`);
    }
    return {
      lat: j.latitude,
      lon: j.longitude,
      city: j.city || null,
      region: j.region || null,
      country: j.country || null,
      countryCode: j.country_code || null,
      postal: j.postal || null,
      timezone: j.timezone?.id || null,
      isp: j.connection?.isp || j.connection?.org || null,
      asn: j.connection?.asn ?? null,
      // The public IP is deliberately not returned to the browser.
      label: [j.city, j.region, j.country].filter(Boolean).join(', ') || 'Unknown',
    };
  });
}

// ---------------------------------------------------------------------------
// FLIGHT ROUTES — callsign to origin/destination airports (adsbdb, no key)
// ---------------------------------------------------------------------------

const airport = (a) => (a && Number.isFinite(a.latitude) ? {
  icao: a.icao_code || null,
  iata: a.iata_code || null,
  name: a.name || null,
  city: a.municipality || null,
  country: a.country_name || null,
  lat: a.latitude,
  lon: a.longitude,
  elevationFt: a.elevation ?? null,
} : null);

async function flightRoute({ callsign }) {
  const cs = String(callsign || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cs.length < 3) throw new UpstreamError(400, 'callsign required');

  // Date-scoped as well as short-lived: the TTL bounds staleness within a
  // day, and the key guarantees a stored answer can never bleed across one.
  const day = new Date().toISOString().slice(0, 10);
  return cachedPersistent(`route:${cs}:${day}`, RETAIN['aircraft.routes'], async () => {
    let raw;
    try {
      raw = await grab(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cs)}`,
        {}, { label: 'adsbdb', timeoutMs: 15000 });
    } catch (e) {
      // adsbdb answers 404 for callsigns it has no schedule for, which is
      // an ordinary outcome rather than a failure worth surfacing as an error.
      if (e.status === 404) return { callsign: cs, known: false };
      throw e;
    }
    const fr = raw?.response?.flightroute;
    if (!fr) return { callsign: cs, known: false };

    return {
      callsign: cs,
      known: true,
      callsignIata: fr.callsign_iata || null,
      airline: fr.airline ? {
        name: fr.airline.name, icao: fr.airline.icao,
        iata: fr.airline.iata, country: fr.airline.country,
        radioCallsign: fr.airline.callsign,
      } : null,
      origin: airport(fr.origin),
      destination: airport(fr.destination),
      midpoint: airport(fr.midpoint),
    };
  });
}

async function aircraftInfo({ icao24 }) {
  const hex = String(icao24 || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length !== 6) throw new UpstreamError(400, 'icao24 hex required');
  // v2: answers stored before the full-size photo was kept had only the
  // thumbnail, and would otherwise serve it for as long as they are retained.
  return cachedPersistent(`ac:v2:${hex}`, RETAIN['aircraft.airframes'], async () => {
    try {
      const raw = await grab(`https://api.adsbdb.com/v0/aircraft/${hex}`,
        {}, { label: 'adsbdb aircraft', timeoutMs: 15000 });
      const a = raw?.response?.aircraft;
      if (!a) return { icao24: hex, known: false };
      return {
        icao24: hex, known: true,
        registration: a.registration || null,
        type: a.type || null,
        icaoType: a.icao_type || null,
        manufacturer: a.manufacturer || null,
        owner: a.registered_owner || null,
        ownerCountry: a.registered_owner_country_name || null,
        ownerOperatorFlag: a.registered_owner_operator_flag_code || null,
        // The full-size photo for the panel, and the thumbnail as a stand-in
        // that arrives quickly while it loads. adsbdb's thumbnails are about
        // 200 px wide, which looked like a smudge at panel width.
        photo: safeUrl(a.url_photo) || safeUrl(a.url_photo_thumbnail),
        photoThumb: safeUrl(a.url_photo_thumbnail),
      };
    } catch (e) {
      if (e.status === 404) return { icao24: hex, known: false };
      throw e;
    }
  });
}

// ---------------------------------------------------------------------------
// SHIP PHOTOS — Wikimedia Commons, found through Wikidata (no key)
//
// The vessel-tracking sites' photos belong to their photographers and need
// their permission to reuse, so they are linked to, not shown. Commons photos
// are freely licensed: shown with the photographer and licence, they may be
// used. Wikidata records the IMO number (P458) and MMSI (P587) of many ships,
// with a Commons image (P18) for a good share of them. Coverage is best for
// large and notable ships; most small craft have none.
// ---------------------------------------------------------------------------

/** Plain text from a little HTML (Commons credits are often links). */
function plainText(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}

/** "File name.jpg" from a Wikidata image value (a Special:FilePath URL). */
function commonsFileName(value) {
  const m = /Special:FilePath\/(.+)$/.exec(String(value || ''));
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

async function vesselPhoto({ imo, mmsi }) {
  const i = String(imo || '').replace(/\D/g, '');
  const m = String(mmsi || '').replace(/\D/g, '');
  const imoOk = /^[1-9]\d{6}$/.test(i);
  const mmsiOk = /^\d{9}$/.test(m);
  if (!imoOk && !mmsiOk) throw new UpstreamError(400, 'imo (7 digits) or mmsi (9 digits) required');
  const none = { known: false, imo: imoOk ? i : null, mmsi: mmsiOk ? m : null };

  return cachedPersistent(`vphoto:v1:${imoOk ? `imo:${i}` : `mmsi:${m}`}`, RETAIN['vessels.photos'], async () => {
    // Digits only, checked above, so they are safe inside the query.
    const which = [imoOk && `{ ?item wdt:P458 "${i}" }`, mmsiOk && `{ ?item wdt:P587 "${m}" }`]
      .filter(Boolean).join(' UNION ');
    const sparql = `SELECT ?item ?itemLabel ?image WHERE { ${which} ?item wdt:P18 ?image . `
      + 'SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } } LIMIT 1';
    const found = await grab(`https://query.wikidata.org/sparql?${new URLSearchParams({ query: sparql, format: 'json' })}`,
      { headers: { Accept: 'application/sparql-results+json' } }, { label: 'Wikidata', timeoutMs: 15000 });
    const hit = found?.results?.bindings?.[0];
    const file = commonsFileName(hit?.image?.value);
    if (!file) return none;

    const info = await grab(`https://commons.wikimedia.org/w/api.php?${new URLSearchParams({
      action: 'query', format: 'json', formatversion: '2', prop: 'imageinfo',
      iiprop: 'url|extmetadata', iiurlwidth: '960', titles: `File:${file}`,
    })}`, {}, { label: 'Wikimedia Commons', timeoutMs: 15000 });
    const ii = info?.query?.pages?.[0]?.imageinfo?.[0];
    const photo = safeUrl(ii?.thumburl || ii?.url);
    if (!photo) return none;
    const meta = ii.extmetadata || {};
    return {
      known: true,
      imo: none.imo, mmsi: none.mmsi,
      photo,
      // Credit and licence are what make showing it allowed: always sent.
      credit: clip(plainText(meta.Artist?.value), 120) || 'Unknown author',
      license: clip(plainText(meta.LicenseShortName?.value), 60) || null,
      licenseUrl: safeUrl(meta.LicenseUrl?.value),
      page: safeUrl(ii.descriptionurl),
      subject: clip(plainText(hit.itemLabel?.value), 120) || null,
      wikidata: safeUrl(hit.item?.value),
    };
  });
}

// ---------------------------------------------------------------------------
// NEARBY PHOTOS — geotagged pictures from Wikimedia Commons, Flickr, Mapillary
// ---------------------------------------------------------------------------
//
// Any pin can be asked "what does this place look like?". Three sources hold
// photos with the coordinates their photographers recorded: Commons (the
// image library behind Wikipedia, no key), Flickr (free key) and Mapillary
// (street-level, free token). Each is asked for what lies around the pin,
// the answers are pooled, and the closest win whatever their source: an
// older picture of the spot itself says more than a newer one down the road.
// A photo's position is where the camera stood, as its uploader stated it.

// Nothing past 1 km: further off, a photo shows somewhere else, not this pin.
const PHOTO_MAX_M = 1000;
// Asked of each source around the middle of the pin's ~200 m cell, so the
// search reaches a full kilometre from any pin in the cell.
const PHOTO_SEARCH_M = 1200;
const PHOTO_COUNT = 4;
// Older than this is not shown at all: a place can change past recognition
// in a few years, and an empty answer misleads less than an old picture.
const PHOTO_MAX_AGE_DAYS = 365;
const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/tiff', 'image/gif']);
const PHOTO_SOURCES = {
  __proto__: null,
  wikimedia: 'Wikimedia Commons',
  flickr: 'Flickr',
  mapillary: 'Mapillary',
};

const metresBetween = (lat1, lon1, lat2, lon2) => {
  const r = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2
    + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return 2 * 6371008 * Math.asin(Math.sqrt(a));
};

/** When a photo was taken, if its metadata says so believably. */
function photoTakenAt(raw) {
  // Matched on the raw value: Commons often wraps the date as
  // <time datetime="2024-05-04">4 May 2024</time>, and only digits are kept.
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(String(raw || ''));
  if (!m) return null;
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  // Photography starts in 1826, and a date after tomorrow is a camera clock.
  if (!Number.isFinite(t) || Number(m[1]) < 1826 || t > Date.now() + 86400e3) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const photoCutoff = () => new Date(Date.now() - PHOTO_MAX_AGE_DAYS * 86400e3);

/* --- Wikimedia Commons ---------------------------------------------- */

async function commonsPhotosNear(cell) {
  const c = bboxCenter(cell);
  return cachedPersistent(`photos:wm:v1:${cell.key}`, RETAIN['places.photos'], async () => {
    const pages = new Map();
    let cont = {};
    // The 500 nearest: only recent photos are shown, and around a landmark
    // the nearest few dozen are mostly years old. A long answer arrives in
    // parts.
    for (let i = 0; i < 8; i++) {
      const d = await grab(`https://commons.wikimedia.org/w/api.php?${new URLSearchParams({
        action: 'query', format: 'json', formatversion: '2',
        generator: 'geosearch', ggsnamespace: '6', ggsprimary: 'all',
        ggscoord: `${c.lat.toFixed(5)}|${c.lon.toFixed(5)}`,
        ggsradius: String(PHOTO_SEARCH_M), ggslimit: '500',
        prop: 'coordinates|imageinfo', colimit: 'max', coprimary: 'all',
        iiprop: 'url|timestamp|mime|extmetadata', iiurlwidth: '640',
        iiextmetadatafilter: 'DateTimeOriginal|Artist|LicenseShortName|LicenseUrl',
        ...cont,
      })}`, {}, { label: 'Wikimedia Commons', timeoutMs: 20000 });
      for (const p of d?.query?.pages || []) {
        const prev = pages.get(p.title) || {};
        pages.set(p.title, { ...prev, ...p, coordinates: p.coordinates || prev.coordinates, imageinfo: p.imageinfo || prev.imageinfo });
      }
      if (!d?.continue) break;
      cont = d.continue;
    }
    const out = [];
    for (const p of pages.values()) {
      const ii = p.imageinfo?.[0];
      const co = (p.coordinates || []).find((x) => Number.isFinite(x?.lat) && Number.isFinite(x?.lon));
      if (!ii || !co || !PHOTO_MIMES.has(ii.mime)) continue;
      const photo = safeUrl(ii.thumburl || ii.url, { httpsOnly: true });
      if (!photo) continue;
      const meta = ii.extmetadata || {};
      const taken = photoTakenAt(meta.DateTimeOriginal?.value);
      out.push({
        source: 'wikimedia',
        title: clip(String(p.title || '').replace(/^File:/, '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' '), 120),
        photo,
        page: safeUrl(ii.descriptionurl),
        lat: co.lat, lon: co.lon,
        // The day it was taken when the file says; otherwise the upload day,
        // which is the latest it can have been taken.
        date: taken || String(ii.timestamp || '').slice(0, 10) || null,
        dateKind: taken ? 'taken' : 'uploaded',
        credit: clip(plainText(meta.Artist?.value), 120) || 'Unknown author',
        license: clip(plainText(meta.LicenseShortName?.value), 60) || null,
        licenseUrl: safeUrl(meta.LicenseUrl?.value),
      });
    }
    return out;
  });
}

/* --- Flickr --------------------------------------------------------- */

const FLICKR_REST = 'https://api.flickr.com/services/rest/';

/** A Flickr REST call. Flickr reports failure in the body, with HTTP 200. */
async function flickrCall(method, params, label = 'Flickr') {
  const url = new URL(FLICKR_REST);
  url.search = new URLSearchParams({
    method, api_key: CFG.flickrKey, format: 'json', nojsoncallback: '1', ...params,
  }).toString();
  const d = await grab(url, {}, { label, timeoutMs: 20000 });
  if (d?.stat !== 'ok') {
    const e = new UpstreamError(d?.code === 100 || d?.code === '100' ? 401 : 502,
      `${label}: ${clip(String(d?.message || 'request refused'), 160)}`);
    throw e;
  }
  return d;
}

/**
 * Flickr's licences by id, from Flickr itself. The list grew in 2025 when
 * the CC 4.0 licences arrived with new ids, so it is read, not hard-coded.
 */
async function flickrLicenses() {
  return cachedPersistent('flickr:licenses:v1', 30 * 86400e3, async () => {
    const d = await flickrCall('flickr.photos.licenses.getInfo', {}, 'Flickr licences');
    return (d.licenses?.license || []).map((l) => ({
      id: String(l.id), name: clip(String(l.name || ''), 80), url: safeUrl(l.url),
    }));
  });
}

async function flickrPhotosNear(cell) {
  if (!CFG.flickrKey) return null;
  const c = bboxCenter(cell);
  return cachedPersistent(`photos:fl:v1:${cell.key}`, RETAIN['places.photos'], async () => {
    const licenses = await flickrLicenses();
    // Openly licensed photos only, as on Commons: all-rights-reserved ones
    // are not offered for reuse, and showing them here would be reuse.
    const open = licenses.filter((l) => l.id !== '0' && !/all rights reserved/i.test(l.name));
    if (!open.length) return [];
    const byId = new Map(open.map((l) => [l.id, l]));
    // A radius search comes back nearest first. The upload-date floor is the
    // "limiting agent" Flickr requires of geo queries; the taken date is
    // checked afterwards.
    const d = await flickrCall('flickr.photos.search', {
      lat: c.lat.toFixed(5), lon: c.lon.toFixed(5),
      radius: String(PHOTO_SEARCH_M / 1000), radius_units: 'km',
      has_geo: '1', media: 'photos', safe_search: '1',
      min_upload_date: String(Math.floor(photoCutoff().getTime() / 1000)),
      license: open.map((l) => l.id).join(','),
      extras: 'date_taken,date_upload,owner_name,geo,license,url_z,url_m',
      per_page: '250',
    });
    const out = [];
    for (const p of d.photos?.photo || []) {
      const la = Number(p.latitude);
      const lo = Number(p.longitude);
      const lic = byId.get(String(p.license));
      const photo = safeUrl(p.url_z || p.url_m, { httpsOnly: true });
      if (!Number.isFinite(la) || !Number.isFinite(lo) || (la === 0 && lo === 0) || !lic || !photo) continue;
      if (!/^\d+$/.test(String(p.id)) || !/^[\w@-]+$/.test(String(p.owner || ''))) continue;
      const taken = String(p.datetakenunknown) === '1' ? null : photoTakenAt(p.datetaken);
      const up = Number(p.dateupload);
      out.push({
        source: 'flickr',
        title: clip(String(p.title || '').trim(), 120) || 'Untitled',
        photo,
        page: `https://www.flickr.com/photos/${p.owner}/${p.id}/`,
        lat: la, lon: lo,
        date: taken || (Number.isFinite(up) ? new Date(up * 1000).toISOString().slice(0, 10) : null),
        dateKind: taken ? 'taken' : 'uploaded',
        credit: clip(String(p.ownername || '').trim(), 120) || 'Unknown author',
        license: lic.name || null,
        licenseUrl: lic.url,
      });
    }
    return out;
  });
}

/* --- Mapillary ------------------------------------------------------ */

// Mapillary's thumbnail links are signed and stop working after a while, so
// its answers are kept for an hour, not the week the others are.
const MAPILLARY_KEEP_MS = 60 * 60_000;

async function mapillaryPhotosNear(cell) {
  if (!CFG.mapillaryToken) return null;
  const c = bboxCenter(cell);
  const dLat = PHOTO_SEARCH_M / 111320;
  const dLon = dLat / Math.max(0.05, Math.cos(c.lat * Math.PI / 180));
  // Mapillary refuses a box of 0.01 square degrees or more, which a 1.2 km
  // box only reaches within about three degrees of a pole.
  if ((2 * dLat) * (2 * dLon) >= 0.01) return [];
  const ttl = Math.min(RETAIN['places.photos'], MAPILLARY_KEEP_MS);
  return cachedPersistent(`photos:mly:v1:${cell.key}`, ttl, async () => {
    const url = new URL('https://graph.mapillary.com/images');
    url.search = new URLSearchParams({
      bbox: [c.lon - dLon, c.lat - dLat, c.lon + dLon, c.lat + dLat].map((v) => v.toFixed(6)).join(','),
      fields: 'id,captured_at,computed_geometry,geometry,thumb_1024_url,creator,sequence,is_pano',
      start_captured_at: photoCutoff().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      limit: '2000',
    }).toString();
    // The token travels as a header, which Mapillary recommends over the URL.
    const d = await grab(url, { headers: { Authorization: `OAuth ${CFG.mapillaryToken}` } },
      { label: 'Mapillary', timeoutMs: 25000 });
    const out = [];
    for (const im of d?.data || []) {
      const [lo, la] = im.computed_geometry?.coordinates || im.geometry?.coordinates || [];
      const photo = safeUrl(im.thumb_1024_url, { httpsOnly: true });
      const t = Number(im.captured_at);
      if (!Number.isFinite(la) || !Number.isFinite(lo) || !photo || !/^\d+$/.test(String(im.id))) continue;
      const user = clip(String(im.creator?.username || '').trim(), 80);
      out.push({
        source: 'mapillary',
        title: im.is_pano ? 'Street-level panorama' : 'Street-level photo',
        photo,
        page: `https://www.mapillary.com/app/?pKey=${im.id}`,
        lat: la, lon: lo,
        date: Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null,
        dateKind: 'taken',
        credit: user ? `${user} on Mapillary` : 'Mapillary contributor',
        license: 'CC BY-SA 4.0',
        licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
        sequence: typeof im.sequence === 'string' ? im.sequence : null,
      });
    }
    return out;
  });
}

/* --- Pooling ------------------------------------------------------- */

async function nearbyPhotos({ lat, lon }) {
  const la = Number(lat);
  const lo = Number(lon);
  if (lat == null || lon == null || lat === '' || lon === ''
    || !Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) {
    throw new UpstreamError(400, 'lat and lon required');
  }
  // Searched from the middle of a fixed ~200 m cell, so every pin in the
  // cell shares one stored answer; distances are then measured from the pin.
  const cell = viewCell({ south: la, north: la, west: lo, east: lo }, 'photos');
  const named = [['wikimedia', commonsPhotosNear], ['flickr', flickrPhotosNear], ['mapillary', mapillaryPhotosNear]];
  const settled = await Promise.allSettled(named.map(([, fn]) => fn(cell)));

  const sources = {};
  const pool = [];
  settled.forEach((r, i) => {
    const name = named[i][0];
    if (r.status === 'rejected') sources[name] = { status: 'error', error: r.reason?.message || String(r.reason) };
    else if (r.value == null) sources[name] = { status: 'not configured' };
    else { sources[name] = { status: 'ok' }; pool.push(...r.value); }
  });
  const asked = Object.values(sources).filter((v) => v.status !== 'not configured');
  if (asked.length && asked.every((v) => v.status === 'error')) {
    throw new UpstreamError(502, asked.map((v) => v.error).join('; '));
  }

  // Judged by the day it was taken where the source says, else the upload
  // day: a 2009 photograph uploaded last month is still a 2009 photograph.
  const cutoff = photoCutoff().toISOString().slice(0, 10);
  const near = pool
    .filter((p) => p.date && p.date >= cutoff)
    .map((p) => ({ ...p, distanceM: Math.round(metresBetween(la, lo, p.lat, p.lon)) }))
    .filter((p) => p.distanceM <= PHOTO_MAX_M)
    // Closest first, from any source; the newer of two at one distance.
    .sort((a, b) => a.distanceM - b.distanceM || String(b.date).localeCompare(String(a.date)));

  // One frame per Mapillary sequence: a drive past records a photo every few
  // metres, and four near-identical frames would crowd out everything else.
  const seen = new Set();
  const photos = [];
  for (const p of near) {
    if (p.sequence) {
      if (seen.has(p.sequence)) continue;
      seen.add(p.sequence);
    }
    const { sequence, ...shown } = p;
    photos.push({ ...shown, sourceName: PHOTO_SOURCES[p.source] });
    if (photos.length >= PHOTO_COUNT) break;
  }
  for (const [name, v] of Object.entries(sources)) {
    if (v.status === 'ok') v.count = photos.filter((p) => p.source === name).length;
  }
  return {
    count: photos.length, withinM: PHOTO_MAX_M, searchedM: PHOTO_MAX_M,
    maxAgeDays: PHOTO_MAX_AGE_DAYS, sources, photos,
  };
}

// ---------------------------------------------------------------------------
// NASA GIBS — daily global satellite imagery, keyless WMTS
//
// Template: /wmts/epsg3857/best/{layer}/default/{time}/{matrixSet}/{z}/{y}/{x}.{ext}
// Note the y/x (row/col) ordering, which is the reverse of the {x}/{y} most
// tile libraries expect — Cesium's UrlTemplateImageryProvider handles it via
// {TileRow}/{TileCol}.
// ---------------------------------------------------------------------------

const GIBS_LAYERS = [
  { key: 'MODIS_Terra_CorrectedReflectance_TrueColor', label: 'MODIS Terra (true colour)',
    ext: 'jpg', matrix: 'GoogleMapsCompatible_Level9', maxLevel: 9,
    note: 'Morning overpass, ~10:30 local.' },
  { key: 'MODIS_Aqua_CorrectedReflectance_TrueColor', label: 'MODIS Aqua (true colour)',
    ext: 'jpg', matrix: 'GoogleMapsCompatible_Level9', maxLevel: 9,
    note: 'Afternoon overpass, ~13:30 local.' },
  { key: 'VIIRS_SNPP_CorrectedReflectance_TrueColor', label: 'VIIRS SNPP (true colour)',
    ext: 'jpg', matrix: 'GoogleMapsCompatible_Level9', maxLevel: 9,
    note: 'Sharper than MODIS; best default.' },
  { key: 'VIIRS_NOAA20_CorrectedReflectance_TrueColor', label: 'VIIRS NOAA-20 (true colour)',
    ext: 'jpg', matrix: 'GoogleMapsCompatible_Level9', maxLevel: 9,
    note: 'Second VIIRS platform, ~50 min offset.' },
  { key: 'VIIRS_SNPP_DayNightBand_At_Sensor_Radiance', label: 'VIIRS night lights',
    ext: 'png', matrix: 'GoogleMapsCompatible_Level8', maxLevel: 8,
    note: 'Day/night band — city lights, gas flares, fishing fleets.' },
  { key: 'MODIS_Terra_Land_Surface_Temp_Day', label: 'Land surface temperature',
    ext: 'png', matrix: 'GoogleMapsCompatible_Level7', maxLevel: 7,
    note: 'Daytime skin temperature.' },
  { key: 'MODIS_Terra_Thermal_Anomalies_All', label: 'Thermal anomalies / fires',
    ext: 'png', matrix: 'GoogleMapsCompatible_Level9', maxLevel: 9,
    note: 'Detected heat sources, complements FIRMS points.' },
  { key: 'GOES-East_ABI_GeoColor', label: 'GOES-East GeoColor (clouds)',
    ext: 'png', matrix: 'GoogleMapsCompatible_Level7', maxLevel: 7,
    note: 'Near-real-time cloud cover over the Americas.' },
  { key: 'MODIS_Terra_Cloud_Fraction_Day', label: 'Cloud fraction',
    ext: 'png', matrix: 'GoogleMapsCompatible_Level6', maxLevel: 6,
    note: 'Global daily cloud fraction.' },
];

// Cloud imagery, best first. RainViewer's free infrared band is advertised but
// returns zero frames in practice, so GIBS is what actually makes the CLOUD
// toggle do something.
const CLOUD_SOURCES = [
  { key: 'GOES-East_ABI_GeoColor', label: 'GOES-East GeoColor' },
  { key: 'MODIS_Terra_Cloud_Fraction_Day', label: 'MODIS cloud fraction' },
];

function gibsTemplate(layerKey, dateStr) {
  const layer = GIBS_LAYERS.find((l) => l.key === layerKey) || GIBS_LAYERS[2];
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') ? dateStr : gibsDefaultDate();
  return {
    layer: layer.key,
    label: layer.label,
    date,
    maxLevel: layer.maxLevel,
    note: layer.note,
    url: `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${layer.key}/default/`
       + `${date}/${layer.matrix}/{z}/{y}/{x}.${layer.ext}`,
  };
}

/** Imagery for "today" often isn't published yet; step back a day. */
function gibsDefaultDate() {
  const d = new Date(Date.now() - 24 * 3600_000);
  return d.toISOString().slice(0, 10);
}

async function imagery({ layer, date }) {
  return {
    layers: GIBS_LAYERS,
    selected: gibsTemplate(layer, date),
    defaultDate: gibsDefaultDate(),
  };
}

// ---------------------------------------------------------------------------
// WEATHER — RainViewer radar + satellite tile frames (no key)
// ---------------------------------------------------------------------------

async function weather() {
  return cached('weather:frames', RETAIN['current.radar'], async () => {
    const j = await grab('https://api.rainviewer.com/public/weather-maps.json',
      {}, { label: 'RainViewer', timeoutMs: 15000 });

    const host = j.host || 'https://tilecache.rainviewer.com';
    const radar = [...(j.radar?.past || []), ...(j.radar?.nowcast || [])];
    const satellite = j.satellite?.infrared || [];

    // Tile template per RainViewer's scheme:
    //   {host}{path}/{size}/{z}/{x}/{y}/{colourScheme}/{smooth}_{snow}.png
    const tile = (path, opts) => `${host}${path}/512/{z}/{x}/{y}/${opts}.png`;

    return {
      generated: j.generated,
      host,
      radar: {
        available: radar.length > 0,
        // RainViewer's free 512px radar tiles carry real data only to zoom 7.
        // From zoom 8 up it returns a byte-identical "Zoom Level Not
        // Supported" placeholder rather than a 404 or a transparent tile, so
        // letting Cesium request deeper smears that notice across the globe.
        // Capping here makes Cesium upsample zoom 7 instead, which is what
        // the data actually supports.
        maxLevel: 7,
        frames: radar.map((f) => ({
          time: f.time,
          iso: new Date(f.time * 1000).toISOString(),
          nowcast: !(j.radar?.past || []).includes(f),
          url: tile(f.path, '4/1_1'),
        })),
      },
      satellite: {
        available: satellite.length > 0,
        frames: satellite.map((f) => ({
          time: f.time,
          iso: new Date(f.time * 1000).toISOString(),
          url: tile(f.path, '0/0_0'),
        })),
      },
      // What the CLOUD toggle should actually draw.
      clouds: cloudSource(satellite),
    };
  });
}

/**
 * Pick a working cloud layer. Prefers RainViewer's infrared frames when it
 * publishes any, otherwise falls back to a NASA GIBS product so the toggle is
 * never a button that does nothing.
 */
function cloudSource(rainviewerFrames) {
  if (rainviewerFrames && rainviewerFrames.length) {
    return {
      available: true, source: 'rainviewer', label: 'RainViewer infrared',
      maxLevel: 12, note: 'Infrared cloud tops.',
    };
  }
  const pick = gibsTemplate(CLOUD_SOURCES[0].key);
  return {
    available: true,
    source: 'gibs',
    label: pick.label,
    url: pick.url,
    maxLevel: pick.maxLevel,
    date: pick.date,
    note: pick.note,
    alternatives: CLOUD_SOURCES.map((c) => c.key),
    fallbackReason: 'RainViewer publishes no infrared frames, so NASA GIBS is used instead.',
  };
}

// ---------------------------------------------------------------------------
// WEBCAMS — intentionally-public cameras only
// ---------------------------------------------------------------------------

/**
 * Windy — worldwide public webcams.
 *
 * Windy answers at most 50 cameras a call and refuses offsets past 1,000, so
 * one call over a city shows an arbitrary 50 and silently drops the rest.
 * Each snapped cell is therefore paged to the end, and a cell too dense to
 * page within the offset limit is split into quarters, each paged in turn.
 *
 * WINDY_MAX_CALLS bounds what one cell may cost; a cell that hits it says so
 * in `truncated` rather than passing a partial answer off as the whole.
 */
const WINDY_URL = 'https://api.windy.com/webcams/api/v3/webcams';
const WINDY_PAGE = 50;
const WINDY_MAX_OFFSET = 1000;
const WINDY_MAX_CALLS = 40;
const WINDY_MAX_SPLIT = 2;

function normaliseWindy(w, extra = {}) {
  const lat = w.location?.latitude;
  const lon = w.location?.longitude;
  if (lat == null || lon == null) return null;
  return {
    source: 'windy',
    id: `windy:${w.webcamId}`,
    title: w.title,
    lat, lon,
    place: [w.location?.city, w.location?.country].filter(Boolean).join(', ') || null,
    category: (w.categories || []).map((c) => c?.name || c?.id || c).filter((c) => typeof c === 'string')[0] || null,
    status: w.status,
    updated: w.lastUpdatedOn || null,
    image: safeUrl(w.images?.current?.preview || w.images?.current?.thumbnail),
    embed: safeUrl(w.player?.day || w.player?.live, { httpsOnly: true }),
    link: safeUrl(w.urls?.detail),
    ...extra,
  };
}

/** Every camera in one box, paged; splits the box when it is too dense to page. */
async function windyBox(box, budget, out, depth = 0) {
  let total = null;
  for (let offset = 0; offset <= WINDY_MAX_OFFSET; offset += WINDY_PAGE) {
    if (budget.calls >= WINDY_MAX_CALLS) { budget.truncated = true; return; }
    const url = new URL(WINDY_URL);
    url.searchParams.set('bbox', `${box.north},${box.east},${box.south},${box.west}`);
    url.searchParams.set('limit', String(WINDY_PAGE));
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('include', 'location,images,player,urls,categories');
    budget.calls++;
    let raw;
    try {
      raw = await grab(url, { headers: { 'x-windy-api-key': CFG.windyKey } }, { label: 'Windy' });
    } catch (e) {
      // Past the last offset Windy allows, it answers 400. With pages
      // already in hand that is the end of what this box can give, not a
      // failure of the layer.
      if (e.status === 400 && offset > 0) break;
      throw e;
    }
    // Too dense to page within the offset limit: quarter it and page each
    // quarter instead, rather than keep the first thousand and drop the rest.
    total = Number.isFinite(raw.total) ? raw.total : total;
    if (offset === 0 && total > WINDY_MAX_OFFSET + WINDY_PAGE && depth < WINDY_MAX_SPLIT) {
      const midLat = (box.south + box.north) / 2;
      const midLon = (box.west + box.east) / 2;
      for (const q of [
        { south: box.south, west: box.west, north: midLat, east: midLon },
        { south: box.south, west: midLon, north: midLat, east: box.east },
        { south: midLat, west: box.west, north: box.north, east: midLon },
        { south: midLat, west: midLon, north: box.north, east: box.east },
      ]) await windyBox(q, budget, out, depth + 1);
      return;
    }
    const list = raw.webcams || [];
    for (const w of list) {
      const n = normaliseWindy(w);
      if (n && !out.has(n.id)) out.set(n.id, n);
    }
    if (list.length < WINDY_PAGE) return;
    if (total != null && offset + WINDY_PAGE >= total) return;
  }
  // Ran out of offsets before running out of cameras.
  if (total == null || total > WINDY_MAX_OFFSET + WINDY_PAGE) budget.truncated = true;
}

async function windyCell(view) {
  if (!CFG.windyKey) return { cams: [], truncated: false };
  const q = viewCell(view, 'windy');
  return cachedPersistent(`cams:windy:${q.key}`, RETAIN['cameras.windy'], async () => {
    const budget = { calls: 0, truncated: false };
    const out = new Map();
    await windyBox(q, budget, out);
    return { cams: [...out.values()], truncated: budget.truncated, calls: budget.calls };
  });
}

async function windyWebcams(b) {
  const cell = await windyCell(b);
  const cams = cell.cams.filter((c) => inBox(b, c.lat, c.lon));
  if (cell.truncated) cams.truncated = true;
  return cams;
}

async function nycWebcams(b) {
  // NYC DOT publishes its traffic camera roster openly, no key required.
  // NYC DOT reissues camera ids when it rebuilds its roster, and a held
  // roster then points at pictures that 404: hold it like the agency lists.
  const raw = await cachedPersistent('cams:nyc:v2', RETAIN['cameras.agency'], () =>
    grab('https://webcams.nyctmc.org/api/cameras', {}, { label: 'NYC DOT' }));
  const list = Array.isArray(raw) ? raw : (raw.cameras || raw.results || []);
  return list
    .map((c) => {
      const lat = Number(c.latitude ?? c.lat);
      const lon = Number(c.longitude ?? c.lng ?? c.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const id = c.id || c.cameraId;
      return {
        source: 'nycdot',
        id: `nyc:${id}`,
        title: c.name || c.area || 'NYC DOT camera',
        lat, lon,
        place: c.area || 'New York City',
        status: c.isOnline === 'true' || c.isOnline === true ? 'active' : 'unknown',
        updated: null,
        image: safeUrl(c.imageUrl) || (id ? `https://webcams.nyctmc.org/api/cameras/${encodeURIComponent(id)}/image` : null),
        embed: null,
        link: id ? `https://webcams.nyctmc.org/map?cid=${encodeURIComponent(id)}` : null,
      };
    })
    .filter(Boolean)
    .filter((c) => c.lat >= b.south && c.lat <= b.north && c.lon >= b.west && c.lon <= b.east);
}

/**
 * OpenWebcamDB — a hand-curated directory of operator-published streams
 * (openwebcamdb.com). The public docs cover auth and the two webcam routes
 * but not the list filter parameters, so rather than guess at a bbox filter
 * we page through the whole catalogue once (it is ~1,500 cameras), cache it
 * (TTL.static), and filter locally. Field names are normalised
 * defensively.
 */
const OWCDB_BASE = 'https://openwebcamdb.com/api/v1';

function normaliseOwcdb(w) {
  const lat = Number(w.latitude ?? w.lat ?? w.location?.latitude ?? w.location?.lat);
  const lon = Number(w.longitude ?? w.lon ?? w.lng ?? w.location?.longitude ?? w.location?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const slug = w.slug ?? w.id;
  return {
    source: 'openwebcamdb',
    id: `owcdb:${slug}`,
    slug,
    title: w.title || w.name || 'Webcam',
    lat, lon,
    place: [w.city ?? w.location?.city, w.country ?? w.location?.country ?? w.country_name]
      .filter(Boolean).join(', ') || null,
    category: w.category ?? w.categories?.[0]?.name ?? w.categories?.[0] ?? null,
    status: w.status ?? (w.is_online === false ? 'offline' : 'active'),
    updated: w.last_checked ?? w.updated_at ?? w.checked_at ?? null,
    image: safeUrl(w.thumbnail ?? w.thumbnail_url ?? w.image ?? w.preview_url),
    embed: safeUrl(w.embed_url ?? w.player_url, { httpsOnly: true }),
    stream: safeUrl(w.stream_url),
    link: slug ? `https://openwebcamdb.com/webcams/${encodeURIComponent(slug)}` : 'https://openwebcamdb.com',
  };
}

async function owcdbCatalogue() {
  if (!CFG.owcdbKey) return [];
  return cachedPersistent('cams:owcdb:all', RETAIN['cameras.directories'], async () => {
    const headers = { Authorization: `Bearer ${CFG.owcdbKey}`, Accept: 'application/json' };
    const out = [];
    const seen = new Set();

    for (let page = 1; page <= 30; page++) {
      const url = new URL(`${OWCDB_BASE}/webcams`);
      url.searchParams.set('page', String(page));
      url.searchParams.set('per_page', '100');
      url.searchParams.set('limit', '100');

      const raw = await grab(url, { headers }, { label: 'OpenWebcamDB', timeoutMs: 25000 });
      const list = raw.data ?? raw.webcams ?? raw.results ?? (Array.isArray(raw) ? raw : []);
      if (!Array.isArray(list) || !list.length) break;

      let added = 0;
      for (const w of list) {
        const n = normaliseOwcdb(w);
        if (!n || seen.has(n.id)) continue;
        seen.add(n.id);
        out.push(n);
        added++;
      }
      // No new records means pagination isn't advancing — stop rather than loop.
      if (!added) break;

      const total = raw.meta?.total ?? raw.total ?? null;
      const lastPage = raw.meta?.last_page ?? raw.last_page ?? null;
      if (lastPage && page >= lastPage) break;
      if (total && out.length >= total) break;
      if (list.length < 100) break;
    }
    return out;
  });
}

async function owcdbWebcams(b) {
  const all = await owcdbCatalogue();
  return all.filter((c) => inBox(b, c.lat, c.lon));
}

/**
 * ALERTCalifornia — ~1,290 wildfire-detection PTZ cameras run by UC San Diego
 * with CAL FIRE, published as an open ArcGIS feature service. No key, and the
 * feed carries a live latest-frame image URL per camera.
 */
const ALERTCA_URL = 'https://services8.arcgis.com/X84q166Srnyl4JMV/arcgis/rest/services'
  + '/ALERTCalifornia_Camera_Feed/FeatureServer/0/query';

async function alertCaWebcams(b) {
  const raw = await cachedPersistent('cams:alertca', RETAIN['cameras.directories'], async () => {
    const url = new URL(ALERTCA_URL);
    url.searchParams.set('where', '1=1');
    url.searchParams.set('outFields',
      'cameraName,siteId,county,isActive,isOnline,cameraURL,imageURL,viewTime,positionPan,positionTilt');
    url.searchParams.set('f', 'json');
    url.searchParams.set('returnGeometry', 'true');
    url.searchParams.set('outSR', '4326');          // geometry comes back in WGS84
    url.searchParams.set('resultRecordCount', '2000');
    return grab(url, {}, { label: 'ALERTCalifornia', timeoutMs: 30000 });
  });

  if (raw?.error) throw new UpstreamError(502, `ALERTCalifornia: ${raw.error.message || 'query failed'}`);

  return (raw.features || []).map((f) => {
    const a = f.attributes || {};
    const lat = f.geometry?.y;
    const lon = f.geometry?.x;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return {
      source: 'alertca',
      id: `alertca:${a.siteId || a.OBJECTID}`,
      title: a.cameraName || 'ALERTCalifornia camera',
      lat, lon,
      place: a.county ? `${titleCase(a.county)} County, CA` : 'California',
      category: 'Wildfire detection',
      status: a.isOnline === 'online' && a.isActive === 'active' ? 'active' : (a.isOnline || 'unknown'),
      updated: a.viewTime || null,
      image: safeUrl(a.imageURL),
      embed: null,
      pan: a.positionPan ?? null,
      tilt: a.positionTilt ?? null,
      link: safeUrl(a.cameraURL) || 'https://cameras.alertcalifornia.org/',
    };
  }).filter((c) => c && inBox(b, c.lat, c.lon));
}

const titleCase = (s) => String(s).replace(/\b\w/g, (c) => c.toUpperCase());

/* --- Transport-agency cameras ---------------------------------------- */
// Keyless camera directories that road agencies publish themselves, each a
// whole-network list fetched once a fortnight ([cameras] directories) and
// asked only when the view touches the agency's area. The images are the
// agency's own, refreshed by the agency: the browser reloads them in place.
const boxTouches = (b, [s, w, n, e]) => !(n < b.south || s > b.north || e < b.west || w > b.east);

// Caltrans publishes one JSON file per district, D01 to D12.
const CALTRANS_AREA = [32.4, -124.6, 42.1, -114.0];
async function caltransWebcams(b) {
  if (!boxTouches(b, CALTRANS_AREA)) return [];
  const districts = Array.from({ length: 12 }, (_, i) => i + 1);
  const settled = await Promise.allSettled(districts.map((d) => {
    const dd = String(d).padStart(2, '0');
    return cachedPersistent(`cams:caltrans:d${dd}`, RETAIN['cameras.directories'], () =>
      grab(`https://cwwp2.dot.ca.gov/data/d${d}/cctv/cctvStatusD${dd}.json`, {}, { label: `Caltrans D${dd}`, timeoutMs: 30000 }));
  }));
  if (settled.every((r) => r.status === 'rejected')) throw settled[0].reason;
  const out = [];
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    for (const row of r.value?.data || []) {
      const c = row.cctv || {};
      const loc = c.location || {};
      const lat = Number(loc.latitude);
      const lon = Number(loc.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBox(b, lat, lon)) continue;
      const still = safeUrl(c.imageData?.static?.currentImageURL, { httpsOnly: true });
      if (!still) continue;
      out.push({
        source: 'caltrans',
        id: `caltrans:${loc.district}:${c.index}`,
        title: loc.locationName || 'Caltrans camera',
        lat, lon,
        place: [loc.nearbyPlace, loc.county ? `${loc.county} County` : null, 'CA'].filter(Boolean).join(', '),
        category: [loc.route, loc.direction ? `facing ${String(loc.direction).toLowerCase()}` : null].filter(Boolean).join(', ') || 'Highway',
        status: c.inService === 'true' ? 'active' : 'out of service',
        updated: null,
        image: still,
        // Most cameras also stream: the panel plays this, the still is its poster.
        hls: safeUrl(c.imageData?.streamingVideoURL, { httpsOnly: true }),
        embed: null,
        link: 'https://cwwp2.dot.ca.gov/vm/iframemap.htm',
      });
    }
  }
  return out;
}

// TfL JamCams: London's traffic cameras, a still and a short clip each.
const TFL_AREA = [51.2, -0.6, 51.75, 0.4];
async function tflWebcams(b) {
  if (!boxTouches(b, TFL_AREA)) return [];
  const list = await cachedPersistent('cams:tfl', RETAIN['cameras.directories'], () =>
    grab('https://api.tfl.gov.uk/Place/Type/JamCam', {}, { label: 'TfL JamCams', timeoutMs: 30000 }));
  return (Array.isArray(list) ? list : []).map((p) => {
    const lat = Number(p.lat);
    const lon = Number(p.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBox(b, lat, lon)) return null;
    const prop = (k) => (p.additionalProperties || []).find((a) => a.key === k)?.value;
    const still = safeUrl(prop('imageUrl'), { httpsOnly: true });
    if (!still) return null;
    return {
      source: 'tfl',
      id: `tfl:${p.id}`,
      title: p.commonName || 'TfL JamCam',
      lat, lon,
      place: 'London',
      category: prop('view') ? `Traffic, facing ${String(prop('view')).toLowerCase()}` : 'Traffic',
      status: prop('available') === 'false' ? 'unavailable' : 'active',
      updated: (p.additionalProperties || []).find((a) => a.key === 'imageUrl')?.modified || null,
      image: still,
      embed: null,
      link: 'https://tfl.gov.uk/traffic/status/',
    };
  }).filter(Boolean);
}

// Digitraffic (Fintraffic): Finland's road weather cameras, several presets
// (views) per station, each a JPEG at weathercam.digitraffic.fi/<preset>.jpg.
const DIGITRAFFIC_AREA = [59.3, 19.0, 70.2, 31.7];
async function digitrafficWebcams(b) {
  if (!boxTouches(b, DIGITRAFFIC_AREA)) return [];
  const raw = await cachedPersistent('cams:digitraffic', RETAIN['cameras.directories'], () =>
    grab('https://tie.digitraffic.fi/api/weathercam/v1/stations', {
      headers: { 'Digitraffic-User': 'OpenPanopticon' },
    }, { label: 'Digitraffic', timeoutMs: 30000 }));
  const out = [];
  for (const f of raw.features || []) {
    const [lon, lat] = f.geometry?.coordinates || [];
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBox(b, lat, lon)) continue;
    const p = f.properties || {};
    const presets = (p.presets || []).filter((x) => x.inCollection !== false && /^[A-Z]\d{7}$/.test(x.id || ''));
    presets.forEach((pr, i) => {
      out.push({
        source: 'digitraffic',
        id: `digitraffic:${pr.id}`,
        title: `${String(p.name || f.id).replace(/_/g, ' ')}${presets.length > 1 ? ` (view ${i + 1})` : ''}`,
        // Views of one station share a mast: spread them a few metres apart so each can be clicked.
        lat: lat + i * 0.00004, lon,
        place: 'Finland',
        category: 'Road weather',
        status: p.collectionStatus === 'GATHERING' ? 'active' : String(p.collectionStatus || 'unknown').toLowerCase(),
        updated: p.dataUpdatedTime || null,
        image: `https://weathercam.digitraffic.fi/${pr.id}.jpg`,
        embed: null,
        link: 'https://www.digitraffic.fi/en/road-traffic/',
      });
    });
  }
  return out;
}

// DriveBC: British Columbia's highway cameras.
const DRIVEBC_AREA = [48.2, -139.1, 60.1, -114.0];
async function driveBcWebcams(b) {
  if (!boxTouches(b, DRIVEBC_AREA)) return [];
  const list = await cachedPersistent('cams:drivebc', RETAIN['cameras.directories'], () =>
    grab('https://www.drivebc.ca/api/webcams/?format=json', {}, { label: 'DriveBC', timeoutMs: 30000 }));
  return (Array.isArray(list) ? list : list?.results || []).map((c) => {
    const [lon, lat] = c.location?.coordinates || [];
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBox(b, lat, lon)) return null;
    if (c.should_appear === false || !/^\d+$/.test(String(c.id))) return null;
    return {
      source: 'drivebc',
      id: `drivebc:${c.id}`,
      title: c.name || 'DriveBC camera',
      lat, lon,
      place: [c.region_name, 'BC'].filter(Boolean).join(', '),
      category: [c.highway_display ? `Hwy ${c.highway_display}` : null, c.orientation ? `facing ${c.orientation}` : null].filter(Boolean).join(', ') || 'Highway',
      status: c.is_on === false ? 'off' : c.marked_stale ? 'stale' : c.marked_delayed ? 'delayed' : 'active',
      updated: c.last_update_modified || null,
      description: c.caption || null,
      image: `https://www.drivebc.ca/images/${c.id}.jpg`,
      embed: null,
      link: `https://www.drivebc.ca/cameras/${c.id}`,
    };
  }).filter(Boolean);
}

/* --- Credited camera publishers -------------------------------------- */
// Publishers whose terms ask for a credit line. Every camera from one of
// them carries `publisher`, `credit` (the wording the publisher asks for)
// and `licence` ({ name, url }), set in webcams() from CAM_CREDITS by the
// record's creditKey, or for an OSIRIS camera by the host its picture comes
// from. The panel shows all three.
const CC_BY_4 = { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' };
const JP_PDL = { name: 'Public Data License 1.0', url: 'https://www.digital.go.jp/resources/open_data/public_data_license_v1.0' };
const LO_2 = { name: 'Licence Ouverte 2.0', url: 'https://www.data.gouv.fr/pages/legal/licences/etalab-2-0' };
const mlitBureau = (en, ja, site) => ({
  publisher: `${en} Regional Development Bureau, MLIT (Japan)`,
  credit: `出典：国土交通省${ja}地方整備局ホームページ`,
  licence: JP_PDL, site,
});
const CAM_CREDITS = {
  __proto__: null,
  digitraffic: { publisher: 'Fintraffic', credit: 'Source: Fintraffic / digitraffic.fi, license CC 4.0 BY',
    licence: CC_BY_4, site: 'https://www.digitraffic.fi/en/' },
  drivebc: { publisher: 'British Columbia Ministry of Transportation and Transit (DriveBC)',
    credit: 'Contains information licensed under the Open Government Licence – British Columbia.',
    licence: { name: 'Open Government Licence - British Columbia', url: 'https://www2.gov.bc.ca/gov/content/data/policy-standards/open-data/open-government-licence-bc' },
    site: 'https://www.drivebc.ca/' },
  hktd: { publisher: 'Transport Department, Hong Kong',
    credit: 'Source: Transport Department, Government of the Hong Kong Special Administrative Region, through DATA.GOV.HK. The Government of the HKSAR owns the intellectual property rights in this data and in all its copies.',
    licence: { name: 'DATA.GOV.HK Terms and Conditions', url: 'https://data.gov.hk/en/terms-and-conditions' },
    site: 'https://data.gov.hk/en-data/dataset/hk-td-tis_2-traffic-snapshot-images' },
  usgs: { publisher: 'U.S. Geological Survey', credit: 'Credit: U.S. Geological Survey',
    licence: { name: 'Public domain', url: 'https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits' },
    site: 'https://apps.usgs.gov/hivis/' },
  vegvesen: { publisher: 'Statens vegvesen',
    credit: 'Contains data under the Norwegian licence for Open Government data (NLOD) distributed by Statens vegvesen',
    licence: { name: 'NLOD 2.0', url: 'https://data.norge.no/nlod/en/2.0' }, site: 'https://dataut.vegvesen.no/dataset/webkamera' },
  'mlit-chubu': mlitBureau('Chubu', '中部', 'https://www.cbr.mlit.go.jp/'),
  'mlit-tohoku': mlitBureau('Tohoku', '東北', 'https://www.thr.mlit.go.jp/'),
  'mlit-kinki': mlitBureau('Kinki', '近畿', 'https://www.kkr.mlit.go.jp/'),
  'mlit-kanto': mlitBureau('Kanto', '関東', 'https://www.ktr.mlit.go.jp/'),
  'mlit-hokuriku': mlitBureau('Hokuriku', '北陸', 'https://www.hrr.mlit.go.jp/'),
  'mlit-chugoku': mlitBureau('Chugoku', '中国', 'https://www.cgr.mlit.go.jp/'),
  jma: { publisher: 'Japan Meteorological Agency', credit: '出典：気象庁ホームページ', licence: JP_PDL, site: 'https://www.jma.go.jp/' },
  phenocam: { publisher: 'PhenoCam Network', credit: 'Imagery provided by the PhenoCam Network', licence: CC_BY_4,
    site: 'https://phenocam.nau.edu/' },
  vegagerdin: { publisher: 'Icelandic Road and Coastal Administration (Vegagerðin)',
    credit: 'Icelandic Road and Coastal Administration (IRCA), road camera images, obtained live, CC BY 4.0',
    licence: CC_BY_4, site: 'https://www.vegagerdin.is/' },
  wra: { publisher: 'Water Resources Agency, Taiwan',
    credit: '經濟部水利署, river monitoring camera images. 此開放資料依政府資料開放授權條款 (Open Government Data License) 進行公眾釋出，使用者於遵守本條款各項規定之前提下，得利用之。',
    licence: { name: 'Open Government Data License 1.0', url: 'https://data.gov.tw/license' }, site: 'https://www.wra.gov.tw/' },
  madrid: { publisher: 'Ayuntamiento de Madrid', credit: 'Origen de los datos: Ayuntamiento de Madrid', licence: CC_BY_4,
    site: 'https://datos.madrid.es/dataset/202088-0-trafico-camaras' },
  toronto: { publisher: 'City of Toronto', credit: 'Contains information licensed under the Open Government Licence – Toronto.',
    licence: { name: 'Open Government Licence - Toronto', url: 'https://open.toronto.ca/open-data-licence/' },
    site: 'https://open.toronto.ca/dataset/traffic-cameras/' },
  sct: { publisher: 'Servei Català de Trànsit', credit: 'Font: Servei Català de Trànsit, Generalitat de Catalunya',
    licence: { name: 'Avís legal', url: 'https://web.gencat.cat/ca/avis-legal' }, site: 'https://transit.gencat.cat/' },
  tenerife: { publisher: 'Cabildo Insular de Tenerife',
    credit: 'Fuente: Cabildo Insular de Tenerife, Centro de Información de Carreteras',
    licence: { name: 'Aviso legal', url: 'https://www.tenerife.es/aviso-legal' }, site: 'https://cic.tenerife.es/' },
  vitoria: { publisher: 'Ayuntamiento de Vitoria-Gasteiz', credit: 'Fuente de los datos: Ayuntamiento de Vitoria-Gasteiz',
    licence: CC_BY_4, site: 'https://www.vitoria-gasteiz.org/j34-01w/catalogo/camaras_de_trafico_en_tiempo_real' },
  gipuzkoa: { publisher: 'Diputación Foral de Gipuzkoa', credit: 'Origen: www.gipuzkoa.eus',
    licence: { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' }, site: 'https://www.gipuzkoa.eus/' },
  aemet: { publisher: 'AEMET', credit: '© AEMET. Información elaborada por la Agencia Estatal de Meteorología',
    licence: { name: 'Nota legal', url: 'https://izana.aemet.es/nota-legal/' }, site: 'https://izana.aemet.es/' },
  lyon: { publisher: 'Métropole de Lyon', credit: 'Source : Métropole de Lyon, caméras web Criter, données en temps réel',
    licence: LO_2, site: 'https://data.grandlyon.com/portail/fr/jeux-de-donnees/cameras-web-criter-metropole-lyon/' },
  loireatl: { publisher: 'Département de Loire-Atlantique',
    credit: 'Source : Département de Loire-Atlantique, webcams du pont de Saint-Nazaire, données en temps réel',
    licence: LO_2, site: 'https://data.loire-atlantique.fr/' },
  geonet: { publisher: 'GeoNet (New Zealand)',
    credit: 'We acknowledge the New Zealand GeoNet programme and its sponsors NHC, Earth Sciences NZ, LINZ, NEMA and MBIE for providing images.',
    licence: { name: 'CC BY 3.0 NZ', url: 'https://creativecommons.org/licenses/by/3.0/nz/' }, site: 'https://www.geonet.org.nz/' },
  lta: { publisher: 'Land Transport Authority, Singapore',
    credit: 'Contains information from Traffic Images, accessed live from the Land Transport Authority through data.gov.sg, which is made available under the terms of the Singapore Open Data Licence version 1.0',
    licence: { name: 'Singapore Open Data Licence', url: 'https://data.gov.sg/open-data-licence' }, site: 'https://data.gov.sg/' },
};

// Sources whose every camera has the same publisher.
const CREDIT_BY_SOURCE = { __proto__: null, digitraffic: 'digitraffic', drivebc: 'drivebc' };
// OSIRIS cameras from a credited publisher, known by where the picture or
// its page lives.
const OSIRIS_CREDIT_HOSTS = [
  ['tdcctv.data.one.gov.hk', 'hktd'], ['vegagerdin.is', 'vegagerdin'], ['informo.madrid.es', 'madrid'],
  ['opendata.toronto.ca', 'toronto'], ['grandlyon.com', 'lyon'], ['images.data.gov.sg', 'lta'], ['lta.gov.sg', 'lta'],
];

/** The CAM_CREDITS key that a camera record falls under, or null. */
function creditKeyOf(c) {
  if (c.creditKey && CAM_CREDITS[c.creditKey]) return c.creditKey;
  if (CREDIT_BY_SOURCE[c.source]) return CREDIT_BY_SOURCE[c.source];
  if (c.source !== 'agency') return null;
  if (/^\/cams\/frame\?(.*&)?kind=singapore(&|$)/.test(c.image || '')) return 'lta';
  for (const u of [c.image, c.mjpeg, c.video, c.hls, c.link]) {
    if (typeof u !== 'string' || !/^https?:/.test(u)) continue;
    const hit = OSIRIS_CREDIT_HOSTS.find(([h]) => hostIn(u, [h]));
    if (hit) return hit[1];
  }
  return null;
}

/** The record with its publisher's credit and licence, when it has one. */
function withCredit(c) {
  const k = creditKeyOf(c);
  if (!k) return c;
  const cr = CAM_CREDITS[k];
  return { ...c, publisher: cr.publisher, credit: cr.credit, licence: cr.licence, publisherSite: cr.site };
}

/* --- USGS HIVIS: streamgage cameras ---------------------------------- */
// The National Imagery Management System lists every camera, keyless (a key
// only raises the rate limit), and keeps each one's newest frame at a fixed
// address, so the list can be held while the picture stays live.
const USGS_AREAS = [[17.5, -179.9, 71.6, -64.5], [13.2, 144.5, 13.8, 145.1]];
const USGS_NIMS = 'https://api.waterdata.usgs.gov/nims/v0/cameras';
const USGS_STALE_MS = 30 * 86400e3;

function normaliseUsgs(c, now = Date.now()) {
  if (!c || c.hideCam === true) return null;
  const lat = Number(c.lat);
  const lon = Number(c.lng);
  const id = String(c.camId || '');
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !/^[\w.-]{1,120}$/.test(id)) return null;
  const at = Date.parse(c.newestImageDT || '');
  if (Number.isFinite(at) && now - at > USGS_STALE_MS) return null;
  const dir = safeUrl(c.smallDir, { httpsOnly: true });
  if (!dir || !dir.endsWith('/')) return null;
  return {
    source: 'usgs',
    creditKey: 'usgs',
    id: `usgs:${id}`,
    title: clip(String(c.camName || id), 160),
    lat, lon,
    place: c.stateAbrv ? `${c.stateAbrv}, USA` : 'USA',
    category: 'Streamgage camera',
    status: Number.isFinite(at) && now - at < 86400e3 ? 'active' : 'no new picture today',
    updated: Number.isFinite(at) ? new Date(at).toISOString() : null,
    image: `${dir}${encodeURIComponent(id)}_newest.jpg`,
    embed: null,
    link: `https://apps.usgs.gov/hivis/camera/${encodeURIComponent(id)}`,
  };
}

async function usgsWebcams(b) {
  if (!USGS_AREAS.some((a) => boxTouches(b, a))) return [];
  const list = await cachedPersistent('cams:usgs:v1', RETAIN['cameras.agency'], async () => {
    const url = new URL(USGS_NIMS);
    url.searchParams.set('enabled', 'true');
    url.searchParams.set('returnFields', 'camId,camName,lat,lng,stateAbrv,newestImageDT,hideCam,smallDir');
    const raw = await grab(url, { headers: { Accept: 'application/json' } }, { label: 'USGS HIVIS', timeoutMs: 30000 });
    return (Array.isArray(raw) ? raw : []).map((c) => normaliseUsgs(c)).filter(Boolean);
  });
  return list.filter((c) => inBox(b, c.lat, c.lon));
}

/* --- GeoNet: New Zealand volcano cameras ----------------------------- */
// Eleven cameras, each with a fixed "latest" picture. Their positions are
// the mounts in GeoNet's own network metadata (github.com/GeoNet/delta,
// network/mounts.csv), so nothing is fetched to place them.
const GEONET_CAMS = [
  ['raoulisland', 'Rangitāhua/Raoul Island', -29.267332, -177.907235],
  ['tekaha', 'Whakaari/White Island from Te Kaha', -37.748423, 177.692166],
  ['whakatane', 'Whakaari/White Island from Whakatāne', -37.956903, 177.000764],
  ['tongariro', 'Tongariro from North', -38.974900, 175.694835],
  ['tongarirotemaaricrater', 'Tongariro Te Maari Crater', -39.094442, 175.641204],
  ['ruapehunorth', 'Ruapehu from North', -39.167320, 175.480550],
  ['ngauruhoe', 'Ngauruhoe from West', -39.167320, 175.480600],
  ['ruapehueast', 'Ruapehu from East', -39.296420, 175.766300],
  ['ngauruhoetongariro', 'Ngauruhoe & Tongariro from South East', -39.296420, 175.766350],
  ['ruapehusouth', 'Ruapehu from South', -39.384608, 175.470410],
  ['taranaki', 'Taranaki Maunga from New Plymouth', -39.062428, 174.073384],
];

async function geonetWebcams(b) {
  return GEONET_CAMS.filter(([, , lat, lon]) => inBox(b, lat, lon)).map(([slug, title, lat, lon]) => ({
    source: 'geonet',
    creditKey: 'geonet',
    id: `geonet:${slug}`,
    title,
    lat, lon,
    place: 'New Zealand',
    category: 'Volcano camera',
    status: 'listed',
    updated: null,
    image: `https://images.geonet.org.nz/volcano/cameras/latest/${slug}.jpg`,
    embed: null,
    link: `https://www.geonet.org.nz/volcano/cameras/${slug}`,
  }));
}

/* --- PhenoCam Network ------------------------------------------------- */
// Vegetation cameras worldwide, one list for the whole network. Only those
// marked active that sent a picture in the last week are kept; each has a
// fixed "latest" picture.
const PHENOCAM_API = 'https://phenocam.nau.edu/api/cameras/?format=json&limit=2000';
const PHENOCAM_FRESH_MS = 7 * 86400e3;

function normalisePhenocam(c, now = Date.now()) {
  const site = String(c?.Sitename || '');
  const lat = Number(c?.Lat);
  const lon = Number(c?.Lon);
  if (!/^[\w-]{1,80}$/.test(site) || !Number.isFinite(lat) || !Number.isFinite(lon) || c.active !== true) return null;
  const last = Date.parse(c.date_last || '');
  if (!Number.isFinite(last) || now - last > PHENOCAM_FRESH_MS) return null;
  const m = c.sitemetadata || {};
  return {
    source: 'phenocam',
    creditKey: 'phenocam',
    id: `phenocam:${site}`,
    title: clip(String(m.site_description || site), 160),
    lat, lon,
    place: null,
    category: 'Phenology camera',
    description: m.camera_orientation ? `Facing ${clip(String(m.camera_orientation), 20)}` : null,
    status: 'active',
    updated: c.date_last,
    image: `https://phenocam.nau.edu/data/latest/${site}.jpg`,
    embed: null,
    link: `https://phenocam.nau.edu/webcam/sites/${site}/`,
  };
}

async function phenocamWebcams(b) {
  const list = await cachedPersistent('cams:phenocam:v1', RETAIN['cameras.agency'], async () => {
    const out = [];
    let next = PHENOCAM_API;
    // The API names its next page with plain http; the same page over https.
    for (let page = 0; next && page < 5; page++) {
      const u = new URL(next);
      if (u.hostname !== 'phenocam.nau.edu') break;
      u.protocol = 'https:';
      const raw = await grab(u, { headers: { Accept: 'application/json' } }, { label: 'PhenoCam', timeoutMs: 30000 });
      for (const c of raw?.results || []) { const n = normalisePhenocam(c); if (n) out.push(n); }
      next = typeof raw?.next === 'string' ? raw.next : null;
    }
    return out;
  });
  return list.filter((c) => inBox(b, c.lat, c.lon));
}

/* --- Statens vegvesen: Norway's road cameras ------------------------- */
// The DATEX webcam publication needs a registration; the same cameras are
// open through Statens vegvesen's OGC map service as a WFS layer.
const VEGVESEN_AREA = [57.8, 4.0, 71.5, 31.5];
const VEGVESEN_WFS = 'https://ogckart-sn1.atlas.vegvesen.no/wfs?service=wfs&version=2.0.0&request=GetFeature'
  + '&typeNames=datex_3_1:CctvSimple&outputFormat=application/json&srsName=EPSG:4326';

function normaliseVegvesen(f) {
  const p = f?.properties || {};
  const [lon, lat] = f?.geometry?.coordinates || [];
  const id = String(p.cameraId || '');
  const image = safeUrl(p.stillImageUrl, { httpsOnly: true });
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !/^[\w-]{1,40}$/.test(id) || !image) return null;
  const ok = p['status.stillImageAvailability'] === 'videoOrImagesAvailable';
  return {
    source: 'vegvesen',
    creditKey: 'vegvesen',
    id: `vegvesen:${id}`,
    title: clip(String(p.description || id), 160),
    lat, lon,
    place: 'Norway',
    category: p.roadNumber ? `Road ${clip(String(p.roadNumber), 20)}` : 'Road camera',
    description: p.orientationDescription ? `Towards ${clip(String(p.orientationDescription), 80)}` : null,
    status: ok ? 'active' : 'camera fault',
    updated: p.lastUpdateTime || null,
    image,
    embed: null,
    link: 'https://www.vegvesen.no/trafikk/',
  };
}

async function vegvesenWebcams(b) {
  if (!boxTouches(b, VEGVESEN_AREA)) return [];
  const list = await cachedPersistent('cams:vegvesen:v1', RETAIN['cameras.agency'], async () => {
    const raw = await grab(VEGVESEN_WFS, { headers: { Accept: 'application/json' } }, { label: 'Statens vegvesen', timeoutMs: 30000 });
    return (raw?.features || []).map(normaliseVegvesen).filter(Boolean);
  });
  return list.filter((c) => inBox(b, c.lat, c.lon));
}

/* --- MLIT river cameras (川の防災情報, river.go.jp) -------------------- */
// MLIT's river portal lists the river cameras of every regional development
// bureau and of the prefectures and cities that share theirs. A national
// office has a five-digit owner code starting 2; ofcCd names its bureau.
// Those of the six bureaus whose credit is set get it; the rest are shown
// under the owner the portal names. OSIRIS reads the same portal without
// the owner, so its copy is left out (OSIRIS_COVERED_HOSTS).
const RIVER_AREA = [20, 122, 46, 154];
const RIVER_BASE = 'https://www.river.go.jp/kawabou/file/files';
const RIVER_PICTURE = /^https:\/\/cam\.river\.go\.jp\/cam\/now\/[\w-]+\.jpg$/;
const RIVER_BUREAUS = { __proto__: null, 82: 'mlit-tohoku', 83: 'mlit-kanto', 84: 'mlit-hokuriku', 85: 'mlit-chubu', 86: 'mlit-kinki', 87: 'mlit-chugoku' };
const tidyJa = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();

function normaliseRiverCam(row, town) {
  const id = row?.scamId;
  const { lat, lon } = row ?? {};
  const pic = row?.currProvUrl || row?.currentUrl || '';
  if (!Number.isInteger(id) || !Number.isFinite(lat) || !Number.isFinite(lon) || !RIVER_PICTURE.test(pic)) return null;
  const national = Number.isInteger(row.ownCd) && row.ownCd >= 20000 && row.ownCd < 30000;
  const place = tidyJa(row.name);
  const river = tidyJa(row.rvrNm);
  const owner = tidyJa(row.ownName) || null;
  return {
    source: 'mlitriver',
    creditKey: national ? RIVER_BUREAUS[row.ofcCd] || null : null,
    id: `mlit:${id}`,
    title: clip((river && !place.includes(river) ? `${river} ${place}` : place) || river || 'River camera', 160),
    lat, lon,
    place: town || 'Japan',
    category: owner ? clip(owner, 80) : 'River camera',
    status: 'listed',
    updated: null,
    image: pic,
    embed: null,
    link: 'https://www.river.go.jp/',
  };
}

async function riverCatalogue() {
  return cachedPersistent('cams:mlitriver:v1', RETAIN['cameras.agency'], async () => {
    const get = (path) => grab(`${RIVER_BASE}/${path}`, { headers: { Accept: 'application/json' } }, { label: 'river.go.jp', timeoutMs: 20000 });
    const [prefs, towns] = await Promise.all([get('map/pref/prefarea.json'), get('map/twn/twnarea.json').catch(() => null)]);
    const areas = (prefs?.prefs || []).map((p) => p.prefCd).filter(Number.isInteger);
    if (!areas.length) throw new UpstreamError(502, 'river.go.jp listed no areas');
    const townNames = new Map();
    for (const t of towns?.towns || []) if (t.twnCd != null && t.twnNm) townNames.set(t.twnCd, tidyJa(t.twnNm));
    const byId = new Map();
    let next = 0;
    let failed = 0;
    const worker = async () => {
      while (next < areas.length) {
        const area = areas[next++];
        try {
          const file = await get(`obslist/twninfo/obs/scam/${area}.json`);
          for (const t of file?.prefTwn || []) {
            for (const row of [...(t.cctv || []), ...(t.scam || [])]) {
              const cam = normaliseRiverCam(row, townNames.get(t.twnCd));
              if (cam && !byId.has(cam.id)) byId.set(cam.id, cam);
            }
          }
        } catch { failed++; }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    if (!byId.size) throw new UpstreamError(502, `river.go.jp returned no cameras (${failed} areas failed)`);
    return [...byId.values()];
  });
}

async function mlitRiverWebcams(b) {
  if (!boxTouches(b, RIVER_AREA)) return [];
  return (await riverCatalogue()).filter((c) => inBox(b, c.lat, c.lon));
}

/* --- JMA volcano cameras ---------------------------------------------- */
// The camera map's own GeoJSON gives every camera and its position. Each
// picture is a new file named for when it was taken, so /cams/frame reads
// the camera's page for the newest one and redirects there.
const JMA_AREA = [20, 122, 46, 154];
const JMA_BASE = 'https://www.data.jma.go.jp/vois/data/obs';

async function jmaWebcams(b) {
  if (!boxTouches(b, JMA_AREA)) return [];
  const list = await cachedPersistent('cams:jma:v1', RETAIN['cameras.directories'], async () => {
    const raw = await grab(`${JMA_BASE}/volcam/param/geojson/camicon.geojson`, {}, { label: 'JMA', timeoutMs: 20000 });
    return (raw?.features || []).map((f) => {
      const code = String(f?.properties?.code || '');
      const [lon, lat] = f?.geometry?.coordinates || [];
      if (!/^\d{3,6}$/.test(code) || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      return {
        source: 'jma',
        creditKey: 'jma',
        id: `jma:${code}`,
        title: clip(tidyJa(f.properties.name) || `Camera ${code}`, 160),
        lat, lon,
        place: 'Japan',
        category: 'Volcano monitoring camera',
        status: 'listed',
        updated: null,
        image: `/cams/frame?kind=jma&id=${code}`,
        embed: null,
        link: `${JMA_BASE}/volcam/volcam.php?VC=${code}`,
      };
    }).filter(Boolean);
  });
  return list.filter((c) => inBox(b, c.lat, c.lon));
}

/** The newest picture named on a JMA camera page, or null. */
function jmaNewestPicture(html) {
  let best = null;
  for (const m of String(html).matchAll(/camera\/(\w{1,40})\/(\d{14})\.jpg/g)) {
    if (!best || m[2] > best[2]) best = m;
  }
  return best ? `${JMA_BASE}/camera/${best[1]}/${best[2]}.jpg` : null;
}

/* --- Water Resources Agency, Taiwan ----------------------------------- */
// The agency's open-data API, as documented on data.gov.tw (dataset 36687).
// Its servers refuse many networks outside Taiwan, which then shows as this
// source's problem. Only https pictures are kept: the page cannot show http.
const WRA_AREA = [21.8, 119.3, 25.4, 122.1];
const WRA_API = 'https://opendata.wra.gov.tw/api/v2/f71b74eb-cbe5-42c6-8be5-7500450e7db0?format=JSON';
const wraPick = (o, ...keys) => { for (const k of keys) if (o?.[k] != null && o[k] !== '') return o[k]; return null; };

function normaliseWra(r) {
  const lat = Number(wraPick(r, 'latitude_4326', 'Latitude_4326', 'latitude'));
  const lon = Number(wraPick(r, 'longitude_4326', 'Longitude_4326', 'longitude'));
  const id = String(wraPick(r, 'cameraid', 'CameraID', 'cameraId') ?? '');
  const image = safeUrl(wraPick(r, 'imageurl', 'ImageURL', 'imageUrl'), { httpsOnly: true });
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !id || id.length > 60 || !image) return null;
  const station = wraPick(r, 'videosurveillancestationname', 'VideoSurveillanceStationName');
  const name = wraPick(r, 'cameraname', 'CameraName');
  return {
    source: 'wra',
    creditKey: 'wra',
    id: `wra:${id}`,
    title: clip(String([station, name].filter(Boolean).join(' ') || id), 160),
    lat, lon,
    place: clip(String(wraPick(r, 'countiesandcitieswherethemonitoringpointsarelocated', 'administrativedistrictwherethemonitoringpointislocated') || 'Taiwan'), 80),
    category: wraPick(r, 'basinname', 'BasinName') ? `River camera, ${clip(String(wraPick(r, 'basinname', 'BasinName')), 40)}` : 'River camera',
    status: wraPick(r, 'status', 'Status') != null ? clip(String(wraPick(r, 'status', 'Status')), 40) : 'listed',
    updated: null,
    image,
    embed: null,
    link: 'https://www.wra.gov.tw/',
  };
}

async function wraWebcams(b) {
  if (!boxTouches(b, WRA_AREA)) return [];
  const list = await cachedPersistent('cams:wra:v1', RETAIN['cameras.agency'], async () => {
    const raw = await grab(WRA_API, { headers: { Accept: 'application/json' } }, { label: 'Taiwan WRA', timeoutMs: 30000 });
    const rows = Array.isArray(raw) ? raw : (raw?.data || raw?.result || raw?.records || raw?.value || []);
    return (Array.isArray(rows) ? rows : []).map(normaliseWra).filter(Boolean);
  });
  return list.filter((c) => inBox(b, c.lat, c.lon));
}

/* --- Servei Català de Trànsit ----------------------------------------- */
// The traffic map's own WFS. It also carries Barcelona's, Andorra's and
// Terrassa's cameras, which are theirs to license: only SCT's are kept.
const SCT_AREA = [40.5, 0.15, 42.9, 3.35];
const SCT_WFS = 'https://mct.gencat.cat/sct-gis/wfs?service=WFS&version=1.0.0&request=GetFeature&maxFeatures=3000'
  + '&outputFormat=json&srsName=EPSG:4326&typeName=cite:mct2_v_cameres_data';

function normaliseSct(f) {
  const p = f?.properties || {};
  const [lon, lat] = f?.geometry?.coordinates || [];
  if (p.font !== 'SCT' || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isInteger(p.id_camera)) return null;
  let image = null;
  try {
    const u = new URL(String(p.url || ''), 'https://mct.gencat.cat/x/');
    if (u.hostname === 'mct.gencat.cat') { u.protocol = 'https:'; image = u.href; }
  } catch { /* not a URL */ }
  if (!image) return null;
  const road = p.codi_carretera ? clip(String(p.codi_carretera), 20) : null;
  return {
    source: 'sct',
    creditKey: 'sct',
    id: `sct:${p.id_camera}`,
    title: clip([road, p.nom_municipi].filter(Boolean).join(' – ') || `Camera ${p.id_camera}`, 160),
    lat, lon,
    place: 'Catalonia',
    category: road ? `${road}${p.pk != null ? `, km ${p.pk}` : ''}` : 'Road camera',
    status: 'listed',
    updated: null,
    image,
    embed: null,
    link: 'https://mct.gencat.cat/',
  };
}

async function sctWebcams(b) {
  if (!boxTouches(b, SCT_AREA)) return [];
  const list = await cachedPersistent('cams:sct:v1', RETAIN['cameras.agency'], async () => {
    const raw = await grab(SCT_WFS, {}, { label: 'Servei Català de Trànsit', timeoutMs: 30000 });
    return (raw?.features || []).map(normaliseSct).filter(Boolean);
  });
  return list.filter((c) => inBox(b, c.lat, c.lon));
}

/* --- Cabildo de Tenerife: road cameras -------------------------------- */
// The road information centre's map asks this for the camera layer. It
// answers in ISO-8859-1, so the bytes are read as such before parsing.
const TENERIFE_AREA = [27.95, -17.0, 28.65, -16.05];
const TENERIFE_CAMS = 'https://cic.tenerife.es/e-Traffic3/DataServer?ele=equ&type=1'
  + '&li=-17.0&ld=-16.0&ln=28.7&ls=27.9&zoom=12&adm=N&mapId=1&lang=es';

function normaliseTenerife(c) {
  const lat = Number(c?.realLat);
  const lon = Number(c?.realLon);
  const file = /data\/(camara-\d{1,10}-\d{1,10}\.jpg)/.exec(String(c?.paramsHtml || ''))?.[1];
  if (c?.enabled !== true || !Number.isFinite(lat) || !Number.isFinite(lon) || !file) return null;
  return {
    source: 'tenerife',
    creditKey: 'tenerife',
    id: `tenerife:${file.slice(7, -4)}`,
    title: clip(String(c.title || c.alia || 'Road camera').replace(/<[^>]*>/g, '').trim(), 160),
    lat, lon,
    place: 'Tenerife',
    category: 'Road camera',
    status: 'active',
    updated: null,
    image: `https://cic.tenerife.es/e-Traffic3/data/${file}`,
    embed: null,
    link: 'https://cic.tenerife.es/web3/index.html',
  };
}

async function tenerifeWebcams(b) {
  if (!boxTouches(b, TENERIFE_AREA)) return [];
  const list = await cachedPersistent('cams:tenerife:v1', RETAIN['cameras.agency'], async () => {
    const buf = await grab(TENERIFE_CAMS, {}, { as: 'buffer', label: 'Cabildo de Tenerife', timeoutMs: 30000 });
    let raw;
    try { raw = JSON.parse(buf.toString('latin1')); } catch { throw new UpstreamError(502, 'Cabildo de Tenerife returned malformed JSON'); }
    return (Array.isArray(raw) ? raw : []).map(normaliseTenerife).filter(Boolean);
  });
  return list.filter((c) => inBox(b, c.lat, c.lon));
}

/* --- Ayuntamiento de Vitoria-Gasteiz ---------------------------------- */
// The city's documented camera service: the list as GeoJSON, each picture
// from the same service. Names come as "Spanish#Basque".
const VITORIA_AREA = [42.78, -2.78, 42.92, -2.58];
const VITORIA_LIST = 'https://www.vitoria-gasteiz.org/c11-01w/cameras?action=list&format=GEOJSON';

function normaliseVitoria(f) {
  const p = f?.properties || {};
  const [lon, lat] = f?.geometry?.coordinates || [];
  const id = String(f?.id || '');
  const image = safeUrl(p.imagen, { httpsOnly: true });
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !/^[\w-]{1,40}$/.test(id) || !image || !hostIn(image, ['vitoria-gasteiz.org'])) return null;
  const [es, eu] = String(p.nombre || id).split('#');
  return {
    source: 'vitoria',
    creditKey: 'vitoria',
    id: `vitoria:${id}`,
    title: clip(es.trim() || id, 160),
    lat, lon,
    place: 'Vitoria-Gasteiz',
    category: 'Traffic camera',
    description: eu ? clip(eu.trim(), 160) : null,
    status: p.commStatusCode === 'Conectado' ? 'active' : clip(String(p.commStatusCode || 'unknown'), 40),
    updated: null,
    image,
    embed: null,
    link: 'https://www.vitoria-gasteiz.org/j34-01w/catalogo/camaras_de_trafico_en_tiempo_real',
  };
}

async function vitoriaWebcams(b) {
  if (!boxTouches(b, VITORIA_AREA)) return [];
  const list = await cachedPersistent('cams:vitoria:v1', RETAIN['cameras.agency'], async () => {
    const raw = await grab(VITORIA_LIST, {}, { label: 'Vitoria-Gasteiz', timeoutMs: 30000 });
    return (raw?.features || []).map(normaliseVitoria).filter(Boolean);
  });
  return list.filter((c) => inBox(b, c.lat, c.lon));
}

/* --- Diputación Foral de Gipuzkoa ------------------------------------- */
// The province publishes no camera list: its river-gauge cameras play in
// an https player and its beach cameras are HLS streams, each on a page of
// its own. Their positions are the place each is named for, looked up once
// in OpenStreetMap, so they are marked approximate.
const GIPUZKOA_RIVERS = [
  ['oiartzun', 'Oiartzun', 43.30273, -1.86091], ['lasarte', 'Lasarte', 43.26846, -2.01938],
  ['erenozu', 'Ereñozu', 43.24333, -1.94036], ['aizarnazabal', 'Aizarnazabal', 43.25579, -2.23630],
  ['altzola', 'Altzola', 43.23587, -2.39952], ['leitzaran', 'Leitzaran', 43.21537, -2.02189],
  ['belauntza', 'Belauntza', 43.13503, -2.05034], ['araxes', 'Araxes', 43.11201, -2.07227],
  ['alegia', 'Alegia', 43.10044, -2.09836], ['aitzu', 'Aitzu', 43.15035, -1.99640],
  ['sanprudentzio', 'San Prudentzio', 43.08221, -2.44728], ['onati', 'Oñati', 43.03285, -2.41371],
  ['ibaieder', 'Ibaieder', 43.18110, -2.26255], ['agauntza', 'Agauntza', 43.00067, -2.17829],
  ['amundarain', 'Amundarain', 43.04923, -2.16059], ['estanda', 'Estanda', 43.05262, -2.22492],
];
const GIPUZKOA_BEACHES = [
  ['hondarribia', 'hondarribia', 'Hondarribia beach', 43.38007, -1.79629],
  ['zurriola', 'zurriola', 'Zurriola beach, Donostia', 43.32675, -1.97289],
  ['kontxa', 'kontxa', 'La Concha beach, Donostia', 43.31770, -1.98637],
  ['ondarreta', 'ondarreta', 'Ondarreta beach, Donostia', 43.31692, -2.00285],
  ['orio', 'orio', 'Antilla beach, Orio', 43.28693, -2.12654],
  ['zarautz', 'zarautz', 'Zarautz beach', 43.29000, -2.16089],
  ['malkorbe', 'getaria', 'Malkorbe beach, Getaria', 43.30266, -2.20263],
  ['deba', 'deba', 'Deba beach', 43.29809, -2.35290],
  ['mutriku-kaia', 'mutrikukaia', 'Mutriku harbour beach', 43.30699, -2.38248],
  ['saturraran', 'saturraran', 'Saturraran beach, Mutriku', 43.32165, -2.41094],
];
const GIPUZKOA_AREA = [42.9, -2.62, 43.42, -1.72];

function gipuzkoaCameras() {
  const base = { source: 'gipuzkoa', creditKey: 'gipuzkoa', place: 'Gipuzkoa', status: 'listed', updated: null,
    image: null, embed: null, hls: null, placement: 'listed' };
  return [
    ...GIPUZKOA_RIVERS.map(([slug, name, lat, lon]) => ({ ...base,
      id: `gipuzkoa:river:${slug}`, title: `${name} river gauge`, lat, lon, category: 'River gauge camera',
      embed: `https://iariosweb.streamingipcam.com/player.html?stream=${slug}`,
      link: `https://www.gipuzkoa.eus/eu/web/obrahidraulikoak/${slug}` })),
    ...GIPUZKOA_BEACHES.map(([page, stream, title, lat, lon]) => ({ ...base,
      id: `gipuzkoa:beach:${page}`, title, lat, lon, category: 'Beach camera',
      hls: `https://58f14c0895a20.streamlock.net/camaramar/GIP_${stream}_169.stream/playlist.m3u8`,
      link: `https://www.gipuzkoa.eus/eu/web/hondartzak/web-kamerak/${page}` })),
  ];
}

async function gipuzkoaWebcams(b) {
  if (!boxTouches(b, GIPUZKOA_AREA)) return [];
  return gipuzkoaCameras().filter((c) => inBox(b, c.lat, c.lon));
}

/* --- AEMET: Izaña Atmospheric Research Centre ------------------------- */
// The observatory's sky and horizon cameras, at fixed addresses. All stand
// at the observatory; each marker is set a few tens of metres toward the
// way its camera looks, so every one can be picked on the map.
const IZANA = [28.3094, -16.4993];
const IZANA_CAMS = [
  ['sona_dia.jpg', 'All-sky camera (day, 07–19 UTC)', 0, 0],
  ['sona_noche.jpg', 'All-sky camera (night, 19–05 UTC)', 0.0002, 0],
  ['oromask1.png', 'Looking northwest', 0.0003, -0.0003],
  ['mascaraguimar.png', 'Looking southeast', -0.0003, 0.0003],
  ['anaga.jpg', 'Looking north', 0.0004, 0],
  ['mascarasouth.png', 'Looking south', -0.0004, 0],
  ['north.jpg', 'Looking northeast', 0.0003, 0.0003],
];

async function aemetWebcams(b) {
  return IZANA_CAMS.map(([file, view, dLat, dLon]) => ({
    source: 'aemet',
    creditKey: 'aemet',
    id: `aemet:izana:${file.replace(/\.\w+$/, '')}`,
    title: `Izaña Observatory – ${view}`,
    lat: IZANA[0] + dLat, lon: IZANA[1] + dLon,
    place: 'Tenerife',
    category: 'Atmospheric observatory camera',
    description: 'Markers are spread a few metres from the observatory so each can be picked.',
    status: 'listed',
    updated: null,
    image: `https://izana.aemet.es/wp-content/rtime/camaras/${file}`,
    embed: null,
    link: 'https://izana.aemet.es/webcams-real/',
  })).filter((c) => inBox(b, c.lat, c.lon));
}

/* --- Département de Loire-Atlantique ---------------------------------- */
// The Saint-Nazaire bridge and the Loire ferries. The open-data portal
// gives each picture a new address whenever it is replaced, so
// /cams/frame looks up the current one by file name.
const LOIREATL_DATASET = 'https://data.loire-atlantique.fr/api/explore/v2.1/catalog/datasets'
  + '/224400028_webcams-du-pont-de-saint-nazaire-et-des-bacs-de-loire-rt';
const LOIREATL_CAMS = [
  ['psn.jpg', 'Pont de Saint-Nazaire', 47.28305, -2.16884],
  ['indre1.jpg', 'Bac de Loire, Indre (view 1)', 47.19774, -1.67378],
  ['indre2.jpg', 'Bac de Loire, Indre (view 2)', 47.19794, -1.67358],
  ['coueron1.jpg', 'Bac de Loire, Couëron (view 1)', 47.20600, -1.75163],
  ['coueron2.jpg', 'Bac de Loire, Couëron (view 2)', 47.20620, -1.75143],
];

async function loireAtlWebcams(b) {
  return LOIREATL_CAMS.filter(([, , lat, lon]) => inBox(b, lat, lon)).map(([file, title, lat, lon]) => ({
    source: 'loireatl',
    creditKey: 'loireatl',
    id: `loireatl:${file.replace(/\.jpg$/, '')}`,
    title,
    lat, lon,
    place: 'Loire-Atlantique',
    category: file === 'psn.jpg' ? 'Bridge camera' : 'Ferry camera',
    status: 'listed',
    updated: null,
    image: `/cams/frame?kind=loireatl&id=${file.replace(/\.jpg$/, '')}`,
    embed: null,
    link: `${LOIREATL_DATASET.replace('/api/explore/v2.1/catalog/datasets/', '/explore/dataset/')}/`,
  }));
}

/** The current address of a Loire-Atlantique picture, by file name. */
async function loireAtlFrameUrl(name) {
  const raw = await cachedPersistent('cams:loireatl:files', 60_000, () =>
    grab(`${LOIREATL_DATASET}/records?limit=100`, {}, { label: 'Loire-Atlantique', timeoutMs: 15000 }));
  const hit = (raw?.results || []).find((r) => r?.file?.filename === `${name}.jpg`);
  const to = safeUrl(hit?.file?.url, { httpsOnly: true });
  return to && hostIn(to, ['data.loire-atlantique.fr']) ? to : null;
}

/* --- OSIRIS camera catalogue ----------------------------------------- */
// OSIRIS (MIT, github.com/simplifaisoul/osiris) keeps about a hundred
// adapters, one per road agency or camera publisher worldwide, and maps a
// view to the "regions" whose adapters cover it. vendor/osiris/cctv.cjs is
// those adapters compiled by utils/build-osiris-cctv.mjs, changed so every
// request leaves with OpenPanopticon's own User-Agent and no forged
// forwarding or Referer headers, and without its OpenCCTV adapter.
//
// What it returns is used only as far as a browser can use it straight from
// the operator: cameras OSIRIS could serve only through its own image relay
// (hotlink-protected, or plain http on an https-only page) are left out,
// and the four that need a server-side step are served by /cams/frame.
let osirisCctv = null;
try {
  osirisCctv = require('./vendor/osiris/cctv.cjs');
  globalThis.__OP_CCTV_UA = USER_AGENT;
} catch { /* not vendored: the source reports itself unavailable */ }
// Tests swap in a catalogue of their own: the vendored adapters reach real
// agencies, which the suite never calls.
function useOsirisCatalogue(m) { osirisCctv = m; }

// Hosts OSIRIS reaches only by sending the Referer of their own site, and
// cameras this layer already draws from the operator directly.
const OSIRIS_REFERER_HOSTS = ['stream.inmoves.nl', 'voyage.aprr.fr', 'etraffic.dgt.es', 'skylinewebcams.com'];
const OSIRIS_COVERED_HOSTS = ['jamcams.tfl.gov.uk', 'cwwp2.dot.ca.gov', 'drivebc.ca', 'webcams.nyctmc.org',
  'weathercam.digitraffic.fi', 'cameras.alertcalifornia.org', 'windy.com',
  // Read here with the owner and credit that OSIRIS's copy drops.
  'cam.river.go.jp', 'vitoria-gasteiz.org'];
const hostIn = (u, list) => {
  try { const h = new URL(u).hostname.toLowerCase(); return list.some((x) => h === x || h.endsWith(`.${x}`)); } catch { return false; }
};

/** An OSIRIS URL as one this server or the browser can load, or null. */
function osirisUrl(u, { httpsOnly = true } = {}) {
  if (typeof u !== 'string' || !u) return null;
  if (u.startsWith('/api/cctv/proxy?')) {
    const real = new URLSearchParams(u.split('?')[1]).get('url');
    if (!real || hostIn(real, OSIRIS_REFERER_HOSTS)) return null;
    return safeUrl(real, { httpsOnly: true });
  }
  const local = /^\/api\/cctv\/(texas\/snapshot|scotland\/picture|estonia|singapore)\?(.*)$/.exec(u);
  if (local) {
    const kind = local[1].split('/')[0];
    const q = new URLSearchParams(local[2]);
    q.set('kind', kind);
    return `/cams/frame?${q}`;
  }
  if (u.startsWith('/')) return null;
  if (hostIn(u, OSIRIS_REFERER_HOSTS)) return null;
  return safeUrl(u, { httpsOnly });
}

/** The video id of a YouTube watch, live, short or embed address, or null. */
function youtubeIdOf(u) {
  let p;
  try { p = new URL(u); } catch { return null; }
  const h = p.hostname.toLowerCase().replace(/^(www|m)\./, '');
  let id = null;
  if (h === 'youtu.be') id = p.pathname.slice(1);
  else if (h === 'youtube.com' || h === 'youtube-nocookie.com') {
    id = p.searchParams.get('v') || (/^\/(embed|live|shorts)\/([^/?#]+)/.exec(p.pathname) || [])[2] || null;
  }
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}

// Who publishes the pictures /cams/frame fetches.
const OSIRIS_FRAME_SITES = {
  __proto__: null,
  texas: 'https://its.txdot.gov/',
  scotland: 'https://trafficscotland.org/',
  estonia: 'https://tarktee.ee/',
  singapore: 'https://onemotoring.lta.gov.sg/',
};

function normaliseOsiris(c, region) {
  const lat = Number(c.lat);
  const lon = Number(c.lng ?? c.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon)) return null;
  const still = osirisUrl(c.feed_url);
  const stream = osirisUrl(c.stream_url);
  const kind = String(c.stream_type || '');
  // Matched anywhere in the address: TfL's stills live under an S3 path
  // named for the host, and relayed addresses carry the original encoded.
  const covered = (u) => {
    if (typeof u !== 'string') return false;
    let plain = u;
    try { plain = decodeURIComponent(u); } catch { /* keep as is */ }
    return OSIRIS_COVERED_HOSTS.some((h) => plain.includes(h));
  };
  if (covered(c.feed_url) || covered(c.stream_url)) return null;
  const rec = {
    source: 'agency',
    id: `osiris:${String(c.id).slice(0, 120)}`,
    title: clip(String(c.name || 'Camera'), 160),
    lat, lon,
    place: [c.city, c.country].filter(Boolean).join(', ') || null,
    category: c.source ? clip(String(c.source), 80) : null,
    status: 'listed',
    updated: null,
    image: null,
    mjpeg: null,
    video: null,
    hls: null,
    embed: null,
    link: safeUrl(c.external_url) || null,
    region,
  };
  if (still && kind === 'mjpeg') rec.mjpeg = still;
  else if (still) rec.image = still;
  // OSIRIS embeds YouTube live streams with autoplay. Here they play like
  // every other YouTube camera: the no-cookie player, loaded only on Play,
  // with the referrer YouTube requires (it answers "Error 153" without one).
  const ytId = youtubeIdOf(c.stream_url || '') || youtubeIdOf(c.external_url || '') || youtubeIdOf(c.feed_url || '');
  if (ytId) {
    rec.youtubeEmbed = `https://www.youtube-nocookie.com/embed/${ytId}`;
    rec.videoId = ytId;
    rec.image = rec.image || `https://i.ytimg.com/vi/${ytId}/hqdefault_live.jpg`;
    rec.link = `https://www.youtube.com/watch?v=${ytId}`;
    return rec;
  }
  if (stream) {
    if (kind === 'mp4') rec.video = stream;
    else if (kind === 'hls') rec.hls = stream;
    else if (kind === 'mjpeg') rec.mjpeg = rec.mjpeg || stream;
    else if (kind === 'iframe' && stream.startsWith('https:')) rec.embed = stream;
  }
  // Most adapters give no page for the camera: link the operator's own
  // site, from the address the picture comes from, so every camera can be
  // traced to who publishes it.
  if (!rec.link) {
    const local = /^\/cams\/frame\?/.test(rec.image || '') ? new URLSearchParams(rec.image.split('?')[1]).get('kind') : null;
    const feed = rec.image || rec.mjpeg || rec.video || rec.hls;
    if (local) rec.link = OSIRIS_FRAME_SITES[local] || null;
    else if (feed) { try { rec.link = `${new URL(feed).origin}/`; } catch { /* not absolute */ } }
  }
  // HLS alone does not play in most browsers without a player library this
  // app does not ship: such a camera is kept only if it can be opened.
  if (!rec.image && !rec.mjpeg && !rec.video && !rec.embed && !(rec.hls && rec.link)) {
    if (rec.hls) rec.link = rec.hls;
    else return null;
  }
  return rec;
}

/** One OSIRIS region's cameras, held for [cameras] agency. */
async function osirisRegion(region) {
  return cachedPersistent(`cams:osiris:v2:${region}`, RETAIN['cameras.agency'], async () => {
    const list = await osirisCctv.regionFetchers[region]();
    return (Array.isArray(list) ? list : []).map((c) => normaliseOsiris(c, region)).filter(Boolean);
  });
}

// A region slower than this is left out of the answer it was asked for, not
// abandoned: it keeps filling the cache and is there on the next look.
const OSIRIS_REGION_BUDGET_MS = 25_000;

async function osirisWebcams(b) {
  if (!osirisCctv) return [];
  const c = bboxCenter(b);
  const radiusKm = bboxRadiusKm(b);
  // The regions under the view's middle and its corners.
  const points = [[c.lat, c.lon], [b.south, b.west], [b.south, b.east], [b.north, b.west], [b.north, b.east]];
  const regions = [...new Set(points.flatMap(([la, lo]) => osirisCctv.regionsFor(la, lo, radiusKm)))]
    .filter((r) => typeof osirisCctv.regionFetchers[r] === 'function');
  const slow = [];
  const settled = await Promise.allSettled(regions.map((r) => Promise.race([
    osirisRegion(r),
    new Promise((_, reject) => setTimeout(() => { slow.push(r); reject(new Error('still loading')); }, OSIRIS_REGION_BUDGET_MS)),
  ])));
  const seen = new Set();
  const out = [];
  settled.forEach((s) => {
    if (s.status !== 'fulfilled') return;
    for (const cam of s.value) {
      if (seen.has(cam.id) || !inBox(b, cam.lat, cam.lon)) continue;
      seen.add(cam.id);
      out.push(cam);
    }
  });
  out.regions = regions;
  out.slow = slow;
  return out;
}

/**
 * /cams/frame: the four OSIRIS cameras whose picture takes a server step.
 * Texas serves base64 JPEGs inside JSON and Scotland inline JPEGs in a page;
 * Estonia and Singapore change each picture's address, so this redirects to
 * the current one. Outside /api/ because an <img> cannot send the app header.
 */
const camFrameCache = new Map();
async function serveCamFrame(req, res, url) {
  const q = url.searchParams;
  const kind = q.get('kind');
  const send = (status, body, type = 'text/plain') => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': status === 200 ? 'public, max-age=20' : 'no-store' });
    res.end(body);
  };
  // JMA and Loire-Atlantique rename each new picture: send the browser to
  // the current one, looked up at most once a minute per camera.
  if (kind === 'jma' || kind === 'loireatl') {
    const id = q.get('id') || '';
    if (!(kind === 'jma' ? /^\d{3,6}$/ : /^(psn|indre[12]|coueron[12])$/).test(id)) { send(400, 'bad id'); return; }
    const k = `${kind}:${id}`;
    let to = camFrameCache.get(k)?.until > Date.now() ? camFrameCache.get(k).to : null;
    try {
      if (!to) {
        to = kind === 'jma'
          ? jmaNewestPicture((await grab(`${JMA_BASE}/volcam/volcam.php?VC=${id}`, {}, { as: 'buffer', label: 'JMA', timeoutMs: 10000 })).toString('latin1'))
          : await loireAtlFrameUrl(id);
        to = safeUrl(to, { httpsOnly: true });
        if (to) camFrameCache.set(k, { to, until: Date.now() + 60_000 });
        if (camFrameCache.size > 500) camFrameCache.delete(camFrameCache.keys().next().value);
      }
    } catch { send(502, 'camera unavailable'); return; }
    if (!to) { send(404, 'no current picture'); return; }
    res.writeHead(302, { ...SECURITY_HEADERS, Location: to, 'Cache-Control': 'public, max-age=30' });
    res.end();
    return;
  }
  if (!osirisCctv) { send(404, 'not available'); return; }
  const key = `${kind}:${q.get('district') || ''}:${q.get('id') || q.get('sid') || ''}`;
  const hit = camFrameCache.get(key);
  if (hit && hit.until > Date.now()) { send(200, hit.buf, 'image/jpeg'); return; }
  try {
    if (kind === 'estonia' || kind === 'singapore') {
      const id = q.get('id') || '';
      if (!/^[\w-]{1,40}$/.test(id)) { send(400, 'bad id'); return; }
      const fn = kind === 'estonia' ? osirisCctv.estoniaFrameUrl : osirisCctv.singaporeFrameUrl;
      const to = safeUrl(await fn(id), { httpsOnly: true });
      if (!to) { send(404, 'no current picture'); return; }
      res.writeHead(302, { ...SECURITY_HEADERS, Location: to, 'Cache-Control': 'public, max-age=30' });
      res.end();
      return;
    }
    let buf = null;
    if (kind === 'texas') {
      const district = q.get('district') || '';
      const id = q.get('id') || '';
      if (!Object.hasOwn(osirisCctv.TEXAS_DISTRICTS, district) || !id.trim() || id.length > 256 || /[\x00-\x1f]/.test(id)) {
        send(400, 'bad camera'); return;
      }
      const data = await grab(`${osirisCctv.TXDOT_BASE}GetCctvSnapshotByIcdId?${new URLSearchParams({ districtCode: district, icdId: id })}`,
        {}, { label: 'TxDOT', timeoutMs: 8000 });
      if (typeof data?.snippet === 'string' && data.snippet.length < 8_000_000) buf = Buffer.from(data.snippet, 'base64');
    } else if (kind === 'scotland') {
      const sid = q.get('sid') || '';
      if (!/^\d{1,6}$/.test(sid)) { send(400, 'bad camera'); return; }
      buf = await osirisCctv.fetchScotlandPicture(sid);
    } else { send(400, 'unknown kind'); return; }
    // A JPEG, or nothing: whatever else came back is not shown.
    if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) { send(404, 'no current picture'); return; }
    camFrameCache.set(key, { buf, until: Date.now() + 20_000 });
    if (camFrameCache.size > 500) camFrameCache.delete(camFrameCache.keys().next().value);
    send(200, buf, 'image/jpeg');
  } catch {
    send(502, 'camera unavailable');
  }
}

/* --- YouTube live cameras -------------------------------------------- */
// 24/7 live streams that are cameras: towns, universities, ports, transport
// departments and enthusiasts publish hundreds on YouTube. Nobody keeps a list,
// so they are found three ways and checked by one filter:
//
//  1. Live streams whose owner set a location near the view (a geo search).
//  2. Live streams named for the place in view ("Cary live cam"), for the
//     many official channels that never set a location.
//  3. Every live stream on the channels in YOUTUBE_CAM_CHANNELS, wherever
//     they are, for the operators worth following whole.
//
// What was found is held a week ([cameras] youtube_live); whether each is
// still live is asked far more cheaply every half hour.

/** Words that make a live stream a camera, and ones that make it not one. */
const YT_CAM_WORDS = /\b(live ?cams?|web ?cams?|cams?|cameras?|live view|live feed|24\s*\/\s*7|ptz|traffic|skyline|harbou?r|port|marina|beach|pier|downtown|weather|tower|belltower|security|airport|railway|railcam|bird ?cam|wildlife|nest|river|lake)\b/i;
const YT_NOT_CAM = /\b(gameplay|gaming|minecraft|fortnite|roblox|valorant|podcast|radio|lo-?fi|music|playlist|dj set|sermon|worship|church service|holy mass|news live|breaking news|reaction|talk show|esports|asmr|study with me|tarot|giveaway|shopping)\b/i;
const YT_NOT_CAM_CATEGORIES = new Set(['10', '20']);   // Music, Gaming

/**
 * Is this live stream a camera? Words in the title or description are the
 * main signal; a stream that has run for more than half a day, or carries a
 * location, counts too.
 */
function looksLikeCamera(v) {
  const sn = v.snippet || {};
  if (sn.liveBroadcastContent !== 'live') return false;
  if (YT_NOT_CAM_CATEGORIES.has(String(sn.categoryId || ''))) return false;
  const text = `${sn.title || ''}\n${String(sn.description || '').slice(0, 400)}`;
  if (YT_NOT_CAM.test(sn.title || '')) return false;
  let score = 0;
  if (YT_CAM_WORDS.test(text)) score += 2;
  const started = Date.parse(v.liveStreamingDetails?.actualStartTime || '');
  if (Number.isFinite(started) && Date.now() - started > 12 * 3600e3) score += 1;
  if (Number.isFinite(Number(v.recordingDetails?.location?.latitude))) score += 1;
  return score >= 2;
}

// Nominatim asks for at most one request a second.
const nominatimGate = { chain: Promise.resolve(), last: 0, gapMs: 1100 };
function nominatimCall(url) {
  const run = nominatimGate.chain.then(async () => {
    const wait = nominatimGate.gapMs - (Date.now() - nominatimGate.last);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    nominatimGate.last = Date.now();
    return grab(url, { headers: { 'User-Agent': USER_AGENT } }, { label: 'Nominatim', timeoutMs: 15000 });
  });
  nominatimGate.chain = run.catch(() => {});
  return run;
}

/** The town or city at a point, with its own coordinates. */
async function placeAt(lat, lon) {
  return cachedPersistent(`ytlive:revgeo:${lat.toFixed(2)},${lon.toFixed(2)}`, RETAIN['places.geocode'], async () => {
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('lat', lat.toFixed(4));
    url.searchParams.set('lon', lon.toFixed(4));
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('zoom', '10');
    const r = await nominatimCall(url);
    const a = r?.address || {};
    const name = a.city || a.town || a.village || a.municipality || a.county || null;
    return name ? { name, lat: Number(r.lat), lon: Number(r.lon), state: a.state || null } : null;
  });
}

/** Up to five places a free-text name resolves to, best first. */
async function placeNamed(text) {
  const q = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (q.length < 3) return [];
  return cachedPersistent(`ytlive:geo2:${q.toLowerCase()}`, RETAIN['places.geocode'], async () => {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('q', q);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '5');
    const list = (await nominatimCall(url)) || [];
    return (Array.isArray(list) ? list : []).map((r) => ({
      name: String(r.name || ''), label: r.display_name || null, lat: Number(r.lat), lon: Number(r.lon),
    })).filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
  });
}

/** A stream title with the camera words taken out, as a place to look up. */
const CAM_WORDS_RE = /\b(live ?stream|live ?cam(era)?|web ?cam|live view|live feed|camera|cam|24\s*\/\s*7|live|hd|4k|ptz)\b/gi;
const placeFromTitle = (t) => String(t || '')
  .replace(CAM_WORDS_RE, ' ')
  .replace(/[|•·—–\-:()[\]"!]+/g, ' ').replace(/\s+/g, ' ').trim();

/** The title's parts between separators, each cleaned, then the whole. */
const titlePlaces = (t) => [...new Set([
  ...String(t || '').split(/\s[|•·—–\-:]\s|[|•·]|\s[—–]\s?/).map(placeFromTitle),
  placeFromTitle(t),
])].filter((x) => x.length >= 3);

const plainWords = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * A place for this text only when the match is near certain: the place the
 * geocoder found is itself named, word for word, in the text; no other
 * place of that name is far away (ambiguous names such as "Springfield" or
 * "Main Street" are refused); a one-word name only inside a searched
 * area; and, for a camera found by searching an area, it lies in it. A stream that names somewhere else ("Monterey
 * Bay Aquarium" found by searching Raleigh) is never moved to the search.
 */
async function confidentPlace(text, within) {
  const hits = await placeNamed(text).catch(() => []);
  const top = hits[0];
  if (!top) return null;
  const name = plainWords(top.name);
  if (name.length < 4 || !` ${plainWords(text)} `.includes(` ${name} `)) return null;
  // One word ("Shark", "Cary") is trusted only inside the searched area.
  if (!within && !name.includes(' ')) return null;
  const rival = hits.slice(1).some((h) => plainWords(h.name) === name
    && haversineKm(top.lat, top.lon, h.lat, h.lon) > 25);
  if (rival) return null;
  if (within && !inBox(within, top.lat, top.lon)) return null;
  return top;
}

const ytHeaders = () => ({ 'X-Goog-Api-Key': CFG.youtubeKey, Accept: 'application/json' });

/** search.list for live videos, as ids. */
async function ytLiveSearch(params, pages = 1) {
  const ids = [];
  let pageToken = '';
  for (let i = 0; i < pages; i++) {
    const url = new URL(`${YT_API}/search`);
    url.searchParams.set('part', 'id');
    url.searchParams.set('type', 'video');
    url.searchParams.set('eventType', 'live');
    url.searchParams.set('maxResults', '50');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const page = await grab(url, { headers: ytHeaders() }, { label: 'YouTube live search' });
    for (const it of page.items || []) {
      const id = it.id?.videoId;
      if (YT_ID.test(id || '') && !ids.includes(id)) ids.push(id);
    }
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }
  return ids;
}

/** videos.list with what deciding and drawing a camera needs. */
async function ytLiveDetails(ids, parts = 'snippet,liveStreamingDetails,recordingDetails') {
  const items = [];
  for (let i = 0; i < ids.length; i += 50) {
    const url = new URL(`${YT_API}/videos`);
    url.searchParams.set('part', parts);
    url.searchParams.set('id', ids.slice(i, i + 50).join(','));
    url.searchParams.set('maxResults', '50');
    const page = await grab(url, { headers: ytHeaders() }, { label: 'YouTube videos' });
    items.push(...(page.items || []));
  }
  return items;
}

/**
 * Where a camera is, or null to leave it off the map: its own location if
 * the owner set one, else a place its title or channel names that matches
 * beyond reasonable doubt (see confidentPlace). Being found by a search
 * about a town is never enough by itself: YouTube's search returns famous
 * streams from anywhere for "<town> live cam".
 */
async function placeCamera(v, { within = null, budget }) {
  const loc = v.recordingDetails?.location;
  const lat = Number(loc?.latitude);
  const lon = Number(loc?.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) return { lat, lon, placement: 'geotag' };
  for (const q of [...titlePlaces(v.snippet?.title), v.snippet?.channelTitle]) {
    if (budget.geocodes <= 0) break;
    if (!q || String(q).trim().length < 3) continue;
    budget.geocodes--;
    const hit = await confidentPlace(q, within);
    if (hit) return { lat: hit.lat, lon: hit.lon, placement: 'named', place: hit.label || hit.name };
  }
  return null;
}

function ytLiveRecord(v, at) {
  const sn = v.snippet || {};
  const th = sn.thumbnails || {};
  return {
    source: 'ytlive',
    id: `ytlive:${v.id}`,
    videoId: v.id,
    title: sn.title || 'YouTube live camera',
    channel: sn.channelTitle || null,
    channelLink: /^UC[\w-]{22}$/.test(sn.channelId || '') ? `https://www.youtube.com/channel/${sn.channelId}` : null,
    lat: at.lat, lon: at.lon,
    place: at.place || v.recordingDetails?.locationDescription || null,
    placement: at.placement,
    approximate: at.placement !== 'geotag',
    category: 'YouTube live',
    status: 'live',
    updated: v.liveStreamingDetails?.actualStartTime || null,
    image: safeUrl((th.high || th.medium || th.default || {}).url, { httpsOnly: true }),
    // Played only when asked to, like the YouTube layer: see WebcamLayer.
    embed: null,
    youtubeEmbed: `https://www.youtube-nocookie.com/embed/${v.id}`,
    link: `https://www.youtube.com/watch?v=${v.id}`,
  };
}

/** Live-camera video ids shown as cameras, so the YouTube layer can leave them out. */
const ytLiveShown = new Set();

/** Cameras found for one cell: the geo search and the place-name search. */
async function ytLiveCell(q) {
  return cachedPersistent(`cams:ytlive:v2:${q.key}`, RETAIN['cameras.youtube_live'], async () => {
    const c = bboxCenter(q);
    const radiusKm = Math.min(1000, Math.max(1, Math.ceil(bboxRadiusKm(q))));
    const geo = await ytLiveSearch({ location: `${c.lat.toFixed(5)},${c.lon.toFixed(5)}`, locationRadius: `${radiusKm}km` }, 2);
    const town = await placeAt(c.lat, c.lon).catch(() => null);
    const named = town
      ? await ytLiveSearch({ q: `${town.name} live cam|${town.name} webcam|${town.name} live view` }).catch(() => [])
      : [];
    const ids = [...new Set([...geo, ...named])];
    const items = (await ytLiveDetails(ids)).filter(looksLikeCamera);
    const budget = { geocodes: 12 };
    const cams = [];
    for (const v of items) {
      // Placed in this cell or not at all: a stream found here that names
      // somewhere else belongs to that place's own search.
      const at = await placeCamera(v, { within: q, budget });
      if (at && inBox(q, at.lat, at.lon)) cams.push(ytLiveRecord(v, at));
    }
    return { town: town?.name || null, found: ids.length, cams };
  });
}

/** Cameras on the listed channels, wherever they are. */
async function ytLiveChannels() {
  if (!CFG.ytCamChannels.length) return { cams: [] };
  return cachedPersistent(`cams:ytlive:channels:v2:${CFG.ytCamChannels.join(',')}`, RETAIN['cameras.youtube_live'], async () => {
    const ids = [];
    const problems = [];
    for (const ch of CFG.ytCamChannels) {
      try {
        let channelId = ch;
        if (ch.startsWith('@')) {
          const url = new URL(`${YT_API}/channels`);
          url.searchParams.set('part', 'id');
          url.searchParams.set('forHandle', ch);
          const r = await grab(url, { headers: ytHeaders() }, { label: 'YouTube channels' });
          channelId = r.items?.[0]?.id;
          if (!/^UC[\w-]{22}$/.test(channelId || '')) { problems.push(`${ch}: no such channel`); continue; }
        }
        for (const id of await ytLiveSearch({ channelId })) if (!ids.includes(id)) ids.push(id);
      } catch (e) { problems.push(`${ch}: ${e.message}`); }
    }
    // A listed channel is trusted to be cameras: only "is it live" is asked.
    const items = (await ytLiveDetails(ids)).filter((v) => v.snippet?.liveBroadcastContent === 'live');
    const budget = { geocodes: 25 };
    const cams = [];
    for (const v of items) {
      const at = await placeCamera(v, { budget });
      if (at) cams.push(ytLiveRecord(v, at));
    }
    return { cams, problems };
  });
}

/** Which of these videos are live right now, asked once per check period. */
async function ytStillLive(key, ids) {
  if (!ids.length) return new Set();
  const live = await cached(`ytlive:check:${key}`, RETAIN['cameras.youtube_live_check'], async () =>
    (await ytLiveDetails(ids, 'snippet')).filter((v) => v.snippet?.liveBroadcastContent === 'live').map((v) => v.id));
  return new Set(live);
}

async function ytLiveWebcams(b) {
  if (!CFG.youtubeKey) return [];
  const q = viewCell(b, 'ytlive');
  const [cell, chans] = await Promise.all([ytLiveCell(q), ytLiveChannels().catch(() => ({ cams: [] }))]);
  const byId = new Map();
  for (const c of [...(chans.cams || []), ...(cell.cams || [])]) {
    if (inBox(b, c.lat, c.lon) && !byId.has(c.videoId)) byId.set(c.videoId, c);
  }
  const ids = [...byId.keys()].sort();
  const live = await ytStillLive(`${q.key}:${ids.join(',')}`, ids);
  const cams = [...byId.values()].filter((c) => live.has(c.videoId));
  for (const c of cams) ytLiveShown.add(c.videoId);
  if (ytLiveShown.size > 5000) ytLiveShown.clear();
  return cams;
}

async function webcams({ bbox }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  const named = [
    ['windy', windyWebcams], ['nycdot', nycWebcams],
    ['openwebcamdb', owcdbWebcams], ['alertca', alertCaWebcams],
    ['ytlive', ytLiveWebcams],
    ['caltrans', caltransWebcams], ['tfl', tflWebcams],
    ['digitraffic', digitrafficWebcams], ['drivebc', driveBcWebcams],
    ['usgs', usgsWebcams], ['geonet', geonetWebcams], ['phenocam', phenocamWebcams],
    ['vegvesen', vegvesenWebcams], ['mlitriver', mlitRiverWebcams], ['jma', jmaWebcams],
    ['wra', wraWebcams], ['sct', sctWebcams], ['tenerife', tenerifeWebcams],
    ['vitoria', vitoriaWebcams], ['gipuzkoa', gipuzkoaWebcams], ['aemet', aemetWebcams],
    ['loireatl', loireAtlWebcams],
    ['agency', osirisWebcams],
  ];
  const results = await Promise.allSettled(named.map(([, fn]) => fn(b)));

  const cams = [];
  const problems = {};
  const bySource = {};
  const truncated = [];
  results.forEach((r, i) => {
    const name = named[i][0];
    if (r.status === 'fulfilled') {
      bySource[name] = r.value.length;
      cams.push(...r.value.map(withCredit));
      if (r.value.truncated) truncated.push(name);
    } else problems[name] = r.reason?.message || String(r.reason);
  });

  return {
    count: cams.length,
    bySource,
    truncated,
    windyConfigured: !!CFG.windyKey,
    youtubeLiveConfigured: !!CFG.youtubeKey,
    owcdbConfigured: !!CFG.owcdbKey,
    problems,
    webcams: cams,
  };
}

// ---------------------------------------------------------------------------
// YOUTUBE — geotagged uploads near the view
// ---------------------------------------------------------------------------
//
// The search mattw.io/youtube-geofind runs: YouTube Data API search.list
// with a location and radius, newest first, limited to recent uploads, then
// videos.list for the recording coordinates that search.list leaves out.
// Only videos their uploaders geotagged come back, and the tag is whatever
// the uploader typed, so the pin is a claim rather than a measurement.

const YT_API = 'https://www.googleapis.com/youtube/v3';
// Pages of 50 per search, as geofind defaults to. Each page is 100 quota
// units; the videos.list lookups behind them are 1 unit per 50.
const YT_PAGES = 3;
const YT_ID = /^[\w-]{11}$/;

/** The parts of a videos.list item worth keeping on disk. */
function slimYoutubeVideo(v) {
  const sn = v.snippet || {};
  const loc = v.recordingDetails?.location || {};
  const th = sn.thumbnails || {};
  return {
    id: v.id,
    title: sn.title || null,
    channel: sn.channelTitle || null,
    channelId: sn.channelId || null,
    published: sn.publishedAt || null,
    description: sn.description ? clip(String(sn.description), 600) : null,
    live: sn.liveBroadcastContent || 'none',
    thumb: (th.medium || th.high || th.default || {}).url || null,
    lat: Number(loc.latitude), lon: Number(loc.longitude),
    place: v.recordingDetails?.locationDescription || null,
    recorded: v.recordingDetails?.recordingDate || null,
    duration: v.contentDetails?.duration || null,
    views: v.statistics?.viewCount != null ? Number(v.statistics.viewCount) : null,
    likes: v.statistics?.likeCount != null ? Number(v.statistics.likeCount) : null,
    comments: v.statistics?.commentCount != null ? Number(v.statistics.commentCount) : null,
  };
}

async function youtubeVideos({ bbox }) {
  const raw_b = parseBbox(bbox);
  if (!raw_b) throw new UpstreamError(400, 'bbox required as south,west,north,east');
  const windowMs = RETAIN['youtube.window'];
  const base = { configured: !!CFG.youtubeKey, window: RETAIN_TEXT['youtube.window'] };
  if (!CFG.youtubeKey) return { ...base, count: 0, videos: [] };

  const b = viewCell(raw_b, 'youtube');
  // The window is part of the question, so a changed window is a new search
  // rather than a week of answers to the old one.
  const key = `yt:v1:${windowMs}:${b.key}`;
  const raw = await cachedPersistent(key, RETAIN['youtube.videos'], async () => {
    const c = bboxCenter(b);
    // Half the diagonal, so the circle covers the corners of the cell box.
    const dLat = (b.north - b.south) / 2 * 111.32;
    const dLon = (b.east - b.west) / 2 * 111.32 * Math.cos(c.lat * Math.PI / 180);
    const radiusKm = Math.min(1000, Math.max(1, Math.ceil(Math.hypot(dLat, dLon))));
    const after = new Date(Date.now() - windowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    // The key travels as a header, so it is never part of a URL that could
    // end up in a log or an error message.
    const headers = { 'X-Goog-Api-Key': CFG.youtubeKey, Accept: 'application/json' };

    const ids = [];
    let pageToken = '';
    for (let i = 0; i < YT_PAGES; i++) {
      const url = new URL(`${YT_API}/search`);
      url.searchParams.set('part', 'id');
      url.searchParams.set('type', 'video');
      url.searchParams.set('location', `${c.lat.toFixed(5)},${c.lon.toFixed(5)}`);
      url.searchParams.set('locationRadius', `${radiusKm}km`);
      url.searchParams.set('publishedAfter', after);
      url.searchParams.set('order', 'date');
      url.searchParams.set('maxResults', '50');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const page = await grab(url, { headers }, { label: 'YouTube search' });
      for (const it of page.items || []) {
        const id = it.id?.videoId;
        if (YT_ID.test(id || '') && !ids.includes(id)) ids.push(id);
      }
      pageToken = page.nextPageToken;
      if (!pageToken) break;
    }

    const items = [];
    for (let i = 0; i < ids.length; i += 50) {
      const url = new URL(`${YT_API}/videos`);
      url.searchParams.set('part', 'snippet,recordingDetails,statistics,contentDetails');
      url.searchParams.set('id', ids.slice(i, i + 50).join(','));
      url.searchParams.set('maxResults', '50');
      const page = await grab(url, { headers }, { label: 'YouTube videos' });
      items.push(...(page.items || []).map(slimYoutubeVideo));
    }
    return { fetchedAt: new Date().toISOString(), after, radiusKm, found: ids.length, items };
  });

  const videos = (raw.items || [])
    .filter((v) => YT_ID.test(v.id || '') && Number.isFinite(v.lat) && Number.isFinite(v.lon))
    // A live camera already drawn under Public cameras is not drawn twice.
    .filter((v) => !ytLiveShown.has(v.id))
    .map((v) => ({
      source: 'youtube',
      id: `yt:${v.id}`,
      videoId: v.id,
      title: v.title,
      channel: v.channel,
      published: v.published,
      recorded: v.recorded,
      description: v.description,
      live: v.live,
      duration: v.duration,
      views: v.views, likes: v.likes, comments: v.comments,
      lat: v.lat, lon: v.lon,
      place: v.place,
      thumb: safeUrl(v.thumb, { httpsOnly: true }),
      link: `https://www.youtube.com/watch?v=${v.id}`,
      channelLink: /^[\w-]+$/.test(v.channelId || '') ? `https://www.youtube.com/channel/${v.channelId}` : null,
      // youtube-nocookie: the player sets no tracking cookies until it is played.
      embed: `https://www.youtube-nocookie.com/embed/${v.id}`,
    }));

  return {
    ...base,
    count: videos.length,
    found: raw.found ?? videos.length,
    after: raw.after,
    fetchedAt: raw.fetchedAt,
    radiusKm: raw.radiusKm,
    videos,
  };
}

// ---------------------------------------------------------------------------
// SITUATIONAL AWARENESS — live hazard and disaster events
//
// Five independent feeds normalised into one record shape. Each is fetched
// and cached separately so a single upstream outage degrades one source
// rather than the whole layer.
//
// Note on RSOE EDIS (rsoe-edis.org): its event feed is an enterprise product
// (GeoJSON API, €4,000/year at time of writing) with no free tier. If you
// license it, set EDIS_API_URL and EDIS_API_KEY in .env and the `edis`
// source below will fetch and normalise it alongside the rest.
// ---------------------------------------------------------------------------

const SEVERITY_RANK = { __proto__: null, red: 3, orange: 2, green: 1, info: 0 };

const EVENT_SOURCES = {
  gdacs: { label: 'GDACS alerts', color: '#ff2d55', note: 'Global Disaster Alert & Coordination System — EU JRC / UN.' },
  eonet: { label: 'NASA EONET', color: '#ff9f1c', note: 'Natural event tracker: storms, fires, ice, volcanoes.' },
  usgs:  { label: 'USGS quakes', color: '#f72585', note: 'Every earthquake reported in the last 24 hours.' },
  nws:   { label: 'NWS alerts', color: '#4cc9f0', note: 'US watches, warnings and advisories. Only ~15% carry polygons.' },
  firms: { label: 'NASA FIRMS fires', color: '#ff6b35', note: 'VIIRS active-fire detections. Needs FIRMS_MAP_KEY.' },
  edis:  { label: 'RSOE EDIS', color: '#c77dff', note: 'Enterprise feed — needs EDIS_API_URL + EDIS_API_KEY.' },
  emsc:  { label: 'EMSC quakes', color: '#e5383b', note: 'Euro-Mediterranean Seismological Centre, last 24 hours. Better coverage than USGS outside the Americas; a quake both report is drawn once.' },
  tfr:   { label: 'FAA flight restrictions', color: '#ffd60a', note: 'Active US TFRs (VIP, security, hazards, space operations) as their published boundaries.' },
  meteoalarm: { label: 'MeteoAlarm warnings', color: '#90e0ef', note: 'Official weather warnings from ~38 European met services. Warnings published without a shape are grouped per country.' },
  cems:  { label: 'Copernicus EMS', color: '#80ffdb', note: 'Copernicus Emergency Management rapid-mapping activations, with their mapped extent.' },
  odin:  { label: 'Power outages (ODIN)', color: '#ffbe0b', note: 'US electricity outages by county, from utilities reporting to DOE/ORNL\'s Outage Data Initiative. Graded by the share of customers out.' },
  acled: { label: 'ACLED conflict', color: '#e63946', note: 'Coded political violence and protest events, last 30 days. Needs ACLED_EMAIL + ACLED_PASSWORD (free account); updated weekly, and research-tier accounts lag by a year.' },
};

/** Sources drawn when nothing else has been chosen. */
const EVENT_DEFAULTS = ['gdacs', 'eonet', 'usgs', 'nws', 'emsc', 'tfr', 'meteoalarm', 'cems', 'odin', 'acled'];

/** GDACS event-type codes → readable names. */
const GDACS_TYPES = {
  __proto__: null,
  EQ: 'Earthquake', TC: 'Tropical cyclone', FL: 'Flood',
  VO: 'Volcano', DR: 'Drought', WF: 'Wildfire', TS: 'Tsunami',
};

const inBox = (b, lat, lon) =>
  lat >= b.south && lat <= b.north && lon >= b.west && lon <= b.east;

/* --- GDACS ---------------------------------------------------------- */
async function gdacsEvents(b) {
  const day = 86400_000;
  const to = new Date();
  const from = new Date(to.getTime() - 30 * day);
  const iso = (d) => d.toISOString().slice(0, 10);

  const url = new URL('https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH');
  url.searchParams.set('fromDate', iso(from));
  url.searchParams.set('toDate', iso(to));
  url.searchParams.set('alertlevel', 'Green;Orange;Red');

  const raw = await cached('ev:gdacs', RETAIN['current.events'], () =>
    grab(url, {}, { label: 'GDACS', timeoutMs: 30000 }));

  return (raw.features || []).map((f) => {
    const [lon, lat] = f.geometry?.coordinates || [];
    if (lat == null || lon == null) return null;
    const p = f.properties || {};
    const sev = p.severitydata || {};
    return {
      source: 'gdacs',
      id: `gdacs:${p.eventtype}:${p.eventid}:${p.episodeid}`,
      title: p.name || p.description || GDACS_TYPES[p.eventtype] || 'Event',
      kind: GDACS_TYPES[p.eventtype] || p.eventtype,
      lat, lon,
      severity: String(p.alertlevel || 'info').toLowerCase(),
      severityLabel: `${p.alertlevel} alert`,
      magnitude: sev.severity ?? null,
      magnitudeUnit: sev.severityunit || null,
      magnitudeText: sev.severitytext || null,
      country: p.country || null,
      time: p.fromdate || null,
      endTime: p.todate || null,
      description: p.htmldescription ? String(p.htmldescription).replace(/<[^>]*>/g, '') : null,
      url: safeUrl(p.url?.report),
      polygon: null,
    };
  }).filter((e) => e && inBox(b, e.lat, e.lon));
}

/* --- NASA EONET ------------------------------------------------------ */
async function eonetEvents(view) {
  const b = viewCell(view, 'events');
  const url = new URL('https://eonet.gsfc.nasa.gov/api/v3/events/geojson');
  url.searchParams.set('status', 'open');
  url.searchParams.set('days', '60');
  // EONET's bbox order is min-lon, max-lat, max-lon, min-lat.
  url.searchParams.set('bbox', `${b.west},${b.north},${b.east},${b.south}`);

  const key = `ev:eonet:${b.key}`;
  const raw = await cached(key, RETAIN['current.events'], () =>
    grab(url, {}, { label: 'EONET', timeoutMs: 25000 }));

  return (raw.features || []).map((f) => {
    const p = f.properties || {};
    let lat, lon, polygon = null;
    if (f.geometry?.type === 'Point') {
      [lon, lat] = f.geometry.coordinates;
    } else if (f.geometry?.type === 'Polygon') {
      polygon = f.geometry.coordinates[0];
      const n = polygon.length || 1;
      lon = polygon.reduce((s, c) => s + c[0], 0) / n;
      lat = polygon.reduce((s, c) => s + c[1], 0) / n;
    } else return null;
    if (lat == null || lon == null) return null;

    return {
      source: 'eonet',
      id: `eonet:${p.id}`,
      title: p.title,
      kind: p.categories?.[0]?.title || 'Natural event',
      lat, lon,
      severity: 'orange',
      severityLabel: 'Active event',
      magnitude: p.magnitudeValue ?? null,
      magnitudeUnit: p.magnitudeUnit || null,
      magnitudeText: p.magnitudeValue ? `${p.magnitudeValue} ${p.magnitudeUnit || ''}`.trim() : null,
      country: null,
      time: p.date || null,
      endTime: p.closed || null,
      description: p.description || null,
      url: safeUrl(p.sources?.[0]?.url) || `https://eonet.gsfc.nasa.gov/api/v3/events/${encodeURIComponent(p.id)}`,
      polygon,
    };
  }).filter(Boolean);
}

/* --- USGS ------------------------------------------------------------ */
async function usgsEvents(b) {
  const raw = await cached('ev:usgs', RETAIN['current.events'], () =>
    grab('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson',
      {}, { label: 'USGS', timeoutMs: 25000 }));

  return (raw.features || []).map((f) => {
    const [lon, lat, depth] = f.geometry?.coordinates || [];
    if (lat == null || lon == null) return null;
    const p = f.properties || {};
    const m = p.mag ?? 0;
    return {
      source: 'usgs',
      id: `usgs:${f.id}`,
      title: p.title || `M ${m} earthquake`,
      kind: 'Earthquake',
      lat, lon,
      severity: m >= 6 ? 'red' : m >= 4.5 ? 'orange' : 'green',
      severityLabel: `M ${m}`,
      magnitude: m,
      magnitudeUnit: 'M',
      magnitudeText: `M ${m}, depth ${depth != null ? depth.toFixed(0) : '?'} km`,
      country: p.place || null,
      time: p.time ? new Date(p.time).toISOString() : null,
      endTime: null,
      description: [p.place, p.felt ? `${p.felt} felt reports` : null,
        p.tsunami ? 'TSUNAMI FLAG SET' : null].filter(Boolean).join(' · '),
      url: safeUrl(p.url),
      polygon: null,
      depthKm: depth ?? null,
    };
  }).filter((e) => e && inBox(b, e.lat, e.lon));
}

/* --- NWS ------------------------------------------------------------- */
const NWS_SEVERITY = { __proto__: null, Extreme: 'red', Severe: 'red', Moderate: 'orange', Minor: 'green', Unknown: 'info' };

async function nwsEvents(b) {
  const url = new URL('https://api.weather.gov/alerts/active');
  url.searchParams.set('status', 'actual');
  url.searchParams.set('message_type', 'alert');

  const raw = await cached('ev:nws', RETAIN['current.events'], () =>
    grab(url, {
      headers: {
        Accept: 'application/geo+json',
        'User-Agent': USER_AGENT,
      },
    }, { label: 'NWS', timeoutMs: 25000 }));

  // Roughly 85% of active alerts reference forecast zones rather than
  // carrying a polygon. Resolving each zone would be hundreds of extra
  // requests, so zone-only alerts are counted but not drawn.
  let zoneOnly = 0;
  const events = (raw.features || []).map((f) => {
    const p = f.properties || {};
    if (!f.geometry) { zoneOnly++; return null; }

    let ring = null;
    if (f.geometry.type === 'Polygon') ring = f.geometry.coordinates[0];
    else if (f.geometry.type === 'MultiPolygon') ring = f.geometry.coordinates[0]?.[0];
    if (!ring?.length) return null;

    const n = ring.length;
    const lon = ring.reduce((s, c) => s + c[0], 0) / n;
    const lat = ring.reduce((s, c) => s + c[1], 0) / n;

    return {
      source: 'nws',
      id: `nws:${p.id}`,
      title: p.event || 'Weather alert',
      kind: p.event || 'Weather alert',
      lat, lon,
      severity: NWS_SEVERITY[p.severity] || 'info',
      severityLabel: `${p.severity || 'Unknown'} · ${p.urgency || ''}`.trim(),
      magnitude: null,
      magnitudeUnit: null,
      magnitudeText: p.certainty ? `Certainty: ${p.certainty}` : null,
      country: p.areaDesc || null,
      time: p.onset || p.effective || p.sent || null,
      endTime: p.ends || p.expires || null,
      description: p.headline || (p.description || '').slice(0, 500) || null,
      instruction: p.instruction || null,
      url: safeUrl(p['@id']),
      polygon: ring,
    };
  }).filter((e) => e && inBox(b, e.lat, e.lon));

  events.zoneOnly = zoneOnly;
  return events;
}

/* --- NASA FIRMS ------------------------------------------------------ */
function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const head = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(head.map((h, i) => [h, (cells[i] ?? '').trim()]));
  });
}

async function firmsEvents(view) {
  if (!CFG.firmsKey) return [];
  const b = viewCell(view, 'events');
  const area = `${b.west.toFixed(3)},${b.south.toFixed(3)},${b.east.toFixed(3)},${b.north.toFixed(3)}`;
  const url = `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${encodeURIComponent(CFG.firmsKey)}`
    + `/VIIRS_SNPP_NRT/${area}/2`;

  const text = await cached(`ev:firms:${area}`, RETAIN['current.events'], () =>
    grab(url, {}, { as: 'text', label: 'FIRMS', timeoutMs: 30000 }));

  if (/Invalid|error/i.test(text.slice(0, 120)) && !text.includes('latitude')) {
    throw new UpstreamError(502, `FIRMS rejected the request: ${text.slice(0, 120)}`);
  }

  return parseCsv(text).map((r, i) => {
    const lat = Number(r.latitude), lon = Number(r.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const conf = (r.confidence || '').toLowerCase();
    const frp = Number(r.frp);
    return {
      source: 'firms',
      id: `firms:${r.acq_date}:${r.acq_time}:${i}`,
      title: `Fire detection${frp ? ` · ${frp.toFixed(1)} MW` : ''}`,
      kind: 'Active fire',
      lat, lon,
      severity: conf === 'h' || conf === 'high' ? 'red'
        : conf === 'n' || conf === 'nominal' ? 'orange' : 'green',
      severityLabel: `Confidence: ${conf || 'unknown'}`,
      magnitude: Number.isFinite(frp) ? frp : null,
      magnitudeUnit: 'MW',
      magnitudeText: [
        Number.isFinite(frp) ? `Radiative power ${frp.toFixed(1)} MW` : null,
        r.bright_ti4 ? `Brightness ${r.bright_ti4} K` : null,
      ].filter(Boolean).join(' · ') || null,
      country: null,
      time: r.acq_date && r.acq_time
        ? `${r.acq_date}T${String(r.acq_time).padStart(4, '0').replace(/(\d{2})(\d{2})/, '$1:$2')}:00Z`
        : null,
      endTime: null,
      description: `VIIRS ${r.daynight === 'D' ? 'daytime' : 'night-time'} detection, `
        + `scan ${r.scan || '?'} × track ${r.track || '?'}`,
      url: 'https://firms.modaps.eosdis.nasa.gov/',
      polygon: null,
    };
    // FIRMS is queried with an area parameter and should only return rows
    // inside it, but filter anyway so a widened upstream box can't leak
    // detections into a view that didn't ask for them.
  }).filter((e) => e && inBox(b, e.lat, e.lon));
}

/* --- RSOE EDIS (enterprise, opt-in) ---------------------------------- */
async function edisEvents(b) {
  if (!CFG.edisUrl) return [];
  const raw = await cached('ev:edis', RETAIN['current.events'], async () => {
    // The one upstream whose address is a setting: check where it points
    // before the key goes there, and never follow a redirect elsewhere.
    await assertOutboundUrl(CFG.edisUrl, 'RSOE EDIS');
    return grab(CFG.edisUrl, {
      headers: CFG.edisKey ? { Authorization: `Bearer ${CFG.edisKey}` } : {},
      redirect: 'error',
    }, { label: 'RSOE EDIS', timeoutMs: 30000 });
  });

  // EDIS ships GeoJSON; field names are not public, so normalise defensively.
  const feats = raw.features || raw.events || (Array.isArray(raw) ? raw : []);
  return feats.map((f, i) => {
    const p = f.properties || f;
    const g = f.geometry?.coordinates;
    const lat = Number(g?.[1] ?? p.latitude ?? p.lat);
    const lon = Number(g?.[0] ?? p.longitude ?? p.lon ?? p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return {
      source: 'edis',
      id: `edis:${p.id ?? p.eventid ?? i}`,
      title: p.title || p.name || p.event_type || 'EDIS event',
      kind: p.category || p.event_type || p.type || 'Event',
      lat, lon,
      severity: String(p.severity || p.alertlevel || 'info').toLowerCase(),
      severityLabel: p.severity || p.alertlevel || 'reported',
      magnitude: null, magnitudeUnit: null, magnitudeText: null,
      country: p.country || p.area || null,
      time: p.date || p.created || p.fromdate || null,
      endTime: null,
      description: p.description || p.summary || null,
      url: safeUrl(p.url || p.link),
      polygon: null,
    };
  }).filter((e) => e && inBox(b, e.lat, e.lon));
}

/* --- shared geometry helpers ---------------------------------------- */

/** The mean of a ring's vertices, as [lat, lon]. */
function ringCentre(ring) {
  const n = ring.length || 1;
  return [ring.reduce((s, c) => s + c[1], 0) / n, ring.reduce((s, c) => s + c[0], 0) / n];
}

/** The outer ring of a GeoJSON Polygon or the first part of a MultiPolygon. */
function outerRing(geom) {
  if (geom?.type === 'Polygon') return geom.coordinates?.[0] || null;
  if (geom?.type === 'MultiPolygon') return geom.coordinates?.[0]?.[0] || null;
  return null;
}

/**
 * A WKT POINT, POLYGON or MULTIPOLYGON as { point: [lat, lon] } or
 * { ring: [[lon, lat], ...] } (the outer ring of the first part).
 */
function parseWkt(wkt) {
  const s = String(wkt || '').replace(/^SRID=\d+;/i, '').trim();
  const nums = (t) => t.trim().split(/\s*,\s*/).map((p) => p.split(/\s+/).map(Number))
    .filter((c) => c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]));
  let m = /^POINT\s*\(\s*([-\d.eE+]+)\s+([-\d.eE+]+)/i.exec(s);
  if (m) return { point: [Number(m[2]), Number(m[1])] };
  m = /^(?:MULTI)?POLYGON\s*\(+\s*([^()]+)\)/i.exec(s);
  if (m) {
    const ring = nums(m[1]).map(([x, y]) => [x, y]);
    return ring.length > 2 ? { ring } : null;
  }
  return null;
}

/** Does a ring's bounding box overlap the view? */
function ringTouches(b, ring) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const [x, y] of ring) { s = Math.min(s, y); n = Math.max(n, y); w = Math.min(w, x); e = Math.max(e, x); }
  return !(n < b.south || s > b.north || e < b.west || w > b.east);
}

/* --- EMSC ------------------------------------------------------------ */
async function emscEvents(b) {
  const url = new URL('https://www.seismicportal.eu/fdsnws/event/1/query');
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', '1500');
  // The cache key stays fixed for its hour, so the window is "the 24 hours
  // up to when it was asked", like the USGS day feed.
  url.searchParams.set('start', new Date(Date.now() - 86400_000).toISOString().slice(0, 19));
  const raw = await cached('ev:emsc', RETAIN['current.events'], () =>
    grab(url, {}, { label: 'EMSC', timeoutMs: 25000 }));

  return (raw.features || []).map((f) => {
    const p = f.properties || {};
    const lat = Number(p.lat ?? f.geometry?.coordinates?.[1]);
    const lon = Number(p.lon ?? f.geometry?.coordinates?.[0]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const m = Number(p.mag);
    const depth = Number(p.depth);
    const unid = p.unid || f.id;
    return {
      source: 'emsc',
      id: `emsc:${unid}`,
      title: `${p.magtype ? p.magtype.toUpperCase() : 'M'} ${Number.isFinite(m) ? m.toFixed(1) : '?'} — ${p.flynn_region || 'earthquake'}`,
      kind: p.evtype && p.evtype !== 'ke' ? `Seismic event (${p.evtype})` : 'Earthquake',
      lat, lon,
      severity: m >= 6 ? 'red' : m >= 4.5 ? 'orange' : 'green',
      severityLabel: Number.isFinite(m) ? `M ${m.toFixed(1)}` : 'Magnitude unknown',
      magnitude: Number.isFinite(m) ? m : null,
      magnitudeUnit: 'M',
      magnitudeText: `${p.magtype || 'M'} ${Number.isFinite(m) ? m.toFixed(1) : '?'}, depth ${Number.isFinite(depth) ? depth.toFixed(0) : '?'} km`,
      country: p.flynn_region || null,
      time: p.time || null,
      endTime: null,
      description: [p.auth ? `Reported by ${p.auth}` : null, p.lastupdate ? `updated ${p.lastupdate}` : null]
        .filter(Boolean).join(' · ') || null,
      url: unid ? `https://www.seismicportal.eu/eventdetails.html?unid=${encodeURIComponent(unid)}` : null,
      polygon: null,
      depthKm: Number.isFinite(depth) ? depth : null,
    };
  }).filter((e) => e && inBox(b, e.lat, e.lon));
}

/**
 * Drop EMSC events that USGS also reported: within a minute, 100 km and half
 * a magnitude of each other is the same earthquake drawn twice.
 */
function dropDuplicateQuakes(list) {
  const usgs = list.filter((e) => e.source === 'usgs');
  if (!usgs.length) return list;
  const t = (e) => Date.parse(e.time || '');
  return list.filter((e) => {
    if (e.source !== 'emsc') return true;
    return !usgs.some((u) => Math.abs(t(u) - t(e)) <= 60_000
      && haversineKm(u.lat, u.lon, e.lat, e.lon) <= 100
      && Math.abs((u.magnitude ?? 0) - (e.magnitude ?? 0)) <= 0.5);
  });
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2
    + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

/* --- FAA temporary flight restrictions ------------------------------- */
// tfr.faa.gov publishes the list (type, facility, state, description) and,
// from the GeoServer behind its own map, the boundaries as GeoJSON with
// circles and arcs already turned into polygons. Both keyless; joined on the
// NOTAM number. US airspace only.
const TFR_LIST_URL = 'https://tfr.faa.gov/tfrapi/exportTfrList';
const TFR_SHAPES_URL = 'https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.1.0'
  + '&request=GetFeature&typeName=TFR:V_TFR_LOC&outputFormat=application/json&srsname=EPSG:4326';
const TFR_SEVERITY = { __proto__: null, SECURITY: 'red', VIP: 'red', 'SPACE OPERATIONS': 'orange', HAZARDS: 'orange', SPECIAL: 'orange', AIRSHOW: 'green' };

/** "6/1234" out of whatever form a NOTAM number arrives in. */
const notamNo = (v) => (/(\d{1,2}\/\d{3,5})/.exec(String(v || '')) || [])[1] || null;

async function tfrEvents(b) {
  const [shapes, list] = await Promise.all([
    cached('ev:tfr:shapes', RETAIN['current.events'], () =>
      grab(TFR_SHAPES_URL, {}, { label: 'FAA TFR map', timeoutMs: 30000 })),
    // The list only adds words; without it the shapes still draw.
    cached('ev:tfr:list', RETAIN['current.events'], () =>
      grab(TFR_LIST_URL, {}, { label: 'FAA TFR list', timeoutMs: 30000 })).catch(() => []),
  ]);
  const info = new Map();
  for (const t of (Array.isArray(list) ? list : list?.tfrs || list?.data || [])) {
    const no = notamNo(t.notam_id ?? t.notam ?? t.NOTAM_ID);
    if (no) info.set(no, t);
  }

  const seen = new Set();
  return (shapes.features || []).map((f, i) => {
    const p = f.properties || {};
    const ring = outerRing(f.geometry);
    if (!ring?.length || !ringTouches(b, ring)) return null;
    const no = notamNo(p.NOTAM_KEY ?? p.notam_key ?? p.NOTAM_ID ?? p.notam_id ?? f.id);
    const key = `${no || i}:${ring.length}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const t = (no && info.get(no)) || {};
    const type = String(t.type ?? p.LEGAL ?? p.TYPE ?? '').toUpperCase();
    const [lat, lon] = ringCentre(ring);
    const floor = p.LOWER_VAL ?? p.lower_val;
    const ceil = p.UPPER_VAL ?? p.upper_val;
    return {
      source: 'tfr',
      id: `tfr:${no || f.id || i}:${i}`,
      title: p.TITLE ?? p.title ?? (no ? `TFR ${no}` : 'Flight restriction'),
      kind: type ? `TFR · ${titleCase(type.toLowerCase())}` : 'Flight restriction',
      lat, lon,
      severity: TFR_SEVERITY[type] || 'orange',
      severityLabel: no ? `NOTAM ${no}` : 'Active TFR',
      magnitude: null, magnitudeUnit: null,
      magnitudeText: floor != null || ceil != null ? `${floor ?? 'SFC'} to ${ceil ?? '?'} ${p.UPPER_UOM ?? ''}`.trim() : null,
      country: [t.facility ?? p.CNS_LOCATION_ID, t.state ?? p.STATE].filter(Boolean).join(' · ') || null,
      time: p.DATE_EFFECTIVE ?? p.date_effective ?? t.mod_date ?? t.date ?? null,
      endTime: p.DATE_EXPIRE ?? p.date_expire ?? null,
      description: t.description ?? p.DESCRIPTION ?? null,
      url: no ? `https://tfr.faa.gov/tfr3/?page=detail_${no.replace('/', '_')}` : 'https://tfr.faa.gov/',
      polygon: ring,
    };
  }).filter(Boolean);
}

/* --- MeteoAlarm (European national weather warnings) ----------------- */
// The keyless per-country CAP feeds behind meteoalarm.org. A warning comes
// with a polygon when the issuing service draws one; many send only a
// region code, so those are grouped into one marker per country rather than
// stacked on top of each other at a guessed spot.
const METEOALARM_COUNTRIES = {
  __proto__: null,
  // feed slug: [ISO code, south, west, north, east]
  andorra: ['AD', 42.4, 1.4, 42.7, 1.8], austria: ['AT', 46.4, 9.5, 49.0, 17.2],
  belgium: ['BE', 49.5, 2.5, 51.5, 6.4], 'bosnia-herzegovina': ['BA', 42.5, 15.7, 45.3, 19.6],
  bulgaria: ['BG', 41.2, 22.3, 44.2, 28.6], croatia: ['HR', 42.4, 13.5, 46.6, 19.5],
  cyprus: ['CY', 34.5, 32.2, 35.7, 34.6], czechia: ['CZ', 48.5, 12.1, 51.1, 18.9],
  denmark: ['DK', 54.5, 8.0, 57.8, 15.2], estonia: ['EE', 57.5, 21.7, 59.7, 28.2],
  finland: ['FI', 59.8, 20.5, 70.1, 31.6], france: ['FR', 41.3, -5.2, 51.1, 9.6],
  germany: ['DE', 47.2, 5.8, 55.1, 15.1], greece: ['GR', 34.8, 19.3, 41.8, 29.7],
  hungary: ['HU', 45.7, 16.1, 48.6, 22.9], iceland: ['IS', 63.3, -24.6, 66.6, -13.4],
  ireland: ['IE', 51.4, -10.5, 55.4, -5.9], israel: ['IL', 29.4, 34.2, 33.4, 35.9],
  italy: ['IT', 36.6, 6.6, 47.1, 18.6], latvia: ['LV', 55.6, 20.9, 58.1, 28.3],
  lithuania: ['LT', 53.9, 20.9, 56.5, 26.9], luxembourg: ['LU', 49.4, 5.7, 50.2, 6.6],
  malta: ['MT', 35.8, 14.2, 36.1, 14.6], moldova: ['MD', 45.4, 26.6, 48.5, 30.2],
  montenegro: ['ME', 41.8, 18.4, 43.6, 20.4], netherlands: ['NL', 50.7, 3.3, 53.6, 7.3],
  'north-macedonia': ['MK', 40.8, 20.4, 42.4, 23.1], norway: ['NO', 57.9, 4.5, 71.2, 31.2],
  poland: ['PL', 49.0, 14.1, 54.9, 24.2], portugal: ['PT', 32.6, -31.3, 42.2, -6.2],
  romania: ['RO', 43.6, 20.2, 48.3, 29.7], serbia: ['RS', 42.2, 18.8, 46.2, 23.0],
  slovakia: ['SK', 47.7, 16.8, 49.6, 22.6], slovenia: ['SI', 45.4, 13.4, 46.9, 16.6],
  spain: ['ES', 27.6, -18.2, 43.8, 4.4], sweden: ['SE', 55.3, 11.1, 69.1, 24.2],
  switzerland: ['CH', 45.8, 5.9, 47.8, 10.5], ukraine: ['UA', 44.4, 22.1, 52.4, 40.2],
  'united-kingdom': ['GB', 49.9, -8.2, 60.9, 1.8],
};
const CAP_SEVERITY = { __proto__: null, Extreme: 'red', Severe: 'orange', Moderate: 'green', Minor: 'info', Unknown: 'info' };

/** "lat,lon lat,lon ..." (CAP's order) to a GeoJSON-order ring. */
function capPolygon(text) {
  const ring = String(text || '').trim().split(/\s+/).map((pair) => pair.split(',').map(Number))
    .filter((c) => c.length === 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]))
    .map(([la, lo]) => [lo, la]);
  return ring.length > 2 ? ring : null;
}

/** The English (or else the first) info block of a CAP alert. */
const capInfo = (alert) => {
  const infos = Array.isArray(alert?.info) ? alert.info : alert?.info ? [alert.info] : [];
  return infos.find((i) => /^en/i.test(i.language || '')) || infos[0] || null;
};

async function meteoalarmCountry(slug) {
  const raw = await cached(`ev:meteoalarm:${slug}`, RETAIN['current.events'], () =>
    grab(`https://feeds.meteoalarm.org/api/v1/warnings/feeds-${slug}`, {},
      { label: `MeteoAlarm ${slug}`, timeoutMs: 25000 }));
  return raw.warnings || [];
}

async function meteoalarmEvents(b) {
  const now = Date.now();
  const touching = Object.entries(METEOALARM_COUNTRIES)
    .filter(([, [, s, w, n, e]]) => !(n < b.south || s > b.north || e < b.west || w > b.east));
  // Outside Europe there is nothing to ask: not an answer of "no warnings".
  if (!touching.length) return Object.assign([], { notCovered: true });
  // One country failing (a feed that is down) costs only that country.
  const settled = await Promise.allSettled(touching.map(([slug]) => meteoalarmCountry(slug)));
  const out = [];
  settled.forEach((r, ci) => {
    if (r.status !== 'fulfilled') return;
    const [slug, [cc]] = touching[ci];
    const shapeless = [];
    for (const w of r.value) {
      const alert = w.alert || w;
      const info = capInfo(alert);
      if (!info) continue;
      const ends = Date.parse(info.expires || '');
      if (Number.isFinite(ends) && ends < now) continue;
      const areas = Array.isArray(info.area) ? info.area : info.area ? [info.area] : [];
      const base = {
        source: 'meteoalarm',
        title: info.headline || info.event || 'Weather warning',
        kind: info.event || 'Weather warning',
        severity: CAP_SEVERITY[info.severity] || 'info',
        severityLabel: [info.severity, info.urgency].filter(Boolean).join(' · ') || 'Warning',
        magnitude: null, magnitudeUnit: null,
        magnitudeText: info.certainty ? `Certainty: ${info.certainty}` : null,
        time: info.onset || info.effective || alert.sent || null,
        endTime: info.expires || null,
        description: info.description || null,
        instruction: info.instruction || null,
        url: safeUrl(info.web) || 'https://meteoalarm.org/',
      };
      let drawn = false;
      areas.forEach((a, ai) => {
        const polys = (Array.isArray(a.polygon) ? a.polygon : a.polygon ? [a.polygon] : []).map(capPolygon).filter(Boolean);
        polys.forEach((ring, pi) => {
          if (!ringTouches(b, ring)) return;
          const [lat, lon] = ringCentre(ring);
          out.push({ ...base, id: `meteoalarm:${alert.identifier || w.uuid}:${ai}:${pi}`, lat, lon,
            country: a.areaDesc || cc, polygon: ring });
          drawn = true;
        });
      });
      if (!drawn && !areas.some((a) => a.polygon)) {
        shapeless.push({ ...base, areas: areas.map((a) => a.areaDesc).filter(Boolean) });
      }
    }
    // One marker per country for the warnings that came without a shape.
    if (shapeless.length) {
      const c = COUNTRY_CENTROIDS[cc];
      if (!c || !inBox(b, c[0], c[1])) return;
      const worst = shapeless.reduce((x, y) => ((SEVERITY_RANK[y.severity] ?? 0) > (SEVERITY_RANK[x.severity] ?? 0) ? y : x));
      out.push({
        ...worst,
        id: `meteoalarm:${slug}:regions`,
        title: `${shapeless.length} weather warning${shapeless.length === 1 ? '' : 's'} in ${titleCase(slug.replace(/-/g, ' '))}`,
        kind: 'Weather warnings (regional)',
        lat: c[0], lon: c[1],
        country: cc,
        description: shapeless.slice(0, 25).map((x) => `${x.kind}: ${x.areas.join(', ') || 'region not named'} (${x.severityLabel})`).join('\n')
          + (shapeless.length > 25 ? `\n…and ${shapeless.length - 25} more` : ''),
        instruction: null,
        polygon: null,
        approximate: true,
      });
    }
  });
  return out;
}

/* --- Copernicus EMS rapid mapping ------------------------------------ */
const CEMS_BASE = 'https://rapidmapping.emergency.copernicus.eu/backend/dashboard-api';

async function cemsEvents(b) {
  const raw = await cached('ev:cems:list', RETAIN['current.events'], () =>
    grab(`${CEMS_BASE}/public-activations-info/?limit=100`, {}, { label: 'Copernicus EMS', timeoutMs: 25000 }));
  const recent = Date.now() - 90 * 86400_000;
  const hits = (raw.results || []).map((a) => {
    const c = parseWkt(a.centroid)?.point;
    if (!c || !inBox(b, c[0], c[1])) return null;
    const last = Date.parse(a.lastUpdate || a.activationTime || '');
    if (a.closed && Number.isFinite(last) && last < recent) return null;
    return { a, lat: c[0], lon: c[1] };
  }).filter(Boolean);

  // The mapped extent for the few in view, one call each, held like the list.
  const extents = await Promise.allSettled(hits.slice(0, 12).map(({ a }) =>
    cached(`ev:cems:${a.code}`, RETAIN['current.events'], () =>
      grab(`${CEMS_BASE}/public-activations/?code=${encodeURIComponent(a.code)}`, {},
        { label: 'Copernicus EMS', timeoutMs: 25000 }))));

  return hits.map(({ a, lat, lon }, i) => {
    const d = extents[i]?.status === 'fulfilled' ? extents[i].value : null;
    const rec = d?.results?.[0] || d;
    const ring = parseWkt(rec?.extent)?.ring || null;
    const countries = Array.isArray(a.countries) ? a.countries.map((c) => c.short_name || c.name || c).join(', ') : a.countries;
    return {
      source: 'cems',
      id: `cems:${a.code}`,
      title: `${a.code} — ${a.name || a.category || 'activation'}`,
      kind: a.category ? `Copernicus EMS · ${a.category}` : 'Copernicus EMS',
      lat, lon,
      severity: a.closed ? 'green' : 'orange',
      severityLabel: a.closed ? 'Activation closed' : 'Activation ongoing',
      magnitude: null, magnitudeUnit: null,
      magnitudeText: [a.n_aois != null ? `${a.n_aois} areas mapped` : null,
        a.n_products != null ? `${a.n_products} products` : null].filter(Boolean).join(' · ') || null,
      country: typeof countries === 'string' ? countries : null,
      time: a.eventTime || a.activationTime || null,
      endTime: null,
      description: `Activated ${a.activationTime || '?'}; last update ${a.lastUpdate || '?'}.`
        + (a.gdacsId ? ` GDACS ${a.gdacsId}.` : ''),
      url: `https://rapidmapping.emergency.copernicus.eu/${encodeURIComponent(a.code)}/`,
      polygon: ring,
    };
  });
}

/* --- ODIN power outages ---------------------------------------------- */
// DOE/ORNL's Outage Data Initiative Nationwide: utilities report outages to
// it, and its public map is served county by county, with each county's
// boundary, from /odi/map. That is the endpoint ODIN's own map calls; it is
// not separately documented, so the record shape is read defensively.
async function odinEvents(view) {
  const b = viewCell(view, 'odin');
  const url = new URL('https://odin.ornl.gov/odi/map');
  url.searchParams.set('scale', 'COUNTY');
  url.searchParams.set('minx', String(b.west));
  url.searchParams.set('miny', String(b.south));
  url.searchParams.set('maxx', String(b.east));
  url.searchParams.set('maxy', String(b.north));
  const raw = await cached(`ev:odin:${b.key}`, RETAIN['current.outages'], () =>
    grab(url, {}, { label: 'ODIN', timeoutMs: 30000 }));

  return (Array.isArray(raw) ? raw : []).map((r, i) => {
    const ring = outerRing(r.feature?.geometry || r.feature);
    const outs = Array.isArray(r.outages) ? r.outages : [];
    const out = Number(r.metersOut ?? r.feature?.properties?.metersOut) || 0;
    const served = outs.reduce((s, o) => s + (Number(o.metersServed) || 0), 0);
    let lat, lon;
    if (ring?.length) [lat, lon] = ringCentre(ring);
    else {
      const e = outs[0]?.envelope;
      if (!e) return null;
      lat = (e.minY + e.maxY) / 2;
      lon = (e.minX + e.maxX) / 2;
    }
    // A single customer out is a household, not an outage worth a marker.
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || out <= 1) return null;
    const pct = served > 0 ? (100 * out) / served : null;
    const place = [r.countyName ? `${r.countyName} County` : null, r.stateName].filter(Boolean).join(', ');
    const utilities = [...new Set(outs.map((o) => o.utilityName).filter(Boolean))];
    return {
      source: 'odin',
      id: `odin:${r.id || i}`,
      title: `${out.toLocaleString('en-US')} customer${out === 1 ? '' : 's'} without power${place ? ` — ${place}` : ''}`,
      kind: 'Power outage',
      lat, lon,
      severity: pct == null ? (out >= 10000 ? 'orange' : 'green')
        : pct >= 10 ? 'red' : pct >= 1 ? 'orange' : pct >= 0.1 ? 'green' : 'info',
      severityLabel: pct != null ? `${pct < 0.1 ? '<0.1' : pct.toFixed(pct < 10 ? 1 : 0)}% of ${served.toLocaleString('en-US')} customers out` : `${out} out`,
      magnitude: out, magnitudeUnit: 'customers',
      magnitudeText: r.precisionLabel || null,
      country: place || null,
      time: null, endTime: null,
      description: utilities.length ? `Reported by ${utilities.join(', ')}.` : null,
      url: 'https://odin.ornl.gov/map',
      polygon: ring && ring.length > 2 ? ring : null,
    };
  }).filter((e) => e && inBox(view, e.lat, e.lon));
}

/* --- ACLED political violence and protest ---------------------------- */
// The ACLED API takes an OAuth password grant against a free myACLED
// account: a 24-hour access token and a 14-day refresh token. Held in
// memory only, and the events too: ACLED's EULA limits redistribution, so
// nothing from it is written to the disk cache.
let acledToken = { value: null, refresh: null, expires: 0 };

async function acledAuth() {
  if (acledToken.value && acledToken.expires > Date.now() + 60_000) return acledToken.value;
  const body = acledToken.refresh
    ? new URLSearchParams({ refresh_token: acledToken.refresh, grant_type: 'refresh_token', client_id: 'acled' })
    : new URLSearchParams({ username: CFG.acledEmail, password: CFG.acledPassword,
      grant_type: 'password', client_id: 'acled', scope: 'authenticated' });
  let tok;
  try {
    tok = await grab('https://acleddata.com/oauth/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    }, { label: 'ACLED auth' });
  } catch (e) {
    // A refresh token past its 14 days: start again from the login.
    if (acledToken.refresh) { acledToken = { value: null, refresh: null, expires: 0 }; return acledAuth(); }
    throw e;
  }
  if (!tok?.access_token) throw new UpstreamError(502, 'ACLED did not issue a token: check ACLED_EMAIL / ACLED_PASSWORD');
  acledToken = {
    value: tok.access_token,
    refresh: tok.refresh_token || null,
    expires: Date.now() + (tok.expires_in || 86400) * 1000,
  };
  return acledToken.value;
}

const ACLED_FIELDS = ['event_id_cnty', 'event_date', 'disorder_type', 'event_type', 'sub_event_type', 'actor1', 'actor2',
  'country', 'admin1', 'admin2', 'location', 'latitude', 'longitude', 'geo_precision', 'source', 'notes', 'fatalities', 'timestamp'];

async function acledEvents(view) {
  // Not set up is not an answer of "nothing here".
  if (!CFG.acledEmail || !CFG.acledPassword) return Object.assign([], { notCovered: true });
  const b = viewCell(view, 'events');
  const day = (ms) => new Date(Date.now() - ms).toISOString().slice(0, 10);
  const url = new URL('https://acleddata.com/api/acled/read');
  url.searchParams.set('event_date', `${day(30 * 86400_000)}|${day(0)}`);
  url.searchParams.set('event_date_where', 'BETWEEN');
  url.searchParams.set('latitude', `${b.south}|${b.north}`);
  url.searchParams.set('latitude_where', 'BETWEEN');
  url.searchParams.set('longitude', `${b.west}|${b.east}`);
  url.searchParams.set('longitude_where', 'BETWEEN');
  url.searchParams.set('fields', ACLED_FIELDS.join('|'));
  url.searchParams.set('limit', '2000');
  const raw = await cached(`ev:acled:${b.key}`, RETAIN['current.events'], async () => {
    const token = await acledAuth();
    return grab(url, { headers: { Authorization: `Bearer ${token}` } }, { label: 'ACLED', timeoutMs: 30000 });
  });
  if (raw && raw.success === false) {
    throw new UpstreamError(502, `ACLED: ${raw.error?.message || raw.message || 'request refused'}`);
  }

  return (raw?.data || []).map((e) => {
    const lat = Number(e.latitude);
    const lon = Number(e.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const dead = Number(e.fatalities) || 0;
    const violent = /battle|explosion|violence against civilians/i.test(e.event_type || '');
    const actors = [e.actor1, e.actor2].filter(Boolean).join(' vs ');
    return {
      source: 'acled',
      id: `acled:${e.event_id_cnty}`,
      title: `${e.sub_event_type || e.event_type || 'Event'} — ${e.location || e.admin1 || e.country || ''}`.replace(/ — $/, ''),
      kind: e.event_type || 'Conflict event',
      lat, lon,
      severity: dead >= 10 ? 'red' : dead > 0 || violent ? 'orange' : 'green',
      severityLabel: dead ? `${dead} reported fatalit${dead === 1 ? 'y' : 'ies'}` : (e.disorder_type || 'No fatalities reported'),
      magnitude: dead, magnitudeUnit: 'fatalities',
      magnitudeText: actors || null,
      country: [e.location, e.admin2, e.admin1, e.country].filter(Boolean).join(', ') || null,
      time: e.event_date || null,
      endTime: null,
      description: [clip(String(e.notes || ''), 1200) || null, e.source ? `Sources: ${e.source}` : null,
        e.geo_precision && Number(e.geo_precision) > 1 ? 'Location is approximate (ACLED geo-precision '
          + `${e.geo_precision}).` : null].filter(Boolean).join('\n') || null,
      url: 'https://acleddata.com/explorer/',
      polygon: null,
    };
  }).filter((x) => x && inBox(view, x.lat, x.lon));
}

/* --- unified endpoint ------------------------------------------------ */
const EVENT_FETCHERS = {
  __proto__: null,
  gdacs: gdacsEvents, eonet: eonetEvents, usgs: usgsEvents,
  nws: nwsEvents, firms: firmsEvents, edis: edisEvents,
  emsc: emscEvents, tfr: tfrEvents, meteoalarm: meteoalarmEvents, cems: cemsEvents,
  odin: odinEvents, acled: acledEvents,
};

async function events({ bbox, sources, minSeverity }) {
  const b = parseBbox(bbox);
  if (!b) throw new UpstreamError(400, 'bbox required as south,west,north,east');

  const want = String(sources || EVENT_DEFAULTS.join(','))
    .split(',').map((s) => s.trim()).filter((s) => EVENT_FETCHERS[s]);
  if (!want.length) throw new UpstreamError(400, 'no valid sources requested');

  const floor = SEVERITY_RANK[minSeverity] ?? 0;
  const settled = await Promise.allSettled(want.map((s) => EVENT_FETCHERS[s](b)));

  const all = [];
  const problems = {};
  const bySource = {};
  let zoneOnly = 0;

  settled.forEach((r, i) => {
    const name = want[i];
    if (r.status === 'rejected') { problems[name] = r.reason?.message || String(r.reason); return; }
    const list = r.value || [];
    if (list.notCovered) return;
    if (list.zoneOnly) zoneOnly += list.zoneOnly;
    const kept = list.filter((e) => (SEVERITY_RANK[e.severity] ?? 0) >= floor);
    bySource[name] = kept.length;
    all.push(...kept);
  });

  // The same earthquake from USGS and EMSC is drawn once, as USGS's.
  const deduped = dropDuplicateQuakes(all);
  if (deduped.length !== all.length) {
    bySource.emsc = (bySource.emsc || 0) - (all.length - deduped.length);
    all.length = 0;
    all.push(...deduped);
  }

  // Most severe first, then most recent.
  all.sort((x, y) => (SEVERITY_RANK[y.severity] ?? 0) - (SEVERITY_RANK[x.severity] ?? 0)
    || String(y.time || '').localeCompare(String(x.time || '')));

  return {
    count: all.length,
    bySource,
    problems,
    zoneOnlyAlerts: zoneOnly,
    firmsConfigured: !!CFG.firmsKey,
    edisConfigured: !!CFG.edisUrl,
    events: all.slice(0, 1500),
  };
}

// ---------------------------------------------------------------------------
// GEOCODING — Nominatim (requires a descriptive User-Agent per their policy)
// ---------------------------------------------------------------------------

async function geocode({ q }) {
  const query = String(q || '').trim();
  if (query.length < 2) throw new UpstreamError(400, 'q required');

  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '6');
  url.searchParams.set('addressdetails', '1');

  // Memory only: the key is whatever was typed into the search box, and an
  // on-disk copy would be a search history that outlives the session.
  const raw = await cached(`geo:${query.toLowerCase()}`, RETAIN['places.geocode'], () =>
    grab(url, {
      headers: { 'User-Agent': USER_AGENT },
    }, { label: 'Nominatim' }));

  return {
    results: (raw || []).map((r) => ({
      name: r.display_name,
      short: r.name || r.display_name.split(',')[0],
      lat: Number(r.lat),
      lon: Number(r.lon),
      type: r.type,
      category: r.category,
      bbox: Array.isArray(r.boundingbox)
        ? [Number(r.boundingbox[0]), Number(r.boundingbox[2]),
           Number(r.boundingbox[1]), Number(r.boundingbox[3])]   // s,w,n,e
        : null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Request gate — who may talk to this server
// ---------------------------------------------------------------------------
//
// The server holds paid API keys, so a request has to prove it came from this
// app's own page, not just reach the port:
//
//  1. Host check. Only the names this server is meant to be reached by are
//     accepted. That defeats DNS rebinding, where an attacker's domain is
//     re-pointed at 127.0.0.1 so their page counts as same-origin.
//  2. X-Panopticon header on /api/*. A page on another origin cannot add a
//     custom header without a CORS preflight, and this server never approves
//     one, so blind cross-site requests (spending Shodan credits, flushing the
//     cache) are refused. State-changing or free-form routes are POST-only.
//  3. Access key, only when bound beyond loopback (HOST=0.0.0.0 on Crostini,
//     or a LAN address). A LAN client can forge any Host header, so there the
//     browser must first open the URL printed at startup, which carries a
//     random key and exchanges it for an HttpOnly, SameSite=Strict cookie.

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const BOUND_TO_LOOPBACK = LOOPBACK_NAMES.has(CFG.host);

const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${CFG.port}`,
  `localhost:${CFG.port}`,
  `[::1]:${CFG.port}`,
  ...(BOUND_TO_LOOPBACK || CFG.host === '0.0.0.0' || CFG.host === '::'
    ? [] : [`${CFG.host.includes(':') ? `[${CFG.host}]` : CFG.host}:${CFG.port}`.toLowerCase()]),
  ...String(process.env.ALLOWED_HOSTS || '')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
]);

const ACCESS_KEY = BOUND_TO_LOOPBACK ? null
  : ((process.env.ACCESS_KEY || '').trim() || crypto.randomBytes(18).toString('base64url'));
// A short key can be guessed. The generated one is 24 characters; one the
// operator picks must be at least this long, or start() refuses to listen.
const ACCESS_KEY_MIN_CHARS = 16;
const ACCESS_KEY_PROBLEM = ACCESS_KEY && ACCESS_KEY.length < ACCESS_KEY_MIN_CHARS
  ? `ACCESS_KEY is ${ACCESS_KEY.length} characters; it must be at least ${ACCESS_KEY_MIN_CHARS}.`
  : null;

// The browser holds a session token, never the key itself: a signed issue
// time that expires on its own, so a copied cookie stops working and does not
// reveal the key. Changing ACCESS_KEY ends every session.
const SESSION_COOKIE = 'op_session';
const SESSION_MAX_AGE_S = 30 * 86400;
// Scripts on this machine (the Docker health probe, start.sh, chromebook.sh)
// still present the raw key in this cookie. It is honoured from a loopback
// peer only, so it cannot be used to guess the key from the network.
const ACCESS_COOKIE = 'op_access';

function sameSecret(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * The request's URL, or null if it cannot be parsed.
 *
 * Node's HTTP parser accepts request-targets that WHATWG URL rejects, such as
 * `GET http://[ HTTP/1.1`. new URL() throws on those, and a throw inside an
 * async request handler is an unhandled rejection, which ends the process:
 * one such request would stop the server before any check had run.
 */
function requestUrl(req) {
  try {
    return new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return null;
  }
}

function badRequest(res) {
  if (!res.headersSent) res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
  res.end('Bad request');
}

const sessionMac = (issued) => crypto.createHmac('sha256', ACCESS_KEY)
  .update(`openpanopticon-session:${issued}`).digest('base64url');

/** A new session token: base-36 issue time (seconds) and its signature. */
function sessionToken(now = Date.now()) {
  const issued = Math.floor(now / 1000).toString(36);
  return `${issued}.${sessionMac(issued)}`;
}

function validSession(token, now = Date.now()) {
  const m = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
  if (!m) return false;
  const issuedMs = parseInt(m[1], 36) * 1000;
  if (!(issuedMs <= now + 60_000) || now - issuedMs > SESSION_MAX_AGE_S * 1000) return false;
  return sameSecret(m[2], sessionMac(m[1]));
}

function fromLoopbackPeer(req) {
  const a = String(req.socket?.remoteAddress || '');
  return a === '::1' || /^(::ffff:)?127\./.test(a);
}

/** Whether a request carries a valid session, or the raw key from this machine. */
function authorised(req) {
  if (!ACCESS_KEY) return true;
  if (validSession(cookieValue(req, SESSION_COOKIE))) return true;
  const raw = cookieValue(req, ACCESS_COOKIE);
  return !!raw && fromLoopbackPeer(req) && sameSecret(raw, ACCESS_KEY);
}

// Wrong ?key= offers, per client address. Past the limit, further offers are
// refused without being checked until the window has passed, so the key
// cannot be guessed at network speed. A valid session is never affected.
const AUTH_FAIL_MAX = 10;
const AUTH_FAIL_WINDOW_MS = 15 * 60_000;
const AUTH_FAIL_TRACKED = 10_000;
const authFails = new Map();   // address -> { n, until }

function authRetryAfter(addr, now = Date.now()) {
  const f = authFails.get(addr);
  if (!f) return 0;
  if (f.until <= now) { authFails.delete(addr); return 0; }
  return f.n >= AUTH_FAIL_MAX ? Math.ceil((f.until - now) / 1000) : 0;
}

function noteAuthFail(addr, now = Date.now()) {
  const f = authFails.get(addr);
  if (f && f.until > now) { f.n++; return; }
  authFails.set(addr, { n: 1, until: now + AUTH_FAIL_WINDOW_MS });
  if (authFails.size > AUTH_FAIL_TRACKED) {
    for (const [k, v] of authFails) if (v.until <= now) authFails.delete(k);
    while (authFails.size > AUTH_FAIL_TRACKED) authFails.delete(authFails.keys().next().value);
  }
}

/** Host and (when bound beyond loopback) access-key check. False = handled. */
function gate(req, res) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    log('warn', `refused request for Host "${host || '(none)'}" — add it to ALLOWED_HOSTS if it is yours`);
    res.writeHead(421, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end('Misdirected request');
    return false;
  }
  if (!ACCESS_KEY) return true;

  const url = requestUrl(req);
  if (!url) { badRequest(res); return false; }
  const offered = url.searchParams.get('key');
  if (offered) {
    const addr = String(req.socket?.remoteAddress || '');
    const wait = authRetryAfter(addr);
    if (wait) {
      res.writeHead(429, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain', 'Retry-After': String(wait) })
        .end('Too many wrong access keys from this address. Try again later.');
      return false;
    }
    if (sameSecret(offered, ACCESS_KEY)) {
      url.searchParams.delete('key');
      // Secure when the browser reached us over HTTPS (a TLS proxy in front).
      const secure = req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(303, {
        ...SECURITY_HEADERS,
        'Set-Cookie': `${SESSION_COOKIE}=${sessionToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_S}${secure}`,
        Location: url.pathname + url.search,
      }).end();
      return false;
    }
    noteAuthFail(addr);
  }
  if (authorised(req)) return true;
  res.writeHead(401, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' })
    .end('OpenPanopticon is reachable from the network, so it needs its access key.\n'
      + 'Open the full URL (with ?key=…) printed in the terminal where the server started.');
  return false;
}

const POST_ONLY = new Set(['/api/flush']);

/** Custom-header and method rules for /api/*. False = handled. */
function apiAllowed(req, res, pathname, params) {
  if (req.headers['x-panopticon'] !== '1') {
    sendJson(res, 403, { error: 'missing X-Panopticon header', source: pathname });
    return false;
  }
  const needsPost = POST_ONLY.has(pathname) || (pathname === '/api/shodan' && params.has('q'));
  const ok = needsPost ? req.method === 'POST' : (req.method === 'GET' || req.method === 'POST');
  if (!ok) {
    res.setHeader('Allow', needsPost ? 'POST' : 'GET, POST');
    sendJson(res, 405, { error: `${pathname} needs ${needsPost ? 'POST' : 'GET'}`, source: pathname });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Response hardening
// ---------------------------------------------------------------------------

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // The browser default, stated explicitly: same-origin requests (the CARTO
  // tile proxy) keep the full referrer; third parties see only the origin,
  // which OSM's tile policy requires.
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  // Pages on other sites cannot embed anything this server answers, so they
  // cannot use an image load to learn that OpenPanopticon is running here.
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// Enforced. What each directive allows, and why:
//  - script-src: this origin and the pinned Cesium build on cdnjs, nothing
//    else, and no 'unsafe-inline'. Markup that slips past esc() cannot run:
//    inline handlers, javascript: URLs and injected <script> are refused, and
//    script-src-attr 'none' says the same for on* attributes.
//    'unsafe-eval' is there for Cesium alone: the Knockout build bundled in
//    Cesium.js calls eval("this") as it loads (and Function() for widget
//    bindings), and WebAssembly decoders (Draco, Basis) need it too. Without
//    it Cesium.js throws before the globe exists. It does not let injected
//    markup run; only script already on the page can eval.
//  - worker-src: Cesium builds its workers from blob: URLs that importScripts
//    its own files from cdnjs.
//  - style-src keeps 'unsafe-inline': the UI sets inline styles throughout,
//    and CSS cannot run script.
//  - img-src is https only (plus data:/blob: for Cesium and canvases). Every
//    camera and photo source in use serves https; an http image now fails
//    and its panel hides it.
//  - connect-src stays https: because the browser fetches map tiles itself
//    from hosts that are configurable (TITILER_URL, SHORTBREAD_URL) and from
//    Cesium Ion's CDN.
//  - The one http exception: Cesium World Imagery is Bing aerial tiles, and
//    Cesium asks Bing for tile URLs in the page's own scheme. Served from
//    http://localhost that means http:// tile URLs, which an https-only
//    policy blocks tile by tile, leaving a bare blue globe. Only Bing's tile
//    hosts are allowed over http.
//  - frame-src allows http: as well as https: for the intel panel's custom
//    screens, which can show a page on the local network (a dashboard, a
//    camera, a router) as readily as a public one. Every frame the app makes
//    is sandboxed and cross-origin; the app refuses to frame its own origin.
//    It stays open to any host because webcam players come from whatever host a
//    camera directory names. Those frames are cross-origin and sandboxed
//    (see WebcamLayer.enrich), so they cannot reach this page.
const BING_TILES_HTTP = 'http://*.tiles.virtualearth.net';
// The tile ports (see "Tile ports") are other origins as far as the browser
// is concerned, so a page served as host:PORT may also load from host:PORT+n.
const cspFor = (host) => {
  const name = String(host || '').replace(/:\d+$/, '');
  const extra = name && tilePortsLive.length
    ? ' ' + tilePortsLive.map((p) => `http://${name}:${p}`).join(' ') : '';
  return CSP.replace(`img-src 'self'`, `img-src 'self'${extra}`)
    .replace(`connect-src 'self'`, `connect-src 'self'${extra}`);
};
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' https://cdnjs.cloudflare.com",
  "script-src-attr 'none'",
  "worker-src 'self' blob: https://cdnjs.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com https://cdnjs.cloudflare.com",
  `img-src 'self' data: blob: https: ${BING_TILES_HTTP}`,
  "media-src 'self' blob: https:",
  `connect-src 'self' data: blob: https: ${BING_TILES_HTTP}`,
  'frame-src https: http:',
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * An upstream-supplied URL, or null unless its scheme is http(s).
 *
 * Escaping HTML does nothing about a `javascript:` or `data:` URL, and these
 * values end up as hrefs, image sources and iframe sources. Iframes run
 * scripts, so their sources must be https.
 */
function safeUrl(u, { httpsOnly = false } = {}) {
  if (typeof u !== 'string' || !u.trim()) return null;
  try {
    const p = new URL(u.trim());
    if (p.protocol === 'https:' || (!httpsOnly && p.protocol === 'http:')) return p.href;
  } catch { /* not an absolute URL */ }
  return null;
}

// Addresses a configurable upstream URL may not point at: this machine, the
// LAN, link-local (cloud metadata at 169.254.169.254), CGNAT, multicast and
// reserved space. OPENPANOPTICON_ALLOW_PRIVATE_URLS=1, set in the real
// environment (the settings menu cannot set it), lifts the rule for an
// operator who runs such a feed on their own network.
const PRIVATE_NETS = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) PRIVATE_NETS.addSubnet(a, p, 'ipv4');
// IPv4-mapped IPv6 (::ffff:127.0.0.1) is matched by the IPv4 rules above.
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  PRIVATE_NETS.addSubnet(a, p, 'ipv6');
}
const PRIVATE_NAME_RE = /(^|\.)(localhost|local|internal|lan|home\.arpa)$/i;
const allowPrivateUrls = () => process.env.OPENPANOPTICON_ALLOW_PRIVATE_URLS === '1';

function isPrivateAddress(ip) {
  const fam = net.isIP(ip);
  return fam ? PRIVATE_NETS.check(ip, fam === 4 ? 'ipv4' : 'ipv6') : false;
}

/** Why a configurable upstream URL is refused, or null if it may be used. */
function outboundUrlProblem(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { return 'must be an http(s) URL'; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'must be an http(s) URL';
  if (allowPrivateUrls()) return null;
  if (u.protocol !== 'https:') return 'must be an https URL';
  if (u.username || u.password) return 'must not carry a login in the URL';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isPrivateAddress(host) || PRIVATE_NAME_RE.test(host) || (!host.includes('.') && !net.isIP(host))) {
    return 'must point at a public host, not this machine or the local network';
  }
  return null;
}

/**
 * Refuse, before the request, a URL whose name resolves into private space.
 * A lookup that fails is let through: the fetch then fails the same way.
 */
async function assertOutboundUrl(raw, label) {
  const why = outboundUrlProblem(raw);
  if (why) throw new UpstreamError(400, `${label} URL ${why}`);
  if (allowPrivateUrls()) return;
  const host = new URL(String(raw).trim()).hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return;
  let addrs;
  try { addrs = await dns.promises.lookup(host, { all: true, verbatim: true }); } catch { return; }
  if (addrs.some((a) => isPrivateAddress(a.address))) {
    throw new UpstreamError(400, `${label} URL resolves to a private address; refused`);
  }
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

const MIME = {
  __proto__: null,
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  sendBody(res, status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }, Buffer.from(JSON.stringify(obj)));
}

// Responses smaller than this go as they are: compressing them saves less
// than its framing costs.
const COMPRESS_MIN_BYTES = 1024;

/** 'br', 'gzip' or null, from the request's Accept-Encoding. */
function pickEncoding(req) {
  const ae = String(req?.headers?.['accept-encoding'] || '').toLowerCase();
  const offers = (name) => new RegExp(`(^|,)\\s*${name}\\s*(;\\s*q=(?!0(\\.0+)?\\s*(,|$))[\\d.]+)?\\s*(,|$)`).test(ae);
  if (offers('br')) return 'br';
  if (offers('gzip')) return 'gzip';
  return null;
}

const brotli = (buf, quality) => new Promise((resolve, reject) => zlib.brotliCompress(buf, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length },
}, (e, out) => (e ? reject(e) : resolve(out))));
const gzip = (buf) => new Promise((resolve, reject) => zlib.gzip(buf, { level: 6 }, (e, out) => (e ? reject(e) : resolve(out))));

/**
 * Send a body, compressed when the client accepts it and it is worth it.
 * Compression runs on zlib's thread pool, not the event loop. Quality 4 for
 * brotli: answers are made once and sent once, so speed beats the last few
 * percent.
 */
function sendBody(res, status, headers, body, { precompressed = null } = {}) {
  const enc = body.length >= COMPRESS_MIN_BYTES ? pickEncoding(res.req) : null;
  const plain = () => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { ...headers, ...(body.length >= COMPRESS_MIN_BYTES ? { Vary: 'Accept-Encoding' } : {}),
      'Content-Length': body.length });
    res.end(body);
  };
  if (!enc) { plain(); return; }
  const work = precompressed ? precompressed(enc) : enc === 'br' ? brotli(body, 4) : gzip(body);
  Promise.resolve(work).then((out) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { ...headers, 'Content-Encoding': enc, Vary: 'Accept-Encoding', 'Content-Length': out.length });
    res.end(out);
  }, plain);
}


// ---------------------------------------------------------------------------
// BASE MAP — swappable ground imagery
// ---------------------------------------------------------------------------
//
// Three providers, deliberately ordered by how much setup they need:
//
//   osm       the default. No key, no quota, always works.
//   sentinel2 10m Sentinel-2 L2A from the AWS Open Data mirror. Scenes are
//             discovered through the Earth Search STAC API and rendered to
//             XYZ tiles by a TiTiler instance. No credentials at all — the
//             same scenes a Google Earth Engine viewer would show, reached
//             without Earth Engine.
//   gee       true Earth Engine. Requires a Google Cloud service account, so
//             it only appears once one is configured.
//
// Tile URLs are handed to the browser rather than proxied: imagery is
// megabytes per screen, and relaying it through this process would add a hop
// for no benefit. Scene *discovery* does come through here, so the STAC query
// is cached and shared between clients.

const STAC_SEARCH = 'https://earth-search.aws.element84.com/v1/search';

// Shortbread-schema OpenStreetMap vector tiles. VersaTiles serves these
// worldwide, unauthenticated and CORS-open, to zoom 14. Point this at your own
// deployment with SHORTBREAD_URL if you would rather not lean on theirs.
const SHORTBREAD_URL = (process.env.SHORTBREAD_URL
  || 'https://tiles.versatiles.org/tiles/osm/{z}/{x}/{y}').trim();
const STAC_COLLECTION = 'sentinel-2-l2a';

/** Public TiTiler by default; point at your own with TITILER_URL. */
const TITILER = (process.env.TITILER_URL || 'https://titiler.xyz').replace(/\/+$/, '');

/**
 * Recent Sentinel-2 scenes covering a view.
 *
 * `from`/`to` bound the search, `maxCloud` drops the ones you cannot see
 * through. Results are newest first, which is almost always what you want —
 * but the least cloudy scene is flagged too, since "most recent" and "most
 * useful" are often different scenes.
 */
async function sentinelScenes({ bbox, from, to, maxCloud, limit }) {
  const box = parseBbox(bbox);
  if (!box) throw new UpstreamError(400, 'a bbox is required to find imagery');
  const { south, west, north, east } = box;

  const end = to || new Date().toISOString().slice(0, 10);
  const start = from || (() => {
    const d = new Date(`${end}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 30);
    return d.toISOString().slice(0, 10);
  })();
  const cloud = clamp(parseInt(maxCloud ?? '40', 10) || 40, 0, 100);
  const cap = clamp(parseInt(limit || '24', 10) || 24, 1, 50);

  const body = {
    collections: [STAC_COLLECTION],
    bbox: [west, south, east, north],
    datetime: `${start}T00:00:00Z/${end}T23:59:59Z`,
    query: { 'eo:cloud_cover': { lt: cloud } },
    sortby: [{ field: 'properties.datetime', direction: 'desc' }],
    limit: cap,
  };

  const key = `stac:${JSON.stringify(body)}`;
  const raw = await cachedPersistent(key, RETAIN['maps.scenes'], () => grab(STAC_SEARCH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, { label: 'Earth Search', timeoutMs: 25000 }));

  const scenes = (raw.features || []).map((f) => {
    // TCI is the pre-rendered true-colour composite: no band maths needed,
    // which keeps tile rendering fast enough to pan around on.
    const href = f.assets?.visual?.href || f.assets?.visual_jp2?.href || null;
    if (!href) return null;
    return {
      id: f.id,
      datetime: f.properties?.datetime || null,
      date: (f.properties?.datetime || '').slice(0, 10),
      cloud: Math.round(f.properties?.['eo:cloud_cover'] ?? 0),
      platform: f.properties?.platform || null,
      tile: f.properties?.['grid:code'] || f.properties?.['s2:granule_id'] || null,
      url: sentinelTileTemplate(href),
    };
  }).filter(Boolean);

  const clearest = scenes.length
    ? scenes.reduce((a, b) => (b.cloud < a.cloud ? b : a)).id
    : null;

  return {
    provider: 'sentinel2',
    label: 'Sentinel-2 L2A (10 m)',
    attribution: 'Copernicus Sentinel data / AWS Open Data / TiTiler',
    window: { from: start, to: end, maxCloud: cloud },
    matched: raw.numberMatched ?? scenes.length,
    returned: scenes.length,
    clearest,
    maxLevel: 15,          // 10 m ground sample; past z15 it is just upsampled
    scenes,
  };
}

function sentinelTileTemplate(cogHref) {
  const u = `${TITILER}/cog/tiles/WebMercatorQuad/{z}/{x}/{y}.png`
    + `?url=${encodeURIComponent(cogHref)}`;
  // Cesium substitutes {z}/{x}/{y} itself, so they must survive un-encoded.
  return u;
}

/* ---- Google Earth Engine (optional) -------------------------------- */

const GEE = {
  project: (process.env.GEE_PROJECT || '').trim(),
  clientEmail: (process.env.GEE_CLIENT_EMAIL || '').trim(),
  privateKey: (process.env.GEE_PRIVATE_KEY || '').trim().replace(/\\n/g, '\n'),
};
const geeConfigured = () => !!(GEE.project && GEE.clientEmail && GEE.privateKey);

let geeToken = { value: null, expires: 0 };

/** Service-account JWT -> OAuth access token, cached until just before expiry. */
async function geeAccessToken() {
  if (geeToken.value && geeToken.expires > Date.now() + 60_000) return geeToken.value;

  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const header = b64({ alg: 'RS256', typ: 'JWT' });
  const claim = b64({
    iss: GEE.clientEmail,
    scope: 'https://www.googleapis.com/auth/earthengine.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  const sig = signer.sign(GEE.privateKey, 'base64url');

  const res = await grab('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claim}.${sig}`,
    }),
  }, { label: 'Google OAuth', timeoutMs: 15000 });

  geeToken = {
    value: res.access_token,
    expires: Date.now() + (res.expires_in || 3600) * 1000,
  };
  return geeToken.value;
}

/**
 * A cloud-masked Sentinel-2 median composite over the requested window.
 *
 * Earth Engine takes a serialised expression graph rather than source, so the
 * pipeline below is spelled out node by node: filter the collection by date
 * and bounds, drop scenes above the cloud threshold, take the per-pixel
 * median, then visualise B4/B3/B2.
 */
async function geeComposite({ bbox, from, to, maxCloud }) {
  if (!geeConfigured()) {
    throw new UpstreamError(501,
      'Earth Engine is not configured. Set GEE_PROJECT, GEE_CLIENT_EMAIL and '
      + 'GEE_PRIVATE_KEY in .env to enable it — see the README.');
  }
  const box = parseBbox(bbox);
  if (!box) throw new UpstreamError(400, 'a bbox is required');
  const { south, west, north, east } = box;
  const end = to || new Date().toISOString().slice(0, 10);
  const start = from || (() => {
    const d = new Date(`${end}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 30);
    return d.toISOString().slice(0, 10);
  })();
  const cloud = clamp(parseInt(maxCloud ?? '40', 10) || 40, 0, 100);

  const token = await geeAccessToken();
  const expression = {
    values: {
      out: {
        functionInvocationValue: {
          functionName: 'Image.visualize',
          arguments: {
            image: {
              functionInvocationValue: {
                functionName: 'reduce.median',
                arguments: {
                  collection: {
                    functionInvocationValue: {
                      functionName: 'Collection.filter',
                      arguments: {
                        collection: {
                          functionInvocationValue: {
                            functionName: 'Collection.filterBounds',
                            arguments: {
                              collection: {
                                functionInvocationValue: {
                                  functionName: 'Collection.filterDate',
                                  arguments: {
                                    collection: {
                                      functionInvocationValue: {
                                        functionName: 'ImageCollection.load',
                                        arguments: { id: { constantValue: 'COPERNICUS/S2_SR_HARMONIZED' } },
                                      },
                                    },
                                    start: { constantValue: start },
                                    end: { constantValue: end },
                                  },
                                },
                              },
                              geometry: {
                                functionInvocationValue: {
                                  functionName: 'GeometryConstructors.Rectangle',
                                  arguments: {
                                    coordinates: { constantValue: [west, south, east, north] },
                                    geodesic: { constantValue: false },
                                  },
                                },
                              },
                            },
                          },
                        },
                        filter: {
                          functionInvocationValue: {
                            functionName: 'Filter.lessThan',
                            arguments: {
                              leftField: { constantValue: 'CLOUDY_PIXEL_PERCENTAGE' },
                              rightValue: { constantValue: cloud },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            bands: { constantValue: ['B4', 'B3', 'B2'] },
            min: { constantValue: [0] },
            max: { constantValue: [3000] },
          },
        },
      },
    },
    result: 'out',
  };

  const made = await grab(
    `https://earthengine.googleapis.com/v1/projects/${encodeURIComponent(GEE.project)}/maps`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expression, fileFormat: 'PNG' }),
    }, { label: 'Earth Engine', timeoutMs: 45000 });

  return {
    provider: 'gee',
    label: 'Earth Engine — Sentinel-2 median composite',
    attribution: 'Google Earth Engine / Copernicus',
    window: { from: start, to: end, maxCloud: cloud },
    maxLevel: 15,
    scenes: [],
    composite: {
      id: made.name,
      url: `https://earthengine.googleapis.com/v1/${made.name}/tiles/{z}/{x}/{y}`,
    },
  };
}

/** What the client may offer in the base-map menu. */
// ---------------------------------------------------------------------------
// ESRI WORLD IMAGERY WAYBACK — every release of Esri's aerial mosaic
// ---------------------------------------------------------------------------
//
// Esri publishes each version of World Imagery since 2014 as its own tile
// set, listed in one config file. Most releases change nothing over a given
// place, so offering all of them would be a list of identical pictures. The
// tilemap endpoint answers "which release last changed this tile", which
// walks back through only the versions that differ here: the same method
// Esri's own Wayback app uses (github.com/Esri/wayback-core).
//
// A release date is when Esri published the mosaic, not when the picture was
// taken, and the gap can be years. The metadata layers say when, by whom and
// at what resolution the imagery under a point was captured, so each version
// carries that for the centre of the view.

const WAYBACK_CONFIG = 'https://s3-us-west-2.amazonaws.com/config.maptiles.arcgis.com/waybackconfig.json';
const WAYBACK_HOST = 'wayback.maptiles.arcgis.com';
const WAYBACK_METADATA_HOST = 'metadata.maptiles.arcgis.com';
const WAYBACK_MAPSERVER = `https://${WAYBACK_HOST}/arcgis/rest/services/World_Imagery/MapServer`;
const WAYBACK_TILE_PREFIX = '/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/';
const WAYBACK_ATTRIBUTION = 'Esri World Imagery Wayback: Esri, Maxar, Earthstar Geographics, and the GIS User Community';
// A walk back through releases is one request per distinct version. Over a
// busy city that is a few dozen; the cap only stops a malformed answer from
// walking forever.
const WAYBACK_MAX_STEPS = 80;

// How long a Wayback search waits for the version history before answering
// with the newest mosaic alone. A new place (or a new zoom level, which is a
// new tile) walks back one request per version and then looks up a capture
// date for each: 15 to 35 seconds is normal, longer than the browser waits.
// The newest mosaic needs none of that, so it is drawn at once and the
// history follows: the walk carries on in the background, is cached, and
// the browser asks again until it has it. An object so tests can shorten it.
const waybackTiming = { waitMs: 4000 };

/** A release's tile URL as Cesium wants it, or null if it is not Esri's. */
function waybackTemplate(itemURL) {
  if (typeof itemURL !== 'string' || !/\{level\}.*\{row\}.*\{col\}/.test(itemURL)) return null;
  let u;
  try { u = new URL(itemURL.replace(/\{(level|row|col)\}/g, '0')); } catch { return null; }
  if (u.protocol !== 'https:' || u.host !== WAYBACK_HOST || !u.pathname.startsWith(WAYBACK_TILE_PREFIX)) return null;
  if (u.search || u.hash || u.username || u.password) return null;
  return itemURL.replace('{level}', '{z}').replace('{row}', '{y}').replace('{col}', '{x}');
}

/** Every published release, newest first. Esri adds one every few weeks. */
async function waybackReleases() {
  return cachedPersistent('wayback:releases:v1', RETAIN['maps.scenes'], async () => {
    const raw = await grab(WAYBACK_CONFIG, {}, { label: 'Esri Wayback' });
    const out = [];
    for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      const release = Number(k);
      if (!Number.isInteger(release) || !v || typeof v !== 'object') continue;
      const date = /\d{4}-\d{2}-\d{2}/.exec(String(v.itemTitle || ''))?.[0];
      const url = waybackTemplate(v.itemURL);
      if (!date || !url) continue;
      let metadataUrl = null;
      try {
        const m = new URL(String(v.metadataLayerUrl || ''));
        if (m.protocol === 'https:' && m.host === WAYBACK_METADATA_HOST && !m.search) {
          metadataUrl = m.href.replace(/\/+$/, '');
        }
      } catch { /* no metadata for this release */ }
      out.push({ release, date, url, metadataUrl });
    }
    out.sort((a, b) => b.date.localeCompare(a.date) || b.release - a.release);
    return out;
  });
}

const lon2tile = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2tile = (lat, z) => {
  const r = lat * Math.PI / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};
const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
const tile2lat = (y, z) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
};

/**
 * The map zoom a view is seen at, roughly: a 1000-pixel-wide screen of
 * 256-pixel tiles. Clamped to where the metadata layers answer (10 and up)
 * and where change detection still means a neighbourhood rather than a roof.
 */
function waybackZoom(b) {
  const span = Math.max(1e-6, b.east - b.west);
  return clamp(Math.round(Math.log2(360 / span) + 2), 10, 18);
}

/** The releases that changed one tile, newest first, duplicates dropped. */
async function waybackLocalChanges(releases, z, row, col) {
  const index = new Map(releases.map((r, i) => [r.release, i]));
  const found = [];
  const seen = new Set();
  let rel = releases[0]?.release;
  for (let step = 0; rel != null && step < WAYBACK_MAX_STEPS; step++) {
    const tm = await grab(`${WAYBACK_MAPSERVER}/tilemap/${rel}/${z}/${row}/${col}`, {},
      { label: 'Esri Wayback', timeoutMs: 15000 });
    if (!tm?.data?.[0]) break;
    const sel = Number(tm.select?.[0]) || rel;
    if (seen.has(sel) || !index.has(sel)) break;
    seen.add(sel);
    found.push({ release: sel, size: Number(tm.size?.[0]) || 0 });
    rel = releases[index.get(sel) + 1]?.release;
  }
  // Re-published but unchanged imagery comes back as a run of releases with
  // tiles of identical size. Keep the oldest of a run: it is the one that
  // introduced the picture. (Esri's library offers this size-only shortcut;
  // comparing tile bytes as well would double the requests for little gain.)
  return found.filter((f, i) => !(found[i + 1] && f.size && found[i + 1].size === f.size));
}

/** When, by whom and how sharp the imagery of one release is at a point. */
async function waybackCapture(r, lat, lon, z) {
  if (!r.metadataUrl) return null;
  // Sub-layer 0 describes zoom 23 and 13 describes zoom 10.
  const layer = clamp(23 - z, 0, 13);
  const url = new URL(`${r.metadataUrl}/${layer}/query`);
  url.searchParams.set('f', 'json');
  url.searchParams.set('where', '1=1');
  url.searchParams.set('outFields', 'SRC_DATE2,NICE_DESC,SRC_DESC,SAMP_RES,SRC_ACC');
  url.searchParams.set('geometry', JSON.stringify({ spatialReference: { wkid: 4326 }, x: lon, y: lat }));
  url.searchParams.set('geometryType', 'esriGeometryPoint');
  url.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  url.searchParams.set('returnGeometry', 'false');
  let d;
  try { d = await grab(url, {}, { label: 'Esri Wayback metadata', timeoutMs: 15000 }); } catch { return null; }
  const a = d?.features?.[0]?.attributes;
  if (!a) return null;
  const t = typeof a.SRC_DATE2 === 'number' ? a.SRC_DATE2 : Date.parse(a.SRC_DATE2);
  const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    captured: Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null,
    provider: typeof a.NICE_DESC === 'string' ? a.NICE_DESC : null,
    source: typeof a.SRC_DESC === 'string' ? a.SRC_DESC : null,
    resolutionM: num(a.SAMP_RES),
    accuracyM: num(a.SRC_ACC),
  };
}

async function waybackScenes({ bbox }) {
  const box = parseBbox(bbox);
  if (!box) throw new UpstreamError(400, 'a bbox is required to find imagery');
  const releases = await waybackReleases();
  if (!releases.length) throw new UpstreamError(502, 'Esri Wayback listed no usable releases');

  // The tile under the view centre is the fixed grid cell this is cached by:
  // the same ground at the same zoom always names the same key. The newest
  // release is in the key so a new Esri release is looked at, not waited out.
  const z = waybackZoom(box);
  const c = bboxCenter(box);
  const col = lon2tile(c.lon, z);
  const row = lat2tile(clamp(c.lat, -85, 85), z);
  const key = `wayback:changes:v1:${releases[0].release}:${z}/${row}/${col}`;

  const work = cachedPersistent(key, RETAIN['maps.scenes'], async () => {
    const byRelease = new Map(releases.map((r) => [r.release, r]));
    const changes = await waybackLocalChanges(releases, z, row, col);
    // Nothing recorded for this tile (open ocean, mostly): the current
    // mosaic is still a picture, so offer that.
    const picked = (changes.length ? changes.map((ch) => byRelease.get(ch.release)) : [releases[0]])
      .filter(Boolean);
    const lat = tile2lat(row + 0.5, z);
    const lon = tile2lon(col + 0.5, z);
    const scenes = [];
    for (let i = 0; i < picked.length; i += 4) {
      const metas = await Promise.all(picked.slice(i, i + 4).map((r) => waybackCapture(r, lat, lon, z)));
      metas.forEach((m, j) => {
        const r = picked[i + j];
        scenes.push({ id: String(r.release), release: r.release, date: r.date, url: r.url, ...(m || {}) });
      });
    }
    return { at: { lat, lon, zoom: z }, total: releases.length, changed: changes.length, scenes };
  });

  // Cached answers come straight back; a new walk gets waybackTiming.waitMs.
  let timer;
  const raw = await Promise.race([
    work,
    new Promise((r) => { timer = setTimeout(() => r(null), waybackTiming.waitMs); }),
  ]).finally(() => clearTimeout(timer));
  if (!raw) {
    // Still walking. It finishes on its own and is cached for the next ask;
    // a failure there is reported then, not as an unhandled rejection now.
    work.catch(() => {});
    const newest = releases[0];
    return {
      provider: 'wayback',
      label: 'Esri World Imagery Wayback',
      attribution: WAYBACK_ATTRIBUTION,
      maxLevel: 19,
      at: { lat: tile2lat(row + 0.5, z), lon: tile2lon(col + 0.5, z), zoom: z },
      releases: releases.length,
      changed: null,
      // The browser draws this and asks again for the full list.
      pending: true,
      scenes: [{ id: String(newest.release), release: newest.release, date: newest.date, url: newest.url }],
    };
  }

  return {
    provider: 'wayback',
    label: 'Esri World Imagery Wayback',
    attribution: WAYBACK_ATTRIBUTION,
    // World Imagery is sub-metre to z19 almost everywhere; deeper levels
    // exist only in patches and come back as "no data" tiles elsewhere.
    maxLevel: 19,
    at: raw.at,
    releases: raw.total,
    changed: raw.changed,
    scenes: raw.scenes,
  };
}

function basemapProviders() {
  return [
    { key: 'osm', label: 'Streets (OpenStreetMap)', kind: 'static', available: true,
      note: 'Street map. No key, no quota.' },
    // Aerial photography, and the honest caveat about it: coverage is
    // stitched from many surveys and a given place can be years old.
    { key: 'cesium', label: 'Aerial (Cesium World Imagery)', kind: 'static',
      available: !!CFG.cesiumIonToken,
      note: CFG.cesiumIonToken
        ? 'High resolution, but capture dates vary by years between regions. '
          + 'Use Sentinel-2 when you need to know how recent the picture is.'
        : 'Needs CESIUM_ION_TOKEN in .env.' },
    { key: 'wayback', label: 'Aerial history (Esri Wayback)', kind: 'scenes', available: true,
      note: 'Esri World Imagery and its past releases since 2014, sub-metre in most places. '
        + 'Only the versions that changed over the view are listed, each with its capture date. No key.' },
    { key: 'shortbread', label: 'Vector (OSM Shortbread)', kind: 'vector', available: true,
      note: 'OpenStreetMap vector tiles drawn in the terminal palette. Rendered in '
        + 'the browser from the Shortbread schema via VersaTiles; no key, to zoom 14.' },
    { key: 'sentinel2', label: 'Sentinel-2 (10 m)', kind: 'scenes', available: true,
      note: 'Recent Copernicus imagery via AWS Open Data. Pick a date window and a scene.' },
    { key: 'gee', label: 'Earth Engine composite', kind: 'composite',
      available: geeConfigured(),
      note: geeConfigured()
        ? 'Cloud-masked Sentinel-2 median over the chosen window.'
        : 'Needs a Google service account — set GEE_* in .env.' },
  ];
}

async function basemap({ provider, bbox, from, to, maxCloud, limit }) {
  const p = provider || 'sentinel2';
  if (p === 'sentinel2') return sentinelScenes({ bbox, from, to, maxCloud, limit });
  if (p === 'gee') return geeComposite({ bbox, from, to, maxCloud });
  if (p === 'wayback') return waybackScenes({ bbox });
  if (p === 'osm') {
    return {
      provider: 'osm', label: 'Streets (OpenStreetMap)',
      attribution: '© OpenStreetMap contributors',
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', maxLevel: 19, scenes: [],
    };
  }
  if (p === 'shortbread') {
    // Vector tiles: the browser fetches and draws these itself, so the only
    // thing to settle here is where they come from.
    return {
      provider: 'shortbread', label: 'Vector (OSM Shortbread)',
      attribution: '© OpenStreetMap contributors · Shortbread schema via VersaTiles',
      url: SHORTBREAD_URL, vector: true, maxLevel: 14, scenes: [],
      note: 'Drawn in the browser from vector tiles, so it carries no imagery date '
        + '— it is the map, not a photograph.',
    };
  }
  if (p === 'cesium') {
    // Handled in the browser, which already holds the Ion session — the
    // server only says whether it is available and what it is.
    if (!CFG.cesiumIonToken) {
      throw new UpstreamError(501, 'Aerial imagery needs CESIUM_ION_TOKEN in .env.');
    }
    return {
      provider: 'cesium', label: 'Aerial (Cesium World Imagery)',
      attribution: 'Cesium Ion / Maxar / Earthstar Geographics',
      builtin: true, maxLevel: 19, scenes: [],
      note: 'Capture dates vary by region; this is a mosaic of many surveys.',
    };
  }
  throw new UpstreamError(400, `unknown base map provider "${p}"`);
}

// ---------------------------------------------------------------------------
// Settings menu: credentials into .env, retention into cache.conf
// ---------------------------------------------------------------------------
//
// The page's settings menu edits the same two files an operator edits by
// hand, so there is one source of truth and a restart reads back what was
// saved.
//
// Credentials go one way only. The page can replace or clear one, and is told
// whether each is set, but no route ever sends a stored value back: a key
// typed here is as private afterwards as one typed into .env.
//
// A variable supplied by the real environment (Docker, a shell export) wins
// over .env at startup, so writing it to .env would look saved and change
// nothing. Those are reported as fixed and refused.

/** Drop cached tokens and live connections that were made with an old credential. */
const CREDENTIAL_RESETS = {
  opensky: () => { openSkyToken = { value: null, expires: 0 }; },
  spacetrack: () => { spaceTrackCookie = null; },
  gee: () => { geeToken = { value: null, expires: 0 }; },
  acled: () => { acledToken = { value: null, refresh: null, expires: 0 }; },
  ais: () => {
    clearTimeout(ais.reconnectTimer);
    ais.reconnectDelay = 2000;
    const had = ais.socket;
    if (!CFG.aisKey) ais.status = 'disabled';
    // Closing schedules a reconnect with the key now in CFG; with no socket
    // the next vessel request opens one.
    try { had?.close(); } catch { /* already closing */ }
  },
};

// name: the .env variable. secret: false for identifiers that are not
// themselves a key (still never sent back). set: put the value in force.
const CREDENTIALS = [
  { name: 'SHODAN_API_KEY', group: 'Shodan', label: 'API key', url: 'https://account.shodan.io/',
    note: 'Needed for the Shodan layer.', set: (v) => { CFG.shodanKey = v; } },

  { name: 'OPENSKY_CLIENT_ID', group: 'Aircraft', label: 'OpenSky client ID', secret: false,
    url: 'https://opensky-network.org/my-opensky',
    note: 'Optional. Raises the daily budget from 400 to 4000 credits.',
    set: (v) => { CFG.openSkyId = v; }, reset: 'opensky' },
  { name: 'OPENSKY_CLIENT_SECRET', group: 'Aircraft', label: 'OpenSky client secret',
    set: (v) => { CFG.openSkySecret = v; }, reset: 'opensky' },

  { name: 'SPACETRACK_USER', group: 'Satellites', label: 'Space-Track login (email)', secret: false,
    url: 'https://www.space-track.org/auth/createAccount',
    note: 'Optional, free. Used when CelesTrak is unreachable or has blocked this address.',
    set: (v) => { CFG.spaceTrackUser = v; }, reset: 'spacetrack' },
  { name: 'SPACETRACK_PASSWORD', group: 'Satellites', label: 'Space-Track password',
    set: (v) => { CFG.spaceTrackPassword = v; }, reset: 'spacetrack' },

  { name: 'AISSTREAM_API_KEY', group: 'Vessels', label: 'AISStream key', url: 'https://aisstream.io/',
    note: 'Live AIS ship positions.', set: (v) => { CFG.aisKey = v; }, reset: 'ais' },

  { name: 'WINDY_API_KEY', group: 'Webcams', label: 'Windy key', url: 'https://api.windy.com/keys',
    note: 'Worldwide public webcams.', set: (v) => { CFG.windyKey = v; } },
  { name: 'OPENWEBCAMDB_API_KEY', group: 'Webcams', label: 'OpenWebcamDB key', url: 'https://openwebcamdb.com/api',
    set: (v) => { CFG.owcdbKey = v; } },

  { name: 'FLICKR_API_KEY', group: 'Photos', label: 'Flickr API key',
    url: 'https://www.flickr.com/services/apps/create/',
    note: 'More nearby photos in the detail panel. Free, non-commercial key.',
    set: (v) => { CFG.flickrKey = v; } },
  { name: 'MAPILLARY_TOKEN', group: 'Photos', label: 'Mapillary client token',
    url: 'https://www.mapillary.com/dashboard/developers',
    note: 'Street-level photos in the nearby-photo panel. Free; register an app and copy its client token.',
    set: (v) => { CFG.mapillaryToken = v; } },

  { name: 'YOUTUBE_API_KEY', group: 'Video', label: 'YouTube Data API key',
    url: 'https://console.cloud.google.com/apis/library/youtube.googleapis.com',
    note: 'Geotagged YouTube uploads near the view. Free quota: 10,000 units/day.',
    set: (v) => { CFG.youtubeKey = v; } },

  { name: 'FIRMS_MAP_KEY', group: 'Hazards', label: 'NASA FIRMS map key',
    url: 'https://firms.modaps.eosdis.nasa.gov/api/map_key/',
    note: 'Active-fire detections.', set: (v) => { CFG.firmsKey = v; } },
  { name: 'ACLED_EMAIL', group: 'Hazards', label: 'ACLED account email', secret: false,
    url: 'https://acleddata.com/register/',
    note: 'Political violence and protest events. Free myACLED account; the API logs in with it.',
    set: (v) => { CFG.acledEmail = v; }, reset: 'acled' },
  { name: 'ACLED_PASSWORD', group: 'Hazards', label: 'ACLED account password',
    set: (v) => { CFG.acledPassword = v; }, reset: 'acled' },
  { name: 'EDIS_API_URL', group: 'Hazards', label: 'RSOE EDIS feed URL', secret: false, kind: 'url',
    sendsKey: 'EDIS_API_KEY',
    note: 'Enterprise feed; needs the URL and the key. Changing the URL alone clears the key.',
    set: (v) => { CFG.edisUrl = v; } },
  { name: 'EDIS_API_KEY', group: 'Hazards', label: 'RSOE EDIS key', set: (v) => { CFG.edisKey = v; } },

  { name: 'CESIUM_ION_TOKEN', group: 'Maps', label: 'Cesium Ion token', url: 'https://ion.cesium.com/tokens',
    note: 'Terrain and aerial imagery. This one token is handed to the browser by design, so scope it read-only.',
    set: (v) => { CFG.cesiumIonToken = v; } },
  { name: 'GOOGLE_MAPS_EMBED_KEY', group: 'Maps', label: 'Google Maps Embed key',
    url: 'https://console.cloud.google.com/google/maps-apis/credentials',
    note: 'Street View inside the detail panel. Handed to the browser by design, like the Ion token: restrict it to the Maps Embed API and to this site. Reload the page after changing it.',
    set: (v) => { CFG.googleEmbedKey = v; } },
  { name: 'CARTO_API_KEY', group: 'Maps', label: 'CARTO key', url: 'https://carto.com/basemaps/apikey',
    note: 'Place and road labels.', set: (v) => { CFG.cartoKey = v; } },
  { name: 'GEE_PROJECT', group: 'Maps', label: 'Earth Engine project', secret: false,
    url: 'https://code.earthengine.google.com',
    note: 'Earth Engine appears as a base map once project, service account and private key are all set.',
    set: (v) => { GEE.project = v; }, reset: 'gee' },
  { name: 'GEE_CLIENT_EMAIL', group: 'Maps', label: 'Earth Engine service account', secret: false,
    set: (v) => { GEE.clientEmail = v; }, reset: 'gee' },
  { name: 'GEE_PRIVATE_KEY', group: 'Maps', label: 'Earth Engine private key', kind: 'pem',
    note: 'The "private_key" field of the service account JSON key.',
    set: (v) => { GEE.privateKey = v.replace(/\\n/g, '\n'); }, reset: 'gee' },

  { name: 'OPENCELLID_API_KEY', group: 'Network', label: 'OpenCelliD key', url: 'https://opencellid.org/register.php',
    note: 'Cell towers.', set: (v) => { CFG.openCellIdKey = v; } },
  { name: 'WIGLE_API_NAME', group: 'Network', label: 'WiGLE API name', secret: false, url: 'https://wigle.net/account',
    note: 'WiFi networks. Use the API name and token, not the account login.',
    set: (v) => { CFG.wigleName = v; } },
  { name: 'WIGLE_API_TOKEN', group: 'Network', label: 'WiGLE API token', set: (v) => { CFG.wigleToken = v; } },
  { name: 'GREYNOISE_API_KEY', group: 'Network', label: 'GreyNoise key', url: 'https://viz.greynoise.io/signup',
    note: 'Optional. Without it, 10 lookups a day.', set: (v) => { CFG.greyNoiseKey = v; } },
  { name: 'CLOUDFLARE_API_TOKEN', group: 'Network', label: 'Cloudflare Radar token',
    url: 'https://dash.cloudflare.com/profile/api-tokens',
    note: 'Needs the Radar:Read permission.', set: (v) => { CFG.cloudflareToken = v; } },

  { name: 'EIA_API_KEY', group: 'Regional signals', label: 'EIA key', url: 'https://www.eia.gov/opendata/register.php',
    note: 'US grid demand.', set: (v) => { CFG.eiaKey = v; } },
  { name: 'FIVE_ELEVEN_KEYS', group: 'Regional signals', label: '511 traffic keys', kind: 'pairs',
    note: 'One key per state, as STATE:key pairs separated by commas, e.g. TX:abc,GA:def.',
    set: (v) => { CFG.fiveElevenKeys = parse511(v); } },
];
const CREDENTIAL_BY_NAME = new Map(CREDENTIALS.map((c) => [c.name, c]));

const SETTING_MAX_CHARS = 8192;

/** Fixed by the real environment, so .env cannot change it. */
const envFixed = (name) => name in process.env && !ENV_FROM_FILE.has(name);

/**
 * A submitted credential as it will sit on one line of .env, or an error.
 * '' clears it. Returns { value } or { error }.
 */
function cleanCredential(c, raw) {
  if (typeof raw !== 'string') return { error: 'must be text' };
  let v = raw.trim();
  // A PEM key pasted as it appears in a file: fold it onto one line with the
  // \n escapes .env uses.
  if (c.kind === 'pem') v = v.replace(/\r?\n/g, '\\n');
  if (v.length > SETTING_MAX_CHARS) return { error: 'too long' };
  // One line, printable: anything else would break out of its line in .env.
  if (/[\x00-\x1f\x7f]/.test(v)) return { error: 'must be a single line with no control characters' };
  if (v && c.kind === 'url') {
    const why = outboundUrlProblem(v);
    if (why) return { error: why };
  }
  if (v && c.kind === 'pairs' && !Object.keys(parse511(v)).length) return { error: 'expected STATE:key pairs, e.g. TX:abc,GA:def' };
  return { value: v };
}

/** NAME=value as loadDotEnv() reads it back. */
function envLine(name, v) {
  // loadDotEnv strips one pair of matching outer quotes, so a value that
  // itself starts and ends with a quote is wrapped in the other kind.
  const quoted = (c) => v.startsWith(c) && v.endsWith(c);
  const q = quoted('"') ? "'" : quoted("'") ? '"' : '';
  return `${name}=${q}${v}${q}`;
}

/** .env text with the given variables set, everything else left as written. */
function mergeEnvText(text, updates) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.length ? text.split(/\r?\n/) : [];
  const left = new Map(updates);
  // The first assignment is the one loadDotEnv() honours.
  for (let i = 0; i < lines.length && left.size; i++) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i]);
    if (m && left.has(m[1])) { lines[i] = envLine(m[1], left.get(m[1])); left.delete(m[1]); }
  }
  // Then a commented-out placeholder, as .env.example has for optional ones.
  for (let i = 0; i < lines.length && left.size; i++) {
    const m = /^\s*#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i]);
    if (m && left.has(m[1])) { lines[i] = envLine(m[1], left.get(m[1])); left.delete(m[1]); }
  }
  if (left.size) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length) lines.push('');
    lines.push('# Set from the settings menu.');
    for (const [name, v] of left) lines.push(envLine(name, v));
  }
  if (lines[lines.length - 1] !== '') lines.push('');
  return lines.join(eol);
}

/** cache.conf text with the given "section.key" settings changed in place. */
function mergeCacheConfText(text, updates) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const done = new Set();
  const sectionEnd = new Map();   // section -> index of its last line that holds something
  let sec = '';
  lines.forEach((raw, i) => {
    const tail = /\s+[#;].*$/.exec(raw)?.[0] || '';
    const line = raw.replace(/\s+[#;].*$/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) return;
    const head = /^\[([\w.-]+)\]$/.exec(line);
    if (head) { sec = head[1].toLowerCase(); sectionEnd.set(sec, i); return; }
    sectionEnd.set(sec, i);
    const kv = /^([\w.-]+)\s*[=:]/.exec(line);
    if (!kv) return;
    const name = sec ? `${sec}.${kv[1].toLowerCase()}` : kv[1].toLowerCase();
    // Every occurrence: the last one is the one loadCacheConf() honours.
    if (updates.has(name)) { lines[i] = `${kv[1]} = ${updates.get(name)}${tail}`; done.add(name); }
  });

  // Settings the file does not mention yet go into their section, or into a
  // new one at the end. Work from the bottom up so earlier indexes hold.
  const missing = [...updates.keys()].filter((n) => !done.has(n));
  const helpOf = (name) => CACHE_SCHEMA.find(([s, k]) => `${s}.${k}` === name)?.[3];
  const inPlace = missing.filter((n) => sectionEnd.has(n.split('.')[0]))
    .sort((a, b) => sectionEnd.get(b.split('.')[0]) - sectionEnd.get(a.split('.')[0]));
  for (const name of inPlace) {
    const [s, key] = name.split('.');
    lines.splice(sectionEnd.get(s) + 1, 0, '', `# ${helpOf(name)}`, `${key} = ${updates.get(name)}`);
  }
  const fresh = missing.filter((n) => !sectionEnd.has(n.split('.')[0]));
  if (fresh.length) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    let open = null;
    for (const name of fresh) {
      const [s, key] = name.split('.');
      if (s !== open) { lines.push('', `[${s}]`); open = s; }
      lines.push('', `# ${helpOf(name)}`, `${key} = ${updates.get(name)}`);
    }
  }
  if (lines[lines.length - 1] !== '') lines.push('');
  return lines.join(eol);
}

/**
 * Replace a file's contents in one step, so a crash mid-write cannot leave
 * half a .env behind. A file bind-mounted on its own cannot be renamed over,
 * so that case falls back to writing it directly.
 */
function writeConfigFile(file, text, newMode) {
  let target = file;
  let mode = newMode;
  try { target = fs.realpathSync(file); mode = fs.statSync(target).mode & 0o777; } catch { /* new file */ }
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    fs.renameSync(tmp, target);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    fs.writeFileSync(target, text, { encoding: 'utf8', mode });
  }
}

const readTextOr = (file, fallback) => {
  try { return fs.readFileSync(file, 'utf8'); } catch { return fallback(); }
};

/** What the settings menu shows. Carries no credential values. */
function settingsView() {
  return {
    envFile: path.basename(ENV_FILE),
    cacheFile: path.basename(CACHE_CONF_FILE),
    credentials: CREDENTIALS.map((c) => ({
      name: c.name,
      group: c.group,
      label: c.label,
      url: c.url || null,
      note: c.note || null,
      secret: c.secret !== false,
      multiline: c.kind === 'pem',
      set: !!(process.env[c.name] || '').trim(),
      fixed: envFixed(c.name),
    })),
    cache: CACHE_SCHEMA.map(([section, key, def, help]) => {
      const name = `${section}.${key}`;
      return {
        name, section, key, kind: kindOf(name),
        value: RETAIN_TEXT[name] ?? def,
        default: def,
        help: help.replace(/\n# /g, ' '),
      };
    }),
    cacheProblems: cacheConfProblems,
  };
}

/** Thrown for a submission that cannot be used; `fields` says which and why. */
class SettingsError extends UpstreamError {
  constructor(status, message, fields = null) {
    super(status, message);
    this.fields = fields;
  }
}

/**
 * Apply { credentials: { NAME: value }, cache: { "section.key": value } }.
 * Everything is checked before anything is written, so a bad field never
 * leaves the two files half-updated.
 */
function saveSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SettingsError(400, 'expected a JSON object');
  const isMap = (o) => o && typeof o === 'object' && !Array.isArray(o);
  if (body.credentials != null && !isMap(body.credentials)) throw new SettingsError(400, '"credentials" must be an object');
  if (body.cache != null && !isMap(body.cache)) throw new SettingsError(400, '"cache" must be an object');

  const fields = {};
  const creds = new Map();
  for (const [name, raw] of Object.entries(body.credentials || {})) {
    const c = CREDENTIAL_BY_NAME.get(name);
    if (!c) { fields[name] = 'no such setting'; continue; }
    if (envFixed(name)) { fields[name] = 'fixed by the environment the server was started with'; continue; }
    const r = cleanCredential(c, raw);
    if (r.error) fields[name] = r.error; else creds.set(name, r.value);
  }
  // A URL setting is where its paired key gets sent. Changed on its own, it
  // would carry the stored key to whatever the new URL names, and the menu
  // never shows keys precisely so that they cannot be taken. So a new URL
  // without a new key clears the old key.
  const cleared = [];
  for (const [name, v] of [...creds]) {
    const c = CREDENTIAL_BY_NAME.get(name);
    if (!c.sendsKey || creds.has(c.sendsKey) || fields[c.sendsKey]) continue;
    if (v === (process.env[name] || '').trim()) continue;          // unchanged
    if (!(process.env[c.sendsKey] || '').trim()) continue;          // no key to protect
    if (envFixed(c.sendsKey)) {
      fields[name] = `${c.sendsKey} is fixed by the environment; change the URL there too`;
      continue;
    }
    creds.set(c.sendsKey, '');
    cleared.push(c.sendsKey);
  }

  const cacheVals = new Map();
  const known = new Set(CACHE_SCHEMA.map(([s, k]) => `${s}.${k}`));
  for (const [name, raw] of Object.entries(body.cache || {})) {
    if (!known.has(name)) { fields[name] = 'no such setting'; continue; }
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (!v || v.length > 24 || parseSetting(name, v) == null) { fields[name] = `not a ${kindOf(name)}`; continue; }
    cacheVals.set(name, v);
  }
  if (Object.keys(fields).length) throw new SettingsError(400, 'some settings could not be used', fields);

  if (creds.size) {
    const example = path.join(path.dirname(ENV_FILE), '.env.example');
    const text = readTextOr(ENV_FILE, () => readTextOr(example, () => ''));
    try { writeConfigFile(ENV_FILE, mergeEnvText(text, creds), 0o600); }
    catch (e) { throw new SettingsError(500, `could not write ${path.basename(ENV_FILE)}: ${e.code || e.message}`); }
    const resets = new Set();
    for (const [name, v] of creds) {
      const c = CREDENTIAL_BY_NAME.get(name);
      process.env[name] = v;
      ENV_FROM_FILE.add(name);
      c.set(v);
      if (c.reset) resets.add(c.reset);
    }
    for (const r of resets) CREDENTIAL_RESETS[r]();
    // Names only: a value never reaches the log.
    log('info', `settings: ${[...creds.keys()].join(', ')} written to ${path.basename(ENV_FILE)}`);
  }

  if (cacheVals.size) {
    const text = readTextOr(CACHE_CONF_FILE, cacheConfText);
    try { writeConfigFile(CACHE_CONF_FILE, mergeCacheConfText(text, cacheVals), 0o644); }
    catch (e) { throw new SettingsError(500, `could not write ${path.basename(CACHE_CONF_FILE)}: ${e.code || e.message}`); }
    loadCacheConf();
    log('info', `settings: ${[...cacheVals.keys()].join(', ')} written to ${path.basename(CACHE_CONF_FILE)}`);
  }

  return { saved: { credentials: [...creds.keys()], cache: [...cacheVals.keys()], cleared }, ...settingsView() };
}

/** A small JSON request body. */
function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new SettingsError(413, 'request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new SettingsError(400, 'request body is not JSON')); }
    });
    req.on('error', reject);
  });
}

/**
 * GET reads the menu, POST saves it. On top of the gate and the X-Panopticon
 * header, a save must be JSON (a cross-site form cannot send that without a
 * preflight this server never approves) and, when the browser names an
 * origin, it must be this server's own.
 */
async function handleSettings(req) {
  if (req.method !== 'POST') return settingsView();
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    throw new SettingsError(415, 'settings must be sent as application/json');
  }
  const origin = req.headers.origin;
  if (origin) {
    let host = null;
    try { host = new URL(origin).host.toLowerCase(); } catch { /* "null" or malformed */ }
    if (host !== String(req.headers.host || '').toLowerCase()) throw new SettingsError(403, 'cross-origin request refused');
  }
  return saveSettings(await readJsonBody(req));
}

/** The Maps Embed key, if what is configured has the shape of one. */
const streetViewKey = () => (/^[\w-]{20,80}$/.test(CFG.googleEmbedKey) ? CFG.googleEmbedKey : null);

const ROUTES = {
  '/api/health': async () => ({
    ok: true,
    sources: {
      shodan: CFG.shodanKey ? 'configured' : 'missing SHODAN_API_KEY',
      opensky: CFG.openSkyId ? 'authenticated' : 'anonymous (400 credits/day)',
      celestrak: 'open',
      spacetrack: spaceTrackConfigured() ? 'configured (fallback for CelesTrak)' : 'not configured (optional fallback)',
      sentinel2: 'open (AWS Open Data)',
      wayback: 'open (Esri World Imagery Wayback)',
      earthengine: geeConfigured() ? 'configured' : 'not configured (optional)',
      overpass: 'open',
      windy: CFG.windyKey ? 'configured' : 'missing WINDY_API_KEY (other cam sources still work)',
      openwebcamdb: CFG.owcdbKey ? 'configured' : 'missing OPENWEBCAMDB_API_KEY',
      alertcalifornia: 'open (wildfire PTZ cameras)',
      caltrans: 'open (California highway cameras)', tfl: 'open (London JamCams)',
      digitraffic: 'open (Finland road weather cameras)', drivebc: 'open (British Columbia highway cameras)',
      creditedCameras: 'open (USGS HIVIS, GeoNet, PhenoCam, Statens vegvesen, MLIT river cameras, JMA volcano cameras, '
        + 'Taiwan WRA, Servei Català de Trànsit, Cabildo de Tenerife, Vitoria-Gasteiz, Gipuzkoa, AEMET Izaña, Loire-Atlantique)',
      agencyCameras: osirisCctv ? `open (OSIRIS catalogue ${String(osirisCctv.OSIRIS_COMMIT).slice(0, 7)}, ${Object.keys(osirisCctv.regionFetchers).length} regions)` : 'not vendored',
      youtube: CFG.youtubeKey ? 'configured' : 'missing YOUTUBE_API_KEY',
      youtubeLive: CFG.youtubeKey
        ? `configured (live cameras; ${CFG.ytCamChannels.length} listed channel${CFG.ytCamChannels.length === 1 ? '' : 's'})`
        : 'missing YOUTUBE_API_KEY',
      wikimediaPhotos: 'open (nearby photos)',
      flickr: CFG.flickrKey ? 'configured (nearby photos)' : 'not set (optional, nearby photos)',
      mapillary: CFG.mapillaryToken ? 'configured (nearby photos)' : 'not set (optional, nearby photos)',
      streetView: streetViewKey() ? 'configured (embedded panorama)' : 'not set (link to Google Maps only)',
      cesiumIon: CFG.cesiumIonToken ? 'configured' : 'not set (OSM basemap only)',
      gdacs: 'open', eonet: 'open', usgs: 'open', nws: 'open',
      emsc: 'open', tfr: 'open (FAA, US only)', meteoalarm: 'open (Europe)', cems: 'open',
      odin: 'open (US power outages)',
      acled: CFG.acledEmail && CFG.acledPassword ? 'configured' : 'missing ACLED_EMAIL / ACLED_PASSWORD',
      adsb: adsbFeed() ? `${adsbFeed().label} (unfiltered ADS-B, ${adsbFeed().licence})` : 'off (ADSB_FEED)',
      alpr: 'open (OpenStreetMap via Overpass)',
      geoip: 'open (ipwho.is)',
      adsbdb: 'open (flight routes)',
      rainviewer: 'open (radar + satellite)',
      gibs: 'open (NASA daily imagery)',
      ais: CFG.aisKey ? `configured (stream: ${ais.status})` : 'missing AISSTREAM_API_KEY',
      atlas: 'open (RIPE Atlas probes)',
      tor: 'open (country-level only — Onionoo dropped relay coordinates)',
      mesh: 'open (Meshtastic via meshmap.net, MeshCore via map.meshcore.io)',
      opencellid: CFG.openCellIdKey ? 'configured' : 'missing OPENCELLID_API_KEY',
      wigle: CFG.wigleName ? 'configured' : 'missing WIGLE_API_NAME / WIGLE_API_TOKEN',
      sensorCommunity: 'open (IoT air + noise sensors)',
      greynoise: CFG.greyNoiseKey ? 'configured' : 'unauthenticated (10 lookups/day)',
      abusech: 'open (botnet C2 list)',
      ioda: 'open (internet outages)',
      eia: CFG.eiaKey ? 'configured' : 'missing EIA_API_KEY',
      cloudflareRadar: CFG.cloudflareToken ? 'configured' : 'missing CLOUDFLARE_API_TOKEN',
      raspberryShake: 'open (citizen seismographs)',
      fiveEleven: Object.keys(CFG.fiveElevenKeys).length
        ? `configured: ${Object.keys(CFG.fiveElevenKeys).join(', ')}`
        : 'no states in FIVE_ELEVEN_KEYS',
      firms: CFG.firmsKey ? 'configured' : 'missing FIRMS_MAP_KEY',
      edis: CFG.edisUrl ? 'configured' : 'not licensed (enterprise feed)',
    },
    presets: {
      shodan: Object.fromEntries(
        Object.entries(SHODAN_PRESETS).map(([k, v]) => [k, { label: v.label, note: v.note }])),
      overpass: Object.fromEntries(
        Object.entries(OVERPASS_PRESETS).map(([k, v]) => [k, { label: v.label, color: v.color }])),
      satellites: SAT_GROUPS,
      basemaps: basemapProviders(),
      alprVendors: ALPR_VENDORS.map(({ key, label, color }) => ({ key, label, color })),
      netinfra: Object.fromEntries(Object.entries(NETINFRA_SOURCES).map(([k, v]) => [k, {
        label: v.label, color: v.color, note: v.note,
        available: !v.keyed
          || (k === 'cell' ? !!CFG.openCellIdKey : k === 'wigle' ? !!CFG.wigleName : true),
      }])),
      imagery: GIBS_LAYERS,
      fiveElevenHosts: Object.keys(FIVE_ELEVEN_HOSTS),
      events: Object.fromEntries(Object.entries(EVENT_SOURCES).map(([k, v]) => [k, {
        label: v.label, color: v.color, note: v.note,
        available: k === 'firms' ? !!CFG.firmsKey : k === 'edis' ? !!CFG.edisUrl
          : k === 'acled' ? !!(CFG.acledEmail && CFG.acledPassword) : true,
        default: EVENT_DEFAULTS.includes(k),
      }])),
    },
  }),

  '/api/config': async () => ({
    cesiumIonToken: CFG.cesiumIonToken || null,
    // The second browser-side key, also by design: Street View is an iframe
    // Google serves, and the Maps Embed key is part of its address. Embed
    // keys are made to be public and are locked down by referrer instead.
    streetViewKey: streetViewKey(),
    // Only whether labels can be drawn; the CARTO key itself stays here.
    cartoLabels: !!CFG.cartoKey,
    // How the server sizes a Shodan search, so the browser judges what it
    // already holds by the same rules.
    shodanView: { maxDeg: SHODAN_MAX_DEG, minPieceDeg: SHODAN_MIN_PIECE_DEG, sampleMinShare: SHODAN_SAMPLE_MIN_SHARE },
    // Tile hosts the browser should fetch through the disk cache.
    tileCache: { hosts: tileCacheHosts(), ports: tilePortsLive },
    // How long the browser should treat a view as already fetched, per
    // layer, so it does not re-ask the server about what it still holds.
    retention: {
      // How often the Datafeeds panel refreshes itself.
      intel: RETAIN['datafeeds.refresh'],
      shodan: RETAIN['shodan.hosts'],
      overpass: RETAIN['overpass.infrastructure'],
      alpr: RETAIN['overpass.alpr'],
      netinfra: RETAIN['network.infrastructure'],
      webcams: RETAIN['cameras.directories'],
      youtube: RETAIN['youtube.videos'],
      events: RETAIN['current.events'],
      iot: RETAIN['current.sensors'],
      traffic: RETAIN['current.traffic'],
      // Not a cache: how long the browser draws each aircraft trail segment.
      flightTrails: RETAIN['aircraft.trails'],
    },
  }),
  // A free-form query (q=) is accepted only by POST — see apiAllowed().
  '/api/shodan': (q) => shodanSearch({ bbox: q.get('bbox'), preset: q.get('preset'), custom: q.get('q') }),
  // The account's credits, and how much of today's allowance is left.
  '/api/shodan/credits': async () => ({
    ...(await shodanCredits()),
    daily: { limit: SHODAN_DAILY_LIMIT, spent: shodanSpentToday() },
  }),
  '/api/shodan/host': (q) => shodanHost({ ip: q.get('ip') }),
  '/api/flights': (q) => flights({ bbox: q.get('bbox') }),
  '/api/satellites': (q) => satellites({ group: q.get('group'), limit: q.get('limit') }),
  '/api/overpass': (q) => overpass({
    bbox: q.get('bbox'),
    presets: q.get('presets'),
    preset: q.get('preset'),        // still accepted, single class
    limit: q.get('limit'),
    // cached=1: answer from memory and disk only, never queue for Overpass.
    cachedOnly: q.get('cached') === '1',
  }),
  '/api/webcams': (q) => webcams({ bbox: q.get('bbox') }),
  '/api/youtube': (q) => youtubeVideos({ bbox: q.get('bbox') }),
  '/api/events': (q) => events({
    bbox: q.get('bbox'), sources: q.get('sources'), minSeverity: q.get('minSeverity'),
  }),
  '/api/alpr': (q) => alpr({ bbox: q.get('bbox'), vendor: q.get('vendor'), limit: q.get('limit') }),
  '/api/geoip': () => geoip(),
  '/api/route': (q) => flightRoute({ callsign: q.get('callsign') }),
  '/api/aircraft': (q) => aircraftInfo({ icao24: q.get('icao24') }),
  '/api/nearby-photos': (q) => nearbyPhotos({ lat: q.get('lat'), lon: q.get('lon') }),
  '/api/vessel-photo': (q) => vesselPhoto({ imo: q.get('imo'), mmsi: q.get('mmsi') }),
  '/api/weather': () => weather(),
  '/api/vessels': (q) => vessels({ bbox: q.get('bbox') }),
  '/api/netinfra': (q) => netinfra({ bbox: q.get('bbox'), sources: q.get('sources') }),
  '/api/iot': (q) => iotSensors({ bbox: q.get('bbox'), includeIndoor: q.get('indoor') === '1' }),
  '/api/enrich': (q) => enrich({ ip: q.get('ip') }),
  '/api/signals': (q) => signals({ bbox: q.get('bbox') }),
  '/api/intel/status': () => intelStatus(),
  '/api/intel/feeds': (q) => intelFeeds({ geo: q.get('geo') }),
  '/api/intel/live': (q) => intelLive({ channel: q.get('channel') }),
  '/api/traffic': (q) => traffic({ bbox: q.get('bbox') }),
  '/api/imagery': (q) => imagery({ layer: q.get('layer'), date: q.get('date') }),
  '/api/flush': async () => {
    // FLUSH has to reach the disk tier too, otherwise "drop everything and
    // refetch" quietly serves the same days-old answer straight back.
    const files = await clearDiskCache();
    const entries = cache.size;
    cache.clear();
    shodanIdx = null;
    return { ok: true, memoryEntries: entries, diskEntries: files };
  },
  '/api/basemap': (q) => basemap({
    provider: q.get('provider'), bbox: q.get('bbox'), from: q.get('from'),
    to: q.get('to'), maxCloud: q.get('maxCloud'), limit: q.get('limit'),
  }),
  '/api/geocode': (q) => geocode({ q: q.get('q') }),
};

// ---------------------------------------------------------------------------
// Map tile disk cache
// ---------------------------------------------------------------------------
//
// Base-map and imagery tiles, kept on disk for TTL.tile (a month) so that
// returning to a place, a reload or a restart is drawn from here rather than
// fetched again. The browser asks /tiles/cache?u=<tile url>; this fetches the
// tile once, stores it under providers/tiles, and serves the copy until it
// expires. Expired tiles are deleted when read and swept by pruneTileCache()
// at startup and every six hours, which also keeps the folder under
// TILE_CACHE_MAX_MB by dropping the oldest tiles first.
//
// Only known tile sources are fetched, each limited to its tile paths: an
// open "fetch any URL for me" endpoint would let any page that can reach
// this server use it as a proxy. Weather radar is deliberately absent; a
// radar frame is a moment, not a map, and is useless within the hour.

const TILE_DIR = path.join(PROVIDERS_DIR, 'tiles');
// maps.tiles and maps.tiles_max_size in cache.conf.
const tileMaxAge = () => RETAIN['maps.tiles'];
const TILE_MAX_BYTES = 8 * 1024 * 1024;   // no real tile is this big

/** A configured URL template's host and the path prefix its tiles live under. */
function templateSource(template, label) {
  try {
    const u = new URL(template.replace(/\{[^}]+\}/g, '0'));
    const raw = new URL(template.split('{')[0]);
    const prefix = decodeURIComponent(raw.pathname);
    return [{ label, hosts: [u.host], path: (p) => p.startsWith(prefix) }];
  } catch {
    return [];
  }
}

const TILE_SOURCES = [
  // Cesium World Imagery: Bing aerial tiles, quadkey addressed.
  { label: 'Bing aerial', hosts: [0, 1, 2, 3, 4, 5, 6, 7].map((n) => `ecn.t${n}.tiles.virtualearth.net`),
    path: (p) => /^\/tiles\/[a-z]\d{1,30}\.(jpeg|png)$/.test(p) },
  { label: 'OpenStreetMap', hosts: ['tile.openstreetmap.org'],
    path: (p) => /^\/\d{1,2}\/\d{1,7}\/\d{1,7}\.png$/.test(p) },
  // The location inset's aerial style.
  { label: 'Esri imagery', hosts: ['server.arcgisonline.com'],
    path: (p) => p.startsWith('/ArcGIS/rest/services/World_Imagery/MapServer/tile/') },
  // Esri Wayback releases. Each release's tiles never change once
  // published, which makes them the best possible thing to keep on disk.
  { label: 'Esri Wayback', hosts: [WAYBACK_HOST],
    path: (p) => p.startsWith(WAYBACK_TILE_PREFIX) && /^\d{1,6}\/\d{1,2}\/\d{1,7}\/\d{1,7}$/.test(p.slice(WAYBACK_TILE_PREFIX.length)) },
  // Dated daily imagery: a tile that is missing today may be published
  // within hours, so "nothing here" is kept for an hour, not a month.
  { label: 'NASA GIBS', hosts: ['gibs.earthdata.nasa.gov'], path: (p) => p.startsWith('/wmts/'),
    emptyMaxAgeMs: 60 * 60_000 },
  ...templateSource(SHORTBREAD_URL, 'Shortbread'),
  ...templateSource(`${TITILER}/cog/tiles/{z}`, 'TiTiler'),
];

/** Hosts whose tiles the browser should ask for through /tiles/cache. */
function tileCacheHosts() {
  return [...new Set(TILE_SOURCES.flatMap((s) => s.hosts))];
}

/** The tile source a URL belongs to, or null if this server will not fetch it. */
function tileSourceFor(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  return TILE_SOURCES.find((s) => s.hosts.includes(u.host) && s.path(u.pathname)) || null;
}

// Named by a hash of the address, never the address itself, in keeping with
// the answer cache: the folder should not read as a list of places looked at.
// Sharded by the first two hex digits so no one directory holds them all.
function tileFile(key) {
  const h = crypto.createHash('sha1').update(`openpanopticon:${key}`).digest('hex');
  return path.join(TILE_DIR, h.slice(0, 2), `${h}.tile`);
}

/**
 * A stored tile, or null. One file per tile: a header line
 * "<status> <content-type>" and then the bytes. The age is the file's mtime,
 * which is when it was fetched; reading it does not renew it, so a tile is
 * re-fetched a month after it was downloaded however often it is used.
 */
async function readTile(key, now = Date.now()) {
  const file = tileFile(key);
  let st;
  try { st = await fsp.stat(file); } catch { return null; }
  if (now - st.mtimeMs > tileMaxAge()) {
    await fsp.unlink(file).catch(() => {});
    return null;
  }
  try {
    const buf = await fsp.readFile(file);
    const nl = buf.indexOf(10);
    if (nl < 0 || nl > 200) return null;
    const [code, type, keepMs] = buf.subarray(0, nl).toString('utf8').split(' ');
    const status = Number(code);
    if (!Number.isInteger(status)) return null;
    // A record written with its own, shorter life (an empty dated tile).
    if (keepMs && now - st.mtimeMs > Number(keepMs)) {
      await fsp.unlink(file).catch(() => {});
      return null;
    }
    return { status, type: type || 'application/octet-stream', body: buf.subarray(nl + 1) };
  } catch {
    return null;
  }
}

async function writeTile(key, { status, type, body, keepMs }) {
  if (!(tileMaxAge() > 0)) return;   // maps.tiles = 0: do not keep tiles
  const file = tileFile(key);
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    // Write then rename, so a crash mid-write never leaves half a tile.
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const head = keepMs > 0 ? `${status} ${type} ${Math.round(keepMs)}\n` : `${status} ${type}\n`;
    await fsp.writeFile(tmp, Buffer.concat([Buffer.from(head), body]));
    await fsp.rename(tmp, file);
    noteTileBytes(head.length + body.length);
  } catch (e) {
    log('warn', `could not store tile: ${e.message}`);
  }
}

const tileInflight = new Map();
const TILE_TYPE_RE = /^(image\/[\w.+-]+|application\/(x-protobuf|vnd\.mapbox-vector-tile|octet-stream))$/;

/**
 * A tile from disk, or fetched and stored. `fetcher` returns the upstream
 * Response. "Nothing here" (204/404, which vector sources answer over open
 * ocean) is stored too, so empty tiles are not asked for again either.
 */
async function cachedTile(key, fetcher, { emptyMaxAgeMs = 0 } = {}) {
  if (tileInflight.has(key)) return tileInflight.get(key);
  const p = (async () => {
    const hit = await readTile(key);
    if (hit) return { ...hit, cache: 'hit' };
    let res;
    try {
      res = await fetcher();
    } catch (err) {
      throw err instanceof UpstreamError ? err : new UpstreamError(504, `tile source unreachable: ${networkReason(err)}`);
    }
    if (res.status === 204 || res.status === 404) {
      const rec = { status: res.status, type: 'text/plain', body: Buffer.alloc(0) };
      await writeTile(key, { ...rec, keepMs: emptyMaxAgeMs });
      return { ...rec, cache: 'miss' };
    }
    if (!res.ok) throw new UpstreamError(res.status, `tile source returned HTTP ${res.status}`);
    const type = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    if (!TILE_TYPE_RE.test(type)) throw new UpstreamError(502, `tile source returned ${type}, not a tile`);
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > TILE_MAX_BYTES) throw new UpstreamError(502, 'tile source returned an oversized tile');
    const rec = { status: 200, type, body };
    await writeTile(key, rec);
    return { ...rec, cache: 'miss' };
  })().finally(() => tileInflight.delete(key));
  tileInflight.set(key, p);
  return p;
}

function fetchTileUpstream(url, headers = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15000);
  // No redirects: a source on the list must not be able to bounce this
  // server to an address that is not.
  return fetch(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, redirect: 'error', signal: ac.signal })
    .finally(() => clearTimeout(timer));
}

function sendTile(res, t) {
  const headers = {
    ...SECURITY_HEADERS,
    // The browser keeps its own copy for a day on top of the disk one.
    'Cache-Control': `public, max-age=${Math.round(RETAIN['maps.browser'] / 1000)}`,
    'X-Tile-Cache': t.cache || 'hit',
  };
  if (t.status !== 200) {
    res.writeHead(t.status, { ...headers, 'Content-Length': 0 }).end();
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Type': t.type, 'Content-Length': t.body.length });
  res.end(t.body);
}

async function serveCachedTile(req, res, url, { trusted = false } = {}) {
  if (!trusted && !fromOwnPage(req)) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' })
      .end('Tiles are served to this app\'s own page only');
    return;
  }
  const raw = url.searchParams.get('u') || '';
  const source = tileSourceFor(raw);
  if (!source) {
    res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' })
      .end('Not a tile source this server caches');
    return;
  }
  try {
    sendTile(res, await cachedTile(`tile:${raw}`, () => fetchTileUpstream(raw),
      { emptyMaxAgeMs: source.emptyMaxAgeMs || 0 }));
  } catch (err) {
    const status = err instanceof UpstreamError ? err.status : 502;
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end(err.message);
  }
}

/**
 * Delete expired tiles, and the oldest beyond the size cap.
 *
 * Runs at startup and every six hours. Without it a month-old tile would
 * only go when that exact tile was asked for again, and a place visited once
 * would sit on disk for good.
 */
async function pruneTileCache({ now = Date.now(), maxBytes = RETAIN['maps.tiles_max_size'] } = {}) {
  const writtenAtStart = tileBytesWritten;
  let shards;
  try { shards = await fsp.readdir(TILE_DIR); } catch { return { removed: 0, kept: 0, bytes: 0 }; }
  let removed = 0;
  const live = [];
  for (const shard of shards) {
    const dir = path.join(TILE_DIR, shard);
    let names;
    try { names = await fsp.readdir(dir); } catch { continue; }
    await forEachLimit(names, PRUNE_CONCURRENCY, async (name) => {
      const file = path.join(dir, name);
      try {
        const st = await fsp.stat(file);
        if (!st.isFile()) return;
        const age = now - st.mtimeMs;
        if (name.endsWith('.tmp')) {
          // A write that never got renamed; give a live one an hour.
          if (age > 60 * 60_000) { await fsp.unlink(file); removed++; }
          return;
        }
        if (age > tileMaxAge()) { await fsp.unlink(file); removed++; return; }
        live.push({ file, mtime: st.mtimeMs, size: st.size });
      } catch { /* already gone */ }
    });
    try { if ((await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir); } catch { /* in use */ }
  }
  let bytes = live.reduce((a, t) => a + t.size, 0);
  let kept = live.length;
  if (bytes > maxBytes) {
    // Down to 90%, so the cap is not hit again by the next few tiles.
    live.sort((a, b) => a.mtime - b.mtime);
    for (const t of live) {
      if (bytes <= maxBytes * 0.9) break;
      try { await fsp.unlink(t.file); bytes -= t.size; kept--; removed++; } catch { /* gone */ }
    }
  }
  // What was written while this walk ran may not be in `live`; count it.
  tileBytes = bytes + (tileBytesWritten - writtenAtStart);
  return { removed, kept, bytes };
}

// The folder's size, from the last prune plus every tile written since, so
// the size cap holds between the six-hourly prunes and not only at them.
// Unknown (null) until the first prune has counted the folder.
let tileBytes = null;
let tileBytesWritten = 0;   // every byte written, ever: lets a prune count writes made during it
let tilePruneRunning = null;

function noteTileBytes(n) {
  tileBytesWritten += n;
  if (tileBytes === null) return;
  tileBytes += n;
  pruneTilesIfOver();
}

function pruneTilesIfOver() {
  if (tilePruneRunning || !(tileBytes > RETAIN['maps.tiles_max_size'])) return;
  tilePruneRunning = pruneTileCache()
    .then(({ removed, bytes }) => { if (removed) log('info', `tile cache over its cap: removed ${removed} (${Math.round(bytes / 1048576)} MB kept)`); })
    .catch(() => {})
    .finally(() => { tilePruneRunning = null; setImmediate(pruneTilesIfOver); });
}


// ---------------------------------------------------------------------------
// CARTO label tiles, proxied
//
// Since 25 Sep 2026 CARTO serves raster basemaps only with a key, and
// without one every tile comes back stamped "API KEY REQUIRED". The key goes
// on the upstream request here so it never reaches the browser, in keeping
// with every other credential in .env.
// ---------------------------------------------------------------------------

const CARTO_TILE_RE = /^\/tiles\/carto\/(dark_only_labels|light_only_labels)\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})(@2x)?\.png$/;
const cartoCacheMax = () => RETAIN['memory.label_tiles'] ?? 3000;   // cache.conf
const cartoCache = new Map();   // path -> Buffer, insertion order = LRU

/**
 * Whether a request came from this app's own page, or from no page at all.
 *
 * The tile proxy spends the CARTO key, and an <img> on any other site can point
 * at it. An image request cannot carry the X-Panopticon header, so the check
 * that guards /api/* cannot guard tiles. Browsers label every request with
 * Sec-Fetch-Site instead: "same-origin" is this app, "none" is a URL typed into
 * the address bar, and a missing header is a client that is not a browser
 * (curl, the test suite), which no web page can make requests through.
 * "same-site" and "cross-site" mean another page asked.
 */
function fromOwnPage(req) {
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'same-origin' || site === 'none';
}

async function serveCartoTile(req, res, m, { trusted = false } = {}) {
  if (!trusted && !fromOwnPage(req)) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' })
      .end('Tiles are served to this app\'s own page only');
    return;
  }
  if (!CFG.cartoKey) {
    res.writeHead(503, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' })
      .end('CARTO_API_KEY is not set — see .env.example');
    return;
  }
  const [, set, z, x, y, retina = ''] = m;
  const key = `${set}/${z}/${x}/${y}${retina}`;
  let buf = cartoCache.get(key);
  if (buf) {
    cartoCache.delete(key); cartoCache.set(key, buf);   // refresh LRU position
  } else {
    const sub = 'abcd'[(Number(x) + Number(y)) % 4];
    const upstream = `https://${sub}.basemaps.cartocdn.com/${key}.png`
      + `?key=${encodeURIComponent(CFG.cartoKey)}`;
    // A key with website restrictions checks Referer. Send this server's own
    // origin (the Host header has already been checked against ALLOWED_HOSTS)
    // so a key restricted to it still works, without forwarding the browser's
    // full page URL upstream.
    const headers = { Referer: `http://${req.headers.host}/` };
    // On disk for a month like every other tile, keyed without the API key.
    const t = await cachedTile(`carto:${key}`, async () => {
      const r = await fetchTileUpstream(upstream, headers);
      if (!r.ok && r.status !== 404 && r.status !== 204) {
        throw new UpstreamError(r.status, `CARTO returned HTTP ${r.status}`);
      }
      return r;
    });
    if (t.status !== 200) { sendTile(res, t); return; }
    buf = t.body;
    cartoCache.set(key, buf);
    while (cartoCache.size > cartoCacheMax() && cartoCache.size) cartoCache.delete(cartoCache.keys().next().value);
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'image/png',
    'Content-Length': buf.length,
    'Cache-Control': `public, max-age=${Math.round(RETAIN['maps.browser'] / 1000)}`,
  });
  res.end(buf);
}

// Text assets are compressed once per version of the file and kept, so a
// reload costs a stat, not a recompression. Brotli at quality 9: done once.
const COMPRESSIBLE_EXT = new Set(['.html', '.js', '.css', '.json', '.svg']);
const STATIC_KEEP_MAX_BYTES = 4 * 1024 * 1024;
const staticCompressed = new Map();   // file -> { mtimeMs, size, br, gzip }

function compressedStatic(file, st, data) {
  let e = staticCompressed.get(file);
  if (!e || e.mtimeMs !== st.mtimeMs || e.size !== st.size) {
    e = { mtimeMs: st.mtimeMs, size: st.size };
    staticCompressed.set(file, e);
  }
  return (enc) => {
    if (!e[enc]) {
      e[enc] = (enc === 'br' ? brotli(data, 9) : gzip(data));
      e[enc].catch(() => { delete e[enc]; });
    }
    return e[enc];
  };
}

async function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const target = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS).end('Forbidden');
    return;
  }
  try {
    const [st, data] = await Promise.all([fsp.stat(target), fsp.readFile(target)]);
    const ext = path.extname(target);
    const headers = {
      ...SECURITY_HEADERS,
      ...(ext === '.html' ? { 'Content-Security-Policy': cspFor(req.headers.host) } : {}),
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    };
    if (!COMPRESSIBLE_EXT.has(ext)) {
      res.writeHead(200, { ...headers, 'Content-Length': data.length });
      res.end(data);
      return;
    }
    const keep = data.length <= STATIC_KEEP_MAX_BYTES;
    sendBody(res, 200, headers, data, { precompressed: keep ? compressedStatic(target, st, data) : null });
  } catch {
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end('404 Not Found');
  }
}

// Query parameters whose values the operator typed. The request log keeps
// their names and drops their values: stdout is often redirected to a file
// (chromebook.sh keeps one), and a file of typed searches is a search history.
const TYPED_PARAMS = new Set(['q']);

/** The request path and query as the log may show them. */
function loggable(url) {
  if (!url.search) return url.pathname;
  const pairs = url.search.slice(1).split('&').map((pair) => {
    const i = pair.indexOf('=');
    const raw = i < 0 ? pair : pair.slice(0, i);
    let name;
    try { name = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { name = raw; }
    return TYPED_PARAMS.has(name) ? `${raw}=<redacted>` : pair;
  });
  return `${url.pathname}?${pairs.join('&')}`;
}

// ---------------------------------------------------------------------------
// Tile ports
// ---------------------------------------------------------------------------
//
// A browser opens at most six HTTP/1.1 connections to one host:port. With
// every map tile coming through the disk cache, tiles shared those six with
// the API — and an Overpass or OpenSky call can hold one for many seconds —
// where Bing alone had offered four hosts and twenty-four connections. So
// the tile routes are also served on TILE_PORTS extra ports (PORT+1 …), each
// a separate six as far as the browser is concerned. Only the tile routes
// answer there. A port that cannot be bound is skipped, and with none the
// page simply uses the main port. Loopback-bound servers only; see
// startTilePorts().

const TILE_PORT_COUNT = clamp(Number.parseInt(process.env.TILE_PORTS ?? '4', 10) || 0, 0, 8);
const tilePortsLive = [];      // the ones actually listening
const tileServers = [];

/** The main-port host a tile-port Host header stands for, or null. */
function mainHostFor(host) {
  const m = /^(.*):(\d+)$/.exec(String(host || '').toLowerCase());
  if (!m || !tilePortsLive.includes(Number(m[2]))) return null;
  return `${m[1]}:${CFG.port}`;
}

async function serveTilePort(req, res) {
  const main = mainHostFor(req.headers.host);
  if (!main || !ALLOWED_HOSTS.has(main)) {
    res.writeHead(421, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end('Misdirected request');
    return;
  }
  // Same page only: the request must come from this app on its main port.
  // Image and fetch requests from it carry an Origin; plain <img>s a Referer.
  let from = req.headers.origin || null;
  if (!from && req.headers.referer) { try { from = new URL(req.headers.referer).origin; } catch { /* none */ } }
  const ok = from === `http://${main}` || from === `https://${main}`;
  if (!ok) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' })
      .end('Tiles are served to this app\'s own page only');
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', from);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  if (!authorised(req)) {
    res.writeHead(401, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end('Access key required');
    return;
  }
  const url = requestUrl(req);
  if (!url) { badRequest(res); return; }
  try {
    if (url.pathname === '/tiles/ping') { res.writeHead(204, SECURITY_HEADERS).end(); return; }
    if (url.pathname === '/tiles/cache') { await serveCachedTile(req, res, url, { trusted: true }); return; }
    const carto = CARTO_TILE_RE.exec(url.pathname);
    if (carto) { await serveCartoTile(req, res, carto, { trusted: true }); return; }
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end('Tile routes only on this port');
  } catch (err) {
    const status = err instanceof UpstreamError ? err.status : 500;
    if (!res.headersSent) res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
    res.end(err.message);
  }
}

/** Close the tile ports (shutdown, tests). */
function stopTilePorts() {
  return Promise.all(tileServers.splice(0).map((t) => new Promise((resolve) => {
    t.closeAllConnections?.();
    t.close(() => resolve());
  }))).then(() => { tilePortsLive.length = 0; });
}

/** Open the tile ports. Resolves once each has listened or failed. */
function startTilePorts() {
  // Loopback only. Beyond this machine every request needs the access
  // cookie, and Cesium sends cookies to other origins only for servers it is
  // told to trust ahead of time, which a tile URL it rewrites is not.
  if (ACCESS_KEY) return Promise.resolve();
  const ports = Array.from({ length: TILE_PORT_COUNT }, (_, i) => CFG.port + 1 + i);
  return Promise.all(ports.map((port) => new Promise((resolve) => {
    const srv = http.createServer((req, res) => { serveTilePort(req, res).catch((e) => failRequest(res, e)); });
    srv.keepAliveTimeout = 30_000;
    srv.once('error', (e) => {
      log('warn', `tile port ${port} unavailable (${e.code || e.message}); tiles use the main port`);
      resolve();
    });
    srv.listen(port, CFG.host, () => {
      tilePortsLive.push(port);
      tilePortsLive.sort((a, b) => a - b);
      tileServers.push(srv);
      resolve();
    });
  })));
}

/** Last resort for a handler that threw outside its own error handling. */
function failRequest(res, err) {
  log('err', `request failed: ${err?.message || err}`);
  try {
    if (!res.headersSent) res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
    res.end('Internal error');
  } catch { /* socket already gone */ }
}

const server = http.createServer((req, res) => { handleRequest(req, res).catch((e) => failRequest(res, e)); });

async function handleRequest(req, res) {
  const started = Date.now();
  if (!gate(req, res)) return;
  const url = requestUrl(req);
  if (!url) { badRequest(res); return; }
  const pathname = url.pathname;
  if (pathname.startsWith('/api/') && !apiAllowed(req, res, pathname, url.searchParams)) return;

  // Logged only on completion, a slow upstream would look identical to a
  // request that never arrived. So announce anything still running after
  // 5s, and say so when the browser gives up first.
  let settled = false;
  let slowTimer = null;
  // Aborted when the browser hangs up first, so queued upstream work that
  // has not started yet can be dropped instead of spending a rate limit.
  const gone = new AbortController();
  if (pathname.startsWith('/api/')) {
    slowTimer = setTimeout(() => {
      if (!settled) log('req', `${loggable(url)} still running after 5s…`);
    }, 5000);
    res.on('close', () => {
      if (settled) return;
      settled = true;
      gone.abort();
      clearTimeout(slowTimer);
      log('warn', `${pathname} — browser disconnected after `
        + `${Math.round((Date.now() - started) / 1000)}s; the work continues and its `
        + 'result is cached, so a retry should be quick');
    });
  }
  const done = () => { settled = true; clearTimeout(slowTimer); };

  try {
    if (pathname === '/tiles/cache') {
      await serveCachedTile(req, res, url);
      return;
    }
    if (pathname === '/cams/frame') {
      await serveCamFrame(req, res, url);
      done();
      return;
    }
    const cartoTile = CARTO_TILE_RE.exec(pathname);
    if (cartoTile) {
      await serveCartoTile(req, res, cartoTile);
      return;
    }

    if (pathname === '/api/settings') {
      const payload = await handleSettings(req);
      done();
      sendJson(res, 200, payload);
      log('req', `${req.method} ${pathname} -> 200 (${Date.now() - started}ms)`);
      return;
    }

    const handler = ROUTES[pathname];
    if (handler) {
      const fresh = url.searchParams.get('fresh') === '1';
      const payload = await reqCtx.run({ fresh, signal: gone.signal }, () => handler(url.searchParams));
      done();
      sendJson(res, 200, payload);
      log('req', `${loggable(url)} -> 200 (${Date.now() - started}ms)`);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'no such endpoint', path: pathname });
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (err) {
    const status = err instanceof UpstreamError ? err.status : 500;
    done();
    log('err', `${pathname} -> ${status}: ${err.message}`);
    sendJson(res, status, {
      error: err.message,
      detail: err.detail || null,
      // Lets the browser schedule its own retry instead of failing outright.
      retryAfter: err.retryAfter ?? null,
      fields: err.fields || undefined,
      source: pathname,
    });
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const C = { dim: '\x1b[2m', grn: '\x1b[32m', yel: '\x1b[33m', red: '\x1b[31m', cyn: '\x1b[36m', rst: '\x1b[0m' };

function log(kind, msg) {
  // The test suite sets this so request logs don't drown the test output.
  if (process.env.OPENPANOPTICON_QUIET === '1') return;
  const t = new Date().toISOString().slice(11, 19);
  const tag = kind === 'err' ? `${C.red}ERR${C.rst}`
    : kind === 'warn' ? `${C.yel}WRN${C.rst}`
    : kind === 'req' ? `${C.dim}···${C.rst}`
    : `${C.cyn}···${C.rst}`;
  console.log(`${C.dim}${t}${C.rst} ${tag} ${msg}`);
}

// Listening, the banner and the signal handlers only happen when this file is
// run directly. Required from the test suite it is a plain module: nothing
// binds a port, and the tests call server.listen() themselves.
function start() {
if (ACCESS_KEY_PROBLEM) {
  console.error(`\n  ${ACCESS_KEY_PROBLEM}\n  Pick a longer one, or leave ACCESS_KEY empty to have one generated.\n`);
  process.exit(1);
}
// Every request path catches its own errors. Should one ever slip through,
// log it rather than let Node end the process and drop every other request.
process.on('unhandledRejection', (e) => log('err', `unhandled rejection: ${e?.stack || e}`));
// Clear out what the disk tier can no longer serve, now and every six hours.
const prune = () => pruneDiskCache().then(({ removed, rewritten }) => {
  if (removed || rewritten) log('info', `disk cache: removed ${removed} expired, rewrote ${rewritten} old-format entries`);
}).catch(() => {});
prune();
setInterval(prune, 6 * 60 * 60_000).unref();
// Map tiles: a month on disk, then gone, on the same schedule.
const pruneTiles = () => pruneTileCache().then(({ removed, kept, bytes }) => {
  if (removed) log('info', `tile cache: removed ${removed}, kept ${kept} (${Math.round(bytes / 1048576)} MB)`);
}).catch(() => {});
pruneTiles();
setInterval(pruneTiles, 6 * 60 * 60_000).unref();
// The shortest TTL is minutes, so the memory tier is swept far more often.
setInterval(sweepCache, 10 * 60_000).unref();

// cache.conf: write it with the defaults if there is none, say what could not
// be used, and re-read it whenever it is saved.
if (!fs.existsSync(CACHE_CONF_FILE)) {
  try { fs.writeFileSync(CACHE_CONF_FILE, cacheConfText(), 'utf8'); log('info', `wrote ${path.basename(CACHE_CONF_FILE)} with the default cache retention`); }
  catch (e) { log('warn', `could not write ${CACHE_CONF_FILE}: ${e.message}`); }
}
for (const p of cacheConfProblems) log('warn', `cache.conf ${p} — using the default`);
fs.watchFile(CACHE_CONF_FILE, { interval: 2000 }, (cur, prev) => {
  if (cur.mtimeMs === prev.mtimeMs) return;
  const { problems } = loadCacheConf();
  log('info', `cache.conf reloaded${problems.length ? ` (${problems.length} problem${problems.length > 1 ? 's' : ''})` : ''}`);
  for (const p of problems) log('warn', `cache.conf ${p} — using the default`);
});

startTilePorts();
server.listen(CFG.port, CFG.host, () => {
  const ok = (b) => (b ? `${C.grn}ready${C.rst}` : `${C.yel}not configured${C.rst}`);
  console.log(`
${C.cyn}  ╔═╗╔═╗╔═╗╔╗╔╔═╗╔═╗╔╗╔╔═╗╔═╗╔╦╗╦╔═╗╔═╗╔╗╔${C.rst}
${C.cyn}  ║ ║╠═╝╠╣ ║║║╠═╝╠═╣║║║║ ║╠═╝ ║ ║║  ║ ║║║║${C.rst}
${C.cyn}  ╚═╝╩  ╚═╝╝╚╝╩  ╩ ╩╝╚╝╚═╝╩   ╩ ╩╚═╝╚═╝╝╚╝${C.rst}
${C.dim}  OSINT data fusion${C.rst}

  ${C.grn}▸${C.rst} ${ACCESS_KEY
    ? `http://${[...ALLOWED_HOSTS].find((h) => !h.startsWith('127.') && !h.startsWith('localhost') && !h.startsWith('[::1]')) || `127.0.0.1:${CFG.port}`}/?key=${ACCESS_KEY}`
    : `http://${CFG.host}:${CFG.port}`}
${ACCESS_KEY ? `  ${C.yel}!${C.rst} Listening on ${CFG.host}, beyond this machine. Requests need the access key above.\n` : ''}
  Shodan .............. ${ok(!!CFG.shodanKey)}
  OpenSky ............. ${CFG.openSkyId ? `${C.grn}authenticated${C.rst}` : `${C.yel}anonymous${C.rst} (400 credits/day)`}
  CelesTrak ........... ${C.grn}open${C.rst}
  Space-Track ......... ${spaceTrackConfigured() ? `${C.grn}fallback ready${C.rst}` : `${C.dim}not configured (optional)${C.rst}`}
  Overpass / OSM ...... ${C.grn}open${C.rst}
  ALPR / Flock ........ ${C.grn}open${C.rst} (DeFlock data via OSM)
  Flight routes ....... ${C.grn}open${C.rst} (adsbdb)
  Weather radar ....... ${C.grn}open${C.rst} (RainViewer)
  GDACS ............... ${C.grn}open${C.rst}
  NASA EONET .......... ${C.grn}open${C.rst}
  USGS quakes ......... ${C.grn}open${C.rst}
  NWS alerts .......... ${C.grn}open${C.rst}
  NASA FIRMS .......... ${ok(!!CFG.firmsKey)}
  RSOE EDIS ........... ${CFG.edisUrl ? `${C.grn}licensed${C.rst}` : `${C.dim}enterprise feed, not licensed${C.rst}`}
  Windy webcams ....... ${ok(!!CFG.windyKey)}
  OpenWebcamDB ........ ${ok(!!CFG.owcdbKey)}
  ALERTCalifornia ..... ${C.grn}open${C.rst} (wildfire cams)
  YouTube geotags ..... ${ok(!!CFG.youtubeKey)}
  Flickr photos ....... ${CFG.flickrKey ? `${C.grn}configured${C.rst}` : `${C.dim}not set (optional)${C.rst}`}
  Mapillary photos .... ${CFG.mapillaryToken ? `${C.grn}configured${C.rst}` : `${C.dim}not set (optional)${C.rst}`}
  Street View ......... ${streetViewKey() ? `${C.grn}embedded${C.rst}` : `${C.dim}link only (no GOOGLE_MAPS_EMBED_KEY)${C.rst}`}
  Cesium Ion .......... ${CFG.cesiumIonToken ? `${C.grn}terrain + buildings${C.rst}` : `${C.yel}OSM basemap only${C.rst}`}
`);

  // START.bat sets this so the browser opens only once the server is
  // listening. start.sh polls /api/health itself and does not set it.
  if (process.env.OPENPANOPTICON_OPEN_BROWSER === '1') {
    const host = CFG.host === '0.0.0.0' || CFG.host === '::' ? '127.0.0.1' : CFG.host;
    const openUrl = `http://${host}:${CFG.port}/${ACCESS_KEY ? `?key=${ACCESS_KEY}` : ''}`;
    const { spawn } = require('node:child_process');
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', `start "" "${openUrl}"`]]
      : process.platform === 'darwin' ? ['open', [openUrl]] : ['xdg-open', [openUrl]];
    try {
      spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: true })
        .on('error', () => {}).unref();
    } catch { /* no browser to open */ }
  }
});

// Keep-alive sockets and the AIS websocket would otherwise hold server.close()
// open indefinitely, so close them and give up after a few seconds.
function shutdown(signal) {
  console.log(`\n  shutting down (${signal})`);
  try { ais.socket?.close(); } catch { /* already closed */ }
  for (const t of tileServers) { t.close(); t.closeAllConnections?.(); }
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) start();

// For the test suite. Nothing in the app imports these.
module.exports = {
  server, start, CFG, TTL, ROUTES, PROVIDERS_DIR, DISK_CACHE_DIR, TLE_DIR,
  cache, inflight, cached, sweepCache, cachedPersistent, readDiskCache, writeDiskCache, clearDiskCache,
  pruneDiskCache, diskName, diskKeyHash,
  RETAIN, RETAIN_TEXT, CACHE_SCHEMA, loadCacheConf, ENV_FILE, CACHE_CONF_FILE,
  CREDENTIALS, settingsView, saveSettings, mergeEnvText, mergeCacheConfText, envLine, cacheConfText, parseDuration, parseSize, diskMaxAge,
  reqCtx, wantsFresh, isCached, peekCached, overpassCellsOf, overpassBackoffMs, overpassLimits, nearestFirst,
  parse511, loadDotEnv, clip, htmlText, refusalReason, UpstreamError, grab, USER_AGENT,
  parseBbox, clamp, bboxCenter, bboxRadiusKm, snapFixed, viewCell, VIEW_CELL_DEG, VIEW_MAX_DEG,
  boxContains, shodanIndex, heldShodanBoxes, rememberShodanBox, subtractBoxes, shodanView, serviceCategory, SHODAN_PRESETS, SHODAN_MAX_DEG, SHODAN_MIN_PIECE_DEG, SHODAN_DAILY_LIMIT, shodanSpend,
  SHODAN_PAGES, shodanHost, shodanAreaCount, shodanAnswerComplete, summariseShodanHost, topCategory,
  waybackTiming,
  shodanGate, shodanGrab,
  openSky, openSkyPollSec, openSkyRefillSec, noteOpenSkyHeaders, assertOpenSkyCredit, OPENSKY_FLOOR,
  ADSB_FEEDS, normaliseAdsb, mergeAircraft,
  WINDY_MAX_CALLS, normaliseWindy,
  looksLikeCamera, placeFromTitle, titlePlaces, confidentPlace, parseList, ytLiveShown, nominatimGate,
  osirisUrl, normaliseOsiris, useOsirisCatalogue, camFrameCache, youtubeIdOf,
  CAM_CREDITS, creditKeyOf, withCredit, normaliseUsgs, normalisePhenocam, normaliseVegvesen, normaliseRiverCam,
  jmaNewestPicture, normaliseWra, normaliseSct, normaliseTenerife, normaliseVitoria, gipuzkoaCameras,
  normaliseMeshtastic, normaliseMeshcore,
  feedItems, xmlDecode, statuspageRecord, INTEL_IGNORE, iodaEvents, iodaDashboardUrl, intelTime, intelRecent, INTEL_MAX_AGE_MS, INTEL_STATUSPAGES, INTEL_GEOS, INTEL_NEWS_FEEDS,
  EVENT_SOURCES, EVENT_DEFAULTS, parseWkt, capPolygon, notamNo, dropDuplicateQuakes,
  METEOALARM_COUNTRIES,
  SAT_GROUPS, fetchTle, readCachedTle, writeCachedTle, tleCachePath,
  nearbyPhotos, photoTakenAt, orbitalElements, SPACETRACK_GROUPS, celestrakHold, CREDENTIAL_RESETS,
  overpassGate, overpassQuery, mirrorFailure, OVERPASS_PRESETS, OVERPASS_ENDPOINTS,
  parseOverpassStatus, overpassDense,
  ais, aisIngest, aisConnect, aisBoxesFor, boxMovedEnough, shipTypeName,
  vesselPhoto, plainText, commonsFileName,
  parseDirections, vendorOf, ALPR_VENDORS, airQualityBand, parseCsv,
  feodoSet, greyNoiseLookup, enrich, normaliseOwcdb, cloudSource, gibsTemplate, gibsDefaultDate,
  GIBS_LAYERS, COUNTRY_CENTROIDS, FIVE_ELEVEN_HOSTS, basemapProviders, sentinelTileTemplate,
  safeUrl, sameSecret, cookieValue, gate, apiAllowed, ALLOWED_HOSTS, ACCESS_KEY, fromOwnPage, loggable,
  requestUrl, sessionToken, validSession, authorised, authFails, AUTH_FAIL_MAX, ACCESS_KEY_PROBLEM,
  SESSION_COOKIE, ACCESS_COOKIE, outboundUrlProblem, assertOutboundUrl, isPrivateAddress,
  pickEncoding, COMPRESS_MIN_BYTES, forEachLimit, readDiskRecord, Aged,
  SECURITY_HEADERS, CSP, cspFor, MIME, cartoCache, log,
  tilePortsLive, startTilePorts, stopTilePorts, serveTilePort, mainHostFor,
  TILE_DIR, tileMaxAge, TILE_SOURCES, tileSourceFor, tileCacheHosts, tileFile, readTile, writeTile,
  cachedTile, pruneTileCache,
};

// Read at call time, so a cache.conf edit shows through to the tests too.
Object.defineProperties(module.exports, {
  DISK_MAX_AGE: { get: diskMaxAge, enumerable: true },
  TILE_MAX_AGE: { get: tileMaxAge, enumerable: true },
  CACHE_MAX_ENTRIES: { get: cacheMaxEntries, enumerable: true },
});
