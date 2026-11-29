import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { withBrowser } from './browser-helpers.mjs';

const target = process.env.WEB_TARGET || 'web-release';
const root = fileURLToPath(new URL(`../build/${target}`, import.meta.url));
const artifacts = fileURLToPath(new URL('../.artifacts/progression/', import.meta.url));
const balance = JSON.parse(await readFile(fileURLToPath(new URL('../../shared/config/balance.json', import.meta.url)), 'utf8'));
// SUNLIGHT_TUNING lives in SeaContent.ts (battle has no balance-table dependency); parse the
// literal so the harness always uses the shipped first-layer numbers instead of a copy.
const seaContentSource = await readFile(fileURLToPath(new URL('../assets/scripts/battle/SeaContent.ts', import.meta.url)), 'utf8');
const LAYER_TUNING = Object.fromEntries(['SUNLIGHT', 'TWILIGHT', 'ABYSS'].map(name => {
  const body = new RegExp(`export const ${name}_TUNING = Object.freeze\\({([^}]*)}\\)`).exec(seaContentSource)?.[1] ?? '';
  const parsed = Object.fromEntries(['maxDepth', 'normalHp', 'eliteHp', 'bossHp', 'bossAttack', 'attack', 'spawnIntervalMultiplier', 'oxygenRateMultiplier']
    .map(key => [key, Number(new RegExp(`${key}:\\s*(-?[0-9.]+)`).exec(body)?.[1])]));
  if (!Object.values(parsed).every(Number.isFinite)) throw new Error(`${name}_TUNING could not be parsed from SeaContent.ts`);
  const layer = name === 'SUNLIGHT' ? 'sunlight' : name === 'TWILIGHT' ? 'twilight' : 'abyss';
  return [layer, parsed];
}));
const MAX_DIVES = Number(process.env.PROGRESS_MAX_DIVES || 80);
// PRD §6.3: the core player dives 5-8 times a day. 4h steps → 6 dives per business day, so the
// daily rescue/oxygen budgets rotate across the run exactly like they do for a real player.
const DAY_STEP_HOURS = Number(process.env.PROGRESS_DAY_STEP_HOURS || 4);
const KILL_SECONDS = Number(process.env.PROGRESS_KILL_SECONDS || 3);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const runStartedAt = new Date().toISOString();
// Determinism: the product derives every dive's spawn tape from its dive id, and the id is
// `dive-${Date.now()}-${Math.random()...}`. Replacing both with seed-fed deterministic
// sources before boot makes every trajectory reproducible for a given PROGRESS_SEED.
const SEED = Number(process.env.PROGRESS_SEED || 1);
const CLOCK_BASE = 1_730_000_000_000 + SEED * 86_400_000;

async function diveReady(page) {
  await page.waitForFunction(() => typeof System !== 'undefined');
  await page.evaluate(async () => { window.cc = await System.import('cc'); });
  await page.waitForFunction(() => {
    window.c = window.cc.director.getScene()?.getChildByName('Canvas')?.getComponent('DiveController');
    return window.c?.hud?.sea?.status === 'ready';
  }, null, { timeout: 30000 });
  // Let the enabled controller clear its own 'assets' pause before it gets disabled.
  await page.waitForFunction(() => !window.c.session.pause.paused, null, { timeout: 30000 });
}
async function harborReady(page) {
  await page.waitForFunction(() => {
    window.h = window.cc.director.getScene()?.getChildByName('Canvas')?.getComponent('HarborController');
    return !!window.h?.view;
  }, null, { timeout: 30000 });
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
  await page.waitForTimeout(120);
  return true;
}

