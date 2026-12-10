// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  findBadObjects, removeBadObjects, cameraIsFinite, summarize, installRenderGuard,
  GUARD_MAX_ERRORS,
} from '../../../public/js/renderguard.js';

/* A Cesium small enough to see what the guard does with it. */
class C3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  static clone(a, out = new C3()) { out.x = a.x; out.y = a.y; out.z = a.z; return out; }
  static fromDegrees(lon, lat, h) { return new C3(lon, lat, h); }
}
class Ev {
  constructor() { this.fns = []; }
  addEventListener(f) { this.fns.push(f); }
  removeEventListener(f) { this.fns = this.fns.filter((g) => g !== f); }
  raise(...a) { for (const f of this.fns) f(...a); }
}
const prop = (v) => ({ getValue: () => v });
const entity = (id, pos, extra = {}) => ({ id, position: prop(pos), ...extra });
function entities(list) {
  const values = [...list];
  return {
    get values() { return values; },
    remove(e) { const i = values.indexOf(e); if (i < 0) return false; values.splice(i, 1); return true; },
  };
}
const collection = (items) => ({ length: items.length, get: (i) => items[i] });

function viewer({ sources = [], defaults = [], primitives = [] } = {}) {
  const camera = {
    position: new C3(1, 2, 3), direction: new C3(0, 0, -1), up: new C3(0, 1, 0), right: new C3(1, 0, 0),
    setView({ destination }) { C3.clone(destination, this.position); },
  };
  const scene = { renderError: new Ev(), postRender: new Ev(), primitives: collection(primitives), requestRender() {} };
  const ds = sources.map(([name, list]) => ({ name, entities: entities(list) }));
  return {
    scene, camera,
    entities: entities(defaults),
    dataSources: { length: ds.length, get: (i) => ds[i] },
    clock: { currentTime: 0 },
    useDefaultRenderLoop: false,
    panel: null,
  };
}

/** Same as viewer(), with the error panel recorded on the viewer itself. */
function makeViewer(opts) {
  const v = viewer(opts);
  v.cesiumWidget = { showErrorPanel: (_t, msg) => { v.panel = msg; } };
  return v;
}

const tick = () => new Promise((r) => setTimeout(r, 60));

beforeEach(() => {
  globalThis.Cesium = { Cartesian3: C3 };
  delete globalThis.requestAnimationFrame;
});

describe('findBadObjects', () => {
  test('finds an entity with a NaN position, by layer', () => {
    const good = entity('ok', new C3(1, 1, 1));
    const bad = entity('n1', new C3(NaN, 0, 0));
    const v = makeViewer({ sources: [['flights', [good, bad]]] });
    const found = findBadObjects(v, 0);
    assert.equal(found.length, 1);
    assert.equal(found[0].layer, 'flights');
    assert.equal(found[0].id, 'n1');
  });

  test('looks inside polylines and polygons, and catches Infinity', () => {
    const line = { id: 'route', polyline: { positions: prop([new C3(1, 1, 1), new C3(Infinity, 0, 0)]) } };
    const poly = { id: 'zone', polygon: { hierarchy: prop({ positions: [new C3(0, NaN, 0)] }) } };
    const v = makeViewer({ sources: [['events', [line, poly]]] });
    assert.deepEqual(findBadObjects(v, 0).map((b) => [b.id, b.what]),
      [['route', 'polyline vertex'], ['zone', 'polygon vertex']]);
  });

  test('finds a point primitive with a bad position, nested in a collection', () => {
    const pts = [{ position: new C3(1, 1, 1), id: { layer: 'satellites', record: { name: 'OK' } } },
      { position: new C3(NaN, NaN, NaN), id: { layer: 'satellites', record: { name: 'DECAYED' } }, show: true }];
    const v = makeViewer({ primitives: [collection([collection(pts)])] });
    const found = findBadObjects(v, 0);
    assert.equal(found.length, 1);
    assert.equal(found[0].layer, 'satellites');
    assert.equal(found[0].id, 'DECAYED');
  });

  test('an entity graphic Cesium pooled after removal is found, marked owned', () => {
    // A removed entity's billboard stays in the collection, hidden, at the
    // bad position, and still breaks the frame bounds.
    const gone = { id: 'n1', entityCollection: null };
    const bb = { position: new C3(NaN, 0, 0), show: false, id: gone };
    const v = makeViewer({ primitives: [collection([collection([bb])])] });
    const found = findBadObjects(v, 0);
    assert.equal(found.length, 1);
    assert.equal(found[0].owned, true);
    removeBadObjects(found);
    assert.deepEqual(findBadObjects(v, 0), []);
  });

  test('a clean scene has nothing to report', () => {
    const v = makeViewer({ sources: [['webcams', [entity('a', new C3(1, 2, 3))]]] });
    assert.deepEqual(findBadObjects(v, 0), []);
  });
});

