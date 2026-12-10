// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { levelFor } from '../../../public/js/uniform.js';

describe('levelFor', () => {
  test('one 256 px tile per ground pixel at level 0 is the whole equator', () => {
    assert.equal(levelFor((2 * Math.PI * 6378137) / 256, 0), 0);
  });

  test('halving the ground per pixel adds one level', () => {
    const a = levelFor(10, 0.6);
    assert.equal(levelFor(5, 0.6), a + 1);
  });

  test('~19 m/px over Raleigh is about level 13', () => {
    assert.equal(levelFor(15.5, 35.8 * Math.PI / 180), 13);
  });
});

describe('UniformDetail at altitude', () => {
  /** Just enough viewer for the pinning logic, with no rendering. */
  function fakeViewer(height) {
    const ev = () => ({ addEventListener() {} });
    const layers = [];
    return {
      camera: { positionCartographic: { height }, moveEnd: ev(), changed: ev() },
      scene: {
        globe: { tileLoadProgressEvent: ev(), baseColor: 'blue', tilesLoaded: false },
        requestRender() {},
      },
      imageryLayers: {
        _list: layers,
        add: (l, i) => layers.splice(i ?? layers.length, 0, l),
        remove: (l) => { const i = layers.indexOf(l); if (i >= 0) layers.splice(i, 1); },
        contains: (l) => layers.includes(l),
        indexOf: (l) => layers.indexOf(l),
      },
    };
  }

  test('above the release height it lets go and leaves only the base map', async () => {
    globalThis.Cesium = {};
    const { UniformDetail, RELEASE_ABOVE_M } = await import('../../../public/js/uniform.js');
    const viewer = fakeViewer(RELEASE_ABOVE_M + 50_000);
    const base = { show: true };
    viewer.imageryLayers.add(base);
    const u = new UniformDetail(viewer, () => base);
    u.layer = { alpha: 1 }; viewer.imageryLayers.add(u.layer);
    await u.update();
    assert.equal(u.active, false);
    assert.equal(base.show, true);
    assert.deepEqual(viewer.imageryLayers._list, [base]);
  });

  test('the base stays on under the pinned layer, so unloaded ground is never a hole', async () => {
    const tiles = { maximumLevel: 19 };
    globalThis.Cesium = {
      ImageryLayer: class { constructor(p, o) { this.provider = p; Object.assign(this, o); } },
    };
    const { UniformDetail } = await import('../../../public/js/uniform.js');
    const viewer = fakeViewer(10_000);
    const list = viewer.imageryLayers._list;
    const base = { show: true };
    viewer.imageryLayers.add(base);
    const u = new UniformDetail(viewer, () => base);
    u.build(tiles, { tier: 'high', level: 15, floor: 13 }, base);
    clearTimeout(u.flushTimer);
    assert.equal(u.layer.minimumTerrainLevel, 13);
    assert.deepEqual(list, [base, u.layer], 'directly above the base');
    assert.equal(u.layer.alpha, 0, 'the new level loads invisibly');

    u.builtAt = -1e9;
    u.flush();
    assert.equal(u.layer.alpha, 1, 'revealed once loaded');
    assert.equal(base.show, true, 'the base is never hidden');
    assert.equal(viewer.scene.globe.baseColor, 'blue', 'the globe colour is left alone');

    const old = u.layer;
    u.build(tiles, { tier: 'high', level: 16, floor: 13 }, base);
    clearTimeout(u.flushTimer);
    assert.deepEqual(list, [base, old, u.layer], 'the old level stays up while the new one loads');
    u.builtAt = -1e9;
    u.flush();
    assert.deepEqual(list, [base, u.layer], 'then goes');

    u.release();
    assert.deepEqual(list, [base], 'release leaves only the base');
    assert.equal(base.show, true);
  });
});