test(`${target}: natural economy progression reaches all three sea layers without injected resources`, { timeout: 2_400_000 }, async () => {
  await mkdir(artifacts, { recursive: true });
  const runStartedAtMs = Date.now();
  await withBrowser(root, async (page, _b, url) => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    page.on('console', e => { if (e.type() === 'error') errors.push(e.text()); });
    // Freeze every DiveController at the first frame its sea is loaded (the same mechanism the
    // newcomer harness uses). The enabled controller's real-time frames used to consume
    // spawn-tape ticks between the launch and the driver's `c.enabled = false` — a load-dependent
    // count that forked whole trajectories (seed 4 dive 38 met its second guardian a game-second
    // earlier under parallel smokes). EVENT_BEFORE_UPDATE fires before that frame's updates, so
    // disabling here costs zero game ticks; update(0) then clears the 'assets' pause by hand.
    await page.addInitScript(() => {
      let busy = false;
      const timer = setInterval(async () => {
        if (typeof System === 'undefined' || busy) return;
        busy = true;
        try {
          const cc = await System.import('cc'), frozen = new WeakSet();
          cc.director.on(cc.Director.EVENT_BEFORE_UPDATE, () => {
            const c = cc.director.getScene()?.getChildByName('Canvas')?.getComponent('DiveController');
            if (c?.hud?.sea.status === 'ready' && !frozen.has(c)) {
              c.enabled = false; c.update(0); frozen.add(c);
            }
          });
          clearInterval(timer);
        } catch { busy = false; } // import map is installed by the normal boot
      }, 1);
    });
    // Deterministic clock and PRNG, installed before the app boots so every service captures
    // them. Date.now becomes a synthetic epoch (real enough for business-day math) that only
    // moves by the per-dive step; Math.random is a seeded mulberry32 stream. Together they
    // pin the dive-id sequence, hence every spawn tape and the whole trajectory.
    await page.addInitScript(({ base, seed }) => {
      window.__clockOffset = 0;
      Date.now = () => base + (window.__clockOffset || 0);
      let state = (seed * 2654435761) >>> 0 || 0x9e3779b9;
      Math.random = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }, { base: CLOCK_BASE, seed: SEED });
    // Test-side mock video driver: payouts stay behind the real AdService counters and eligibility.
    await page.goto(url);
    await page.evaluate(() => {
      window.testDriver = { isMock: true, shows: 0, async load() {}, async show() { this.shows++; return 'completed'; } };
    });
    await page.evaluate(effects => { window.__techEffect = effects; }, Object.fromEntries(balance.tech.nodes.map(n => [n.id, n.effect])));
    await diveReady(page);
    // The freeze hands the driver a session that has consumed zero game ticks.
    assert.equal(await page.evaluate(() => window.c.session.snapshot.activeSeconds), 0, 'frozen handoff must start the tutorial at tick zero');
    // --- Tutorial completion on the production fixed clock (real services, no resource injection) ---
    await page.evaluate(() => { window.c.enabled = false; });
    const tutorial = await page.evaluate(async () => {
      const c = window.c, s = c.session;
      const towardLoot = () => {
        const p = s.battle.player;
        const loot = [...s.battle.loot.values()].sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y));
        const enemy = [...s.battle.enemies.values()].sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y))[0];
        if (enemy && Math.hypot(enemy.x - p.x, enemy.y - p.y) < 60) return { x: p.x - enemy.x, y: 20 };
        if (loot[0]) return { x: loot[0].x - p.x, y: loot[0].y - p.y };
        return { x: Math.sin(s.snapshot.activeSeconds / 4) * 40, y: p.y < 40 ? 40 : -20 };
      };
      for (let i = 0; i < 2400 && s.snapshot.activeSeconds < 61; i++) {
        const v = towardLoot(); s.setInput(v.x, v.y); s.advance(1 / 6);
      }
      s.setInput(0, 0);
      c.dives.save(s); s.requestReturn(); s.arriveHarbor(); c.dives.settle(s);
      return { wallet: c.economy.snapshot.wallet.crystal, step: c.economy.snapshot.objectives.tutorial.step, seconds: s.snapshot.activeSeconds, kills: s.battle.stats.kills };
    });
    assert.equal(tutorial.wallet, '500', 'first tutorial deposit pays exactly 500 crystal');
    await page.reload(); await diveReady(page);
    assert.equal(await page.evaluate(() => window.c.session.state), 'Settled');
    await click(page, 'primary-touch'); await harborReady(page);
    if (await page.evaluate(() => window.h.view.panel === 'poster')) await click(page, 'close');
    await click(page, 'upgrade'); // LOO-70 R2: the upgrade panel is a station entry
    await click(page, 'upgrade-cargo');
    await page.waitForFunction(() => window.h.economy.snapshot.attributes.cargo === 1);
    await click(page, 'close'); await click(page, 'LaunchButton');
    await diveReady(page);
    assert.equal(await page.evaluate(() => window.c.economy.snapshot.objectives.tutorial.completed), true);

    // --- Natural dive loop: real sessions, real economy, rotating real daily budgets ---
    const dives = [];
    let reached2400 = false, deaths = 0, rescues = 0, oxygenAds = 0, pearlIncome = 0;
    for (let n = 1; n <= MAX_DIVES && !reached2400; n++) {
      if (n > 1) await page.evaluate(stepHours => { window.__clockOffset += stepHours * 3600_000; }, DAY_STEP_HOURS);
      let hangTimer;
      const record = await Promise.race([
        page.evaluate(async ({ n, techEffects, layers, killSeconds }) => {
          const c = window.c, s = c.session;
          c.enabled = false;
          // The freeze must hand every dive over at tick zero; a non-zero value means a real-time
          // frame consumed spawn-tape ticks before the driver took over (packet fork).
          const handoffSeconds = s.snapshot.activeSeconds;
          // A page reload wipes injected globals; re-arm the mock video driver and the tech
          // table here so every dive starts with real, working rescue/oxygen eligibility.
          window.__techEffect = techEffects;
          window.testDriver ??= { isMock: true, shows: 0, async load() {}, async show() { this.shows++; return 'completed'; } };
          c.configureAds(window.testDriver);
          const startPearls = BigInt(c.economy.snapshot.wallet.pearl);
          const startCrystal = BigInt(c.economy.snapshot.wallet.crystal);
          const eco = c.economy.snapshot;
          const start = { attributes: { ...eco.attributes }, level: eco.playerLevel, tech: eco.tech.length,
            oxygenLeft: c.ads.view.oxygenRemaining, rescueLeft: c.ads.view.rescueRemaining,
            day: new Date(Date.now()).toISOString().slice(0, 10), gateAtStart: s.content.gateDepth ?? null };
          let usedRescue = 0, usedOxygen = 0, deathsThisDive = 0, gateAttempted = false;
          const decisions = { oxygenAttempts: 0, oxygenOk: 0, oxygenFailed: 0, rescueAttempts: 0, rescueOk: 0, returnCause: 'surface' };
          const guardians = {};
          const dps = () => 53 * (1 + .05 * c.economy.snapshot.attributes.attack) *
            (1 + c.economy.snapshot.tech.filter(t => t.startsWith('attack.')).reduce((a, id) => a + (window.__techEffect?.[id] ?? 0), 0));
          const oxygenRate = depth => {
            const attr = c.economy.snapshot.attributes.oxygen;
            const tech = 1 + c.economy.snapshot.tech.filter(t => t.startsWith('oxygen.')).reduce((a, id) => a + (window.__techEffect?.[id] ?? 0), 0);
            const layer = depth < 800 ? layers.sunlight : depth < 1600 ? layers.twilight : layers.abyss;
            const relief = depth < layer.maxDepth ? layer.oxygenRateMultiplier : layers.abyss.oxygenRateMultiplier;
            return 1 / (1 + .01 * attr) / tech * relief * (1 + .2 * Math.floor(depth / 500));
          };
          /** Can the current gate's guardian die inside today's remaining oxygen budget? */
          const gateFeasible = gate => {
            if (gate === undefined) return false;
            const bossHp = 50 * Math.pow(1.18, Math.min(23, Math.floor(gate / 100))) * 40 * (gate <= layers.sunlight.maxDepth ? layers.sunlight.bossHp : gate <= layers.twilight.maxDepth ? layers.twilight.bossHp : layers.abyss.bossHp);
            const budget = (1 + c.ads.view.oxygenRemaining) * 120 / oxygenRate(gate) * .8;
            return bossHp / dps() <= budget;
          };
          /** A failed gate is not retried until the build actually grew (three attribute levels). */
          const grownSinceFail = gate => {
            const fail = window.__gateFail?.[gate];
            const now = c.economy.snapshot.attributes.attack + c.economy.snapshot.attributes.hp;
            return fail === undefined || now >= fail + 3;
          };
          // There is no in-dive healing: a hurt diver banks what it has instead of camping.
          const hpReturn = .35;
          window.__progress = { angle: Math.PI / 2, rocksDodged: 0, lootSkipped: 0 };
          const steer = () => {
            const b = s.battle, p = b.player, gate = s.content.gateDepth;
            const state = window.__progress;
            const rocks = Array.from(b.obstacles.values ? b.obstacles.values() : b.obstacles);
            const inRock = (px, py, pad) => rocks.some(o => Math.hypot(px - o.x, py - o.y) < o.radius + pad);
            // Grow profile: centre the sweep on the deepest band whose normal mob dies inside
            // killSeconds (sunlight bands use the shipped first-layer HP relief).
            const band = Math.max(1, Math.min(24, 1 + Math.floor(Math.log(killSeconds * dps() / (50 * (p.y < layers.sunlight.maxDepth ? layers.sunlight.normalHp : 1))) / Math.log(1.18))));
            state.band = band;
            const farmCeiling = Math.min((gate ?? 2400) - 110, (band - .5) * 100 + 145);
            const attempt = gate !== undefined && gateFeasible(gate) && grownSinceFail(gate);
            const ceiling = attempt ? gate : farmCeiling;
            const boss = Array.from(b.enemies.values()).find(e => e.kind === 'boss');
            const fighting = !!boss && attempt;
            state.angle += 0.017;
            let x, y;
            if (fighting) {
              // Orbit the guardian inside weapon range; never corner against it.
              const d = Math.hypot(p.x - boss.x, p.y - boss.y) || 1;
              x = boss.x + Math.cos(state.angle) * 175 - p.x;
              y = boss.y + Math.sin(state.angle) * 175 - p.y;
              if (d < 120) { x = p.x - boss.x; y = p.y - boss.y; }
            } else {
              // Loop-strafe on an ellipse: the path never crosses itself, so chasers trail
              // behind instead of being reversed into at turn-around points.
              const cruise = Math.max(160, ceiling - 160);
              x = Math.cos(state.angle) * 230 - p.x;
              y = cruise + Math.sin(state.angle) * 130 - p.y;
              if (p.y > ceiling - 30 && y > 0) y = 0;
              // Sweep drops at or below the diver: chasing drops above drags the diver back
              // toward the surface (where most early kills happen) and stalls descent. A drop
              // sitting inside or right behind a rock is unreachable for a straight chase —
              // abandoning it beats pinning the whole dive against the rock.
              if (s.snapshot.cargo.crystal < s.snapshot.cargoCapacity) {
                const loot = Array.from(b.loot.values()).filter(item => item.y >= p.y - 30 && !inRock(item.x, item.y, 25))
                  .sort((a, b2) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b2.x - p.x, b2.y - p.y))[0];
                if (loot) {
                  const skipped = Array.from(b.loot.values()).filter(item => item.y >= p.y - 30 && inRock(item.x, item.y, 25)).length;
                  if (skipped) state.lootSkipped = skipped;
                  if (Math.hypot(loot.x - p.x, loot.y - p.y) < 300) { x = loot.x - p.x; y = loot.y - p.y; }
                }
              }
            }
            let fx = 0, fy = 0, cluster = 0, cx = 0, cy = 0;
            for (const e of b.enemies.values()) {
              if (e === boss && fighting) continue;
              const dx = p.x - e.x, dy = p.y - e.y, d = Math.hypot(dx, dy) || 1;
              const threat = e.kind === 'boss' ? 260 : e.kind === 'elite' ? 170 : 120;
              if (d < threat) { fx += dx / d * (threat - d); fy += dy / d * (threat - d); }
              if (d < 200) { cluster++; cx += e.x; cy += e.y; }
            }
            if (cluster >= 3) { const dx = p.x - cx / cluster, dy = p.y - cy / cluster, d = Math.hypot(dx, dy) || 1; fx += dx / d * 60; fy += dy / d * 60; }
            if (boss && !fighting) {
              const d = Math.hypot(p.x - boss.x, p.y - boss.y) || 1;
              if (d < 220) { fx += (p.x - boss.x) / d * 130; fy += (p.y - boss.y) / d * 130; }
            }
            if (Math.hypot(fx, fy) > 30) {
              // Never flee into a boundary: the gate clamp and world walls are where divers die.
              if (fy > 0 && p.y > ceiling - 60) fy = 0;
              if (fy < 0 && p.y < 60) fy = 0;
              if (fx > 0 && p.x > 300) fx = 0;
              if (fx < 0 && p.x < -300) fx = 0;
              if (Math.hypot(fx, fy) < 30) { x = Math.cos(state.angle) * 100; y = Math.sin(state.angle) * 60; }
              else { x = fx; y = fy; }
            }
            // Rock avoidance (test-side driver): the ellipse and loot chases both cross the
            // mapped rocks. When the chosen heading points into a rock disc (or the diver is
            // already inside its buffer), slide tangentially around it instead of pushing.
            for (const o of rocks) {
              const dx = p.x - o.x, dy = p.y - o.y, d = Math.hypot(dx, dy) || 1;
              const buffer = o.radius + 18;
              if (d > buffer + 110) continue;
              const heading = Math.hypot(x, y) || 1;
              const into = (x * -dx + y * -dy) / (heading * d);
              if (into > .3 || d < buffer) {
                state.rocksDodged++;
                // Commit to one side per rock: recomputing the side every call lets the
                // heading flip and the diver oscillate in the buffer instead of sliding past.
                state.side ??= {};
                const rockKey = `${Math.round(o.x)},${Math.round(o.y)}`;
                state.side[rockKey] ??= (-dy * x + dx * y) >= 0 ? 1 : -1;
                const side = state.side[rockKey];
                x = (-dy / d) * side * 170 + (dx / d) * 55;
                y = (dx / d) * side * 170 + (dy / d) * 55;
              }
            }
            if (p.hp < s.maxHp * hpReturn) { y = -100; x = p.x > 0 ? -40 : 40; }
            // LOO-66: <=0m plus 0.35s of held "up" auto-returns the dive. Never aim above the
            // surface (an ellipse whose bottom dips below 0 silently ends every dive).
            if (p.y < 90 && y < 0) { y = 0; if (Math.abs(x) < 40) x = state.angle % 6.283 > 3.14 ? -90 : 90; }
            const norm = Math.hypot(x, y) || 1;
            return { x: x / norm * 200, y: y / norm * 200 };
          };
          let lastProgress = { loot: 0, depth: 0, at: 0 };
          for (let frame = 0; frame < 20000; frame++) {
            if (s.state === 'RescuePending') {
              deathsThisDive++; decisions.rescueAttempts++;
              if (c.ads.view.rescueRemaining > 0) {
                await Promise.race([c.ads.watch('rescue'), new Promise(r => setTimeout(() => r(decisions.rescueStalled = true), 30000))]);
                if (s.state === 'Running') { usedRescue++; decisions.rescueOk++; }
              }
              if (s.state === 'RescuePending') s.declineRescue();
            }
            if (s.state !== 'Running') break;
            // Oxygen first, return last: the 15% prompt is the real refill eligibility, and the
            // <30% bail-out only fires once the daily refills are gone (or a refill just failed).
            const ratio = s.oxygen / s.oxygenCapacity;
            if (ratio < .15 && c.ads.view.oxygenPrompt && c.ads.view.oxygenRemaining > 0 && !decisions.oxygenFailed) {
              decisions.oxygenAttempts++;
              await Promise.race([c.ads.watch('oxygen'), new Promise(r => setTimeout(() => r(decisions.oxygenStalled = true), 30000))]);
              if (s.oxygen / s.oxygenCapacity > .9) { usedOxygen++; decisions.oxygenOk++; } else decisions.oxygenFailed++;
            } else if (ratio < .3 && (c.ads.view.oxygenRemaining === 0 || decisions.oxygenFailed)) {
              decisions.returnCause = 'oxygen-exhausted'; s.requestReturn();
            } else if (s.snapshot.cargo.crystal >= s.snapshot.cargoCapacity && !gateFeasible(s.content.gateDepth)) {
              decisions.returnCause = 'cargo-full'; s.requestReturn();
            } else if (s.battle.player.hp < s.maxHp * hpReturn) {
              decisions.returnCause = 'hp'; s.requestReturn();
            } else if (s.snapshot.activeSeconds > 540) {
              decisions.returnCause = 'time'; s.requestReturn();
            }
            if (s.state !== 'Running') break;
            // Watchdog (real criteria, 150 game-seconds): kills keep rising on pure spawn
            // cadence even when the diver is pinned, so progress means moving down or
            // actually picking up. One outer frame is one game-second.
            const marks = { loot: s.battle.stats.lootCollected, depth: Math.floor(s.battle.stats.maxDepth) };
            if (marks.depth >= lastProgress.depth + 10 || marks.loot >= lastProgress.loot + 25) {
              lastProgress = { ...marks, at: frame };
            } else if (frame - lastProgress.at > 150) {
              decisions.returnCause = 'no-progress'; decisions.noProgress = { atSeconds: Math.round(s.snapshot.activeSeconds), y: Math.round(s.battle.player.y), loot: marks.loot, rocksDodged: window.__progress.rocksDodged };
              s.requestReturn();
            }
            if (frame % 200 === 0) window.__wd = { frame, t: Math.round(s.snapshot.activeSeconds), paused: [...s.pause.reasons], o2: Math.round(s.oxygen), hp: Math.round(s.battle.player.hp), y: Math.round(s.battle.player.y) };
            // Guardian telemetry: how much of each guardian did this dive actually chew through?
            for (const e of s.battle.enemies.values()) {
              if (e.kind !== 'boss') continue;
              const g = guardians[e.assetKey] ??= { maxHp: Math.round(e.maxHp), hpMin: Math.round(e.maxHp), ticks: 0, firstAt: Math.round(s.snapshot.activeSeconds) };
              g.ticks++; if (e.hp < g.hpMin) g.hpMin = Math.round(e.hp);
            }
            const gateNow = s.content.gateDepth;
            if (gateNow !== undefined && s.battle.stats.maxDepth >= gateNow - 90 && Array.from(s.battle.enemies.values()).some(e => e.kind === 'boss')) gateAttempted = true;
            let v = steer();
            for (let k = 0; k < 30 && s.state === 'Running'; k++) {
              s.setInput(v.x, v.y);
              s.advance(1 / 30);
              // Re-aim at 10Hz: stale aim for 100ms closes ~3 units against a 30 u/s chaser,
              // far inside the threat radii, and keeps the whole run inside wall-clock budget.
              if (k % 3 === 2) { const nv = steer(); v.x = nv.x; v.y = nv.y; }
            }
            if (s.battle.contentProgress.defeatedBosses.includes('enemy_boss_03_giant_squid') && s.battle.stats.maxDepth >= 2399) break;
          }
          s.setInput(0, 0);
          const deepBossKeys = Object.keys(guardians).filter(key => key !== 'enemy_boss_01_angler_king');
          if (deepBossKeys.length && !deepBossKeys.some(key => s.battle.contentProgress.defeatedBosses.includes(key))) {
            // A failed deep-gate attempt is not retried until the build grew (grownSinceFail).
            const now = c.economy.snapshot.attributes.attack + c.economy.snapshot.attributes.hp;
            const gateOf = { enemy_boss_02_tentacle_warden: 1600, enemy_boss_03_giant_squid: 2400, enemy_boss_04_abyss_whale: 2200 };
            window.__gateFail ??= {};
            for (const key of deepBossKeys) if (gateOf[key] !== undefined) window.__gateFail[gateOf[key]] = now;
          }
          const finished = { kills: s.battle.stats.kills, seconds: Math.round(s.snapshot.activeSeconds), depth: Math.floor(s.battle.stats.maxDepth),
            bosses: Array.from(s.battle.contentProgress.defeatedBosses), lootCollected: s.battle.stats.lootCollected };
          if (s.state === 'Running') s.requestReturn();
          if (s.state === 'RescuePending') s.declineRescue();
          if (s.state === 'Returning') s.arriveHarbor();
          let settled = false;
          if (s.state === 'PendingSettlement') { try { c.dives.settle(s); settled = true; } catch { settled = false; } }
          // The disabled controller cannot repaint; draw the settled overlay so the real
          // primary-touch button actually receives the click.
          c.hud.render(s, '', c.ads.view, c.economy.snapshot);
          const wallet = c.economy.snapshot.wallet;
          return { finished, wallet, settled, usedRescue, usedOxygen, deaths: deathsThisDive, reason: s.settlement?.reason,
            decisions, guardians, gateAttempted, start, handoffSeconds,
            income: (BigInt(wallet.crystal) - startCrystal).toString(),
            end: { hp: Math.round(s.battle.player.hp), oxygen: Math.round(s.oxygen), cargo: s.snapshot.cargo.crystal, cap: s.snapshot.cargoCapacity, enemies: s.battle.enemies.size, floorLoot: Array.from(s.battle.loot.values()).reduce((a, l) => a + l.value, 0) },
            finalAttributes: { ...c.economy.snapshot.attributes }, finalLevel: c.economy.snapshot.playerLevel, techCount: c.economy.snapshot.tech.length,
            pearlGain: (BigInt(wallet.pearl) - startPearls).toString() };
        }, { n, techEffects: Object.fromEntries(balance.tech.nodes.map(node => [node.id, node.effect])), layers: LAYER_TUNING, killSeconds: KILL_SECONDS }).finally(() => clearTimeout(hangTimer)),
        new Promise((_, reject) => { hangTimer = setTimeout(async () => {
          const wd = await page.evaluate(() => ({ wd: window.__wd, view: window.c?.ads?.view, state: window.c?.session?.state })).catch(e => ({ evalError: String(e) }));
          reject(new Error(`DIVE EVALUATE HANG dive ${n} :: ${JSON.stringify(wd)}`));
        }, Number(process.env.DIVE_WATCHDOG_MS || 240000)); })]);
      assert.equal(record.handoffSeconds, 0, `dive ${n} was handed off after ${record.handoffSeconds}s of real-time frames consumed game ticks`);
      deaths += record.deaths;
      rescues += record.usedRescue; oxygenAds += record.usedOxygen;
      pearlIncome += Number(record.pearlGain || 0);
      const cleared2400 = record.finished.bosses.includes('enemy_boss_03_giant_squid') && record.finished.depth >= 2399;
      // Return to harbor through the real Settled entry, then spend through the real services;
      // the spend lands on the record before it is stored, so per-dive books are complete.
      await click(page, 'primary-touch'); await harborReady(page);
      if (await page.evaluate(() => window.h.view.panel === 'poster')) await click(page, 'close');
      record.spent = await spend(page, n);
      dives.push({ n, ...record });
      if (cleared2400) { reached2400 = true; break; }
      if (n < MAX_DIVES) { await click(page, 'LaunchButton'); await diveReady(page); }
    }
    // After the last dive the loop deliberately stays in the harbor (no 81st launch); either
    // scene's controller carries the economy.
    const final = await page.evaluate(() => {
      const canvas = window.cc.director.getScene()?.getChildByName('Canvas');
      const state = (canvas?.getComponent('DiveController') ?? canvas?.getComponent('HarborController'))?.economy.snapshot;
      if (!state) throw new Error(`final economy unavailable: scene ${window.cc.director.getScene()?.name}`);
      return { wallet: state.wallet, attributes: state.attributes, tech: state.tech, playerLevel: state.playerLevel,
        record: state.objectives.record, bosses: state.objectives.dives, milestones: state.objectives.milestones.length };
    });
    await page.screenshot({ path: `${artifacts}/final-${target}.png` });
    await writeFile(`${artifacts}/progression-${target}.json`, JSON.stringify({
      commit, run: { startedAt: runStartedAt, finishedAt: new Date().toISOString(), wallSeconds: (Date.now() - runStartedAtMs) / 1000, target, maxDives: MAX_DIVES, dayStepHours: DAY_STEP_HOURS, killSeconds: KILL_SECONDS, seed: SEED, deterministic: true, handoffFrozen: true, clockBase: CLOCK_BASE },
      config: { attributes: balance.attributes, drops: balance.drops, adsSlots: balance.ads.slots, adsUnlockLevel: balance.ads.unlockLevel, layerTuning: LAYER_TUNING,
        enemyTuning: { baseHp: 50, hpGrowth: 1.18, baseAttack: 8, attackGrowth: 1.12, bossHpMultiplier: 40, bossAttackMultiplier: 4 },
        spawnIntervalTicks: 24, contactIframeTicks: 45, cargoBase: balance.attributes.baseValues[4], session: balance.session },
      tutorial, dives, final, deaths, rescues, oxygenAds, pearlIncome, reached2400, errors }, null, 2));
    assert.equal(reached2400, true, `natural progression must reach 2400m within ${MAX_DIVES} dives`);
    assert.ok(final.record.depth >= 2399, `depth record ${final.record?.depth}`);
    assert.ok(dives.every(d => d.settled), 'every dive must settle through the real economy');
    assert.deepEqual(errors, []);
  });
});

