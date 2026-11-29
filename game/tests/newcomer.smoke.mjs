import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadBattle } from './battle-loader.mjs';
import { withBrowser } from './browser-helpers.mjs';

const target = process.env.WEB_TARGET || 'web-release';
const root = process.env.PROGRESS_ROOT || fileURLToPath(new URL(`../build/${target}`, import.meta.url));
const artifacts = fileURLToPath(new URL(`../.artifacts/loo-67/${process.env.PROGRESS_PHASE || 'candidate'}/`, import.meta.url));
const adsEnabled = process.env.PROGRESS_ADS === '1';
const balance = JSON.parse(await readFile(fileURLToPath(new URL('../../shared/config/balance.json', import.meta.url)), 'utf8'));
const api = loadBattle();
const baseline = process.env.PROGRESS_BASELINE === '1';
const strengths = Object.fromEntries([800,1600,2400].map(gate => [gate, baseline ? {maxHp:50*1.18**Math.min(23,Math.floor((gate-100)/100))*40,attack:8*1.12**Math.min(23,Math.floor((gate-100)/100))*4} : api.enemyStrength('boss',gate-100)]));
const sunlightOxygen = baseline ? 1 : api.SUNLIGHT_TUNING.oxygenRateMultiplier;
const MAX_DIVES = Number(process.env.PROGRESS_MAX_DIVES || 20);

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