describe('removeBadObjects', () => {
  test('removes entities, hides and parks primitives', () => {
    const bad = entity('n1', new C3(NaN, 0, 0));
    const pt = { position: new C3(NaN, 0, 0), show: true, id: { layer: 'satellites' } };
    const v = makeViewer({ sources: [['flights', [bad]]], primitives: [collection([pt])] });
    assert.equal(removeBadObjects(findBadObjects(v, 0)), 2);
    assert.equal(v.dataSources.get(0).entities.values.length, 0);
    assert.equal(pt.show, false);
    assert.deepEqual([pt.position.x, pt.position.y, pt.position.z], [0, 0, 0]);
    assert.deepEqual(findBadObjects(v, 0), []);
  });
});

test('summarize names layers through the label function', () => {
  const s = summarize([{ layer: 'satellites' }, { layer: 'satellites' }, { layer: 'flights' }],
    (id) => id.toUpperCase());
  assert.equal(s, '2 from SATELLITES, 1 from FLIGHTS');
});

test('cameraIsFinite', () => {
  const v = makeViewer();
  assert.ok(cameraIsFinite(v.camera));
  v.camera.up.y = NaN;
  assert.ok(!cameraIsFinite(v.camera));
});

describe('installRenderGuard', () => {
  test('drops the bad object, says which layer, and restarts the render loop', async () => {
    const bad = entity('n1', new C3(NaN, 0, 0));
    const v = makeViewer({ sources: [['flights', [bad]]] });
    const notes = [];
    installRenderGuard(v, { label: (id) => (id === 'flights' ? 'Flights' : id), notify: (m) => notes.push(m) });
    v.scene.renderError.raise(v.scene, new RangeError('Invalid array length'));
    assert.equal(v.dataSources.get(0).entities.values.length, 0);
    assert.match(notes[0], /dropped 1 object .*1 from Flights/);
    assert.equal(v.useDefaultRenderLoop, false, 'not restarted inside the failing frame');
    await tick();
    assert.equal(v.useDefaultRenderLoop, true);
    assert.equal(v.panel, null);
  });

  test('puts a NaN camera back where it last drew', async () => {
    const v = makeViewer();
    const notes = [];
    installRenderGuard(v, { notify: (m) => notes.push(m) });
    v.scene.postRender.raise();
    v.camera.position.x = NaN;
    v.scene.renderError.raise(v.scene, new RangeError('Invalid array length'));
    assert.deepEqual([v.camera.position.x, v.camera.position.y, v.camera.position.z], [1, 2, 3]);
    assert.match(notes[0], /reset a camera/);
    await tick();
    assert.equal(v.useDefaultRenderLoop, true);
  });

  test('gives up and shows the panel when the error persists with nothing to remove', async () => {
    let t = 0;
    const v = makeViewer();
    const g = installRenderGuard(v, { now: () => t });
    for (let i = 0; i < GUARD_MAX_ERRORS; i++) {
      t += 100;
      v.scene.renderError.raise(v.scene, new Error('shader'));
    }
    assert.ok(g.gaveUp);
    assert.match(v.panel, /No object with a bad position/);
    await tick();
    assert.equal(v.useDefaultRenderLoop, false, 'stays stopped once it has given up');
  });

  test('errors spread out over time keep being recovered', async () => {
    let t = 0;
    const v = makeViewer();
    const g = installRenderGuard(v, { now: () => t });
    for (let i = 0; i < 6; i++) {
      t += 30_000;
      v.scene.renderError.raise(v.scene, new Error('glitch'));
    }
    assert.ok(!g.gaveUp);
  });
});
