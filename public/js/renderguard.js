// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 hexadec
/**
 * Keeps one bad record from freezing the globe.
 *
 * Cesium sizes its depth frustums from the nearest and farthest thing in
 * view. A single position that is not a number (NaN or Infinity) anywhere in
 * the scene, or in the camera itself, makes that size NaN, the frame throws
 * "RangeError: Invalid array length" from createPotentiallyVisibleSet, and
 * the widget stops its render loop for good behind a red error panel.
 *
 * Instead: on a render error, find what has a non-numeric position, take it
 * out of the scene, say which layer it came from, and start drawing again.
 * If the error keeps coming back with nothing left to remove, give up and
 * show Cesium's panel as before, so a real fault is not hidden behind an
 * endless retry.
 */

/** Run fn after n animation frames (or timeouts where there are none). */
function afterFrames(n, fn) {
  const raf = globalThis.requestAnimationFrame || ((f) => setTimeout(f, 16));
  const step = (left) => (left <= 0 ? fn() : raf(() => step(left - 1)));
  step(n);
}

const finite = (p) => !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);

/** Give up after this many render errors inside the window. */
export const GUARD_MAX_ERRORS = 3;
export const GUARD_WINDOW_MS = 10_000;

/** Every position an entity draws at, as [what, value] pairs. */
function entityPositions(entity, time) {
  const out = [];
  const get = (prop) => {
    try { return prop?.getValue ? prop.getValue(time) : prop; } catch { return undefined; }
  };
  const pos = get(entity.position);
  if (pos) out.push(['position', pos]);
  for (const kind of ['polyline', 'wall', 'corridor']) {
    const list = get(entity[kind]?.positions);
    if (Array.isArray(list)) for (const p of list) out.push([`${kind} vertex`, p]);
  }
  const hier = get(entity.polygon?.hierarchy);
  const ring = Array.isArray(hier) ? hier : hier?.positions;
  if (Array.isArray(ring)) for (const p of ring) out.push(['polygon vertex', p]);
  return out;
}

/** The entity collections in the viewer, each with the layer id it belongs to. */
function entityCollections(viewer) {
  const out = [];
  if (viewer.entities) out.push({ layer: 'default', entities: viewer.entities });
  const ds = viewer.dataSources;
  for (let i = 0; i < (ds?.length || 0); i++) {
    const s = ds.get(i);
    if (s?.entities) out.push({ layer: s.name || `datasource ${i}`, entities: s.entities });
  }
  return out;
}

/**
 * Everything in the scene with a position that is not a number.
 *
 * Entities are reported with the collection to remove them from. Primitives
 * that live in a point, billboard or label collection (the satellites layer
 * draws that way) are reported with the item itself: a layer may address
 * them by index, so they are hidden and parked rather than removed.
 */
export function findBadObjects(viewer, time) {
  const bad = [];

  for (const { layer, entities } of entityCollections(viewer)) {
    for (const entity of entities.values || []) {
      const hit = entityPositions(entity, time).find(([, p]) => !finite(p));
      if (hit) bad.push({ kind: 'entity', layer, id: entity.id, what: hit[0], entity, entities });
    }
  }

  // Where an EntityCluster (one per data source) keeps the billboards,
  // labels and points it draws entities with. Private in Cesium 1.145, and
  // the only way to reach them; a later Cesium that renames them just means
  // these are not searched, never an error.
  const CLUSTER_COLLECTIONS = ['_billboardCollection', '_labelCollection', '_pointCollection'];

  const seen = new Set();
  const walk = (col, inCluster = false) => {
    if (!col || seen.has(col) || col.isDestroyed?.()) return;
    seen.add(col);
    const n = typeof col.length === 'number' ? col.length : 0;
    if (typeof col.get !== 'function') return;
    for (let i = 0; i < n; i++) {
      let item;
      try { item = col.get(i); } catch { continue; }
      if (!item) continue;
      if (typeof item.length === 'number' && typeof item.get === 'function') { walk(item, inCluster); continue; }
      if (CLUSTER_COLLECTIONS.some((k) => item[k])) {
        for (const k of CLUSTER_COLLECTIONS) walk(item[k], true);
        continue;
      }
      if ('position' in item && item.position !== undefined && !finite(item.position)) {
        // The billboard, point or label an entity drew with. Removing the
        // entity is not enough: Cesium keeps its graphic in a pool, hidden
        // but still at the bad position, and still counted in the bounds
        // that broke the frame. It is parked like any other, but not
        // counted twice in what the operator is told.
        const owned = inCluster || !!(item.id && typeof item.id === 'object' && 'entityCollection' in item.id);
        const layer = (item.id && typeof item.id === 'object' && item.id.layer) || 'primitive';
        bad.push({ kind: 'primitive', owned, layer, id: item.id?.record?.name ?? item.id?.id ?? i, what: 'position', item });
      }
    }
  };
  walk(viewer.scene?.primitives);

  return bad;
}

/** Whether the camera's own frame is all numbers. */
export function cameraIsFinite(camera) {
  return ['position', 'direction', 'up', 'right'].every((k) => finite(camera?.[k]));
}

