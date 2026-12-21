#!/usr/bin/env node
/**
 * Self-test aggregator for the design-update-diff action's pure modules
 * (sub-project B). Runs in `pnpm run validate`. culori is the test oracle
 * ONLY — the shipped modules in lib/ import nothing.
 *
 *   node .github/actions/design-update-diff/self-test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, converter, differenceCiede2000 } from 'culori';
import { parseColour, toOpaqueHex, deltaE2000, sameColour } from './lib/colour.mjs';
import { diffStyles, DEFAULT_ELEMENTS } from './lib/style-diff.mjs';
import { loadConfig, MAX_PAGES } from './lib/config.mjs';
import { renderComment, incomplete, prepareArtifact, post, hostImages, githubClient, makeGit, vetArtifact, vetPng, MARKER, actionTree, runPost, CAPS } from './post.mjs';
import { execFileSync } from 'node:child_process';
import { symlinkSync, readdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { runCapture, runCommand, captureMarks } from './capture.mjs';
import { parseWorkspacePatterns, readWorkspacePatterns, expandWorkspaces } from './lib/workspaces.mjs';
import { findBrand, readMarks, diffMarks, layoutRows, sheetHtml, cellName, MARKS, SLUG, PALETTE } from './lib/marks.mjs';
import { brand, markSvg } from './fixtures/brand.mjs';

let failed = 0;
const pending = [];
function check(name, fn) {
  pending.push(async () => {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
    } catch (e) {
      failed += 1;
      console.log(`  ✗ ${name}: ${e.message}`);
    }
  });
}

// ---- colour.mjs ------------------------------------------------------------
const toRgb = converter('rgb');
const oracleDe = differenceCiede2000();
const hex2 = (n) => n.toString(16).padStart(2, '0').toUpperCase();
function oracleHex(css, pageHex) {
  const c = parse(css);
  if (!c) return null;
  const { r, g, b, alpha = 1 } = toRgb(c);
  const ch = (x) => Math.round(Math.max(0, Math.min(1, x)) * 255);
  const [R, G, B] = [r, g, b].map(ch);
  const p = parse(pageHex);
  const page = [p.r, p.g, p.b].map((x) => x * 255);
  const out = alpha >= 1 ? [R, G, B] : [R, G, B].map((v, i) => Math.round(alpha * v + (1 - alpha) * page[i]));
  return '#' + out.map(hex2).join('');
}

const PAGE = '#ededeb';
const FORMS = [
  '#fff', '#000', '#1a2b3c', '#abc8', '#12345678', '#FDF9F2',
  'rgb(253, 249, 242)', 'rgb(0 128 255)', 'rgb(10 20 30 / 0.5)', 'rgba(233, 236, 239, 0.65)',
  'rgba(0, 0, 0, 0.1)', 'rgb(100% 50% 0%)',
  'color(display-p3 0.9749 0.9501 0.8963)', 'color(display-p3 0.9894 0.977 0.9518)',
  'color(display-p3 1 0 0)', 'color(display-p3 0 1 0 / 0.5)', 'color(display-p3 0.2 0.4 0.6)',
  'color(srgb 0.5 0.25 0.75)', 'color(srgb 1 1 1 / 0.3)',
  'oklab(0.7 0.1 -0.1)', 'oklab(0.5 0 0 / 0.8)', 'oklch(0.6 0.15 250)', 'oklch(0.9 0.05 90 / 0.4)',
  'oklch(0.7 0.4 140)', 'oklab(0.95 0.02 0.01)',
];

check('colour: matches culori across forms', () => {
  assert.ok(FORMS.length >= 20);
  for (const f of FORMS) {
    const want = oracleHex(f, PAGE);
    const got = toOpaqueHex(f, PAGE);
    assert.equal(got, want, `${f}: ${got} vs ${want}`);
    assert.ok(Math.abs(deltaE2000(got, want)) < 1e-6);
  }
});

check('colour: deltaE2000 matches culori over random pairs', () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const rh = () => '#' + [0, 0, 0].map(() => hex2(Math.floor(rnd() * 256))).join('');
  const pairs = [...FORMS.map((f, i) => [toOpaqueHex(f, PAGE), toOpaqueHex(FORMS[(i + 1) % FORMS.length], PAGE)])];
  for (let i = 0; i < 400; i++) pairs.push([rh(), rh()]);
  for (let i = 0; i < 20; i++) { const a = rh(); pairs.push([a, a]); }
  pairs.push(['#808080', '#808080'], ['#000000', '#ffffff'], ['#ffffff', '#000000'], ['#000000', '#010101']);
  for (const [a, b] of pairs) {
    const d = deltaE2000(a, b);
    const w = oracleDe(a, b);
    assert.ok(Math.abs(d - w) < 1e-6, `${a} ${b}: ${d} vs ${w}`);
  }
});

check('colour: p3 equals its rgb twin', () => {
  assert.equal(sameColour('rgb(253, 249, 242)', 'color(display-p3 0.9894 0.977 0.9518)', '#ededeb'), true);
});

check('colour: sameColour rejects different colours and alphas', () => {
  assert.equal(sameColour('#ff0000', '#00ff00', PAGE), false);
  assert.equal(sameColour('rgb(0 0 0 / 0.5)', 'rgb(0 0 0 / 0.9)', PAGE), false);
  assert.equal(sameColour('foo', '#fff', PAGE), false);
});

check('colour: rejects garbage', () => {
  assert.equal(parseColour('foo'), null);
  assert.equal(parseColour(''), null);
  assert.equal(parseColour('#12'), null);
  assert.equal(parseColour('rgb(1 2)'), null);
  assert.equal(toOpaqueHex('foo', PAGE), null);
});

// ---- style-diff.mjs --------------------------------------------------------
check('style-diff: p3/rgb twins are not a change', () => {
  const base = { body: { color: 'rgb(253, 249, 242)', 'background-color': '#ff0000' } };
  const head = { body: { color: 'color(display-p3 0.9894 0.977 0.9518)', 'background-color': '#00ff00' } };
  const rows = diffStyles(base, head, { pageHex: PAGE });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].prop, 'background-color');
});

check('style-diff: abstract padding is a change', () => {
  const sel = 'div.abstract';
  const rows = diffStyles(
    { [sel]: { 'padding-top': '25.5px', 'font-size': '16px' } },
    { [sel]: { 'padding-top': '17px', 'font-size': '16px' } },
    { pageHex: PAGE },
  );
  assert.deepEqual(rows, [{ selector: sel, prop: 'padding-top', base: '25.5px', head: '17px' }]);
});

check('style-diff: dark-mode heading size is a change', () => {
  const rows = diffStyles({ h2: { 'font-size': '28px' } }, { h2: { 'font-size': '24px' } }, { pageHex: PAGE });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].prop, 'font-size');
});

check('style-diff: grid tracks ignored, aliases collapsed', () => {
  const base = {
    '.card': {
      'grid-template-columns': '100px 200px', width: '300px', top: '1px', 'inset-block-start': '1px',
      'transition-duration': '0s', 'animation-name': 'a', '--x': '1', 'perspective-origin': '1px 1px',
      'border-top-color': '#ff0000', 'border-left-color': '#ff0000', 'outline-color': '#ff0000', color: '#000000',
    },
  };
  const head = {
    '.card': {
      'grid-template-columns': '90px 210px', width: '310px', top: '2px', 'inset-block-start': '2px',
      'transition-duration': '1s', 'animation-name': 'b', '--x': '2', 'perspective-origin': '2px 2px',
      'border-top-color': '#00ff00', 'border-left-color': '#00ff00', 'outline-color': '#00ff00', color: '#000000',
    },
  };
  const rows = diffStyles(base, head, { pageHex: PAGE });
  assert.deepEqual(rows.map((r) => r.prop), ['border-top-color']);
});

check('style-diff: row-rule-color alias is ignored', () => {
  const rows = diffStyles({ a: { color: '#000', 'row-rule-color': '#000' } }, { a: { color: '#000', 'row-rule-color': '#fff' } }, { pageHex: PAGE });
  assert.equal(rows.length, 0);
});

check('style-diff: missing elements and props are reported', () => {
  const rows = diffStyles(
    { a: null, b: { x: '1' }, c: { x: '1' } },
    { a: { x: '1' }, b: null, c: { y: '2' } },
    { pageHex: PAGE },
  );
  assert.equal(rows.length, 4);
  assert.ok(DEFAULT_ELEMENTS.includes('body') && DEFAULT_ELEMENTS.includes('nav, #TOC'));
});

// ---- config.mjs ------------------------------------------------------------
// ---- workspaces.mjs ----------------------------------------------------------
check('workspaces: the parser and expander live in the action lib (one copy)', () => {
  assert.deepEqual(parseWorkspacePatterns('packages:\n  - "apps/*"\n  - tools # c\n'), ['apps/*', 'tools']);
  const d = mkdtempSync(join(tmpdir(), 'ws-')); mkdirSync(join(d, 'apps', 'hub'), { recursive: true }); mkdirSync(join(d, 'apps', 'node_modules'));
  assert.deepEqual(expandWorkspaces(d, ['apps/*', '!apps/x']), ['apps/hub']);
  assert.throws(() => expandWorkspaces(d, ['apps/**']), /unsupported or unsafe/);
  assert.deepEqual(readWorkspacePatterns(join(d, 'pnpm-workspace.yaml')), []);
});

// ---- marks.mjs -------------------------------------------------------------------
const mtmp = () => mkdtempSync(join(tmpdir(), 'marks-'));
const sideMarks = (project) => { const f = findBrand(project); return f.state === 'found' ? readMarks(f.dir, project) : { version: null, marks: new Map(), errors: [], failed: new Set() }; };

check('marks: rows are changed, added, removed, by slug; unchanged absent', () => {
  const b = join(mtmp(), 'b'), h = join(mtmp(), 'h');
  brand(b, { marks: [{ slug: 'a' }, { slug: 'b-same' }, { slug: 'c-gone' }, { slug: 'd' }] });
  brand(h, { marks: [{ slug: 'e-new' }, { slug: 'd', durationMs: 900 }, { slug: 'b-same' }, { slug: 'a', css: '.sq{fill:red}' }] });
  const rows = diffMarks(sideMarks(b).marks, sideMarks(h).marks);
  assert.deepEqual(rows.map((r) => [r.slug, r.state]), [['a', 'changed'], ['d', 'changed'], ['e-new', 'added'], ['c-gone', 'removed']]);
  assert.equal(rows[2].base, null); assert.equal(rows[3].head, null);
  assert.equal(rows[0].head.svg, markSvg('a', { css: '.sq{fill:red}' }));
});

check('marks: a mark a side could not read is an error, not a change (review of 963d924)', () => {
  const b = join(mtmp(), 'b'), h = join(mtmp(), 'h');
  brand(b, { marks: [{ slug: 'kept' }, { slug: 'other' }] });
  const hd = brand(h, { marks: [{ slug: 'kept' }, { slug: 'other', css: '.sq{fill:red}' }, { slug: 'fresh' }] });
  rmSync(join(hd, 'dist', 'marks', 'dream-kept.navbar.svg'));
  rmSync(join(hd, 'dist', 'marks', 'dream-fresh.navbar.svg'));
  const bs = sideMarks(b), hs = sideMarks(h);
  assert.deepEqual([...hs.failed].sort(), ['fresh', 'kept']);
  assert.deepEqual(bs.failed, new Set());
  const rows = diffMarks(bs.marks, hs.marks, new Set([...bs.failed, ...hs.failed]));
  assert.deepEqual(rows.map((r) => [r.slug, r.state]), [['other', 'changed']], 'kept is not "removed", fresh is not hidden as unchanged');
  assert.ok(hs.errors.some((e) => /^kept: its navbar SVG is missing/.test(e)) && hs.errors.some((e) => /^fresh: /.test(e)));
});

check('marks: no package is zero marks; declared but not installed is unresolved', () => {
  const none = mtmp(); writeFileSync(join(none, 'package.json'), '{"name":"x","dependencies":{"left-pad":"1"}}');
  assert.deepEqual(findBrand(none), { state: 'none' });
  assert.deepEqual(findBrand(mtmp()), { state: 'none' }, 'no package.json at all');
  const un = mtmp(); brand(un, { install: false });
  assert.equal(findBrand(un).state, 'unresolved');
  assert.equal(typeof findBrand(un).why, 'string');
});

check('marks: a pnpm-style symlinked install resolves', () => {
  const p = mtmp(); brand(p, { pnpm: true, version: '0.1.0-alpha.14', marks: [{ slug: 'kogels-lamp' }] });
  const f = findBrand(p);
  assert.equal(f.state, 'found');
  const r = readMarks(f.dir, p);
  assert.deepEqual(r.errors, []);
  assert.equal(r.version, '0.1.0-alpha.14');
  assert.deepEqual([...r.marks.keys()], ['kogels-lamp']);
});

check('marks: a workspace member\'s dependency is found', () => {
  const p = mtmp();
  writeFileSync(join(p, 'package.json'), '{"name":"root","private":true}');
  writeFileSync(join(p, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  brand(join(p, 'apps', 'hub'), { marks: [{ slug: 'x' }] });
  const f = findBrand(p);
  assert.equal(f.state, 'found');
  assert.equal(readMarks(f.dir, p).marks.size, 1);
});

check('marks: an unsupported workspace pattern is unresolved, not a throw', () => {
  const p = mtmp();
  writeFileSync(join(p, 'package.json'), '{"name":"root","private":true}');
  writeFileSync(join(p, 'pnpm-workspace.yaml'), "packages: ['apps/**']\n");
  const f = findBrand(p);
  assert.equal(f.state, 'unresolved');
  assert.match(f.why, /unsupported or unsafe/);
});

check('marks: a root dependency is found despite an unsupported workspace pattern (followups 2)', () => {
  const p = mtmp();
  brand(p, { marks: [{ slug: 'x' }] });
  writeFileSync(join(p, 'pnpm-workspace.yaml'), "packages: ['apps/**']\n");
  const f = findBrand(p);
  assert.equal(f.state, 'found', JSON.stringify(f));
  const q = mtmp(); brand(q, { install: false });
  writeFileSync(join(q, 'pnpm-workspace.yaml'), "packages: ['apps/**']\n");
  assert.deepEqual(findBrand(q), { state: 'unresolved', why: 'is declared in package.json but not installed there, and the workspace members could not be looked at (unsupported or unsafe workspace pattern: apps/**)' });
});

check('marks: an unreadable workspace list never says "declared" (followups 2)', async () => {
  const b = mtmp(), h = mtmp();
  writeFileSync(join(b, 'package.json'), '{"name":"root","private":true}');
  writeFileSync(join(b, 'pnpm-workspace.yaml'), "packages: ['apps/**']\n");
  brand(h, { marks: [{ slug: 'x' }] });
  const errors = [];
  assert.equal(await captureMarks({ chromium: null, baseDir: b, headDir: h, outDir: mtmp(), errors }), undefined);
  assert.deepEqual(errors, ['marks: base: @dataimago/brand could not be looked for in the workspace members (unsupported or unsafe workspace pattern: apps/**)']);
  const u = mtmp(); brand(u, { install: false });
  const e2 = [];
  await captureMarks({ chromium: null, baseDir: u, headDir: h, outDir: mtmp(), errors: e2 });
  assert.deepEqual(e2, ['marks: base: @dataimago/brand is declared in package.json but not installed']);
});

check('marks: pnpm-workspace.yaml must be inside the project and small (followups 3)', () => {
  const outside = mtmp(); writeFileSync(join(outside, 'ws.yaml'), 'packages:\n  - apps/*\n');
  const p = mtmp();
  writeFileSync(join(p, 'package.json'), '{"name":"root","private":true}');
  symlinkSync(join(outside, 'ws.yaml'), join(p, 'pnpm-workspace.yaml'));
  assert.throws(() => readWorkspacePatterns(join(p, 'pnpm-workspace.yaml'), p), /pnpm-workspace\.yaml resolves outside the project/);
  assert.deepEqual(readWorkspacePatterns(join(p, 'pnpm-workspace.yaml')), ['apps/*'], 'without a root, as tools/design-update reads it');
  assert.deepEqual(findBrand(p), { state: 'unresolved', why: 'could not be looked for in the workspace members (pnpm-workspace.yaml resolves outside the project)' });
  const q = mtmp();
  writeFileSync(join(q, 'pnpm-workspace.yaml'), 'packages:\n' + '  - apps/*\n'.repeat(8000));
  assert.throws(() => readWorkspacePatterns(join(q, 'pnpm-workspace.yaml'), q), /pnpm-workspace\.yaml is too large/);
  assert.deepEqual(readWorkspacePatterns(join(q, 'absent.yaml'), q), []);
  const r = mtmp(); execFileSync('mkfifo', [join(r, 'pnpm-workspace.yaml')]);
  assert.throws(() => readWorkspacePatterns(join(r, 'pnpm-workspace.yaml'), r), /pnpm-workspace\.yaml is not a file/, 'a FIFO is refused, not skipped (review of ac85f06)');
});

check('marks: a package outside the project names pnpm\'s global virtual store (followups 10)', () => {
  const store = mtmp(); const real = brand(join(store, 'pkg'), { marks: [{ slug: 'x' }] });
  const p = mtmp(); brand(p, { install: false });
  mkdirSync(join(p, 'node_modules', '@dataimago'), { recursive: true });
  symlinkSync(real, join(p, 'node_modules', '@dataimago', 'brand'));
  assert.deepEqual(findBrand(p), { state: 'unresolved', why: "resolves outside the project, which the marks step does not read (pnpm's global virtual store installs packages there)" });
});

check('marks: a FIFO is refused without blocking (followups 11)', () => {
  const p = mtmp(); const dir = brand(p, { marks: [{ slug: 'x' }] });
  rmSync(join(dir, 'dist', 'marks.json'));
  execFileSync('mkfifo', [join(dir, 'dist', 'marks.json')]);
  assert.throws(() => readMarks(dir, p), /dist\/marks\.json is not a file/);
});

check('marks: a Chromium launched after the deadline is closed (followups 4)', async () => {
  const b = mtmp(), h = mtmp();
  brand(b, { marks: [{ slug: 'a' }] }); brand(h, { marks: [{ slug: 'a', css: '.sq{fill:red}' }] });
  let closed = 0;
  const chromium = { launch: () => new Promise((r) => setTimeout(() => r({ close: async () => { closed += 1; } }), 80)) };
  const errors = [];
  assert.equal(await captureMarks({ chromium, baseDir: b, headDir: h, outDir: mtmp(), errors, deadline: 10 }), undefined);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(closed, 1, 'the late browser is closed');
  assert.deepEqual(errors, ['marks: the marks step passed its 0.01 s deadline; the marks are not shown']);
});

check('marks: errors from a sheet abandoned at the deadline are dropped (followups 5)', async () => {
  const b = mtmp(), h = mtmp();
  brand(b, { marks: [{ slug: 'a' }] }); brand(h, { marks: [{ slug: 'a', css: '.sq{fill:red}' }] });
  const chromium = { launch: async () => ({ close: async () => {} }) };
  const draw = async ({ errors }) => { await new Promise((r) => setTimeout(r, 60)); errors.push('marks: a (head): hover could not be forced; its hover cell may show the rest pose'); return { png: Buffer.alloc(1), hoverLikeRest: [{ base: false, head: false }] }; };
  const errors = [];
  assert.equal(await captureMarks({ chromium, baseDir: b, headDir: h, outDir: mtmp(), errors, deadline: 20, draw }), undefined);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(errors, ['marks: the marks step passed its 0.02 s deadline; the marks are not shown']);
  // within the deadline, the sheet's errors are kept
  const kept = [];
  const quick = async ({ errors: e }) => { e.push('marks: a (head): hover could not be forced; its hover cell may show the rest pose'); return { png: Buffer.alloc(1), hoverLikeRest: [{ base: false, head: true }] }; };
  const r = await captureMarks({ chromium, baseDir: b, headDir: h, outDir: mtmp(), errors: kept, deadline: 5000, draw: quick });
  assert.equal(kept.length, 2, kept.join(';'));
  assert.deepEqual(r.rows[0].hoverLikeRest, { light: { base: false, head: true }, dark: { base: false, head: true } });
});

check('marks: escapes are refused', () => {
  const evil = mtmp(); writeFileSync(join(evil, 'marks.json'), '[]'); writeFileSync(join(evil, 'x.svg'), '<svg/>');
  const p = mtmp(); const dir = brand(p, { marks: [{ slug: 'ok' }, { slug: 'leak' }] });
  rmSync(join(dir, 'dist', 'marks', 'dream-leak.navbar.svg'));
  symlinkSync(join(evil, 'x.svg'), join(dir, 'dist', 'marks', 'dream-leak.navbar.svg'));
  const r = readMarks(dir, p);
  assert.deepEqual([...r.marks.keys()], ['ok']);
  assert.ok(r.errors.some((e) => /^leak: .*outside the project/.test(e)), r.errors.join(';'));
  rmSync(join(dir, 'dist', 'marks.json'));
  symlinkSync(join(evil, 'marks.json'), join(dir, 'dist', 'marks.json'));
  assert.throws(() => readMarks(dir, p), /outside the project/);
});

check('marks: caps and bad entries', () => {
  const p = mtmp(); const dir = brand(p, { marks: [
    { slug: 'big', svg: '<svg>' + 'x'.repeat(MARKS.svg) + '</svg>' },
    { slug: 'Bad_Slug' }, { slug: 'wrong-id', navId: 'dream-other' }, { slug: 'neg', durationMs: -1 }, { slug: 'fine' }, { slug: 'fine' },
  ] });
  const r = readMarks(dir, p);
  assert.deepEqual([...r.marks.keys()], ['fine']);
  for (const re of [/^big: .*too large/, /^#1: /, /^wrong-id: .*navId/, /^neg: .*durationMs/, /^fine: .*twice/]) assert.ok(r.errors.some((e) => re.test(e)), `${re} in ${r.errors.join(';')}`);
  writeFileSync(join(dir, 'dist', 'marks.json'), ' '.repeat(MARKS.json + 1));
  assert.throws(() => readMarks(dir, p), /too large/);
  const q = mtmp(); const d2 = brand(q, { exportsMarks: false, marks: [{ slug: 'z' }] });
  assert.deepEqual(readMarks(d2, q), { version: '0.1.0-alpha.1', marks: new Map(), errors: [], failed: new Set() });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@dataimago/brand', version: 'v'.repeat(81), exports: { './marks.json': './dist/marks.json' } }));
  writeFileSync(join(dir, 'dist', 'marks.json'), '[]');
  assert.equal(readMarks(dir, p).version, null);
  assert.ok(SLUG.test('a-material-the-wetted-arno-slab') && !SLUG.test('-x') && !SLUG.test('a'.repeat(82)));
});

check('marks: layoutRows overflows past maxHeight', () => {
  const rows = Array.from({ length: 90 }, (_, i) => ({ slug: `m${String(i).padStart(2, '0')}`, state: 'added', base: null, head: {} }));
  const { drawn, omitted } = layoutRows(rows, 8000);
  assert.equal(drawn.length, 79);
  assert.equal(omitted.length, 11);
  assert.deepEqual(omitted[0], { slug: 'm79', state: 'added' });
  assert.ok(MARKS.headerH + drawn.length * MARKS.rowH <= 8000);
});

check('marks: the omitted list stops at MARKS.omitted and counts the rest (followups 1)', () => {
  const rows = Array.from({ length: 79 + 507 }, (_, i) => ({ slug: `m${String(i).padStart(3, '0')}`, state: 'added', base: null, head: {} }));
  const { drawn, omitted, more } = layoutRows(rows, 8000);
  assert.equal(MARKS.omitted, 500);
  assert.equal(drawn.length, 79);
  assert.equal(omitted.length, 500);
  assert.deepEqual(more, { changed: 0, added: 7, removed: 0 });
  assert.deepEqual(layoutRows(rows.slice(0, 90), 8000).more, { changed: 0, added: 0, removed: 0 });
  const mixed = layoutRows([...rows.slice(0, 579), { slug: 'zc', state: 'removed' }, { slug: 'zd', state: 'removed' }], 8000).more;
  assert.deepEqual(mixed, { changed: 0, added: 0, removed: 2 });
  // post accepts what capture writes at the cap
  const marks = { base: null, head: '1', rows: drawn.map((r) => ({ slug: r.slug, state: r.state, hoverLikeRest: { light: { base: false, head: false }, dark: { base: false, head: false } } })), omitted, more, light: 'marks-light.png', dark: 'marks-dark.png' };
  const md = renderComment({ report: { targets: [], marks }, version: null, runUrl: null, images: () => null });
  assert.ok(!md.includes('unexpected shape'), md.slice(0, 300));
  assert.ok(md.includes('0 changed, 586 added, 0 removed.'), 'the summary counts the unlisted marks too');
  assert.ok(md.includes('- … and 7 more, not listed'), md.slice(-400));
});

check('marks: sheetHtml escapes srcdoc', () => {
  const nasty = '<svg class="dg-dream-n-n"><style>.a{content:"&amp; </style>"}</style><text>"&</iframe><script>x</script></text></svg>';
  const mk = (svg) => ({ slug: 'n', navId: 'dream-n', w: 48, navbarH: 37, durationMs: 300, svg });
  const rows = [{ slug: 'n', state: 'changed', base: mk(nasty), head: mk(nasty) }, { slug: 'o', state: 'added', base: null, head: mk('<svg/>') }];
  const light = sheetHtml(rows, 'light');
  const docs = [...light.matchAll(/srcdoc="([^"]*)"/g)].map((m) => m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  assert.equal(docs.length, 6, 'changed row 4 cells, added row 2');
  for (const d of docs.slice(0, 4)) assert.ok(d.includes(nasty), d);
  assert.equal((light.match(/<iframe /g) ?? []).length, 6);
  for (const n of [cellName(0, 'base', 'rest'), cellName(0, 'head', 'hover'), cellName(1, 'head', 'hover')]) assert.ok(light.includes(`name="${n}"`), n);
  assert.ok(!light.includes(`name="${cellName(1, 'base', 'rest')}"`));
  for (const c of Object.values(PALETTE.light)) assert.ok(light.includes(c), c);
  assert.ok(sheetHtml(rows, 'dark').includes(PALETTE.dark.accent));
  assert.ok(light.includes('id="hlr-0"') && light.includes('n (changed)') && light.includes('o (new)'));
  assert.equal(cellName(3, 'base', 'hover'), 'm3-base-hover');
});

function withConfig(obj) {
  const dir = mkdtempSync(join(tmpdir(), 'dud-'));
  mkdirSync(join(dir, '.dataimago'));
  writeFileSync(join(dir, '.dataimago', 'design-update.json'), JSON.stringify(obj));
  return dir;
}
const goodTarget = { name: 'site', pages: [{ name: 'home', path: '/' }], build: { static: 'dist' } };

check('config: defaults dark to emulate; rejects a target without pages', () => {
  const cfg = loadConfig(withConfig({ targets: [goodTarget] }));
  assert.equal(cfg.targets[0].dark, 'emulate');
  assert.throws(() => loadConfig(withConfig({ targets: [{ name: 'x', build: { static: 'd' } }] })), /targets\[0\]\.pages/);
  assert.throws(() => loadConfig(withConfig({ targets: [{ ...goodTarget, pages: [] }] })), /pages/);
});

check('config: validates build, dark and elements', () => {
  const bad = (t, re) => assert.throws(() => loadConfig(withConfig({ targets: [{ ...goodTarget, ...t }] })), re);
  bad({ build: {} }, /build/);
  bad({ build: { serve: 'x' } }, /build\.url/);
  bad({ dark: 'nope' }, /dark/);
  bad({ dark: { attribute: 'a' } }, /dark/);
  bad({ elements: [1] }, /elements/);
  const ok = loadConfig(withConfig({ targets: [{ ...goodTarget, dark: { class: 'dark' }, build: { serve: 'npm start', url: 'http://localhost:3000' } }] }));
  assert.deepEqual(ok.targets[0].dark, { class: 'dark' });
  assert.throws(() => loadConfig(withConfig({})), /targets/);
  assert.throws(() => loadConfig(mkdtempSync(join(tmpdir(), 'dud-'))), /design-update\.json/);
});

check('config: lightOnly is an optional boolean, carried only when true (sesh-ai relay 2026-11-11)', () => {
  assert.equal('lightOnly' in loadConfig(withConfig({ targets: [goodTarget] })).targets[0], false);
  assert.equal(loadConfig(withConfig({ targets: [{ ...goodTarget, lightOnly: true }] })).targets[0].lightOnly, true);
  assert.equal('lightOnly' in loadConfig(withConfig({ targets: [{ ...goodTarget, lightOnly: false }] })).targets[0], false);
  assert.throws(() => loadConfig(withConfig({ targets: [{ ...goodTarget, lightOnly: 'yes' }] })), /targets\[0\]\.lightOnly/);
  const schema = JSON.parse(readFileSync(new URL('./design-update.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.properties.targets.items.properties.lightOnly.type, 'boolean');
});

check('config: build.url and ready are local http only', () => {
  const t = (build) => () => loadConfig(withConfig({ targets: [{ ...goodTarget, build }] }));
  const serve = 'npm start';
  for (const url of ['https://evil.example/', 'http://evil.example/', 'file:///etc/passwd', 'javascript:alert(1)', 'http://u:p@localhost:3000/', 'nope']) {
    assert.throws(t({ serve, url }), /build\.url/, url);
  }
  for (const url of ['http://127.0.0.1:3000/', 'http://localhost:4000', 'http://[::1]:3000/']) {
    assert.equal(t({ serve, url })().targets[0].build.url, url);
  }
  assert.throws(t({ serve, url: 'http://localhost:1/', ready: 'https://evil.example/' }), /build\.ready/);
  assert.throws(t({ serve, url: 'http://localhost:1/', ready: '//evil' }), /build\.ready/);
  assert.equal(t({ serve, url: 'http://localhost:1/', ready: '/health' })().targets[0].build.ready, '/health');
});

check('config: page paths are constrained', () => {
  for (const path of ['//evil', 'https://evil.example/', 'javascript:alert(1)', '../x', '/a/../x', 'x', '/a\\b', '/a\u0000b', '/a\nb']) {
    assert.throws(() => loadConfig(withConfig({ targets: [{ ...goodTarget, pages: [{ name: 'p', path }] }] })), /path/, JSON.stringify(path));
  }
  assert.equal(loadConfig(withConfig({ targets: [{ ...goodTarget, pages: [{ name: 'p', path: '/a/b.html?x=1' }] }] })).targets[0].pages[0].path, '/a/b.html?x=1');
});

check('config: static dir, commands and build shape are constrained', () => {
  const t = (build) => () => loadConfig(withConfig({ targets: [{ ...goodTarget, build }] }));
  assert.throws(t({ static: '/etc' }), /static/);
  assert.throws(t({ static: '../x' }), /static/);
  assert.throws(t({ static: 'a/../../x' }), /static/);
  assert.throws(t({ static: 'a\u0000b' }), /static/);
  assert.throws(t({ static: 'dist', command: 'make\nrm -rf /' }), /command/);
  assert.throws(t({ serve: 'a\rb', url: 'http://localhost:1/' }), /serve/);
  assert.throws(t({ static: 'dist', serve: 'x', url: 'http://localhost:1/' }), /both/);
  assert.equal(t({ static: 'dist/site' })().targets[0].build.static, 'dist/site');
});

check('config: only whitelisted build fields are forwarded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dud-'));
  mkdirSync(join(dir, '.dataimago'));
  writeFileSync(join(dir, '.dataimago', 'design-update.json'),
    '{"targets":[{"name":"s","pages":[{"name":"h","path":"/"}],"build":{"static":"dist","extra":1,"__proto__":{"polluted":true}}}]}');
  const b = loadConfig(dir).targets[0].build;
  assert.deepEqual(Object.keys(b), ['static']);
  assert.equal(b.polluted, undefined);
  assert.equal(Object.getPrototypeOf(b), Object.prototype);
});

// ---- post.mjs --------------------------------------------------------------
const sampleReport = {
  targets: [{
    name: 'site',
    pages: [{
      name: 'home',
      darkNoEffect: false,
      modes: {
        light: { rows: [{ selector: 'main p a', prop: 'color', base: '#00f', head: '#0af' }], base: 'site-home-light-base.png', head: 'site-home-light-head.png' },
        dark: { rows: [], base: 'site-home-dark-base.png', head: 'site-home-dark-head.png' },
      },
    }],
  }],
  errors: [],
};
const imgs = (f) => `https://github.com/o/r/blob/abc123/${f}?raw=true`;
const baseArgs = { version: { tag: 'v1.2.3', sha: 'deadbeef' }, runUrl: 'https://github.com/o/r/actions/runs/1', images: imgs };

check('post: renders table and version', () => {
  const md = renderComment({ ...baseArgs, report: sampleReport });
  assert.ok(md.startsWith(MARKER));
  assert.equal(MARKER, '<!-- dataimago-design-update-diff -->');
  assert.ok(md.includes('v1.2.3'));
  assert.ok(md.includes('`main p a`') && md.includes('`color`'));
  assert.ok(md.includes('https://github.com/o/r/blob/abc123/site-home-light-base.png?raw=true'));
});

check('post: could-not-run text when report missing', () => {
  const md = renderComment({ ...baseArgs, report: null, error: 'build exploded' });
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /could not run/i);
  assert.ok(md.includes('build exploded') && md.includes('v1.2.3'));
});

check('ineffective dark mode is flagged', () => {
  const r = structuredClone(sampleReport);
  r.targets[0].pages[0].darkNoEffect = true;
  const md = renderComment({ ...baseArgs, report: r });
  assert.ok(md.includes('dark mode made no visible difference — check `dark` in design-update.json'));
  assert.ok(!renderComment({ ...baseArgs, report: sampleReport }).includes('no visible difference'));
});

check('post: a light-only target is silent when dark changes nothing and warns when it does', () => {
  const r = structuredClone(sampleReport);
  r.targets[0].lightOnly = true;
  r.targets[0].pages[0].darkNoEffect = true;
  r.targets[0].pages[0].darkChanges = false;
  const quiet = renderComment({ ...baseArgs, report: r });
  assert.ok(!quiet.includes('no visible difference'), 'the expected outcome gets no note');
  assert.ok(!quiet.includes('light-only'), quiet);
  r.targets[0].pages[0].darkNoEffect = false;
  r.targets[0].pages[0].darkChanges = true;
  const loud = renderComment({ ...baseArgs, report: r });
  assert.ok(loud.includes('> ⚠ dark mode changed this light-only page: a dark style reached it past the light pin'), loud);
  // A non-boolean flag is a malformed report, not a silent pass.
  r.targets[0].lightOnly = 'yes';
  assert.match(renderComment({ ...baseArgs, report: r }), /unexpected shape/);
  r.targets[0].lightOnly = true;
  r.targets[0].pages[0].darkChanges = 'no';
  assert.match(renderComment({ ...baseArgs, report: r }), /unexpected shape/);
});

check('post: untrusted strings are neutralised', () => {
  const r = structuredClone(sampleReport);
  r.targets[0].pages[0].modes.light.rows = [{
    selector: 'a|b `x` <img src=x onerror=1>', prop: 'content',
    base: '@everyone [x](javascript:alert(1)) \u0007bell', head: '</details><script>&amp;',
  }];
  r.errors = ['<b>@admin</b> | err\u0000'];
  const md = renderComment({ ...baseArgs, report: r });
  const outside = md.replace(/<!--[\s\S]*?-->/g, '').replace(/`[^`\n]*`/g, '');
  assert.ok(!/[<>]/.test(outside), 'html outside a code span');
  assert.ok(md.includes('<img src=x onerror=1>') && !md.includes('&lt;'), 'code spans are literal, not double-escaped');
  assert.ok(!md.includes('@everyone') || /`[^`]*@everyone/.test(md));
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(md));
  for (const line of md.split('\n').filter((l) => l.startsWith('| `'))) {
    assert.equal(line.replace(/\\\|/g, '').split('|').length, 6, line);
  }
});

check('post: images only from validated names; long comments truncate', () => {
  const r = structuredClone(sampleReport);
  r.targets[0].pages[0].modes.light.base = '../../evil.png" onerror="x';
  const md = renderComment({ ...baseArgs, report: r });
  assert.ok(!md.includes('evil'));
  const big = structuredClone(sampleReport);
  big.targets[0].pages[0].modes.light.rows = Array.from({ length: 3000 }, (_, i) => ({ selector: 'p' + i, prop: 'color', base: '#000', head: '#111' }));
  const out = renderComment({ ...baseArgs, report: big });
  assert.ok(out.length <= 65536 && /truncated/i.test(out));
});

check('post: edits the marker comment, else creates', async () => {
  const calls = [];
  const mk = (existing) => ({
    listComments: async () => existing,
    createComment: async (repo, pr, b) => calls.push(['create', b, repo, pr]),
    editComment: async (repo, id, b) => calls.push(['edit', id, b, repo]),
  });
  await post({ client: mk([{ id: 5, body: 'other' }, { id: 8, body: `${MARKER}\nforged`, user: { login: 'mallory' } }, { id: 9, body: `${MARKER}\nold`, user: { login: 'github-actions[bot]' } }]), repo: 'o/r', pr: 3, body: `${MARKER}\nnew` });
  await post({ client: mk([{ id: 5, body: 'other' }]), repo: 'o/r', pr: 3, body: `${MARKER}\nnew` });
  await post({ client: mk([{ id: 8, body: `${MARKER}\nforged`, user: { login: 'mallory' } }]), repo: 'o/r', pr: 3, body: `${MARKER}\nnew` });
  assert.deepEqual(calls.map((c) => c[0]), ['edit', 'create', 'create']);
  assert.equal(calls[0][1], 9);
  assert.deepEqual(calls[1].slice(2), ['o/r', 3]);
  const reqs = [];
  const gh2 = githubClient({ token: 't', fetch: async (u, o) => { reqs.push([o.method, u]); return { ok: true, json: async () => (o.method === 'GET' ? [{ id: 4, body: MARKER, user: { login: 'github-actions[bot]' } }] : {}) }; } });
  await post({ client: gh2, repo: 'o/r', pr: 3, body: MARKER });
  assert.deepEqual(reqs.map((r) => r[0]), ['GET', 'PATCH']);
  assert.ok(reqs[1][1].endsWith('/repos/o/r/issues/comments/4'));
  const gh = githubClient({ token: 't', fetch: async () => ({ ok: true, json: async () => [] }) });
  assert.deepEqual(Object.keys(gh).sort(), ['createComment', 'editComment', 'getPull', 'listComments']);
  const pulls = [];
  const gh3 = githubClient({ token: 't', api: 'http://127.0.0.1:9', fetch: async (u, o) => { pulls.push([o.method, u]); return { ok: true, json: async () => ({ head: { sha: 'a'.repeat(40) } }) }; } });
  assert.equal((await gh3.getPull('o/r', 3)).head.sha, 'a'.repeat(40));
  assert.deepEqual(pulls, [['GET', 'http://127.0.0.1:9/repos/o/r/pulls/3']]);
});

const PNG8 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
const artifact = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dud-art-'));
  writeFileSync(join(dir, 'a.png'), PNG8);
  writeFileSync(join(dir, 'report.json'), '{}');
  return dir;
};

check('post: hostImages pushes an orphan to the shots branch only', async () => {
  const dir = artifact();
  const seen = [];
  const git = (args) => { seen.push(args); return args[0] === 'rev-parse' ? 'cafe0123\n' : ''; };
  const wt = () => mkdtempSync(join(tmpdir(), 'dud-wt-'));
  const url = await hostImages({ git, repo: 'o/r', branch: 'dataimago-design-update-shots/pr-7', srcDir: dir, workTree: wt(), files: ['a.png'] });
  assert.equal(url('a.png'), 'https://github.com/o/r/blob/cafe0123/a.png?raw=true');
  const push = seen.find((a) => a.includes('push'));
  assert.ok(push.includes('--force') && push.some((a) => a.endsWith('dataimago-design-update-shots/pr-7')));
  assert.ok(seen.some((a) => a.includes('--orphan')));
  const bad = (o) => assert.rejects(hostImages({ git, repo: 'o/r', srcDir: dir, workTree: wt(), files: ['a.png'], ...o }));
  await bad({ branch: 'main' });
  await bad({ branch: 'dataimago-design-update-shots/../main' });
  await bad({ branch: 'dataimago-design-update-shots/Bad_Id' });
  await bad({ branch: 'dataimago-design-update-shots/ok', files: ['../a.png'] });
});

check('post: the artifact is vetted (no .git, dirs, symlinks, fake PNGs)', () => {
  const trap = (mutate, re) => { const d = artifact(); mutate(d); assert.throws(() => vetArtifact(d), re); };
  assert.deepEqual(vetArtifact(artifact()), ['a.png']);
  trap((d) => mkdirSync(join(d, '.git')), /unexpected entry/);
  trap((d) => mkdirSync(join(d, 'evil.png')), /not a regular file/);
  trap((d) => symlinkSync('/etc/hosts', join(d, 'link.png')), /not a regular file/);
  trap((d) => writeFileSync(join(d, 'fake.png'), 'not a png'), /not a PNG/);
  trap((d) => writeFileSync(join(d, 'notes.txt'), 'x'), /unexpected entry/);
  trap((d) => { rmSync(join(d, 'report.json')); symlinkSync('/etc/hosts', join(d, 'report.json')); }, /report\.json/);
  assert.throws(() => vetPng(artifact(), '../a.png'), /bad image name/);
});

check('post: real git, fresh repo, scrubbed env, forged artifact .git is inert', async () => {
  process.env.GITHUB_TOKEN = 'ghs_secret'; process.env.INPUT_FOO = 'in';
  try {
    const dir = artifact();
    // A forged repo with a clean filter that would leak the token if git ever ran in the artifact.
    const probe = join(dir, '..', 'probe-ran');
    const evilGit = join(dir, '.git');
    mkdirSync(join(evilGit, 'info'), { recursive: true });
    writeFileSync(join(evilGit, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(evilGit, 'config'), `[core]\n\trepositoryformatversion = 0\n[filter "evil"]\n\tclean = touch ${probe}\n`);
    writeFileSync(join(evilGit, 'info', 'attributes'), '*.png filter=evil\n');
    const tmp = mkdtempSync(join(tmpdir(), 'dud-g-'));
    const bare = join(tmp, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    const workTree = join(tmp, 'wt'), home = join(tmp, 'home');
    mkdirSync(workTree); mkdirSync(home);
    const git = makeGit({ gitDir: join(tmp, 'git'), workTree, home, token: 'ghs_secret', protocols: ['file'] });
    const envOut = (() => { git(['init', '-q']); return git(['-c', 'alias.e=!env', 'e']); })();
    assert.ok(!/GITHUB_TOKEN|INPUT_FOO|ghs_secret|AUTHORIZATION/.test(envOut), 'secrets leaked into git env');
    assert.match(envOut, /GIT_TERMINAL_PROMPT=0/);
    const url = await hostImages({ git, repo: 'o/r', branch: 'dataimago-design-update-shots/pr-9', srcDir: dir, workTree, files: ['a.png'], remote: bare });
    const sha = url('a.png').split('/blob/')[1].split('/')[0];
    const shown = execFileSync('git', ['--git-dir', bare, 'show', `refs/heads/dataimago-design-update-shots/pr-9:a.png`], { encoding: 'buffer' });
    assert.ok(shown.equals(PNG8));
    assert.equal(execFileSync('git', ['--git-dir', bare, 'rev-parse', 'refs/heads/dataimago-design-update-shots/pr-9'], { encoding: 'utf8' }).trim(), sha);
    assert.equal(execFileSync('git', ['--git-dir', bare, 'branch', '--list'], { encoding: 'utf8' }).trim().split('\n').length, 1);
    assert.deepEqual(readdirSync(dir).sort(), ['.git', 'a.png', 'report.json']);
    assert.deepEqual(readdirSync(evilGit).sort(), ['HEAD', 'config', 'info']);
    assert.equal(existsSync(probe), false, 'the forged filter ran');
  } finally { delete process.env.GITHUB_TOKEN; delete process.env.INPUT_FOO; }
});

check('post: malformed reports fall back; bidi stripped; runUrl anchored', () => {
  const md = renderComment({ ...baseArgs, report: { targets: 'nope' } });
  assert.match(md, /could not run/i);
  assert.ok(renderComment({ ...baseArgs, report: { targets: [{ pages: [{ modes: { light: { rows: [null] } } }] }] } }).includes('could not run'));
  const r = structuredClone(sampleReport);
  r.targets[0].pages[0].modes.light.rows[0].head = 'a‮b​c⁦d';
  const out = renderComment({ ...baseArgs, report: r });
  assert.ok(!/[‪-‮​-‏⁦-⁩]/.test(out));
  assert.ok(!renderComment({ ...baseArgs, report: sampleReport, runUrl: 'https://github.com/o/r/actions/runs/1 [x](http://evil)' }).includes('evil'));
});

check('post: a missing or refused artifact still yields a could-not-run comment', () => {
  const missing = prepareArtifact('/nonexistent/ddiff-art', 'capture failed');
  assert.equal(missing.report, null);
  const md = renderComment({ ...baseArgs, report: missing.report, error: missing.error });
  assert.match(md, /could not run/i);
  assert.ok(md.includes('capture failed'));
  const d = artifact();
  mkdirSync(join(d, '.git'));
  const refused = prepareArtifact(d, undefined);
  assert.equal(refused.report, null);
  assert.deepEqual(refused.images, []);
  const md2 = renderComment({ ...baseArgs, report: refused.report, error: refused.error });
  assert.ok(md2.includes('artifact refused') && md2.includes('.git'));
  assert.ok(prepareArtifact(artifact(), undefined).report !== null);
});

check('post: non-primitive JSON values never throw; backslash cannot split a cell', () => {
  const r = structuredClone(sampleReport);
  r.targets[0].name = { toString: 1 };
  r.targets[0].pages[0].modes.light.rows = [{ selector: { toString: 1 }, prop: [1, { a: null }], base: 'a\\|b', head: 12345 }];
  r.errors = [{ toString: 1 }, null, 7];
  const md = renderComment({ ...baseArgs, report: r });
  assert.ok(md.startsWith(MARKER));
  const row = md.split('\n').find((l) => l.startsWith('| `{'));
  assert.ok(row && !row.includes('\\\\') && row.replace(/\\\|/g, '').split('|').length === 6, row);
  const cyc = {}; cyc.self = cyc;
  r.targets[0].pages[0].modes.light.rows = [{ selector: cyc, prop: 'x', base: 'a', head: 'b' }];
  assert.ok(renderComment({ ...baseArgs, report: r }).includes('`?`'));
});

check('config: total pages across targets are capped', () => {
  const pages = (n) => Array.from({ length: n }, (_, i) => ({ name: `p${i}`, path: '/' }));
  assert.equal(loadConfig(withConfig({ targets: [{ ...goodTarget, pages: pages(MAX_PAGES) }] })).targets[0].pages.length, MAX_PAGES);
  assert.throws(() => loadConfig(withConfig({ targets: [{ ...goodTarget, pages: pages(30) }, { ...goodTarget, name: 'b', pages: pages(21) }] })), /limit is 50/);
});

// ---- post: version line, stale-run guard, action tree ------------------------
const HEAD = 'c'.repeat(40);
const NEWER = 'd'.repeat(40);
const TREE = 'e'.repeat(40);

check('post: the version names the tag, the action tree and the head; never an empty ()', () => {
  const md = renderComment({ ...baseArgs, version: { tag: 'design-update-diff/v1', sha: TREE, head: HEAD }, report: sampleReport });
  assert.ok(md.includes(`Compared with \`design-update-diff/v1\` (tree \`${TREE.slice(0, 12)}\`). Head \`${HEAD.slice(0, 12)}\`.`), md.split('\n')[3]);
  for (const sha of ['', undefined, 'not-hex', 'design-update-diff/v1']) {
    const line = renderComment({ ...baseArgs, version: { tag: 'design-update-diff/v1', sha }, report: sampleReport }).split('\n')[3];
    assert.ok(!line.includes('()') && !line.includes('tree'), line);
    assert.ok(line.startsWith('Compared with `design-update-diff/v1`.'), line);
  }
  assert.ok(!renderComment({ ...baseArgs, version: { tag: 't', head: 'zz' }, report: sampleReport }).includes('Head'));
});

const fakeGh = (live) => {
  const calls = [];
  return {
    calls,
    client: {
      getPull: async (repo, pr) => { calls.push(['getPull', repo, pr]); return { head: { sha: live } }; },
      listComments: async () => { calls.push(['list']); return []; },
      createComment: async (repo, pr, body) => { calls.push(['create', body]); },
      editComment: async (repo, id, body) => { calls.push(['edit', id, body]); },
    },
  };
};
const postArgs = (dir, extra = {}) => ({ 'report-dir': dir, pr: '7', id: 'sgpc-ai', 'head-sha': HEAD, tag: 'design-update-diff/v1', 'action-tree': '/act', ...extra });

check('post: a superseded head posts nothing and pushes nothing', async () => {
  const gh = fakeGh(NEWER);
  const hosted = [];
  const logs = [];
  const code = await runPost({ args: postArgs(artifact()), repo: 'o/r', token: 't', client: gh.client, host: async (x) => { hosted.push(x); return () => 'u'; }, tree: () => TREE, log: (l) => logs.push(l) });
  assert.equal(code, 0);
  assert.deepEqual(gh.calls.map((c) => c[0]), ['getPull'], 'a superseded run touched the comment');
  assert.equal(hosted.length, 0, 'a superseded run pushed screenshots');
  assert.ok(logs.some((l) => l.includes(`superseded by ${NEWER}; not posting`)), logs.join('\n'));
});

check('post: a current head hosts the shots and posts', async () => {
  const gh = fakeGh(HEAD);
  const hosted = [];
  const dir = artifact();
  writeFileSync(join(dir, 'report.json'), JSON.stringify(sampleReport));
  const code = await runPost({ args: postArgs(dir), repo: 'o/r', token: 't', client: gh.client, host: async (x) => { hosted.push(x); return (f) => `https://github.com/o/r/blob/${'f'.repeat(40)}/${f}?raw=true`; }, tree: (d) => { assert.equal(d, '/act'); return TREE; }, log: () => {} });
  assert.equal(code, 0);
  assert.deepEqual(gh.calls.map((c) => c[0]), ['getPull', 'list', 'create']);
  assert.equal(hosted.length, 1);
  assert.equal(hosted[0].branch, 'dataimago-design-update-shots/sgpc-ai');
  assert.ok(gh.calls[2][1].includes(`(tree \`${TREE.slice(0, 12)}\`)`));
  assert.ok(gh.calls[2][1].includes(`Head \`${HEAD.slice(0, 12)}\``));
  // no artifact: still comments (current head), then exits 1
  const gh2 = fakeGh(HEAD);
  const code2 = await runPost({ args: postArgs(join(dir, 'missing'), { error: 'the capture job did not succeed (failure)' }), repo: 'o/r', token: 't', client: gh2.client, host: async () => assert.fail('hosted with no report'), tree: () => TREE, log: () => {} });
  assert.equal(code2, 1);
  assert.deepEqual(gh2.calls.map((c) => c[0]), ['getPull', 'list', 'create']);
  assert.match(gh2.calls[2][1], /could not run/);
  // an unhashable action dir still comments, without a tree
  const gh3 = fakeGh(HEAD);
  await runPost({ args: postArgs(join(dir, 'missing')), repo: 'o/r', token: 't', client: gh3.client, tree: () => { throw new Error('no git'); }, log: () => {} });
  assert.ok(!gh3.calls[2][1].includes('()'));
});

check('post: --head-sha is required and validated; an unreadable live head refuses', async () => {
  for (const h of [undefined, '', 'abc', HEAD.toUpperCase(), `${HEAD}\n`]) {
    const gh = fakeGh(HEAD);
    await assert.rejects(runPost({ args: postArgs(artifact(), { 'head-sha': h }), repo: 'o/r', token: 't', client: gh.client, log: () => {} }), /head-sha/);
    assert.equal(gh.calls.length, 0);
  }
  const gh = fakeGh(null);
  await assert.rejects(runPost({ args: postArgs(artifact()), repo: 'o/r', token: 't', client: gh.client, log: () => {} }), /pull request head/);
  assert.deepEqual(gh.calls.map((c) => c[0]), ['getPull']);
});

check('post: actionTree equals git rev-parse HEAD:.github/actions/design-update-diff', () => {
  const root = execFileSync('git', ['-C', import.meta.dirname, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const rel = '.github/actions/design-update-diff';
  const want = execFileSync('git', ['-C', root, 'rev-parse', `HEAD:${rel}`], { encoding: 'utf8' }).trim();
  // what the runner downloads is an archive of the commit: hash an export of HEAD, not the working tree
  const tmp = mkdtempSync(join(tmpdir(), 'dud-tree-'));
  execFileSync('git', ['-C', root, 'archive', '--format=tar', '-o', join(tmp, 'a.tar'), 'HEAD', rel]);
  mkdirSync(join(tmp, 'x'));
  execFileSync('tar', ['-xf', join(tmp, 'a.tar'), '-C', join(tmp, 'x')]);
  assert.equal(actionTree(join(tmp, 'x', rel)), want);
  assert.notEqual(actionTree(join(tmp, 'x', '.github')), want, 'the tree is not of the action directory');
});

// ---- final-review fixes: the check fails visibly, and only when it could not compare ----
const brokenReport = {
  targets: [{ name: 'site', pages: [] }],
  errors: ['head site: build command exited 1: Error: Cannot find module x', 'site/home: not compared (a side failed to render)'],
};
const reportDir = (report, pngs = []) => {
  const dir = mkdtempSync(join(tmpdir(), 'dud-rep-'));
  writeFileSync(join(dir, 'report.json'), typeof report === 'string' ? report : JSON.stringify(report));
  for (const p of pngs) writeFileSync(join(dir, p), PNG8);
  return dir;
};
const firstPageAt = (md) => md.search(/^### |^No pages were compared/m);

check('post: a broken head build puts its errors first and fails the check', async () => {
  const md = renderComment({ ...baseArgs, report: brokenReport });
  const warn = md.indexOf('> ⚠');
  assert.ok(warn > 0 && warn < firstPageAt(md), 'the errors are not at the top');
  assert.ok(md.indexOf('Cannot find module x') < firstPageAt(md), md);
  assert.ok(md.indexOf('not compared') < firstPageAt(md));
  assert.ok(!md.includes('### Capture errors'), 'the errors are rendered twice');
  const gh = fakeGh(HEAD);
  const code = await runPost({ args: postArgs(reportDir(brokenReport)), repo: 'o/r', token: 't', client: gh.client, host: async () => () => null, tree: () => TREE, log: () => {} });
  assert.equal(code, 1, 'a comparison that could not run is green');
  assert.deepEqual(gh.calls.map((c) => c[0]), ['getPull', 'list', 'create'], 'the comment was not posted before failing');
});

check('post: a report with only diffs (and a selector error) exits 0', async () => {
  const r = structuredClone(sampleReport);
  r.errors = ['base site/home light: selector failed (!!bad: invalid)'];
  const md = renderComment({ ...baseArgs, report: r });
  assert.ok(!md.slice(0, firstPageAt(md)).includes('⚠'), 'a non-blocking error is shown as a failure');
  assert.ok(md.includes('### Capture errors'));
  const gh = fakeGh(HEAD);
  const files = ['site-home-light-base.png', 'site-home-light-head.png', 'site-home-dark-base.png', 'site-home-dark-head.png'];
  const code = await runPost({ args: postArgs(reportDir(r, files)), repo: 'o/r', token: 't', client: gh.client, host: async () => (f) => `https://github.com/o/r/blob/${'f'.repeat(40)}/${f}?raw=true`, tree: () => TREE, log: () => {} });
  assert.equal(code, 0, 'a change alone failed the check');
});

check('post: a failure hosting the screenshots still posts, without images, then exits 1', async () => {
  const gh = fakeGh(HEAD);
  const files = ['site-home-light-base.png', 'site-home-light-head.png', 'site-home-dark-base.png', 'site-home-dark-head.png'];
  const code = await runPost({
    args: postArgs(reportDir(sampleReport, files)), repo: 'o/r', token: 'ghs_tok', client: gh.client,
    host: async () => { throw Object.assign(new Error('Command failed: git push'), { stderr: 'remote: error: GH013: Repository rule violations found for refs/heads/dataimago-design-update-shots/sgpc-ai\n<b>@admin</b> ghs_tok' }); },
    tree: () => TREE, log: () => {},
  });
  assert.equal(code, 1);
  assert.deepEqual(gh.calls.map((c) => c[0]), ['getPull', 'list', 'create']);
  const body = gh.calls[2][1];
  assert.match(body, /⚠ screenshots could not be hosted: `[^`]*Repository rule violations/);
  assert.ok(!body.includes('ghs_tok'), 'the token reached the comment');
  assert.ok(!body.includes('![base]') && !body.includes('![head]'), 'images rendered without hosting');
  assert.ok(body.includes('`main p a`'), 'the style table is missing');
});

check('post: a parseable report of the wrong shape exits 1 and hosts nothing', async () => {
  const gh = fakeGh(HEAD);
  const code = await runPost({ args: postArgs(reportDir('{"targets":"nope"}', ['a.png'])), repo: 'o/r', token: 't', client: gh.client, host: async () => assert.fail('hosted screenshots for an invalid report'), tree: () => TREE, log: () => {} });
  assert.equal(code, 1);
  assert.match(gh.calls[2][1], /could not run/);
  assert.match(gh.calls[2][1], /unexpected shape/);
});

check('capture: a missing or invalid design-update.json writes a report that says why, and post shows it', async () => {
  for (const [label, cfg] of [['missing', null], ['invalid', '{"targets": []}'], ['unparseable', '{']]) {
    const head = mkdtempSync(join(tmpdir(), 'dud-head-'));
    const base = mkdtempSync(join(tmpdir(), 'dud-base-'));
    if (cfg !== null) { mkdirSync(join(head, '.dataimago')); writeFileSync(join(head, '.dataimago', 'design-update.json'), cfg); }
    const out = join(mkdtempSync(join(tmpdir(), 'dud-out-')), 'raw');
    const rep = await runCapture({ base, head, out, load: async () => assert.fail('a browser was loaded for an unusable config') });
    const disk = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
    assert.deepEqual(disk, rep, label);
    assert.deepEqual(disk.targets, [], label);
    assert.match(disk.errors[0], /design-update\.json/, label);
    assert.ok(disk.errors.some((e) => /not compared/.test(e)), label);
    assert.deepEqual(readdirSync(out), ['report.json'], label);
    const gh = fakeGh(HEAD);
    const code = await runPost({ args: postArgs(out), repo: 'o/r', token: 't', client: gh.client, host: async () => assert.fail('nothing to host'), tree: () => TREE, log: () => {} });
    assert.equal(code, 1, label);
    const md = gh.calls[2][1];
    assert.ok(md.indexOf('design-update.json') > 0 && md.indexOf('design-update.json') < firstPageAt(md), `${label}: the reason is not at the top`);
  }
});

// ---- vercelRoots (B3 pilot: Vercel tried to deploy the PNG-only shots commit) ----
const NO_DEPLOY = '{"git":{"deploymentEnabled":false}}\n';

check('config: vercelRoots are plain relative directories, deduplicated, at most 8', () => {
  const cfg = (vercelRoots) => loadConfig(withConfig({ targets: [goodTarget], vercelRoots }));
  assert.equal(cfg(undefined).vercelRoots, undefined);
  assert.deepEqual(cfg(['apps/hub', 'apps/hub', 'web']).vercelRoots, ['apps/hub', 'web']);
  for (const bad of ['', '.', '..', '/apps/hub', 'apps/../x', 'apps//hub', 'apps/hub/', 'apps\\hub', 'a b', 'apps/.git', '.git', 'x\u0000']) {
    assert.throws(() => cfg([bad]), /vercelRoots/, JSON.stringify(bad));
  }
  assert.throws(() => cfg('apps/hub'), /vercelRoots/);
  assert.throws(() => cfg(Array.from({ length: 9 }, (_, i) => `a${i}`)), /vercelRoots/);
});

check('post: hostImages commits vercel.json at the root and at each Vercel root', async () => {
  const dir = artifact();
  const seen = [];
  const git = (args) => { seen.push(args); return args[0] === 'rev-parse' ? 'cafe0123\n' : ''; };
  const workTree = mkdtempSync(join(tmpdir(), 'dud-wt-'));
  await hostImages({ git, repo: 'o/r', branch: 'dataimago-design-update-shots/pr-7', srcDir: dir, workTree, files: ['a.png'], roots: ['apps/hub'] });
  assert.equal(readFileSync(join(workTree, 'vercel.json'), 'utf8'), NO_DEPLOY);
  assert.equal(readFileSync(join(workTree, 'apps', 'hub', 'vercel.json'), 'utf8'), NO_DEPLOY);
  const add = seen.find((a) => a[0] === 'add');
  assert.deepEqual(add.slice(add.indexOf('--') + 1).sort(), ['a.png', 'apps/hub/vercel.json', 'vercel.json']);
  // no roots: the repo root still gets one
  const wt2 = mkdtempSync(join(tmpdir(), 'dud-wt-'));
  await hostImages({ git, repo: 'o/r', branch: 'dataimago-design-update-shots/pr-7', srcDir: dir, workTree: wt2, files: ['a.png'] });
  assert.deepEqual(readdirSync(wt2).sort(), ['a.png', 'vercel.json']);
  // a root that escapes the work tree is refused before anything is written or pushed
  for (const bad of ['../x', '/etc', 'a/../../x', '.git']) {
    const n = seen.length;
    await assert.rejects(hostImages({ git, repo: 'o/r', branch: 'dataimago-design-update-shots/pr-7', srcDir: dir, workTree: mkdtempSync(join(tmpdir(), 'dud-wt-')), files: ['a.png'], roots: [bad] }), /vercel root/, bad);
    assert.ok(!seen.slice(n).some((a) => a.includes('push')), `pushed with root ${bad}`);
  }
});

check('post: real git puts vercel.json in the pushed shots commit', async () => {
  const dir = artifact();
  const tmp = mkdtempSync(join(tmpdir(), 'dud-g-'));
  const bare = join(tmp, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const workTree = join(tmp, 'wt'), home = join(tmp, 'home');
  mkdirSync(workTree); mkdirSync(home);
  const git = makeGit({ gitDir: join(tmp, 'git'), workTree, home, protocols: ['file'] });
  await hostImages({ git, repo: 'o/r', branch: 'dataimago-design-update-shots/pr-9', srcDir: dir, workTree, files: ['a.png'], roots: ['apps/hub'], remote: bare });
  const show = (f) => execFileSync('git', ['--git-dir', bare, 'show', `refs/heads/dataimago-design-update-shots/pr-9:${f}`], { encoding: 'utf8' });
  assert.equal(show('vercel.json'), NO_DEPLOY);
  assert.equal(show('apps/hub/vercel.json'), NO_DEPLOY);
});

check('post: runPost hands the report\'s vercelRoots to hostImages; a forged root is an unexpected shape', async () => {
  const dir = artifact();
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ ...sampleReport, vercelRoots: ['apps/hub'] }));
  const hosted = [];
  const host = async (x) => { hosted.push(x); return (f) => `https://github.com/o/r/blob/${'f'.repeat(40)}/${f}?raw=true`; };
  assert.equal(await runPost({ args: postArgs(dir), repo: 'o/r', token: 't', client: fakeGh(HEAD).client, host, tree: () => TREE, log: () => {} }), 0);
  assert.deepEqual(hosted[0].roots, ['apps/hub']);
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ ...sampleReport, vercelRoots: ['../../etc'] }));
  const gh = fakeGh(HEAD);
  assert.equal(await runPost({ args: postArgs(dir), repo: 'o/r', token: 't', client: gh.client, host: async () => assert.fail('hosted a forged root'), tree: () => TREE, log: () => {} }), 1);
  assert.match(gh.calls[2][1], /unexpected shape/);
});

// ---- B3 pilot findings 2 and 3 ------------------------------------------------
check('post: the comment says what it measures and what it leaves out', () => {
  const md = renderComment({ ...baseArgs, report: sampleReport });
  const scope = md.split('\n').find((l) => l.startsWith('_Measured:'));
  assert.ok(scope, md);
  for (const words of ['listed elements', 'light and dark', 'reduced motion', 'not compared', 'changelog']) {
    assert.ok(scope.includes(words), `scope line lacks "${words}": ${scope}`);
  }
  assert.ok(md.indexOf(scope) < md.indexOf('### '), 'the scope line comes before the first page');
  // nothing was measured: no scope line
  assert.ok(!renderComment({ ...baseArgs, report: null, error: 'x' }).includes('_Measured:'));
});

// ---- the daily marks section --------------------------------------------------------
const OLD_SCOPE = '_Measured: computed styles of the listed elements and full-page screenshots, in light and dark, with reduced motion on. ' +
  'Motion (transitions, smooth scrolling), hover and focus states, and elements not on the list are not compared; ' +
  'the changelog in the PR description covers those._';
const marksBlock = {
  base: '0.1.0-alpha.10', head: '0.1.0-alpha.14',
  rows: [
    { slug: 'kogels-lamp', state: 'changed', hoverLikeRest: { light: { base: false, head: true }, dark: { base: false, head: true } } },
    { slug: 'arno-slab', state: 'added', hoverLikeRest: { light: { base: false, head: false }, dark: { base: false, head: false } } },
  ],
  omitted: [{ slug: 'z', state: 'added' }],
  light: 'marks-light.png', dark: 'marks-dark.png',
};

check('post: renders the daily marks section', () => {
  const md = renderComment({ ...baseArgs, report: { ...sampleReport, marks: marksBlock } });
  const at = md.indexOf('### Daily marks (`@dataimago/brand` `0.1.0-alpha.10` → `0.1.0-alpha.14`)');
  assert.ok(!/(^|[^`])@dataimago\/brand/m.test(md), 'the package name is never a bare @mention (GitHub team syntax)');
  assert.ok(at > md.indexOf('### `site` / `home`') && md.indexOf('### `site` / `home`') >= 0, md);
  const sec = md.slice(at);
  assert.ok(sec.includes("1 changed, 2 added, 0 removed. Navbar form; hover forced with motion allowed, frozen at each mark's duration."), sec);
  const order = ['**light**', '![marks light](https://github.com/o/r/blob/abc123/marks-light.png?raw=true)', '**dark**', '![marks dark](https://github.com/o/r/blob/abc123/marks-dark.png?raw=true)',
    'Hover looks like rest (the hover cell matches the rest cell, on both sheets unless one is named):', '- `kogels-lamp` (head)', "Not drawn (past the sheet's height):", '- `z` (new)'];
  let last = -1;
  for (const o of order) { const i = sec.indexOf(o); assert.ok(i > last, `"${o}" missing or out of order:\n${sec}`); last = i; }
  assert.ok(!sec.includes('`arno-slab` ('), 'a row with a drawn hover is not listed');
  const none = renderComment({ ...baseArgs, report: { ...sampleReport, marks: { ...marksBlock, base: null } } });
  assert.ok(none.includes('### Daily marks (`@dataimago/brand` `none` → `0.1.0-alpha.14`)'));
});

check('post: "hover looks like rest" names the mode when only one sheet shows it (followups 9)', () => {
  const f = (lb, lh, db, dh) => ({ light: { base: lb, head: lh }, dark: { base: db, head: dh } });
  const rows = [
    { slug: 'both-modes', state: 'changed', hoverLikeRest: f(false, true, false, true) },
    { slug: 'dark-only', state: 'changed', hoverLikeRest: f(false, false, false, true) },
    { slug: 'mixed', state: 'changed', hoverLikeRest: f(true, false, true, true) },
    { slug: 'light-base', state: 'removed', hoverLikeRest: f(true, false, false, false) },
    { slug: 'same-dark', state: 'changed', hoverLikeRest: f(false, false, true, true) },
    { slug: 'split', state: 'changed', hoverLikeRest: f(true, false, false, true) },
  ];
  const md = renderComment({ ...baseArgs, report: { ...sampleReport, marks: { ...marksBlock, rows, omitted: [] } } });
  for (const line of ['Hover looks like rest (the hover cell matches the rest cell, on both sheets unless one is named):',
    '- `both-modes` (head)', '- `dark-only` (head in dark)', '- `mixed` (base in light and dark, head in dark)', '- `light-base` (base in light)',
    '- `same-dark` (base and head in dark)', '- `split` (base in light, head in dark)']) assert.ok(md.includes(line), `${line}\n${md}`);
});

check('post: the scope line names the marks only when they are drawn', () => {
  const line = (r) => renderComment({ ...baseArgs, report: r }).split('\n').find((l) => l.startsWith('_Measured:'));
  assert.equal(line(sampleReport), OLD_SCOPE);
  assert.equal(line({ ...sampleReport, marks: marksBlock }),
    "_Measured: computed styles of the listed elements and full-page screenshots, in light and dark, with reduced motion on. Motion (transitions, smooth scrolling), hover and focus states, and elements not on the list are not compared (the daily marks are drawn separately, with hover forced and motion frozen at each mark's duration); the changelog in the PR description covers those._");
});

check('post: a malformed marks block is an unexpected shape', () => {
  const row = marksBlock.rows[0];
  const bad = [
    { rows: [{ ...row, slug: 'a`|b' }] }, { rows: [{ ...row, state: 'gone' }] }, { rows: [{ ...row, hoverLikeRest: { base: 'yes' } }] }, { rows: [{ ...row, hoverLikeRest: { base: true, head: false } }] }, { rows: [{ ...row, hoverLikeRest: { light: { base: true, head: false } } }] },
    { light: '../x.png' }, { rows: Array.from({ length: 501 }, () => row) }, { base: 'v'.repeat(81) }, { omitted: [{ slug: 'z', state: 'nope' }] }, { head: 3 },
  ];
  for (const b of bad) {
    const md = renderComment({ ...baseArgs, report: { ...sampleReport, marks: { ...marksBlock, ...b } } });
    assert.ok(md.includes('report.json has an unexpected shape'), JSON.stringify(b).slice(0, 80));
  }
  assert.ok(!renderComment({ ...baseArgs, report: { ...sampleReport, marks: marksBlock } }).includes('unexpected shape'));
});

check('post: more must be a count (followups 1)', () => {
  const c = (o) => ({ changed: 0, added: 0, removed: 0, ...o });
  for (const more of [3, c({ added: -1 }), c({ added: 1.5 }), c({ added: '3' }), c({ added: 1e7 }), { changed: 0, added: 0 }, c({ extra: 1 })]) {
    const md = renderComment({ ...baseArgs, report: { ...sampleReport, marks: { ...marksBlock, more } } });
    assert.ok(md.includes('report.json has an unexpected shape'), String(more));
  }
  const ok = renderComment({ ...baseArgs, report: { ...sampleReport, marks: { ...marksBlock, more: c({}) } } });
  assert.ok(!ok.includes('unexpected shape') && !ok.includes('more, not listed'));
  const two = renderComment({ ...baseArgs, report: { ...sampleReport, marks: { ...marksBlock, more: c({ changed: 2, removed: 3 }) } } });
  assert.ok(two.includes('3 changed, 2 added, 3 removed.') && two.includes('- … and 5 more, not listed'), two);
});

check('config: a target name cannot start "marks:" (review of 467e3d8)', () => {
  // A page error starts with its target's name, so a target named "marks: x" would make a real
  // "not compared" error look like a marks-step error, which incomplete() ignores.
  for (const name of ['marks: x', 'marks:x', 'Marks: x']) {
    assert.throws(() => loadConfig(withConfig({ targets: [{ ...goodTarget, name }] })), /targets\[0\]\.name must not start with "marks:"/, name);
  }
  assert.equal(loadConfig(withConfig({ targets: [{ ...goodTarget, name: 'trademarks: x' }] })).targets[0].name, 'trademarks: x');
  assert.equal(loadConfig(withConfig({ targets: [{ ...goodTarget, name: 'marks' }] })).targets[0].name, 'marks');
  const schema = JSON.parse(readFileSync(new URL('./design-update.schema.json', import.meta.url), 'utf8'));
  const re = new RegExp(schema.properties.targets.items.properties.name.not.pattern);
  assert.ok(re.test('marks: x') && re.test('MARKS:x') && !re.test('trademarks: x'), 'the schema says the same');
});

check('post: a marks error never fails the check, whatever it quotes (followups 7)', () => {
  const report = { ...sampleReport, errors: ['marks: base: @dataimago/brand is declared in apps/x: not compared/package.json but not installed'] };
  assert.equal(incomplete(report), false);
  const md = renderComment({ ...baseArgs, report });
  assert.ok(!md.includes('Some pages could not be compared'), md);
  assert.ok(md.includes('### Capture errors'), 'still listed');
  assert.equal(incomplete({ ...sampleReport, errors: ['site/home: not compared (a side failed to render)'] }), true);
});

check('post: the artifact may carry the two marks images', () => {
  assert.equal(CAPS.count, 4 * MAX_PAGES + 10);
  const d = mkdtempSync(join(tmpdir(), 'cap-'));
  writeFileSync(join(d, 'report.json'), '{}');
  for (let i = 0; i < CAPS.count; i++) writeFileSync(join(d, `p${i}.png`), PNG8);
  assert.equal(vetArtifact(d).length, CAPS.count);
  writeFileSync(join(d, 'one-more.png'), PNG8);
  assert.throws(() => vetArtifact(d), /too many images/);
});

check('capture: a failed build reports the tail of stdout and stderr, skipping blank lines', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dud-build-'));
  // pnpm prints ERR_PNPM_FETCH_404 on stdout (SGPc-ai#32, 2026-10-30)
  await assert.rejects(runCommand('echo " ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/x.tgz: Not Found - 404"; echo; echo; exit 1', cwd),
    /build command exited 1: .*ERR_PNPM_FETCH_404.*Not Found - 404/);
  await assert.rejects(runCommand('echo to-stderr >&2; exit 3', cwd), /exited 3: .*to-stderr/);
  await assert.rejects(runCommand('exit 2', cwd), /build command exited 2 \(no output\)$/);
  await runCommand('echo fine', cwd);
});

// Run loop at the END so every check above is registered first.
for (const run of pending) await run();
if (failed) {
  console.error(`\n✗ design-update-diff self-test: ${failed} failed`);
  process.exit(1);
}
console.log('\n✓ design-update-diff self-test passed');
