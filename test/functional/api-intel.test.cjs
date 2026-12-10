// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
'use strict';
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../helpers/harness.cjs');
const { TEST_KEYS } = require('../helpers/fixtures.cjs');

let s;
before(async () => { s = await startServer({ env: TEST_KEYS }); });
after(() => s.close());
beforeEach(async () => { s.mock.reset(); s.mod.cache.clear(); await s.mod.clearDiskCache(); });

describe('/api/intel/status', () => {
  test('every service is listed, worst first, with counts', async () => {
    const d = (await s.api('/api/intel/status')).json();
    assert.equal(d.services.length, s.mod.INTEL_STATUSPAGES.length + 4, 'Statuspage sites plus AWS, GCP, Azure, Slack');
    assert.deepEqual(d.services.slice(0, 2).map((x) => [x.id, x.state]), [['aws', 'major'], ['github', 'major']]);
    assert.equal(d.counts.major, 2);
    assert.equal(d.counts.minor, 1, 'Google Cloud');
    assert.equal(d.counts.unknown, 0);
    assert.equal(d.counts.ok, d.services.length - 3);
    assert.deepEqual(d.problems, {});
    assert.equal(s.mock.unmatched.length, 0);
  });

  test('Statuspage: open incidents and maintenance only, broken components, safe links', async () => {
    const gh = (await s.api('/api/intel/status')).json().services.find((x) => x.id === 'github');
    assert.equal(gh.summary, 'Partial System Outage');
    assert.deepEqual(gh.incidents.map((i) => i.title), ['Git pushes <failing>', 'DB upgrade'], 'resolved dropped, text left for the browser to escape');
    assert.equal(gh.incidents[0].url, 'https://stspg.io/abc');
    assert.equal(gh.incidents[0].detail, 'We are investigating.');
    assert.deepEqual(gh.affected, ['Git Operations (major outage)'], 'groups and operational parts left out');
    assert.equal(gh.url, 'https://www.githubstatus.com');
  });

  test('AWS is read as UTF-16; Google Cloud lists only incidents with no end', async () => {
    const d = (await s.api('/api/intel/status')).json();
    const aws = d.services.find((x) => x.id === 'aws');
    assert.equal(aws.incidents.length, 1, 'the event opened 280 days ago is left out');
    assert.match(aws.incidents[0].title, /^Amazon EC2 \(N\. Virginia\): Increased API error rates$/);
    assert.ok(Date.now() - Date.parse(aws.incidents[0].started) < 4 * 3600e3);
    assert.equal(aws.summary, '1 open incident');
    const gcp = d.services.find((x) => x.id === 'gcp');
    assert.deepEqual(gcp.incidents.map((i) => i.title), ['Cloud SQL latency']);
    assert.equal(gcp.incidents[0].url, 'https://status.cloud.google.com/incidents/g1');
    assert.deepEqual(gcp.affected, ['Cloud SQL']);
  });

  test('country-level internet outages and Cloudflare annotations ride along', async () => {
    const d = (await s.api('/api/intel/status')).json();
    assert.deepEqual(d.internet.map((o) => o.code), ['US', 'ZZ']);
    assert.equal(d.radar[0].eventType, 'OUTAGE');
    assert.equal(d.configured.cloudflare, true);
  });

  test('IODA outage events: countries, regions and networks, ongoing first, with dashboard links', async () => {
    const d = (await s.api('/api/intel/status')).json();
    assert.equal(d.internet[0].url, 'https://ioda.inetintel.cc.gatech.edu/country/US');
    const ev = d.internetEvents;
    assert.deepEqual(ev.map((e) => `${e.type}/${e.code}`), ['country/US', 'region/1234', 'asn/64500'],
      'ongoing first, then by score; duplicates and unreadable rows dropped');
    assert.equal(ev[0].ongoing, true);
    assert.equal(ev[0].ended, null);
    assert.ok(Number.isFinite(ev[0].lat), 'countries get a position');
    assert.equal(ev[1].ongoing, false);
    assert.equal(ev[1].name, 'Tehran <b>', 'text left for the browser to escape');
    assert.equal(ev[1].lat, null);
    assert.equal(ev[2].url, 'https://ioda.inetintel.cc.gatech.edu/asn/64500');
    assert.equal(ev[2].durationS, 1800);
    assert.equal(s.mock.unmatched.length, 0);
  });

  test('IODA events failing leaves the country summary and names the problem', async () => {
    s.mock.fail((url) => url.pathname === '/v2/outages/events', 502);
    const d = (await s.api('/api/intel/status')).json();
    assert.match(d.problems.iodaEvents, /HTTP 502/);
    assert.deepEqual(d.internetEvents, []);
    assert.deepEqual(d.internet.map((o) => o.code), ['US', 'ZZ']);
  });

  test('cPanel: store.cpanel.net is left out, so a store-only outage reads as operational', async () => {
    const cp = (await s.api('/api/intel/status')).json().services.find((x) => x.id === 'cpanel');
    assert.equal(cp.state, 'ok');
    assert.deepEqual(cp.incidents, []);
    assert.deepEqual(cp.affected, []);
    assert.equal(cp.summary, 'All Systems Operational');
  });

  test('a page that fails is "unknown" and named in problems; the rest still answer', async () => {
    s.mock.fail('discordstatus.com', 503);
    s.mock.fail('api.ioda', 500);
    const d = (await s.api('/api/intel/status')).json();
    const discord = d.services.find((x) => x.id === 'discord');
    assert.equal(discord.state, 'unknown');
    assert.match(d.problems.discord, /HTTP 503/);
    assert.match(d.problems.ioda, /HTTP 500/);
    assert.deepEqual(d.internet, []);
    assert.equal(d.services.find((x) => x.id === 'github').state, 'major');
  });

  test('answers are held for datafeeds.refresh, so a second look costs nothing upstream', async () => {
    await s.api('/api/intel/status');
    const n = s.mock.calls.length;
    await s.api('/api/intel/status');
    assert.equal(s.mock.calls.length, n);
    assert.equal(s.mod.RETAIN['datafeeds.refresh'], 30 * 60_000);
  });
});