/** Take the bad objects out of the scene. Returns how many were dealt with. */
export function removeBadObjects(bad) {
  let n = 0;
  for (const b of bad) {
    try {
      if (b.kind === 'entity') {
        if (b.entities.remove(b.entity)) n++;
      } else {
        b.item.show = false;
        // Parked at the centre of the earth, which is a number, and hidden.
        b.item.position = new Cesium.Cartesian3(0, 0, 0);
        n++;
      }
    } catch (e) {
      console.warn('[render-guard] could not remove', b, e);
    }
  }
  return n;
}

/** "3 from Satellites, 1 from Flights". */
export function summarize(bad, label = (id) => id) {
  const by = new Map();
  for (const b of bad) by.set(b.layer, (by.get(b.layer) || 0) + 1);
  return [...by].map(([layer, n]) => `${n} from ${label(layer)}`).join(', ');
}

/**
 * Watch the viewer's render errors and recover from the ones a bad position
 * causes. The viewer should be built with showRenderLoopErrors: false, or
 * Cesium shows its panel before this has a chance to fix anything.
 *
 * @param viewer  the Cesium.Viewer
 * @param opts.label   layer id -> name shown to the operator
 * @param opts.notify  message -> shown to the operator (a toast)
 * @param opts.now     clock, for tests
 */
export function installRenderGuard(viewer, { label = (id) => id, notify = () => {}, now = () => Date.now() } = {}) {
  const scene = viewer.scene;
  const camera = viewer.camera;
  let lastGood = null;
  let errors = [];
  let gaveUp = false;

  // Remember the last camera that drew a frame, to go back to if the camera
  // itself is what went bad.
  scene.postRender.addEventListener(() => {
    if (!cameraIsFinite(camera)) return;
    lastGood = {
      position: Cesium.Cartesian3.clone(camera.position),
      direction: Cesium.Cartesian3.clone(camera.direction),
      up: Cesium.Cartesian3.clone(camera.up),
      right: Cesium.Cartesian3.clone(camera.right),
    };
  });

  const restoreCamera = () => {
    if (lastGood) {
      for (const k of ['position', 'direction', 'up', 'right']) {
        Cesium.Cartesian3.clone(lastGood[k], camera[k]);
      }
    } else {
      camera.setView({ destination: Cesium.Cartesian3.fromDegrees(0, 0, 20_000_000) });
    }
  };

  const onError = (_scene, error) => {
    if (gaveUp) return;
    const t = now();
    errors = errors.filter((e) => t - e < GUARD_WINDOW_MS);
    errors.push(t);

    const time = viewer.clock?.currentTime;
    const badCamera = !cameraIsFinite(camera);
    const bad = findBadObjects(viewer, time);

    console.error('[render-guard] Cesium render error', error);
    if (badCamera) {
      console.warn('[render-guard] camera had a non-numeric position or orientation; restored the last good view',
        { position: camera.position, direction: camera.direction, up: camera.up, right: camera.right });
    }
    // What the operator is told about: the records, not the graphics Cesium
    // drew them with.
    const shown = bad.filter((b) => !b.owned);
    for (const b of shown) {
      console.warn(`[render-guard] ${label(b.layer)}: ${b.kind} ${String(b.id)} has a non-numeric ${b.what}`,
        b.entity ?? b.item);
    }

    if (errors.length > GUARD_MAX_ERRORS || (!badCamera && !bad.length && errors.length === GUARD_MAX_ERRORS)) {
      gaveUp = true;
      const why = badCamera || bad.length
        ? 'Rendering kept failing after removing objects with bad positions.'
        : 'No object with a bad position was found to remove.';
      viewer.cesiumWidget?.showErrorPanel?.('An error occurred while rendering. Rendering has stopped.', why, error);
      return;
    }

    if (badCamera) restoreCamera();
    removeBadObjects(bad);
    const removed = shown.length;

    if (badCamera || removed) {
      const parts = [];
      if (removed) parts.push(`dropped ${removed} object${removed === 1 ? '' : 's'} with a bad position (${summarize(shown, label)})`);
      if (badCamera) parts.push('reset a camera that had a bad position');
      notify(`Render error recovered: ${parts.join('; ')}. Details in the console.`);
    }

    // Cesium's widget turned its render loop off on the way here. Turn it
    // back on; with nothing found to remove, this is the retry that tells a
    // passing glitch (one frame mid-flight) from a fault that persists.
    //
    // Not straight away: this runs inside the failing frame, and the old
    // loop still queues one more animation frame after it returns. That
    // frame sees the loop switched off and lets it end. Restarting before
    // then would leave two loops drawing every frame; two frames later the
    // old one is gone.
    afterFrames(2, () => {
      if (gaveUp || viewer.isDestroyed?.()) return;
      viewer.useDefaultRenderLoop = true;
      scene.requestRender?.();
    });
  };

  scene.renderError.addEventListener(onError);
  return {
    get gaveUp() { return gaveUp; },
    dispose() { scene.renderError.removeEventListener(onError); },
  };
}
