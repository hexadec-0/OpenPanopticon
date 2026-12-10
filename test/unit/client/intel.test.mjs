// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { customScreenUrl, ago } from '../../../public/js/intel.js';

const APP = 'http://127.0.0.1:8420';
const url = (t) => customScreenUrl(t, APP).url;
const err = (t) => customScreenUrl(t, APP).error;

describe('custom screen addresses', () => {
  test('http and https pages, public or on the local network', () => {
    assert.equal(url('https://example.org/x'), 'https://example.org/x');
    assert.equal(url('http://192.168.1.20:3000/d/home'), 'http://192.168.1.20:3000/d/home');
    assert.equal(url('http://example.org/'), 'http://example.org/');
  });

  test('with no scheme typed: http for local-looking hosts, https for the rest', () => {
    assert.equal(url('example.org/x'), 'https://example.org/x');
    assert.equal(url('8.8.8.8'), 'https://8.8.8.8/');
    for (const [t, want] of [['localhost:3000/d', 'http://localhost:3000/d'], ['192.168.1.5:8080', 'http://192.168.1.5:8080/'],
      ['10.0.0.2', 'http://10.0.0.2/'], ['172.20.1.1', 'http://172.20.1.1/'], ['grafana:3000', 'http://grafana:3000/'],
      ['nas.local/', 'http://nas.local/'], ['router.lan', 'http://router.lan/']]) assert.equal(url(t), want, t);
  });

  test('other schemes, sign-in details and the app itself are refused', () => {
    for (const t of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'file:///etc/passwd', 'vbscript:x', 'ftp://example.org/']) {
      assert.match(err(t), /Only http:\/\/ and https:\/\//, t);
    }
    assert.match(err('https://user:pw@example.org/'), /sign-in/);
    assert.match(err('http://127.0.0.1:8420/'), /cannot show itself/);
    assert.match(err('127.0.0.1:8420'), /cannot show itself/);
    assert.match(err('   '), /Enter an address/);
  });

  test('YouTube watch, share, live and shorts links become the embedded player', () => {
    const embed = 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&mute=1&enablejsapi=1';
    for (const t of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30', 'youtu.be/dQw4w9WgXcQ',
      'https://m.youtube.com/live/dQw4w9WgXcQ', 'https://youtube.com/shorts/dQw4w9WgXcQ']) assert.equal(url(t), embed, t);
    assert.equal(url('https://www.youtube.com/@cspan'), 'https://www.youtube.com/@cspan', 'a channel page is left alone');
  });
});

test('ago', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  assert.equal(ago('2026-12-08T11:59:30Z', now), 'just now');
  assert.equal(ago('2026-12-08T11:15:00Z', now), '45m ago');
  assert.equal(ago('2026-12-08T03:00:00Z', now), '9h ago');
  assert.equal(ago('2026-12-05T12:00:00Z', now), '3d ago');
  assert.equal(ago('nonsense', now), '');
});