describe('/api/intel/feeds', () => {
  test('trends, social topics and merged headlines, newest first', async () => {
    const d = (await s.api('/api/intel/feeds', { geo: 'GB' })).json();
    assert.equal(d.geo, 'GB');
    assert.deepEqual(d.trends.map((t) => [t.title, t.traffic]), [['big storm', '50,000+'], ['election', '2000+']]);
    assert.deepEqual(d.trends[0].news, [{ title: 'Storm & floods', url: 'https://news.example/storm', source: 'Example News' }],
      'entities decoded, the javascript: link dropped');
    assert.equal(d.social[0].url, 'https://bsky.app/profile/did:plc:x/feed/1');
    assert.equal(d.social[1].url, 'https://bsky.app/search?q=Odd%20link', 'a link that is not a path becomes a search');
    assert.deepEqual(d.headlines.map((h) => [h.title, h.source]), [
      ['Quake hits coast', 'BBC News'],
      ['Summit ends without deal', 'Example Times'],
      ['Markets rally – again', 'BBC News'],
      ['Talks resume', 'Al Jazeera'],
    ], 'the duplicate quake story kept once (the newer), outlet split off the Google News title');
    assert.deepEqual(d.problems, {});
    const gn = new URL(s.mock.callsTo('news.google.com')[0].url);
    assert.equal(gn.searchParams.get('gl'), 'GB');
    assert.equal(new URL(s.mock.callsTo('trends.google.com')[0].url).searchParams.get('geo'), 'GB');
  });

  test('an unknown country is refused before anything is fetched', async () => {
    const r = await s.api('/api/intel/feeds', { geo: 'XX&x=1' });
    assert.equal(r.status, 400);
    assert.equal(s.mock.calls.length, 0);
  });

  test('one feed failing leaves the others', async () => {
    s.mock.fail('feeds.bbci.co.uk', 500);
    s.mock.fail('public.api.bsky.app', 502);
    const d = (await s.api('/api/intel/feeds')).json();
    assert.equal(d.geo, 'US');
    assert.match(d.problems.bbc, /HTTP 500/);
    assert.match(d.problems.bluesky, /HTTP 502/);
    assert.deepEqual(d.social, []);
    assert.ok(d.headlines.length >= 3);
    assert.ok(d.trends.length);
  });
});

