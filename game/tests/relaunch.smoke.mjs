import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { withBrowser } from './browser-helpers.mjs';

const target = process.env.WEB_TARGET || 'web-release';
const root = fileURLToPath(new URL(`../build/${target}`, import.meta.url));
const artifacts = fileURLToPath(new URL('../.artifacts/relaunch/', import.meta.url));
const RELAUNCHES = Number(process.env.RELAUNCHES || 4);
// One first-time species per harbor visit, so each return starts a fresh poster-prewarm load
// for art the next dive needs immediately.
const NEW_SPECIES = ['enemy_normal_01_moon_jelly', 'enemy_elite_02_iron_hermit', 'enemy_normal_08_comb_jelly',
  'enemy_normal_07_moon_snail', 'enemy_elite_03_spear_guard', 'enemy_normal_03_electric_eel'];
const LAYER_BUNDLES = ['sunlight', 'twilight', 'abyss', 'dive'];

async function controller(page, name) {
  await page.waitForFunction(() => typeof System !== 'undefined');
  await page.evaluate(async () => { window.cc ??= await System.import('cc'); });
  // 'c' is the live DiveController, 'h' the live HarborController; rebound after every scene switch.
  await page.waitForFunction(name => {
    const scene = window.cc.director.getScene();
    const found = scene?.getChildByName('Canvas')?.getComponent(name);
    if (!found?.[name === 'DiveController' ? 'hud' : 'view']) return false;
    window[name === 'DiveController' ? 'c' : 'h'] = found;
    return true;
  }, name, { timeout: 30000 });
}
async function click(page, name) {
  const point = await page.evaluate(name => {
    const find = n => n.name === name && n.activeInHierarchy ? n : n.children.map(find).find(Boolean);
    const n = find(window.cc.director.getScene()); if (!n) return null;
    const t = n.getComponent(window.cc.UITransform), b = t.getBoundingBoxToWorld(), visible = window.cc.view.getVisibleSize();
    return { x: (b.x + b.width / 2) / visible.width * innerWidth, y: innerHeight - (b.y + b.height / 2) / visible.height * innerHeight };
  }, name);
  if (!point) return false;
  await page.mouse.click(point.x, point.y);
  return true;
}
/** The dive scene is up: its art is loaded and nothing pauses the session. */
async function diveInteractive(page) {
  await page.waitForFunction(() => window.c.hud.sea.status === 'ready' && !window.c.session.pause.paused, null, { timeout: 30000 });
}
/** Returns through the real Settled entry and leaves the harbor without any dwell. */
async function relaunch(page, { linger, errors, round }) {
  const entered = await click(page, 'primary-touch');
  if (!entered) {
    const stuck = await page.evaluate(() => { const names = []; const walk = (n, d) => { if (d > 7) return; if (/touch|Overlay/.test(n.name)) names.push(`${n.name}${n.activeInHierarchy ? '' : '(inactive)'}`); n.children.forEach(ch => walk(ch, d + 1)); }; walk(window.cc.director.getScene(), 0);
      return { state: window.c?.session?.state, sea: window.c?.hud?.sea?.status, enabled: window.c?.enabled, paused: [...(window.c?.session?.pause?.reasons ?? [])], names }; });
    throw new Error(`round ${round}: the settled dive offers its harbor entry: ${JSON.stringify({ stuck, errors: errors.slice(0, 6) })}`);
  }
  await controller(page, 'HarborController');
  if (await page.evaluate(() => window.h.view.panel === 'poster')) await click(page, 'close');
  if (linger) await page.waitForFunction(() => window.h.loadingCreatures === undefined, null, { timeout: 20000 });
  const beforeLaunch = await page.evaluate(() => ({ held: window.__relaunch.held, released: window.__relaunch.released,
    warming: window.h.loadingCreatures !== undefined, posterArt: window.h.posterCreatures.size }));
  assert.equal(await click(page, 'LaunchButton'), true, 'the harbor offers its launch button');
  await controller(page, 'DiveController');
  return beforeLaunch;
}
/** Resolves on the first settled sea state: 'ready' is the only one a dive may continue from. */
async function seaState(page) {
  // 'ready' clears the loading pause on the controller's next frame; a diver that only becomes
  // playable after a manual retry never reaches that state.
  await page.waitForFunction(() => ['ready', 'error'].includes(window.c.hud.sea.status), null, { timeout: 30000 });
  await page.waitForFunction(() => window.c.hud.sea.status !== 'ready' || !window.c.session.pause.reasons.includes('assets'), null, { timeout: 15000 });
  return page.evaluate(() => ({ status: window.c.hud.sea.status, paused: [...window.c.session.pause.reasons], loadErrors: window.__relaunch.errors }));
}
/** Sea frames nobody references any more: released prewarm art must not linger in the cache. */
async function unreferencedSeaFrames(page) {
  await page.waitForTimeout(600); // release manager work lands on a later frame
  return page.evaluate(bundles => {
    const cc = window.cc, am = cc.assetManager, out = [];
    for (const name of bundles) {
      const bundle = am.getBundle(name); if (!bundle) continue;
      am.assets.forEach(asset => { if (asset instanceof cc.SpriteFrame && asset.refCount === 0 && bundle.getAssetInfo(asset._uuid)) out.push(`${name}/${asset.name}`); });
    }
    return out;
  }, LAYER_BUNDLES);
}