/** Spend through the exact dispatch actions the harbor UI buttons emit, greedily buying the
 *  best %-per-crystal option across attributes and tech (tech also needs cores from elites). */
async function spend(page, dive) {
  return page.evaluate(async ({ techNodes, dive }) => {
    const h = window.h, wallet = () => BigInt(h.economy.snapshot.wallet.crystal);
    const before = wallet();
    const RESERVE = 60n; // keep one attribute level affordable for the next dive
    const options = () => {
      const s = h.economy.snapshot, list = [];
      const spec = { attack: 5, attackSpeed: 1, hp: 5, oxygen: 1, cargo: 5, moveSpeed: 1 };
      for (const [attribute, gain] of Object.entries(spec)) {
        const level = s.attributes[attribute];
        const cost = BigInt(Math.ceil(80 * Math.pow(1.16, level)));
        list.push({ kind: 'attribute.upgrade', attribute, level, gain, cost });
      }
      const cores = BigInt(s.wallet.core);
      // One next node per tree: chains gate each other, five trees run in parallel.
      const trees = new Set();
      for (const node of techNodes) {
        if (trees.has(node.tree) || s.tech.includes(node.id) || !node.requires.every(r => s.tech.includes(r))) continue;
        trees.add(node.tree);
        list.push({ kind: 'tech.unlock', nodeId: node.id, gain: node.effect * 100, cost: BigInt(node.crystal), core: BigInt(node.core), cores });
      }
      return list.filter(o => o.cost > 0n);
    };
    for (let guard = 0; guard < 400; guard++) {
      const affordable = options()
        .filter(o => o.cost <= wallet() - RESERVE && wallet() >= o.cost)
        .filter(o => !o.core || o.cores >= o.core)
        .map(o => ({ ...o, ratio: Number(o.gain) / Number(o.cost)
          * (o.kind === 'attribute.upgrade' && o.attribute === 'attack' && o.level < 24 ? 2.5 : 1)
          * (o.kind === 'attribute.upgrade' && o.attribute === 'oxygen' ? 1.5 : 1)
          * (o.kind === 'tech.unlock' && o.nodeId.startsWith('oxygen.') ? 2 : 1) }))
        .sort((a, b) => b.ratio - a.ratio);
      const pick = affordable[0];
      if (!pick) break;
      const tag = pick.kind === 'attribute.upgrade' ? `${pick.attribute}-${pick.level}` : pick.nodeId;
      try { h.economy.dispatch({ type: pick.kind, attribute: pick.attribute, nodeId: pick.nodeId, opId: `progression-${dive}-${pick.kind}-${tag}` }); }
      catch { break; }
    }
    // Pearl boxes when a draw is finally affordable (bosses pay 2 pearls each).
    if (BigInt(h.economy.snapshot.wallet.pearl) >= 50n && h.economy.snapshot.inventory.length + 1 <= 200) {
      try { h.economy.dispatch({ type: 'box.draw', box: 'silver', count: 1, opId: `progression-${dive}-box` }); } catch {}
    }
    // Equip box weapons, one distinct item per slot.
    const weapons = ['sonic', 'torpedo', 'arc', 'mine'];
    const used = new Set();
    for (const slot of [0, 1]) {
      const best = h.economy.snapshot.inventory
        .filter(i => weapons.includes(i.template) && !i.equipped && !used.has(i.id))
        .sort((a, b) => b.quality - a.quality || b.level - a.level)[0];
      if (!best) break;
      try {
        h.economy.dispatch({ type: 'equipment.equip', itemId: best.id, slot, opId: `progression-${dive}-equip-${slot}-${best.id}` });
        used.add(best.id);
      } catch {}
    }
    return (wallet() - before).toString();
  }, { techNodes: balance.tech.nodes, dive });
}
