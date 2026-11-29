import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

test('375-wide HUD fits 667/750/812, notches and bottom safe area with >=44 touch targets', async () => {
  const source = await readFile(new URL('../assets/scripts/ui/hudLayout.ts', import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ES2020 } }).outputText;
  const { hudLayout } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  for (const height of [667, 750, 812]) for (const inset of [{ top: 0, bottom: 0 }, { top: 44, bottom: 34 }]) {
    const l = hudLayout(375, height, inset);
    for (const name of ['joystick', 'pause', 'return', 'primary', 'secondary']) {
      const r = l[name]; assert.ok(r.width >= 44 && r.height >= 44, name);
      assert.ok(r.x >= 0 && r.x + r.width <= 375, name);
      assert.ok(r.y >= inset.top && r.y + r.height <= height - inset.bottom, name);
    }
    assert.ok(l.oxygen.y >= inset.top); assert.ok(l.rail.y + l.rail.height < l.joystick.y);
    assert.ok(l.modal.y >= l.status.y + l.status.height);
    assert.ok(l.modal.y + l.modal.height <= l.joystick.y);
    assert.ok(l.pause.x + l.pause.width <= l.return.x);
    // Dock buttons must never overlap: an overlapped sibling silently swallows taps.
    const dock = [l.pause, l.sonar, l.return];
    for (const a of dock) for (const b of dock) {
      if (a === b) continue;
      const overlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const vertical = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      assert.ok(overlap <= 0 || vertical <= 0, `dock rects overlap: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
  }
  const wide = hudLayout(750, 1624, { top: 88, bottom: 68 });
  assert.equal(wide.scale, 2); assert.equal(wide.height, 812);
});

test('phone HUD reserves at most 20% of safe height and keeps emergency actions below the battle center', async () => {
  const source = await readFile(new URL('../assets/scripts/ui/hudLayout.ts', import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module:ts.ModuleKind.ES2020 } }).outputText;
  const { hudLayout } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  for (const [w,h,top,bottom] of [[375,667,0,0], [390,844,0,0], [320,640,44,34]]) {
    const cssScale=w/375;
    const l = hudLayout(375,h/cssScale,{top:top/cssScale,bottom:bottom/cssScale},{width:w,height:h});
    assert.ok(l.status.y+l.status.height-l.top <= (h-top-bottom)/cssScale*.2, 'normal HUD fits safe-height budget');
    assert.ok(l.oxygenCard.y > l.height*.6, 'low oxygen card stays below main combat area');
    for (const key of ['sonar','pause','return','oxygenAd','oxygenDismiss','primary','secondary']) assert.ok(l[key].height*cssScale >= 44-1e-8, key);
  }
});

/** Loads the layout as a module and returns it with the geometry helpers the notice checks share. */
async function layoutTools() {
  const source = await readFile(new URL('../assets/scripts/ui/hudLayout.ts', import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ES2020 } }).outputText;
  const { hudLayout } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  const intersects = (a, b) => Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 1e-9 && Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 1e-9;
  return { hudLayout, intersects };
}

test('notice row and sea-retry button never cover the mount sockets, the dock or the retry target, and stay inside the safe area', async () => {
  const { hudLayout, intersects } = await layoutTools();
  // Every viewport × inset combination from the LOO-73 batch-2 order, plus the compact tier.
  const cases = [];
  for (const height of [667, 750, 812]) { cases.push({ label: `375x${height}`, height, top: 0, bottom: 0 }); cases.push({ label: `375x${height} bottom34`, height, top: 47, bottom: 34 }); }
  cases.push({ label: '375x480 compact', height: 480, top: 0, bottom: 0 }, { label: '375x480 compact safe20', height: 480, top: 20, bottom: 20 }, { label: '375x400 compact notch', height: 400, top: 44, bottom: 34 });
  for (const c of cases) {
    const l = hudLayout(375, c.height, { top: c.top, bottom: c.bottom });
    const safe = { top: c.top, bottom: c.height - c.bottom };
    const others = { mounts: l.mounts, pause: l.pause, sonar: l.sonar, return: l.return, seaRetry: l.seaRetry, oxygenCard: l.oxygenCard };
    for (const [name, rect] of Object.entries(others)) {
      assert.equal(intersects(l.notice, rect), false, `${c.label}: notice overlaps ${name}`);
      if (name !== 'seaRetry') assert.equal(intersects(l.seaRetry, rect), false, `${c.label}: retry overlaps ${name}`);
    }
    // The notice used to sit at `height - 85`: correct without an inset, on the dock with one.
    for (const [name, rect] of [['notice', l.notice], ['seaRetry', l.seaRetry]]) {
      assert.ok(rect.y >= safe.top, `${c.label}: ${name} starts above the safe area`);
      assert.ok(rect.y + rect.height <= safe.bottom, `${c.label}: ${name} ends below the safe-area inner edge`);
    }
    // Retry was placed under the dock, where only 2–36 px stayed on screen.
    assert.ok(l.seaRetry.height >= 44 && l.seaRetry.width >= 44, `${c.label}: retry target smaller than 44`);
    assert.ok(l.notice.width >= 80 && l.notice.height >= 32, `${c.label}: notice too small to read`);
    // Keep the row out of the standing thumb zone where the screen has room for it.
    assert.equal(intersects(l.notice, l.joystick), false, `${c.label}: notice inside the joystick zone`);
  }
});

test('notice row follows the bottom inset instead of the screen height and clears every control on real phone canvases', async () => {
  const { hudLayout, intersects } = await layoutTools();
  // CSS viewports of common phones (incl. sub-375 widths and tall canvases), with and without
  // insets. The canvas is always 375 logical units wide; the CSS size only sets cssScale.
  const canvases = [[320,568],[320,640],[360,640],[360,780],[375,667],[375,812],[390,844],[412,915],[414,896]];
  for (const [w, h] of canvases) for (const [top, bottom] of [[0,0],[20,20],[34,47]]) {
    const k = 375 / w, l = hudLayout(375, h * k, { top: top * k, bottom: bottom * k }, { width: w, height: h });
    // The layout exports `top` but not the bottom inset, so take the inner edge from the input.
    const safe = { top: l.top, bottom: l.height - bottom * k };
    const controls = { mounts: l.mounts, pause: l.pause, sonar: l.sonar, return: l.return, oxygenCard: l.oxygenCard };
    for (const [name, rect] of [['notice', l.notice], ['seaRetry', l.seaRetry]]) {
      assert.ok(rect.y >= safe.top - 1e-9 && rect.y + rect.height <= safe.bottom + 1e-9, `${w}x${h} ${top}/${bottom}: ${name} outside safe area ${JSON.stringify(rect)}`);
      for (const [other, r] of Object.entries(controls)) assert.equal(intersects(rect, r), false, `${w}x${h} ${top}/${bottom}: ${name} overlaps ${other}`);
    }
    assert.equal(intersects(l.notice, l.seaRetry), false, `${w}x${h} ${top}/${bottom}: notice overlaps retry`);
  }
  // The regression itself: with a 34 px bottom inset the row must move up with the dock.
  const plain = hudLayout(375, 812, { top: 0, bottom: 0 }), inset = hudLayout(375, 812, { top: 47, bottom: 34 });
  assert.ok(Math.abs((plain.notice.y - inset.notice.y) - 34) < 1e-9, 'notice tracks the bottom inset');
  assert.ok(inset.notice.y + inset.notice.height <= inset.mounts.y, 'notice sits above the mount sockets');
});