/** Adversarial scheduling, installed test-side: holds the harbor's per-key poster loads until the
 *  next dive view has its directory load for the same bundle in flight, then lets both finish
 *  against the same assets. A fast relaunch on a slow device produces exactly this ordering. */
async function holdPosterLoadsUntilTheDiveLoads(page) {
  await page.evaluate(() => {
    const cc = window.cc, bundle = cc.AssetManager.Bundle.prototype;
    const state = window.__relaunch = { gate: true, held: 0, released: 0, errors: [], waiters: [], dirStarted: {}, dirs: [], releaseDelay: 0 };
    const load = bundle.load, loadDir = bundle.loadDir;
    bundle.load = function (...args) {
      const path = args[0], done = args[args.length - 1];
      if (this.name === 'meta' || typeof path !== 'string' || typeof done !== 'function') return load.apply(this, args);
      const go = () => load.apply(this, args);
      if (state.gate && !state.dirStarted[this.name]) { state.held++; state.waiters.push({ bundle: this.name, go }); return undefined; }
      return go();
    };
    bundle.loadDir = function (...args) {
      const done = args[args.length - 1];
      if (this.name === 'meta' || typeof done !== 'function') return loadDir.apply(this, args);
      const name = this.name;
      state.dirStarted[name] = true;
      state.dirs ??= [];
      state.dirs.push({ bundle: name, t: Math.round(performance.now()) });
      const due = state.waiters.filter(waiter => waiter.bundle === name);
      state.waiters = state.waiters.filter(waiter => waiter.bundle !== name);
      // Release right away or a beat later: both interleavings occur on real devices.
      const release = () => due.forEach(waiter => { state.released++; waiter.go(); });
      state.releaseDelay ? setTimeout(release, state.releaseDelay) : release();
      args[args.length - 1] = done;
      return loadDir.apply(this, args);
    };
    const sea = Object.getPrototypeOf(window.c.hud.sea), loadLayer = sea.load;
    sea.load = async function (...args) {
      try { return await loadLayer.apply(this, args); }
      catch (error) { state.errors.push(`${args[0]}: ${error?.message ?? error}`); throw error; }
    };
  });
}