describe('the 90-day limit', () => {
  test('a Statuspage site whose only incident is older is reported as working', async () => {
    const box = (await s.api('/api/intel/status')).json().services.find((x) => x.id === 'box');
    assert.equal(box.state, 'ok');
    assert.deepEqual(box.incidents, []);
    assert.equal(box.summary, 'No recent incidents');
  });

  test('the cut-off is by start, falling back to the last update', () => {
    const day = 86400e3;
    const now = Date.parse('2026-12-08T00:00:00Z');
    const at = (d) => new Date(now - d * day).toISOString();
    const kept = s.mod.intelRecent([
      { title: 'a', started: at(89) }, { title: 'b', started: at(91) },
      { title: 'c', updated: at(10) }, { title: 'd', updated: at(120) }, { title: 'e' },
    ], now).map((i) => i.title);
    assert.deepEqual(kept, ['a', 'c', 'e']);
    assert.equal(s.mod.INTEL_MAX_AGE_MS, 90 * day);
  });
});

describe('/api/intel/live', () => {
  const CBS = 'UC8p1vwvWtl6T73JiExfWs1g';
  test("the video a channel is live with, read from its public /live page", async () => {
    const d = (await s.api('/api/intel/live', { channel: CBS })).json();
    assert.deepEqual(d, { channel: CBS, videoId: 'L8p1vwvWtl6', title: 'LIVE: Hearing & briefing', via: 'page' });
    assert.equal(s.mock.callsTo('www.googleapis.com').length, 0, 'no API quota spent');
    await s.api('/api/intel/live', { channel: CBS });
    assert.equal(s.mock.callsTo('www.youtube.com').length, 1, 'held for ten minutes');
  });

  test('a channel that is off air, or whose /live is a past stream, has no video', async () => {
    const off = (await s.api('/api/intel/live', { channel: 'UCoMdktPbSTixAyNGwb-UYkQ' })).json();
    assert.equal(off.videoId, null);
    const past = (await s.api('/api/intel/live', { channel: 'UCncsusatTESTchannel0001' })).json();
    assert.equal(past.videoId, 'D9nujG0PUTQ', 'not the past stream: the API (a key is set) finds the live one');
    assert.equal(past.via, 'api');
  });

  test('when the page cannot be read, the API answers; without a key, no video', async () => {
    s.mock.fail('www.youtube.com', 503);
    const d = (await s.api('/api/intel/live', { channel: 'UCncsusatTESTchannel0001' })).json();
    assert.deepEqual([d.videoId, d.via], ['D9nujG0PUTQ', 'api']);
    const t = await startServer();
    try {
      t.mock.fail('www.youtube.com', 503);
      const n = (await t.api('/api/intel/live', { channel: CBS })).json();
      assert.equal(n.videoId, null);
      assert.match(n.problem, /HTTP 503/);
      assert.equal(t.mock.callsTo('www.googleapis.com').length, 0);
    } finally { await t.close(); }
  });

  test('only a YouTube channel id is accepted', async () => {
    for (const channel of ['', 'cspan', 'UC8p1vwvWtl6T73JiExfWs1g/../x', 'UC8p1vwvWtl6T73JiExfWs1gX']) {
      assert.equal((await s.api('/api/intel/live', { channel })).status, 400, channel);
    }
    assert.equal(s.mock.calls.length, 0);
  });
});

describe('the panel was renamed from Intel to Datafeeds', () => {
  test('cache.conf still accepts the old intel.refresh name', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'op-conf-')), 'cache.conf');
    const was = s.mod.RETAIN['datafeeds.refresh'];
    try {
      fs.writeFileSync(f, '[intel]\nrefresh = 12m\n');
      const r = s.mod.loadCacheConf(f);
      assert.deepEqual(r.problems, []);
      assert.equal(s.mod.RETAIN['datafeeds.refresh'], 12 * 60_000);
    } finally {
      s.mod.loadCacheConf();
      s.mod.RETAIN['datafeeds.refresh'] = was;
    }
  });
});

describe('feed parsing', () => {
  test('Atom entries with href links and RDF dates', () => {
    const items = s.mod.feedItems(`<feed><entry><title type="html">A &lt;i&gt;b&lt;/i&gt;</title>
      <link rel="alternate" href="https://x.example/1"/><updated>2026-12-01T00:00:00Z</updated></entry></feed>`);
    assert.deepEqual(items.map(({ block, ...i }) => i), [{
      title: 'A b', url: 'https://x.example/1', published: '2026-12-01T00:00:00.000Z', summary: null, source: null,
    }]);
  });
});