test(`${target}: newcomer natural progression without injected resources`, { timeout: 1_800_000 }, async () => {
  await mkdir(artifacts, { recursive: true });
  await withBrowser(root, async (page, _b, url) => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    page.on('console', e => { if (e.type() === 'error') errors.push(e.text()); });
    // Synthetic clock and seeded PRNG (the same mechanism the progression harness uses), so
    // every dive id — hence every spawn tape — is a pure function of PROGRESS_SEED. No day
    // stepping: the whole run stays on one business day, matching the economics the existing
    // thresholds (first gate ≤ 20 dives, ≤ 2 deaths in the first 10) were measured against.
    const SEED = Number(process.env.PROGRESS_SEED || 1);
    const CLOCK_BASE = 1_730_000_000_000 + SEED * 86_400_000;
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
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      window.testDriver = { isMock: true, shows: 0, async load() {}, async show() { this.shows++; return 'completed'; } };
    });
    await page.evaluate(effects => { window.__techEffect = effects; }, Object.fromEntries(balance.tech.nodes.map(n => [n.id, n.effect])));
    await diveReady(page);
    assert.equal(await page.evaluate(() => window.c.session.snapshot.activeSeconds),0,'fresh simulation must start at the same fixed tick');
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
    await click(page, 'upgrade');
    await click(page, 'upgrade-cargo');
    
    await page.screenshot({path: `${artifacts}/tutorial-harbor.png`});
    await page.waitForFunction(() => window.h.economy.snapshot.attributes.cargo === 1);
    await click(page, 'close'); await click(page, 'LaunchButton');
    await diveReady(page);
    assert.equal(await page.evaluate(() => window.c.economy.snapshot.objectives.tutorial.completed), true);

    // --- Natural dive loop: real sessions, real economy, real ads; only wall-clock is compressed ---
    const dives = [];
    let reached2400 = false, deaths = 0, rescues = 0, oxygenAds = 0, pearlIncome = 0;
    for (let n = 1; n <= MAX_DIVES && !reached2400; n++) {
      assert.equal(await page.evaluate(() => window.c.session.snapshot.activeSeconds),0,'each natural dive starts at fixed tick zero');
      // Phase A dives 1-10: the safe speed-farm profile. Phase B: the full-depth push.
      await page.evaluate(strategy => { window.__strategy = strategy; }, n <= 10 ? 'farm' : 'deep');
      const record = await page.evaluate(async ({ n, techEffects, adsEnabled, strengths, sunlightOxygen, unlockLevel }) => {
        const c = window.c, s = c.session;
        c.enabled = false;
        // A page reload wipes injected globals; re-arm the mock video driver and the tech
        // table here so every dive starts with real, working rescue/oxygen eligibility.
        window.__techEffect = techEffects;
        window.testDriver ??= { isMock: true, shows: 0, async load() {}, async show() { this.shows++; return 'completed'; } };
        c.configureAds(window.testDriver);
        const startCrystal = BigInt(c.economy.snapshot.wallet.crystal);
        const startLevel = c.economy.snapshot.playerLevel;
        const startPearls = BigInt(c.economy.snapshot.wallet.pearl);
        let usedRescue = 0, usedOxygen = 0, deathsThisDive = 0;
        const decisions = { oxygenAttempts: 0, oxygenOk: 0, oxygenFailed: 0, rescueAttempts: 0, rescueOk: 0, returnCause: 'surface' };
        // Boss readiness (pure arithmetic on the real buildable state; no game state is written):
        // fight the guardian only when its HP falls inside the oxygen window its depth allows.
        const mult = () => (1 + .05 * c.economy.snapshot.attributes.attack) *
          (1 + c.economy.snapshot.tech.filter(t => t.startsWith('attack.')).reduce((a, id) => a + (window.__techEffect?.[id] ?? 0), 0));
        const oxygenRate = () => {
          const attr = c.economy.snapshot.attributes.oxygen;
          const tech = 1 + c.economy.snapshot.tech.filter(t => t.startsWith('oxygen.')).reduce((a, id) => a + (window.__techEffect?.[id] ?? 0), 0);
          return 120 / (120 * (1 + .01 * attr)) / tech;
        };
        const bossReady = () => {
          const gate = s.content.gateDepth;
          if (gate === undefined || gate >= 2400 && s.battle.contentProgress.defeatedBosses.includes('enemy_boss_03_giant_squid')) return true;
          const bossHp = strengths[gate].maxHp;
          const rate = (oxygenRate() + .2 * Math.floor(gate / 500)) * (gate <= 800 ? sunlightOxygen : 1);
          // Oxygen ads unlock at player level 5 (ads.unlockLevel); before that only one bar remains.
          const bars = 1 + (adsEnabled && c.economy.snapshot.playerLevel >= unlockLevel ? 3 : 0);
          const window = 120 / rate * bars * .8;
          // Keep the engagement inside one oxygen bar; rescues (3/day) cover the tail risk.
          const killTime = bossHp / (53 * mult());
          // Survivability headroom: a guardian attempt needs the pool to absorb four
          // guardian contacts (guardian attack = band attack × 4) plus swarm pressure.
          const gateBandAttack = strengths[gate].attack / 4;
          const survivable = s.maxHp >= gateBandAttack * 4 * 4 * 1.35;
          return survivable && killTime <= Math.min(100, window);
        };
        window.__progress = { bossReady: bossReady(), angle: Math.PI / 2 };
        const steer = () => {
          const b = s.battle, p = b.player, gate = s.content.gateDepth ?? 2400;
          const state = window.__progress;
          // 'farm' sweeps only water it can clear (safe speed-farming profile); 'deep' pushes
          // the ceiling to the gate as soon as the guardian is beatable — the two profiles are
          // recorded separately so the report never derives a hard cap from the safe one.
          const power = 140 + 45 * c.economy.snapshot.attributes.attack + 12 * c.economy.snapshot.attributes.hp;
          const safeCeiling = Math.max(260, Math.min(gate - 150, power));
          const ceiling = state.bossReady ? gate
            : window.__strategy === 'deep' ? Math.min(gate - 150, Math.max(safeCeiling, 620))
            : safeCeiling;
          // Loop-strafe on an ellipse: the path never crosses itself, so chasers trail behind
          // instead of being reversed into at turn-around points.
          state.angle += 0.017;
          const cruise = Math.max(120, ceiling - 160);
          let x = Math.cos(state.angle) * 230 - p.x, y = cruise + Math.sin(state.angle) * 130 - p.y;
          if (p.y > ceiling - 30 && y > 0) y = 0;
          // Repulsion: outrun every chaser; a moving 120 beats a 30 chase.
          let fx = 0, fy = 0, cluster = 0, cx = 0, cy = 0;
          for (const e of b.enemies.values()) {
            const dx = p.x - e.x, dy = p.y - e.y, d = Math.hypot(dx, dy) || 1;
            const threat = e.kind === 'boss' ? 260 : e.kind === 'elite' ? 170 : 120;
            if (d < threat) { fx += dx / d * (threat - d); fy += dy / d * (threat - d); }
            if (d < 200) { cluster++; cx += e.x; cy += e.y; }
          }
          if (cluster >= 3) { const dx = p.x - cx / cluster, dy = p.y - cy / cluster, d = Math.hypot(dx, dy) || 1; fx += dx / d * 60; fy += dy / d * 60; }
          const boss = [...b.enemies.values()].find(e => e.kind === 'boss');
          if (boss) {
            const d = Math.hypot(p.x - boss.x, p.y - boss.y) || 1;
            if (d < 220 || !state.bossReady) { fx += (p.x - boss.x) / d * 130; fy += (p.y - boss.y) / d * 130; }
            else if (d > 380) { fx += (boss.x - p.x) / d * 60; fy += (boss.y - p.y) / d * 60; }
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
          // Rock avoidance (same fix as the hardened progression driver): the opening ellipse
          // crosses the mapped rocks; a heading into a rock disc slides tangentially around
          // it, committing to one side per rock so it never oscillates in the buffer.
          for (const o of b.obstacles) {
            const dx = p.x - o.x, dy = p.y - o.y, d = Math.hypot(dx, dy) || 1;
            const buffer = o.radius + 18;
            if (d > buffer + 110) continue;
            const heading = Math.hypot(x, y) || 1;
            const into = (x * -dx + y * -dy) / (heading * d);
            if (into > .3 || d < buffer) {
              state.side ??= {};
              const rockKey = `${Math.round(o.x)},${Math.round(o.y)}`;
              state.side[rockKey] ??= (-dy * x + dx * y) >= 0 ? 1 : -1;
              const side = state.side[rockKey];
              x = (-dy / d) * side * 170 + (dx / d) * 55;
              y = (dx / d) * side * 170 + (dy / d) * 55;
            }
          }
          // Hurt: climb to weak water immediately; the hold is the dive's real payoff.
          if (p.hp < s.maxHp * .4) { y = p.y > 100 ? -100 : 0; x = p.x > 0 ? -40 : 40; }
          if (p.y < 80 && y < 0) y = 20;
          const norm = Math.hypot(x, y) || 1;
          return { x: x / norm * 200, y: y / norm * 200 };
        };
        let lastProgress = { loot: 0, depth: 0, at: 0 };
        for (let frame = 0; frame < 20000; frame++) {
          if (n <= 3) {
            const trace = (window.__trace ??= []);
            if (frame % 150 === 0) {
              const boss = [...s.battle.enemies.values()].find(e => e.kind === 'boss');
              trace.push({ t: Math.round(s.snapshot.activeSeconds), y: Math.round(s.battle.player.y), hp: Math.round(s.battle.player.hp),
                x: Math.round(s.battle.player.x), n: s.battle.enemies.size, boss: boss ? Math.round(Math.hypot(boss.x - s.battle.player.x, boss.y - s.battle.player.y)) : null });
            }
          }
          if (s.state === 'RescuePending') {
            deathsThisDive++;
            decisions.rescueAttempts++;
            if (adsEnabled && c.ads.view.rescueRemaining > 0) {
              await c.ads.watch('rescue');
              if (s.state === 'Running') { usedRescue++; decisions.rescueOk++; } // only claims that revived the diver
            }
            if (s.state === 'RescuePending') s.declineRescue();
          }
          if (s.state !== 'Running') break;
          // Oxygen first, return last: the 15% prompt is the real refill eligibility, and the
          // <30% bail-out only fires once the daily refills are gone (or a refill just failed).
          const ratio = s.oxygen / s.oxygenCapacity;
          if (adsEnabled && ratio < .15 && c.ads.view.oxygenPrompt && c.ads.view.oxygenRemaining > 0 && !decisions.oxygenFailed) {
            decisions.oxygenAttempts++;
            await c.ads.watch('oxygen');
            if (s.oxygen / s.oxygenCapacity > .9) { usedOxygen++; decisions.oxygenOk++; } else decisions.oxygenFailed++;
          } else if (ratio < .3 && (!adsEnabled || c.ads.view.oxygenRemaining === 0 || decisions.oxygenFailed)) {
            decisions.returnCause = 'oxygen-exhausted'; s.requestReturn();
          } else if (s.snapshot.cargo.crystal >= s.snapshot.cargoCapacity && !(window.__strategy === 'deep' && s.battle.enemies.some(e => e.kind === 'boss'))) {
            decisions.returnCause = 'cargo-full'; s.requestReturn();
          } else if (s.battle.player.hp < s.maxHp * .4) {
            decisions.returnCause = 'hp'; s.requestReturn();
          } else if (s.snapshot.activeSeconds > 540) {
            decisions.returnCause = 'time'; s.requestReturn();
          }
          if (s.state !== 'Running') break;
          // Watchdog (real criteria, 150 game-seconds): progress means descending or picking
          // up; kills keep rising on spawn cadence even when the diver is pinned.
          const marks = { loot: s.battle.stats.lootCollected, depth: Math.floor(s.battle.stats.maxDepth) };
          if (marks.depth >= lastProgress.depth + 10 || marks.loot >= lastProgress.loot + 25) lastProgress = { ...marks, at: frame };
          else if (frame - lastProgress.at > 150) { decisions.returnCause = 'no-progress'; s.requestReturn(); break; }
          const v = steer();
          for (let k = 0; k < 30 && s.state === 'Running'; k++) {
            // 30Hz control: holding one input for a whole fast-forwarded second lets chasers
            // close an 80-unit threat gap, so re-aim every step like real per-frame input.
            s.setInput(v.x, v.y);
            s.advance(1 / 30);
            const nv = steer(); v.x = nv.x; v.y = nv.y;
          }
          if (s.battle.contentProgress.defeatedBosses.includes('enemy_boss_03_giant_squid') && s.battle.stats.maxDepth >= 2399) break;
        }
        s.setInput(0, 0);
        const finished = { kills: s.battle.stats.kills, seconds: s.snapshot.activeSeconds, depth: Math.floor(s.battle.stats.maxDepth), bosses: Array.from(s.battle.contentProgress.defeatedBosses) };
        if (s.state === 'Running') s.requestReturn();
        if (s.state === 'RescuePending') s.declineRescue();
        if (s.state === 'Returning') s.arriveHarbor();
        let settled = false;
        if (s.state === 'PendingSettlement') { try { c.dives.settle(s); settled = true; } catch { settled = false; } }
        // The disabled controller never painted the dive; draw the settled overlay so the
        // real primary-touch button actually receives the click.
        c.hud.render(s, '', c.ads.view, c.economy.snapshot);
        const wallet = c.economy.snapshot.wallet;
        return { finished, wallet, settled, usedRescue, usedOxygen, deaths: deathsThisDive, reason: s.settlement?.reason,
          decisions, strategy: window.__strategy || 'deep',
          trace: n <= 3 ? (window.__trace ?? []).splice(0) : undefined,
          startLevel, endLevel: c.economy.snapshot.playerLevel, crystalInflow: Number(BigInt(wallet.crystal) - startCrystal),
          pearlGain: (BigInt(wallet.pearl) - startPearls).toString() };
      }, { n, adsEnabled, strengths, sunlightOxygen, unlockLevel: balance.ads.unlockLevel, techEffects: Object.fromEntries(balance.tech.nodes.map(node => [node.id, node.effect])) });
      record.n = n; dives.push(record);
      console.log(`dive ${n}: ${Math.round(record.finished.seconds)}s ${record.finished.depth}m ${record.decisions.returnCause}`);
      deaths += record.deaths;
      rescues += record.usedRescue; oxygenAds += record.usedOxygen;
      pearlIncome += Number(record.pearlGain || 0);
      if (record.finished.bosses.includes('enemy_boss_03_giant_squid') && record.finished.depth >= 2399) { reached2400 = true; break; }
      // Return to harbor through the real Settled entry, then spend through the real services.
      await click(page, 'primary-touch'); await harborReady(page);
      if (await page.evaluate(() => window.h.view.panel === 'poster')) await click(page, 'close');
      const beforeSpend = await page.evaluate(() => Number(window.h.economy.snapshot.wallet.crystal));
      await spend(page, n);
      record.crystalSpend = beforeSpend - await page.evaluate(() => Number(window.h.economy.snapshot.wallet.crystal));
      record.crystalNet = record.crystalInflow - record.crystalSpend;
      await click(page, 'LaunchButton'); await diveReady(page);
    }
    const final = await page.evaluate(() => {
      const state = window.c.economy.snapshot;
      return { wallet: state.wallet, attributes: state.attributes, tech: state.tech, playerLevel: state.playerLevel,
        record: state.objectives.record, bosses: state.objectives.dives, milestones: state.objectives.milestones.length };
    });
    await page.screenshot({ path: `${artifacts}/final-${target}.png` });
    const median = values => { const a = [...values].sort((a,b) => a-b); return (a[Math.floor((a.length-1)/2)] + a[Math.floor(a.length/2)]) / 2; };
    const metrics = { firstDeaths: dives[0].deaths, deaths5: dives.slice(0,5).reduce((a,d)=>a+d.deaths,0), deaths10: dives.slice(0,10).reduce((a,d)=>a+d.deaths,0), medianSeconds10: median(dives.slice(0,10).map(d=>d.finished.seconds)), hpReturnRate20: dives.slice(0,20).filter(d=>d.decisions.returnCause==='hp').length / Math.min(20, dives.length), firstGateDive: dives.find(d=>d.finished.bosses.includes('enemy_boss_01_angler_king'))?.n ?? null, maxDepth: Math.max(...dives.map(d=>d.finished.depth)), crystalInflow10: dives.slice(0,10).reduce((a,d)=>a+d.crystalInflow,0), crystalNet10: dives.slice(0,10).reduce((a,d)=>a+(d.crystalNet??d.crystalInflow),0), seed: SEED, clockBase: CLOCK_BASE };
    console.log(JSON.stringify(metrics));
    await writeFile(`${artifacts}/progression-${target}.json`, JSON.stringify({ adsEnabled, metrics, tutorial, dives, final, deaths, rescues, oxygenAds, pearlIncome, reached2400, errors }, null, 2));
    if (process.env.PROGRESS_COMPARE) { const previous = JSON.parse(await readFile(process.env.PROGRESS_COMPARE,'utf8')); assert.ok(metrics.crystalInflow10 <= previous.metrics.crystalInflow10 * 1.3, 'crystal inflow must not inflate by more than 30%'); }
    if (MAX_DIVES >= 130 && !baseline) assert.ok(metrics.maxDepth >= 1504, '130-dive depth must retain the prior 1504m ceiling');
    if (process.env.PROGRESS_ASSERT === '1') { assert.equal(metrics.firstDeaths,0); assert.ok(metrics.deaths5<=1); assert.ok(metrics.deaths10<=2); assert.ok(metrics.medianSeconds10>=120); assert.ok(metrics.hpReturnRate20<=.3); assert.ok(metrics.firstGateDive && metrics.firstGateDive<=20); }
    
    assert.ok(dives.every(d => d.settled), 'every dive must settle through the real economy');
    assert.deepEqual(errors, []);
  });
});

/** Spend through the exact dispatch actions the harbor UI buttons emit, greedily buying the
 *  best %-per-crystal option across attributes and tech (tech also needs cores from elites). */
async function spend(page, dive) {
  await page.evaluate(async ({ techNodes, dive }) => {
    const h = window.h, wallet = () => BigInt(h.economy.snapshot.wallet.crystal);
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
        .map(o => ({ ...o, ratio: Number(o.gain) / Number(o.cost) * (o.kind === 'attribute.upgrade' && o.attribute === 'attack' && o.level < 12 ? 3 : 1) }))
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
  }, { techNodes: balance.tech.nodes, dive });
}