test(`${target}: immediate relaunches after first-time creatures keep every sea asset loadable`, { timeout: 300000 }, async () => {
  await mkdir(artifacts, { recursive: true });
  await withBrowser(root, async (page, _b, url) => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    page.on('console', e => { if (e.type() === 'error') errors.push(e.text()); });
    await page.goto(url);
    await controller(page, 'DiveController');
    await diveInteractive(page);
    // Tutorial dive on the production fixed clock, settled through the real receipt.
    await page.evaluate(() => { window.c.enabled = false; });
    await page.evaluate(async () => {
      const c = window.c, s = c.session;
      for (let i = 0; i < 2400 && s.snapshot.activeSeconds < 61; i++) { s.setInput(0, s.depth < 60 ? 60 : -20); s.advance(1 / 6); }
      s.setInput(0, 0); c.dives.save(s); s.requestReturn(); s.arriveHarbor(); c.dives.settle(s);
    });
    await page.reload();
    await controller(page, 'DiveController');
    await diveInteractive(page);
    await holdPosterLoadsUntilTheDiveLoads(page);

    const rounds = [];
    for (let round = 1; round <= RELAUNCHES; round++) {
      // The last round behaves like a player who lingers: the prewarm finishes inside the harbor.
      const linger = round === RELAUNCHES;
      await page.evaluate(gate => { window.__relaunch.gate = gate; }, !linger);
      if (round > 1) {
        await diveInteractive(page);
        const met = await page.evaluate(async ({ key, depth }) => {
          const c = window.c, s = c.session, b = s.battle;
          c.enabled = false;
          const fresh = !b.encounters.has(key);
          b.spawnEnemy({ x: b.player.x + 110, y: 50, assetKey: key, spawnDepth: 50 });
          for (let i = 0; i < 1800 && b.stats.maxDepth < depth; i++) { s.setInput(0, 200); s.advance(1 / 30); }
          s.setInput(0, 0);
          c.dives.save(s); s.requestReturn(); s.arriveHarbor(); c.dives.settle(s);
          // The disabled controller cannot repaint; draw the settled overlay so the real
          // harbor entry button is clickable, exactly like the shipped harness does.
          c.hud.render(s, '', c.ads.view, c.economy.snapshot);
          return { fresh, maxDepth: Math.floor(b.stats.maxDepth), record: c.economy.snapshot.objectives.record };
        }, { key: NEW_SPECIES[round - 1], depth: 130 * round });
        assert.equal(met.fresh, true, `round ${round}: ${NEW_SPECIES[round - 1]} must be a first-time encounter`);
        assert.ok(met.record.encounters.includes(NEW_SPECIES[round - 1]), `round ${round}: the depth record lists the new species`);
      }
      await page.evaluate(delay => { window.__relaunch.releaseDelay = delay; }, (round % 2) * 150);
      const beforeLaunch = await relaunch(page, { linger, errors, round });
      // The next dive generation starts its own directory load; reset the scheduling bookkeeping.
      await page.evaluate(() => { for (const key of Object.keys(window.__relaunch.dirStarted)) delete window.__relaunch.dirStarted[key]; });
      const sea = await seaState(page);
      const detail = await page.evaluate(() => {
        const lease = window.c.hud.sea.leases.get('sunlight'), frames = lease ? [...lease.frames.values()] : [];
        return { held: window.__relaunch.held, released: window.__relaunch.released, total: frames.length,
          dirs: window.__relaunch.dirs, dirStarted: window.__relaunch.dirStarted, waiters: window.__relaunch.waiters.map(w => w.bundle),
          dead: frames.filter(frame => !cc.isValid(frame, true) || !frame.name).map(frame => frame.name) };
      });
      rounds.push({ round, linger, beforeLaunch, sea, ...detail });
      if (sea.status !== 'ready') await page.screenshot({ path: `${artifacts}/stuck-${target}.png` });
      assert.equal(sea.status, 'ready', `round ${round}: sea art after an immediate relaunch ${JSON.stringify(rounds.at(-1))}`);
      assert.ok(!sea.paused.includes('assets'), `round ${round}: the dive must not wait on a sea reload`);
      assert.ok(detail.total > 0 && detail.dead.length === 0, `round ${round}: released sea frames ${JSON.stringify(detail)}`);
      rounds.at(-1).unreferenced = await unreferencedSeaFrames(page);
      assert.deepEqual(rounds.at(-1).unreferenced, [], `round ${round}: prewarm frames left in the asset cache`);
    }
    // The scheduling really was adversarial: each immediate relaunch began with poster loads in
    // flight, and the dive's own directory load is what released them.
    for (const round of rounds.filter(item => !item.linger)) {
      assert.ok(round.beforeLaunch.held - round.beforeLaunch.released > 0, `round ${round.round}: relaunch must start while poster art is still loading`);
      assert.equal(round.released, round.held, `round ${round.round}: dir ${JSON.stringify(round.dirs)} started ${JSON.stringify(round.dirStarted)} detail ${JSON.stringify(round)}`);
    }
    const last = rounds.at(-1).beforeLaunch;
    assert.ok(last.warming === false && last.held === last.released && last.posterArt > 0, `a lingering player still gets warmed poster art: ${JSON.stringify(last)}`);
    assert.deepEqual(errors, []);
    await writeFile(`${artifacts}/relaunch-${target}.json`, JSON.stringify({ target, rounds, errors }, null, 2));
  });
});
