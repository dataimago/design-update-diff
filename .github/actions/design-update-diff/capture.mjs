#!/usr/bin/env node
/**
 * Capture job of the design-update-diff action (sub-project B). Runs with
 * `contents: read` and no secrets: builds the base and head trees, renders the
 * configured pages in Chromium in light and dark, takes full-page screenshots
 * (bounded: SHOT; a page taller than SHOT.maxHeight is shot through a viewport
 * that high, at the viewport's width), snapshots computed styles and writes report.json plus PNGs.
 * It then draws the daily marks that differ between the @dataimago/brand each side installed,
 * at rest and with hover forced, on one light and one dark sheet (captureMarks).
 * When it cannot start (no usable design-update.json, no browser) it still
 * writes a report.json naming why, with every page "not compared".
 *
 * Everything the consumer controls is treated as hostile: build commands run
 * with a scrubbed env in their own process group under a timeout; the static
 * dir must realpath inside the project; page URLs are built only as
 * new URL(path, base) and the origin re-asserted; requests to other origins
 * are aborted; selectors cannot crash the run.
 *
 * playwright-core is imported from $DDIFF_PW (the action's install dir) when
 * set, else from the repo's copy (self-test). `--self-test` needs Chromium.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, cpSync, symlinkSync, existsSync, statSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep, extname, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { diffStyles, DEFAULT_ELEMENTS } from './lib/style-diff.mjs';
import { toOpaqueHex } from './lib/colour.mjs';
import { findBrand, readMarks, diffMarks, layoutRows, sheetHtml, cellName, MARKS } from './lib/marks.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const LIMITS = { nav: 30_000, step: 10_000, evaluate: 15_000, close: 10_000 };
/**
 * Full-page screenshots, clipped to the top SHOT.maxHeight CSS px (and SHOT.maxWidth), so
 * each PNG stays well under post's 10 MB cap; one still over maxBytes falls back to the viewport.
 */
export const SHOT = { maxWidth: 2000, maxHeight: 8000, maxBytes: 8 * 1024 * 1024 };
const BUILD_TIMEOUT = 15 * 60_000;
const READY_TIMEOUT = 120_000;

export async function loadChromium() {
  const spec = process.env.DDIFF_PW ? pathToFileURL(join(process.env.DDIFF_PW, 'node_modules', 'playwright-core', 'index.mjs')).href : 'playwright-core';
  const mod = await import(spec);
  return (mod.default ?? mod).chromium ?? mod.chromium;
}

// ---- running consumer commands ------------------------------------------------
function scrubbedEnv() {
  const env = { CI: '1', NODE_ENV: 'production' };
  for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'SHELL', 'USER']) if (process.env[k]) env[k] = process.env[k];
  return env;
}

function killGroup(child, signal) {
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

function startCommand(cmd, cwd, stderr = 'pipe', stdout = 'ignore') {
  return spawn('bash', ['-c', cmd], { cwd, env: scrubbedEnv(), detached: true, stdio: ['ignore', stdout, stderr] });
}

/**
 * Run a build command. On failure the error carries the last non-blank lines of stdout and
 * stderr together: pnpm, for one, prints its errors on stdout (SGPc-ai#32's 404 read as
 * "build command exited 1: " when only stderr was kept).
 */
export function runCommand(cmd, cwd, timeout = BUILD_TIMEOUT) {
  return new Promise((res, rej) => {
    const child = startCommand(cmd, cwd, 'pipe', 'pipe');
    let err = '';
    const keep = (d) => { err = (err + d).slice(-2000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => { killGroup(child, 'SIGKILL'); rej(new Error(`build command timed out after ${timeout / 1000}s`)); }, timeout);
    child.on('error', (e) => { clearTimeout(timer); rej(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      killGroup(child, 'SIGKILL');
      const tail = err.split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
      code === 0 ? res() : rej(new Error(`build command exited ${code}${tail ? `: ${tail}` : ' (no output)'}`));
    });
  });
}

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain' };

/** Minimal static server on 127.0.0.1; every resolved file must realpath inside `root`. */
function serveStatic(root) {
  const server = createServer((req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.includes('\0')) throw new Error('nul');
      let file = resolve(root, '.' + p);
      if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
      const real = realpathSync(file);
      if (real !== root && !real.startsWith(root + sep)) throw new Error('outside');
      res.writeHead(200, { 'content-type': MIME[extname(real)] ?? 'application/octet-stream' });
      res.end(readFileSync(real));
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => res({ base: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((r) => server.close(r)) }));
  });
}

async function waitReady(url, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status < 500) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server not ready at ${url} within ${READY_TIMEOUT / 1000}s`);
}

/** Build `dir` per the target's build config and hand `fn` the base URL. */
async function withSite(dir, target, fn) {
  const root = realpathSync(dir);
  const b = target.build;
  if (b.command) await runCommand(b.command, root);
  if (b.static !== undefined) {
    let real;
    try { real = realpathSync(join(root, b.static)); } catch { throw new Error(`build.static "${b.static}" does not exist after the build`); }
    if (real !== root && !real.startsWith(root + sep)) throw new Error(`build.static "${b.static}" resolves outside the project`);
    const srv = await serveStatic(real);
    try { return await fn(srv.base); } finally { await srv.close(); }
  }
  const child = startCommand(b.serve, root, 'ignore');
  let early = null;
  child.on('close', (c) => { early = c; });
  try {
    const readyUrl = b.ready ? new URL(b.ready, b.url).href : b.url;
    if (new URL(readyUrl).origin !== new URL(b.url).origin) throw new Error('build.ready must share the origin of build.url');
    await waitReady(readyUrl, Date.now() + READY_TIMEOUT);
    if (early !== null) throw new Error(`serve command exited ${early} before the page was reachable`);
    return await fn(b.url);
  } finally {
    killGroup(child, 'SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    killGroup(child, 'SIGKILL');
  }
}

// ---- browser ------------------------------------------------------------------------
/** Node-side deadline for anything that talks to a page: a page that blocks its main thread never answers. */
function bounded(p, ms, what) {
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms (page unresponsive?)`)), ms); }),
  ]);
}
const ev = (page, fn, arg) => bounded(page.evaluate(fn, arg), LIMITS.evaluate, 'page.evaluate');

const SETTLE_CAP = 3_000;
const settleIn = async (cap) => {
  await new Promise(requestAnimationFrame);
  await Promise.race([
    Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {}))),
    new Promise((r) => setTimeout(r, cap)),
  ]);
};

/**
 * A page that draws its content in the browser after `load` (a Next.js client page restoring a
 * draft) can have none of it yet when `load` fires, so its elements would be read as absent
 * (dissertation-ai#425). Wait until the DOM has gone `quiet` ms without a change, at most `cap`.
 * A page that never stops changing (a ticking clock) costs the cap.
 */
export const QUIET_MS = 300;
const quietIn = ([quiet, cap]) => new Promise((resolve) => {
  let still;
  const done = () => { obs.disconnect(); clearTimeout(still); clearTimeout(limit); resolve(); };
  const obs = new MutationObserver(() => { clearTimeout(still); still = setTimeout(done, quiet); });
  obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  still = setTimeout(done, quiet);
  const limit = setTimeout(done, cap);
});

async function applyDark(page, dark) {
  if (dark === 'emulate') {
    await bounded(page.emulateMedia({ colorScheme: 'dark' }), LIMITS.step, 'emulateMedia');
  } else if (dark === 'quarto-toggle') {
    // Toggle only when the page is not already dark (Quarto restores a saved scheme).
    await ev(page, async (cap) => {
      // Quarto's toggle swaps stylesheet <link>s, so the dark sheet can arrive after the class flips
      // (dataimago#43: light styles read under a dark screenshot). Wait, up to cap, until the body's
      // colours have changed (they come from the theme sheet), then for transitions. Not "every link
      // has a .sheet": a disabled theme link or a blocked external sheet never gets one.
      const look = () => { const cs = getComputedStyle(document.body); return `${cs.backgroundColor}|${cs.color}`; };
      const before = look();
      const wasDark = document.body.classList.contains('quarto-dark');
      if (!wasDark) window.quartoToggleColorScheme();
      const until = Date.now() + cap;
      while (!wasDark && Date.now() < until) {
        await new Promise(requestAnimationFrame);
        if (look() !== before) break;
      }
      await Promise.race([
        Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {}))),
        new Promise((r) => setTimeout(r, cap)),
      ]);
    }, SETTLE_CAP);
    return;
  } else if (dark.attribute) {
    await ev(page, ([a, v]) => document.documentElement.setAttribute(a, v), [dark.attribute, dark.value]);
  } else {
    await ev(page, (c) => document.documentElement.classList.add(c), dark.class);
  }
  await ev(page, settleIn, SETTLE_CAP);
}

/** Computed styles of the first match of each selector. Bad selectors become errors, not crashes. */
async function snapshot(page, selectors, errors, where) {
  const { snap, bad } = await ev(page, (sels) => {
    const snap = {};
    const bad = [];
    for (const sel of sels) {
      try {
        const el = document.querySelector(sel);
        if (!el) { snap[sel] = null; continue; }
        const cs = getComputedStyle(el);
        const o = {};
        for (let i = 0; i < cs.length; i++) o[cs[i]] = cs.getPropertyValue(cs[i]);
        snap[sel] = o;
      } catch (e) {
        snap[sel] = null;
        bad.push(`${sel}: ${String(e.message).slice(0, 120)}`);
      }
    }
    return { snap, bad };
  }, selectors);
  for (const b of bad) errors.push(`${where}: selector failed (${b})`);
  // Logical properties mirror the physical ones; keep the physical set.
  for (const o of Object.values(snap)) if (o) for (const k of Object.keys(o)) if (/-(block|inline)(-|$)/.test(k)) delete o[k];
  return snap;
}

/**
 * How a page of this height is shot. Up to SHOT.maxHeight: full-page, clipped (the clip is
 * trimmed to the document, so a short page is captured whole). Taller: through a viewport
 * SHOT.maxHeight high, because a full-page shot lays the whole document out before the clip
 * applies (the IEA report, 249,144 px: ~56 s against the 20 s limit; this way, under 1 s).
 * Such a shot is the viewport's width (1000 px), not up to SHOT.maxWidth: a clip wider than the
 * viewport is cut to it, and widening the viewport would reflow the page. Overflow past 1000 px
 * on a page that tall is not compared (the IEA report overflows by 17 px).
 */
export const shotMode = (height) => (height > SHOT.maxHeight ? 'viewport' : 'full');

/** Bounded in time, height and size; a viewport changed for the shot is always given back. */
async function screenshot(page, errors, where) {
  const height = await ev(page, () => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0));
  const mode = shotMode(height);
  let full;
  if (mode === 'viewport') {
    const vp = page.viewportSize();
    await bounded(page.setViewportSize({ width: vp.width, height: SHOT.maxHeight }), LIMITS.step, 'page.setViewportSize');
    try {
      full = await bounded(page.screenshot({ timeout: LIMITS.step * 2 }), LIMITS.step * 2 + 2000, 'page.screenshot');
    } finally {
      await bounded(page.setViewportSize(vp), LIMITS.step, 'page.setViewportSize');
    }
  } else {
    full = await bounded(page.screenshot({
      fullPage: true, clip: { x: 0, y: 0, width: SHOT.maxWidth, height: SHOT.maxHeight }, timeout: LIMITS.step * 2,
    }), LIMITS.step * 2 + 2000, 'page.screenshot');
  }
  if (full.length <= SHOT.maxBytes) return full;
  const shot = mode === 'viewport' ? `viewport screenshot (${SHOT.maxHeight} px high)` : 'full-page screenshot';
  errors.push(`${where}: ${shot} is over ${SHOT.maxBytes / 1024 / 1024} MB; the ${page.viewportSize()?.height ?? 700} px viewport only`);
  return bounded(page.screenshot({ timeout: LIMITS.step }), LIMITS.step + 2000, 'page.screenshot');
}

const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40);

/** Only same-origin traffic: requests, redirects (re-checked hop by hop), WebSockets; no service workers. */
async function confine(context, origin) {
  await context.route('**/*', async (route) => {
    const u = route.request().url();
    if (/^(data|blob):/i.test(u)) return route.continue();
    let o = null;
    try { o = new URL(u).origin; } catch { /* abort */ }
    if (o !== origin) return route.abort();
    try {
      const resp = await route.fetch({ maxRedirects: 0, timeout: LIMITS.nav });
      if (resp.status() >= 300 && resp.status() < 400) {
        const loc = resp.headers().location;
        let lo = null;
        try { lo = loc ? new URL(loc, u).origin : null; } catch { /* abort */ }
        if (lo !== null && lo !== origin) return route.abort();
      }
      return route.fulfill({ response: resp });
    } catch {
      return route.abort();
    }
  });
  const host = new URL(origin).host;
  await context.routeWebSocket('**/*', (ws) => {
    let same = false;
    try { same = new URL(ws.url()).host === host; } catch { /* close */ }
    if (same) ws.connectToServer(); else ws.close();
  });
}

async function shoot(browser, base, pg, dark, selectors, errors, where) {
  const url = new URL(pg.path, base);
  if (url.origin !== new URL(base).origin) throw new Error(`${where}: page URL left the base origin`);
  const context = await browser.newContext({
    colorScheme: 'light', reducedMotion: 'reduce', viewport: { width: 1000, height: 700 }, serviceWorkers: 'block',
  });
  try {
    await confine(context, new URL(base).origin);
    await context.addInitScript(() => { for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport']) try { delete window[k]; } catch { /* keep going */ } });
    const page = await context.newPage();
    page.setDefaultTimeout(LIMITS.step);
    await bounded(page.goto(url.href, { waitUntil: 'load', timeout: LIMITS.nav }), LIMITS.nav + 2000, 'page.goto');
    await ev(page, () => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]));
    await ev(page, quietIn, [QUIET_MS, SETTLE_CAP]);
    const out = { light: {}, dark: {} };
    for (const mode of ['light', 'dark']) {
      if (mode === 'dark') await applyDark(page, dark);
      out[mode].snap = await snapshot(page, selectors, errors, `${where} ${mode}`);
      out[mode].png = await screenshot(page, errors, `${where} ${mode}`);
      out[mode].bg = await ev(page, () => getComputedStyle(document.body).backgroundColor);
    }
    return out;
  } finally {
    await bounded(context.close(), LIMITS.close, 'context.close').catch(() => {});
  }
}

async function captureSide(chromium, dir, config, selectorsFor, errors, side) {
  const results = [];
  for (const target of config.targets) {
    const sels = selectorsFor(target);
    const rs = [];
    try {
      await withSite(dir, target, async (base) => {
        const browser = await chromium.launch({ headless: true, timeout: LIMITS.nav });
        try {
          for (const pg of target.pages) {
            try {
              rs.push(await shoot(browser, base, pg, target.dark, sels, errors, `${side} ${target.name}/${pg.name}`));
            } catch (e) {
              rs.push(null);
              errors.push(`${side} ${target.name}/${pg.name}: ${String(e.message).split('\n')[0]}`);
            }
          }
        } finally {
          await bounded(browser.close(), LIMITS.close, 'browser.close').catch(() => {});
        }
      });
    } catch (e) {
      errors.push(`${side} ${target.name}: ${String(e.message).split('\n')[0]}`);
      while (rs.length < target.pages.length) rs.push(null);
    }
    results.push(rs);
  }
  return results;
}

// ---- the daily marks ------------------------------------------------------------------
/**
 * Draw one mode's sheet of marks (lib/marks.mjs's sheetHtml) and screenshot it. The sheet is
 * served from a temp dir by serveStatic, in a context confined like shoot()'s but with motion
 * allowed. Hover is forced on each hover cell's root <svg> through CDP (CSS.forcePseudoState,
 * DevTools' :hov switch); after two frames every animation in every cell is paused at its
 * row's durationMs, so a looping hover shows one fixed frame, the same for base and head.
 * hoverLikeRest[i][side]: that side's hover cell is pixel-identical to its rest cell.
 */
export async function drawSheet({ browser, drawn, mode, errors }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ddiff-marks-')));
  writeFileSync(join(dir, 'index.html'), sheetHtml(drawn, mode));
  const srv = await serveStatic(dir);
  const context = await browser.newContext({
    colorScheme: mode, reducedMotion: 'no-preference', viewport: { width: 1000, height: 700 }, serviceWorkers: 'block',
  });
  try {
    await confine(context, new URL(srv.base).origin);
    await context.addInitScript(() => { for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport']) try { delete window[k]; } catch { /* keep going */ } });
    const page = await context.newPage();
    page.setDefaultTimeout(LIMITS.step);
    await bounded(page.goto(srv.base, { waitUntil: 'load', timeout: LIMITS.nav }), LIMITS.nav + 2000, 'page.goto');
    await ev(page, () => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]));
    // Every cell on screen, so no frame is throttled as off-screen.
    const height = await ev(page, () => document.documentElement.scrollHeight);
    await bounded(page.setViewportSize({ width: 1000, height: Math.min(SHOT.maxHeight, Math.max(700, height)) }), LIMITS.step, 'page.setViewportSize');
    const hoverCells = new Map();
    drawn.forEach((row, i) => { for (const side of ['base', 'head']) if (row[side]) hoverCells.set(cellName(i, side, 'hover'), { slug: row.slug, side }); });
    const cdp = await bounded(context.newCDPSession(page), LIMITS.step, 'newCDPSession');
    const send = (m, a) => bounded(cdp.send(m, a), LIMITS.evaluate, m);
    await send('DOM.enable');
    await send('CSS.enable');
    // Stop the page's animation clock (every frame's timeline) before any hover is forced: cells are
    // forced one at a time, so a finite animation that does not fill could otherwise end before the
    // freeze below and leave its cell at rest. The freeze sets each animation's time explicitly.
    await send('Animation.enable');
    await send('Animation.setPlaybackRate', { playbackRate: 0 });
    const { root } = await send('DOM.getDocument', { depth: -1, pierce: true });
    const forced = new Set();
    const firstSvg = (n) => (n.localName === 'svg' ? n : (n.children ?? []).reduce((f, c) => f ?? firstSvg(c), null));
    const walk = async (n) => {
      if (n.localName === 'iframe') {
        const at = n.attributes ?? [];
        const name = at[at.indexOf('name') + 1];
        const svg = at.includes('name') && hoverCells.has(name) && n.contentDocument ? firstSvg(n.contentDocument) : null;
        if (svg) {
          try { await send('CSS.forcePseudoState', { nodeId: svg.nodeId, forcedPseudoClasses: ['hover'] }); forced.add(name); } catch { /* reported below */ }
        }
        return;
      }
      for (const c of n.children ?? []) await walk(c);
    };
    await walk(root);
    for (const [name, { slug, side }] of hoverCells) if (!forced.has(name)) errors.push(`marks: ${slug} (${side}): hover could not be forced; its hover cell may show the rest pose`);
    const durations = Object.fromEntries(drawn.flatMap((row, i) => ['base', 'head'].flatMap((side) => ['rest', 'hover'].map((pose) => [cellName(i, side, pose), row[side]?.durationMs ?? 0]))));
    const rects = await ev(page, async (dur) => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const out = {};
      for (const f of document.querySelectorAll('iframe')) {
        for (const a of f.contentDocument?.getAnimations() ?? []) { a.pause(); a.currentTime = dur[f.name] ?? 0; }
        const r = f.getBoundingClientRect();
        out[f.name] = { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
      }
      await new Promise(requestAnimationFrame);
      return out;
    }, durations);
    // One shot of the frozen cells, compared region by region on a canvas in the page itself.
    const frozen = await screenshot(page, errors, `marks: ${mode} sheet`);
    const pairs = drawn.flatMap((row, i) => ['base', 'head'].filter((side) => row[side]).map((side) => [i, side, rects[cellName(i, side, 'rest')], rects[cellName(i, side, 'hover')]]));
    const same = await ev(page, async ([b64, pairs]) => {
      const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0);
      const px = (r) => g.getImageData(Math.round(r.x), Math.round(r.y), Math.max(1, Math.round(r.width)), Math.max(1, Math.round(r.height))).data;
      return pairs.map(([, , rest, hover]) => { const a = px(rest), b = px(hover); return a.length === b.length && a.every((v, k) => v === b[k]); });
    }, [frozen.toString('base64'), pairs]);
    const hoverLikeRest = drawn.map(() => ({ base: false, head: false }));
    pairs.forEach(([i, side], k) => { hoverLikeRest[i][side] = same[k]; });
    const labels = await ev(page, (flags) => [...document.querySelectorAll('.hlr')].map((el, i) => {
      if (flags[i].base || flags[i].head) el.textContent = 'hover looks like rest';
      return el.textContent;
    }), hoverLikeRest);
    const png = labels.some(Boolean) ? await screenshot(page, errors, `marks: ${mode} sheet`) : frozen;
    return { png, hoverLikeRest, rects, labels };
  } finally {
    await bounded(context.close(), LIMITS.close, 'context.close').catch(() => {});
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The marks step: each side's @dataimago/brand, the marks that differ, a light and a dark sheet.
 * Returns report.marks, or undefined when nothing differs or the step failed. It never fails the
 * check by itself: its errors start "marks: " and never say "not compared". Bounded by `deadline`.
 */
export async function captureMarks({ chromium, baseDir, headDir, outDir, errors, deadline = MARKS.deadline, draw = drawSheet }) {
  const sides = {};
  for (const [side, dir] of [['base', baseDir], ['head', headDir]]) {
    let f;
    // findBrand converts what it expects; anything else (a file vanishing mid-lookup) is one error too.
    try { f = findBrand(dir); } catch (e) { f = { state: 'unresolved', why: `could not be looked up (${String(e?.message ?? e).split('\n')[0]})` }; }
    if (f.state === 'unresolved') { errors.push(`marks: ${side}: @dataimago/brand ${f.why}`); return undefined; }
    if (f.state === 'none') { sides[side] = { version: null, marks: new Map(), failed: new Set() }; continue; }
    try {
      const r = readMarks(f.dir, dir);
      for (const e of r.errors) errors.push(`marks: ${side} ${e}`);
      sides[side] = r;
    } catch (e) {
      errors.push(`marks: ${side}: ${String(e.message).split('\n')[0]}`);
      return undefined;
    }
  }
  const rows = diffMarks(sides.base.marks, sides.head.marks, new Set([...sides.base.failed, ...sides.head.failed]));
  if (!rows.length) return undefined;
  const { drawn, omitted, more } = layoutRows(rows, SHOT.maxHeight);
  let browser = null, timedOut = false, timer;
  const expired = new Promise((_, rej) => { timer = setTimeout(() => { timedOut = true; browser?.close().catch(() => {}); rej(new Error('deadline')); }, deadline); });
  expired.catch(() => {});
  // The sheets' own errors are kept only if the step finishes: past the deadline, a sheet still
  // running is abandoned, and what it reports afterwards would sit beside the deadline error.
  const sheetErrors = [];
  try {
    const shots = await Promise.race([expired, (async () => {
      const b = await chromium.launch({ headless: true, timeout: LIMITS.nav });
      browser = b;
      // A launch that resolves after the deadline: the finally below has already run with no
      // browser to close, so this one is closed here.
      if (timedOut) { await bounded(b.close(), LIMITS.close, 'browser.close').catch(() => {}); throw new Error('deadline'); }
      const light = await draw({ browser: b, drawn, mode: 'light', errors: sheetErrors });
      const dark = await draw({ browser: b, drawn, mode: 'dark', errors: sheetErrors });
      return { light, dark };
    })()]);
    errors.push(...sheetErrors);
    writeFileSync(join(outDir, 'marks-light.png'), shots.light.png);
    writeFileSync(join(outDir, 'marks-dark.png'), shots.dark.png);
    return {
      base: sides.base.version, head: sides.head.version,
      // Per mode: each sheet labels only its own mode's flags, and the comment names the mode.
      rows: drawn.map((r, i) => ({ slug: r.slug, state: r.state, hoverLikeRest: {
        light: { ...shots.light.hoverLikeRest[i] }, dark: { ...shots.dark.hoverLikeRest[i] },
      } })),
      omitted, more, light: 'marks-light.png', dark: 'marks-dark.png',
    };
  } catch (e) {
    errors.push(timedOut ? `marks: the marks step passed its ${deadline / 1000} s deadline; the marks are not shown` : `marks: ${String(e.message).split('\n')[0]}`);
    return undefined;
  } finally {
    clearTimeout(timer);
    if (browser) await bounded(browser.close(), LIMITS.close, 'browser.close').catch(() => {});
  }
}

/** Report = { targets: [{ name, lightOnly?, pages: [{ name, modes: { light, dark }, darkNoEffect, darkChanges? }] }], errors, vercelRoots?, marks? }
 *  darkChanges (light-only targets only): whether dark mode changed the head render.
 *  marks: the daily marks that differ between the two sides' @dataimago/brand (captureMarks). */
export async function capture({ baseDir, headDir, config, baseConfig = config, outDir, chromium }) {
  mkdirSync(outDir, { recursive: true });
  const errors = [];
  const selectorsFor = (t) => t.elements ?? DEFAULT_ELEMENTS;
  const base = await captureSide(chromium, baseDir, baseConfig, selectorsFor, errors, 'base');
  const head = await captureSide(chromium, headDir, config, selectorsFor, errors, 'head');
  const report = { targets: [], errors, ...(config.vercelRoots ? { vercelRoots: config.vercelRoots } : {}) };
  config.targets.forEach((t, ti) => {
    const pages = t.pages.map((pg, pi) => {
      const b = base[ti]?.[pi], h = head[ti]?.[pi];
      if (!b || !h) { errors.push(`${t.name}/${pg.name}: not compared (a side failed to render)`); return null; }
      const key = `${safeName(t.name)}-${ti}-${safeName(pg.name)}-${pi}`;
      const modes = {};
      for (const mode of ['light', 'dark']) {
        const files = { base: `${key}-${mode}-base.png`, head: `${key}-${mode}-head.png` };
        writeFileSync(join(outDir, files.base), b[mode].png);
        writeFileSync(join(outDir, files.head), h[mode].png);
        const pageHex = toOpaqueHex(h[mode].bg, '#ffffff') ?? '#ffffff';
        modes[mode] = { rows: diffStyles(b[mode].snap, h[mode].snap, { pageHex }), ...files };
      }
      // Dark had no effect when light and dark agree under the filter the table uses (token
      // variables and other ignored properties flip under dark on a light-pinned page while
      // nothing drawn changes: sessions#16, rpkg-ai#32) and the screenshots are identical.
      const noEffect = (s) => diffStyles(s.light.snap, s.dark.snap, { pageHex: toOpaqueHex(s.light.bg, '#ffffff') ?? '#ffffff' }).length === 0
        && s.light.png.equals(s.dark.png);
      return { name: pg.name, modes, darkNoEffect: noEffect(b) && noEffect(h), ...(t.lightOnly ? { darkChanges: !noEffect(h) } : {}) };
    }).filter(Boolean);
    report.targets.push({ name: t.name, ...(t.lightOnly ? { lightOnly: true } : {}), pages });
  });
  const marks = await captureMarks({ chromium, baseDir, headDir, outDir, errors });
  if (marks) report.marks = marks;
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  return report;
}

// ---- CLI ----------------------------------------------------------------------------
/**
 * The capture CLI as a function. When the capture cannot start (head's design-update.json
 * missing or invalid, no browser), it still writes a report.json naming the reason, so
 * post can say why instead of "the capture job did not succeed"; post fails the check.
 */
export async function runCapture({ base, head, out, load = loadChromium }) {
  try {
    const config = loadConfig(head);
    let baseConfig = config;
    try { baseConfig = loadConfig(base); } catch { /* base predates the config: use head's */ }
    return await capture({ baseDir: base, headDir: head, config, baseConfig, outDir: out, chromium: await load() });
  } catch (e) {
    const report = { targets: [], errors: [`head: ${String(e?.message ?? e).split('\n')[0]}`, 'every page: not compared (the capture could not start)'] };
    mkdirSync(out, { recursive: true });
    for (const f of readdirSync(out)) rmSync(join(out, f), { recursive: true, force: true });
    writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2));
    return report;
  }
}

async function main() {
  const a = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, arr) => (v.startsWith('--') ? [...acc, [v.slice(2), arr[i + 1]]] : acc), []));
  if (!a.base || !a.head || !a.out) throw new Error('usage: capture.mjs --base DIR --head DIR --out DIR');
  const report = await runCapture({ base: a.base, head: a.head, out: a.out });
  console.log(`design-update-diff: captured ${report.targets.reduce((n, t) => n + t.pages.length, 0)} page(s), ${report.errors.length} error(s)`);
  process.exit(0); // a hung renderer must not keep the job alive; post fails the check when pages were not compared
}

// ---- self-test ----------------------------------------------------------------------
async function selfTest() {
  const assert = (await import('node:assert/strict')).default;
  const CAPS_PNG = (await import('./post.mjs')).CAPS.png;
  const { default: net } = await import('node:net');
  const chromium = await loadChromium();
  let failed = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}: ${e.stack?.split('\n').slice(0, 3).join(' ') ?? e.message}`); }
  };
  const tmp = mkdtempSync(join(tmpdir(), 'ddiff-self-'));
  const project = (name) => {
    const d = join(tmp, name);
    cpSync(join(here, 'fixtures', name), d, { recursive: true });
    return d;
  };
  const baseDir = project('site-base'), headDir = project('site-head');
  const mk = (extra = {}) => ({ targets: [{ name: 'site', pages: [{ name: 'home', path: '/' }], build: { static: '.' }, dark: { class: 'dark' }, ...extra }] });
  const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

  await check('capture: fixture site', async () => {
    const out = join(tmp, 'out1');
    const rep = await capture({ baseDir, headDir, config: mk(), outDir: out, chromium });
    assert.deepEqual(rep.errors, []);
    const page = rep.targets[0].pages[0];
    const light = page.modes.light.rows.map((r) => `${r.selector}|${r.prop}`).sort();
    assert.deepEqual(light, ['.card, div.abstract, .callout|padding-top', 'main p a|color']);
    assert.deepEqual(page.modes.dark.rows.map((r) => `${r.selector}|${r.prop}`), ['.card, div.abstract, .callout|padding-top']);
    assert.equal(page.darkNoEffect, false);
    assert.ok(existsSync(join(out, page.modes.light.base)) && existsSync(join(out, 'report.json')));
    assert.ok(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).targets.length === 1);
  });

  await check('capture: the head config\'s vercelRoots reach the report; none means none', async () => {
    const rep = await capture({ baseDir, headDir, config: { ...mk(), vercelRoots: ['apps/hub'] }, outDir: join(tmp, 'out-roots'), chromium });
    assert.deepEqual(rep.vercelRoots, ['apps/hub']);
    assert.deepEqual(JSON.parse(readFileSync(join(tmp, 'out-roots', 'report.json'), 'utf8')).vercelRoots, ['apps/hub']);
    assert.equal('vercelRoots' in (await capture({ baseDir, headDir, config: mk(), outDir: join(tmp, 'out-noroots'), chromium })), false);
  });

  await check('capture: ineffective dark config is flagged', async () => {
    const rep = await capture({ baseDir, headDir, config: mk({ dark: { attribute: 'data-nope', value: 'x' } }), outDir: join(tmp, 'out2'), chromium });
    assert.equal(rep.targets[0].pages[0].darkNoEffect, true);
  });

  await check('capture: a light-only target records whether dark changed the head render', async () => {
    const pinned = await capture({ baseDir, headDir, config: mk({ lightOnly: true, dark: { attribute: 'data-nope', value: 'x' } }), outDir: join(tmp, 'out-lo1'), chromium });
    assert.equal(pinned.targets[0].lightOnly, true);
    assert.equal(pinned.targets[0].pages[0].darkChanges, false);
    const leaked = await capture({ baseDir, headDir, config: mk({ lightOnly: true }), outDir: join(tmp, 'out-lo2'), chromium });
    assert.equal(leaked.targets[0].pages[0].darkChanges, true);
    const plain = await capture({ baseDir, headDir, config: mk(), outDir: join(tmp, 'out-lo3'), chromium });
    assert.equal('lightOnly' in plain.targets[0], false);
    assert.equal('darkChanges' in plain.targets[0].pages[0], false);
  });

  await check('capture: token variables that flip under dark do not count as dark changing a light-only page (sessions#16, rpkg-ai#32)', async () => {
    const d = join(tmp, 'vars'); mkdirSync(d);
    writeFileSync(join(d, 'index.html'), `<!doctype html><html lang="en"><style>
:root { --surface: #fdf9f2; --ink: #1a1a1a; }
@media (prefers-color-scheme: dark) { :root { --surface: #141410; --ink: #ededeb; } }
body { margin: 0; background: #fdf9f2; color: #1a1a1a; }
</style><body><main><h2>Title</h2><p>Text</p></main></body></html>`);
    const cfg = { targets: [{ name: 'v', pages: [{ name: 'p', path: '/' }], build: { static: '.' }, dark: 'emulate', lightOnly: true, elements: ['body', 'h2', 'main p'] }] };
    const rep = await capture({ baseDir: d, headDir: d, config: cfg, outDir: join(tmp, 'out-vars'), chromium });
    assert.deepEqual(rep.errors, []);
    assert.equal(rep.targets[0].pages[0].darkChanges, false);
    assert.equal(rep.targets[0].pages[0].darkNoEffect, true);
  });

  await check('capture: content a page draws after load is measured, not reported absent (dissertation-ai#425)', async () => {
    // The late page keeps changing for 600 ms after load (past QUIET_MS, so a fixed sleep would
    // measure too early), then draws its content and goes still.
    const page = (late) => `<!doctype html><html lang="en"><style>body{margin:0;background:#fdf9f2;color:#1a1a1a}h2{font-size:24px}</style><body><main id="m">${late ? '' : '<h2>Section 1</h2><p>First.</p>'}</main><div id="s"></div>${late ? `<script>
addEventListener('load', () => { let n = 0; const t = setInterval(() => { document.getElementById('s').textContent = String(++n); if (n === 6) { clearInterval(t); document.getElementById('m').innerHTML = '<h2>Section 1</h2><p>First.</p>'; } }, 100); });
</script>` : ''}</body></html>`;
    const b = join(tmp, 'late-base'), h = join(tmp, 'late-head'); mkdirSync(b); mkdirSync(h);
    writeFileSync(join(b, 'index.html'), page(false)); writeFileSync(join(h, 'index.html'), page(true));
    const cfg = { targets: [{ name: 'l', pages: [{ name: 'p', path: '/' }], build: { static: '.' }, dark: 'emulate', elements: ['h2', 'main p'] }] };
    const rep = await capture({ baseDir: b, headDir: h, config: cfg, outDir: join(tmp, 'out-late'), chromium });
    assert.deepEqual(rep.errors, []);
    assert.deepEqual(rep.targets[0].pages[0].modes.light.rows, []);
    assert.deepEqual(rep.targets[0].pages[0].modes.dark.rows, []);
  });

  await check('capture: the settle wait resets on each change and stops at its cap', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const timed = async (html, cap) => {
        // A fresh page each time: setContent keeps the window, and with it the last page's timers.
        const page = await browser.newPage();
        await page.setContent(html);
        return page.evaluate(async ([fn, quiet, cap]) => { const t0 = performance.now(); await (0, eval)(fn)([quiet, cap]); return performance.now() - t0; }, [quietIn.toString(), QUIET_MS, cap]);
      };
      const tick = '<p id="t"></p><script>let n = 0; setInterval(() => { document.getElementById("t").textContent = String(++n); }, 50);</script>';
      const burst = '<p id="t"></p><script>let n = 0; const i = setInterval(() => { document.getElementById("t").textContent = String(++n); if (n === 6) clearInterval(i); }, 100);</script>';
      const still = '<p>still</p>';
      const capped = await timed(tick, 1500);
      assert.ok(capped >= 1450 && capped < 2000, `never-still page took ${capped}ms, not the 1500 ms cap`);
      // The burst's ticks start at parse, before t0, so the floor allows 300 ms for setContent and the round trip;
      // a plain QUIET_MS sleep still measures about 300 ms, under it.
      const settled = await timed(burst, 3000);
      assert.ok(settled >= 600 + QUIET_MS - 300 && settled < 600 + QUIET_MS + 600, `changing-then-still page took ${settled}ms`);
      const quiet = await timed(still, 3000);
      assert.ok(quiet >= QUIET_MS - 50 && quiet < QUIET_MS + 400, `still page took ${quiet}ms`);
    } finally {
      await browser.close();
    }
  });

  await check('capture: a page that never stops changing waits only the cap, then is measured', async () => {
    const d = join(tmp, 'tick'); mkdirSync(d);
    writeFileSync(join(d, 'index.html'), `<!doctype html><body><main><h2>Saved <span id="t">0</span></h2><p>x</p></main><script>
let n = 0; setInterval(() => { document.getElementById('t').textContent = String(++n); }, 50);</script></body>`);
    const t0 = Date.now();
    const rep = await capture({ baseDir: d, headDir: d, config: { targets: [{ name: 't', pages: [{ name: 'p', path: '/' }], build: { static: '.' }, dark: 'emulate', elements: ['h2', 'main p'] }] }, outDir: join(tmp, 'out-tick'), chromium });
    assert.deepEqual(rep.errors, []);
    assert.deepEqual(rep.targets[0].pages[0].modes.light.rows, []);
    assert.ok(Date.now() - t0 < 2 * (SETTLE_CAP + 10_000), `took ${Date.now() - t0}ms`);
  });

  await check('capture: a bad selector is a report error, not a crash', async () => {
    const rep = await capture({ baseDir, headDir, config: mk({ elements: ['main p a', '!!bad(('] }), outDir: join(tmp, 'out3'), chromium });
    assert.ok(rep.errors.some((e) => /selector failed/.test(e)));
    assert.equal(rep.targets[0].pages.length, 1);
  });

  await check('capture: static dir escaping the project via symlink is refused', async () => {
    const d = project('site-head');
    const evil = mkdtempSync(join(tmpdir(), 'ddiff-evil-'));
    writeFileSync(join(evil, 'index.html'), '<p>secret</p>');
    symlinkSync(evil, join(d, 'link'));
    const rep = await capture({ baseDir, headDir: d, config: mk({ build: { static: 'link' } }), baseConfig: mk(), outDir: join(tmp, 'out4'), chromium });
    assert.ok(rep.errors.some((e) => /outside the project/.test(e)), rep.errors.join(';'));
    assert.equal(rep.targets[0].pages.length, 0);
  });

  await check('capture: build command runs with a scrubbed env', async () => {
    process.env.GITHUB_TOKEN = 'ghs_secret'; process.env.INPUT_X = 'secret-input'; process.env.ACTIONS_RUNTIME_TOKEN = 'secret-rt';
    const d = project('site-head');
    await capture({ baseDir, headDir: d, config: mk({ build: { static: '.', command: 'env > env.txt' } }), baseConfig: mk(), outDir: join(tmp, 'out5'), chromium });
    const env = readFileSync(join(d, 'env.txt'), 'utf8');
    delete process.env.GITHUB_TOKEN; delete process.env.INPUT_X; delete process.env.ACTIONS_RUNTIME_TOKEN;
    assert.ok(!/GITHUB_TOKEN|INPUT_X|ACTIONS_|secret/.test(env));
    assert.ok(/^CI=1$/m.test(env));
  });

  await check('capture: serve mode, cross-origin requests blocked, server killed', async () => {
    const port = await freePort();
    const mkServe = (dir) => {
      writeFileSync(join(dir, 'srv.mjs'), `import {createServer} from 'node:http'; import {readFileSync} from 'node:fs';
createServer((q,r)=>{r.writeHead(200,{'content-type':'text/html'});r.end(readFileSync('index.html','utf8').replace('</main>','<img src="http://127.0.0.2:${port}/x.png"></main>'));}).listen(${port},'127.0.0.1');`);
    };
    mkServe(baseDir); mkServe(headDir);
    const cfg = mk({ build: { serve: 'node srv.mjs', url: `http://127.0.0.1:${port}/` } });
    const rep = await capture({ baseDir, headDir, config: cfg, outDir: join(tmp, 'out6'), chromium });
    assert.deepEqual(rep.errors, []);
    assert.equal(rep.targets[0].pages[0].modes.light.rows.length, 2);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) }), 'serve process should be dead');
  });

  await check('capture: a page that blocks its main thread is bounded and reported', async () => {
    const d = join(tmp, 'hang'); mkdirSync(d);
    writeFileSync(join(d, 'index.html'), '<!doctype html><body><main><p>x</p></main><script>setTimeout(()=>{for(;;);},50)</script></body>');
    writeFileSync(join(d, 'ok.html'), '<!doctype html><body><main><p>ok</p></main></body>');
    const saved = { ...LIMITS };
    Object.assign(LIMITS, { nav: 3000, step: 2000, evaluate: 2000, close: 2000 });
    const t0 = Date.now();
    let rep;
    try {
      rep = await capture({ baseDir: d, headDir: d, config: { targets: [{ name: 'h', pages: [{ name: 'hang', path: '/' }, { name: 'ok', path: '/ok.html' }], build: { static: '.' }, dark: 'emulate' }] }, outDir: join(tmp, 'out7'), chromium });
    } finally { Object.assign(LIMITS, saved); }
    assert.ok(Date.now() - t0 < 40_000, `took ${Date.now() - t0}ms`);
    assert.ok(rep.errors.some((e) => /hang: .*(timed out|Timeout)/.test(e)), JSON.stringify(rep.errors));
    assert.deepEqual(rep.targets[0].pages.map((p) => p.name), ['ok']);
  });

  await check('capture: no traffic reaches another origin (fetch, 302, CSS redirect, WebSocket)', async () => {
    let hits = 0;
    const { createServer: mkSrv } = await import('node:http');
    const other = mkSrv((q, r) => { hits++; r.writeHead(200, { 'access-control-allow-origin': '*' }).end('x'); });
    other.on('connection', () => { hits++; });
    other.on('upgrade', (q, sock) => { hits++; sock.destroy(); });
    await new Promise((r) => other.listen(0, '127.0.0.1', r));
    const op = other.address().port;
    const udp = (await import('node:dgram')).createSocket('udp4');
    udp.on('message', () => { hits++; });
    await new Promise((r) => udp.bind(op, '127.0.0.1', r));
    const port = await freePort();
    const mkDir = (name) => {
      const d = join(tmp, name); mkdirSync(d);
      writeFileSync(join(d, 'index.html'), `<!doctype html><link rel=stylesheet href="/css"><body><main><p>x</p></main><script>
fetch('http://127.0.0.1:${op}/direct').catch(()=>{}); fetch('/redir').catch(()=>{}); try{new WebSocket('ws://127.0.0.1:${op}/ws')}catch(e){}
try{const pc=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${op}'},{urls:'turn:127.0.0.1:${op}',username:'a',credential:'b'}]});pc.createDataChannel('x');pc.createOffer().then(o=>pc.setLocalDescription(o))}catch(e){}
</script></body>`);
      writeFileSync(join(d, 'srv.mjs'), `import {createServer} from 'node:http'; import {readFileSync} from 'node:fs';
createServer((q,r)=>{ if(q.url==='/redir'||q.url==='/css'){r.writeHead(302,{location:'http://127.0.0.1:${op}/'+q.url.slice(1)});return r.end();} r.writeHead(200,{'content-type':'text/html'}); r.end(readFileSync('index.html'));}).listen(${port},'127.0.0.1');`);
      return d;
    };
    const d = mkDir('conf');
    const cfg = { targets: [{ name: 'c', pages: [{ name: 'p', path: '/' }], build: { serve: 'node srv.mjs', url: `http://127.0.0.1:${port}/` }, dark: 'emulate' }] };
    try {
      const rep = await capture({ baseDir: d, headDir: d, config: cfg, outDir: join(tmp, 'out8'), chromium });
      assert.equal(rep.targets[0].pages.length, 1, rep.errors.join(';'));
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(hits, 0, `other origin got ${hits} hit(s)`);
    } finally { other.close(); udp.close(); }
  });

  await check('capture: quarto-toggle works on alternating pages (saved scheme does not leak)', async () => {
    const d = join(tmp, 'qt'); mkdirSync(d);
    const page = (n) => `<!doctype html><style>body{background:#fff;color:#000}body.quarto-dark{background:#111;color:#eee}</style><body><main><p>${n}</p></main><script>
window.quartoToggleColorScheme=()=>{const on=document.body.classList.toggle('quarto-dark');localStorage.setItem('qcs',on?'dark':'light');};
if(localStorage.getItem('qcs')==='dark')document.body.classList.add('quarto-dark');</script></body>`;
    writeFileSync(join(d, 'index.html'), page('one')); writeFileSync(join(d, 'two.html'), page('two'));
    const rep = await capture({ baseDir: d, headDir: d, config: { targets: [{ name: 'q', pages: [{ name: 'a', path: '/' }, { name: 'b', path: '/two.html' }, { name: 'c', path: '/' }], build: { static: '.' }, dark: 'quarto-toggle', elements: ['body'] }] }, outDir: join(tmp, 'out9'), chromium });
    assert.deepEqual(rep.errors, []);
    for (const p of rep.targets[0].pages) assert.equal(p.darkNoEffect, false, p.name);
  });

  await check('capture: quarto-toggle waits for the dark stylesheet before reading styles', async () => {
    // Quarto's toggle swaps stylesheet links, and the dark sheet arrives after the class flips: the
    // styles must be read once it has applied (dataimago#43 read light styles under a dark screenshot).
    // Base and head differ only in dark.css, so a read before the sheet arrives sees the shared
    // light.css on both sides and reports no dark rows; a read after it reports the body's colour.
    const site = (name, darkBg) => {
      const d = join(tmp, name); mkdirSync(d);
      writeFileSync(join(d, 'light.css'), 'body{background:#fff;color:#000}');
      writeFileSync(join(d, 'dark.css'), `body{background:${darkBg};color:#eee}`);
      writeFileSync(join(d, 'index.html'), `<!doctype html><link id="t" rel="stylesheet" href="light.css"><body><main><p>slow</p></main><script>
window.quartoToggleColorScheme=()=>{document.body.classList.add('quarto-dark');setTimeout(()=>{document.getElementById('t').href='dark.css';},400);};</script></body>`);
      return d;
    };
    const rep = await capture({ baseDir: site('qt-slow-base', '#111'), headDir: site('qt-slow-head', '#222'), config: { targets: [{ name: 'q', pages: [{ name: 'a', path: '/' }], build: { static: '.' }, dark: 'quarto-toggle', elements: ['body'] }] }, outDir: join(tmp, 'out-slow'), chromium });
    assert.deepEqual(rep.errors, []);
    const pg = rep.targets[0].pages[0];
    assert.deepEqual(pg.modes.light.rows, [], 'light is the same on both sides');
    assert.ok(pg.modes.dark.rows.some((r) => r.selector === 'body' && r.prop === 'background-color'), `dark rows: ${JSON.stringify(pg.modes.dark.rows)}`);
  });

  await check('capture: screenshots are full-page, bounded in height and size', async () => {
    const d = join(tmp, 'tall'); mkdirSync(d);
    const page = (px) => `<!doctype html><body style="margin:0"><main><div style="height:${px}px;background:linear-gradient(#fff,#36c)"><p>top</p></div></main></body>`;
    writeFileSync(join(d, 'index.html'), page(3000));
    writeFileSync(join(d, 'huge.html'), page(30000));
    const out = join(tmp, 'out10');
    const rep = await capture({ baseDir: d, headDir: d, config: { targets: [{ name: 't', pages: [{ name: 'tall', path: '/' }, { name: 'huge', path: '/huge.html' }], build: { static: '.' }, dark: 'emulate', elements: ['body'] }] }, outDir: out, chromium });
    assert.deepEqual(rep.errors, []);
    const dims = (f) => { const b = readFileSync(join(out, f)); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), bytes: b.length }; };
    const [tall, huge] = rep.targets[0].pages.map((p) => dims(p.modes.light.head));
    assert.ok(tall.h >= 3000 && tall.h <= SHOT.maxHeight, `tall page captured ${tall.h}px high (viewport 700)`);
    assert.equal(huge.h, SHOT.maxHeight, `a 30000px page captured ${huge.h}px high`);
    for (const x of [tall, huge]) assert.ok(x.bytes < CAPS_PNG / 2, `a PNG is ${x.bytes} bytes`);
  });

  await check('capture: a page taller than the clip is shot through a viewport the clip\'s height; others full-page', async () => {
    assert.equal(shotMode(700), 'full');
    assert.equal(shotMode(SHOT.maxHeight), 'full', 'a page exactly the clip\'s height keeps the full-page shot');
    assert.equal(shotMode(SHOT.maxHeight + 1), 'viewport');
    assert.equal(shotMode(249_144), 'viewport', 'the IEA report (2026-12-15)');
  });

  await check('capture: a page taller than the clip is never shot full-page, and its viewport is given back', async () => {
    // The IEA report (2026-12-15) is one page 249,144 px tall. A full-page shot lays the whole
    // document out before the clip applies: ~56 s against the 20 s limit, on base and head alike.
    // A viewport the clip's height takes under a second. Recorded on a stand-in page, so the
    // assertion does not rest on how slow a fixture happens to be.
    const calls = [];
    let vp = { width: 1000, height: 700 };
    const fake = {
      evaluate: async () => 249_144,
      viewportSize: () => ({ ...vp }),
      setViewportSize: async (v) => { calls.push(['viewport', v.height]); vp = { ...v }; },
      screenshot: async (o) => { calls.push(['shot', o?.fullPage === true ? 'full' : 'viewport']); return Buffer.alloc(16); },
    };
    const errs = [];
    await screenshot(fake, errs, 'fake');
    assert.deepEqual(errs, []);
    assert.deepEqual(calls, [['viewport', SHOT.maxHeight], ['shot', 'viewport'], ['viewport', 700]]);
    assert.deepEqual(vp, { width: 1000, height: 700 });
    // An oversize viewport shot says which shot it was; the fallback is the 700 px viewport.
    const big = { ...fake, screenshot: async () => Buffer.alloc(SHOT.maxBytes + 1) };
    const errs3 = [];
    await screenshot(big, errs3, 'big').catch(() => {});
    assert.match(errs3[0] ?? '', /^big: viewport screenshot \(8000 px high\) is over 8 MB; the 700 px viewport only$/);
    // In Chromium: a 30000 px page comes back SHOT.maxHeight high and 1000 wide, and the page
    // sees its 700 px viewport again, so the dark snapshot that follows is unaffected.
    const d = join(tmp, 'tall2'); mkdirSync(d);
    writeFileSync(join(d, 'index.html'), '<!doctype html><body style="margin:0"><div id="v" style="height:100vh"></div><div style="height:30000px;background:linear-gradient(#fff,#36c)"></div></body>');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
      await page.goto(pathToFileURL(join(d, 'index.html')).href);
      const errs2 = [];
      const png = await screenshot(page, errs2, 'chromium');
      assert.deepEqual(errs2, []);
      assert.deepEqual({ w: png.readUInt32BE(16), h: png.readUInt32BE(20) }, { w: 1000, h: SHOT.maxHeight });
      assert.deepEqual(page.viewportSize(), { width: 1000, height: 700 });
      assert.equal(await page.evaluate(() => document.getElementById('v').getBoundingClientRect().height), 700);
    } finally { await browser.close(); }
  });

  // ---- the daily marks (spec 2026-12-18-design-update-marks-comparison) -------------------
  const { brand, markSvg } = await import('./fixtures/brand.mjs');
  const { incomplete } = await import('./post.mjs');
  const NOT_COMPARED = /: not compared\b/;
  const decoder = await chromium.launch({ headless: true });
  const dpage = await decoder.newPage();
  /** The pixels of `rect` in `png` (CSS px = device px here), decoded on a canvas. */
  const crop = (png, r) => dpage.evaluate(async ([b64, x, y, w, h]) => {
    const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    return Array.from(g.getImageData(x, y, w, h).data);
  }, [png.toString('base64'), Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]);
  const pixel = async (png, r) => (await crop(png, { x: r.x + r.width / 2, y: r.y + r.height / 2, width: 1, height: 1 })).slice(0, 3);
  const near = (got, want, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= 2), `${what}: got ${got}, want ${want}`);
  const mark = (slug, opts = {}) => ({ slug, navId: `dream-${slug}`, w: 48, navbarH: 37, durationMs: opts.durationMs ?? 300, svg: markSvg(slug, opts) });
  const RECT = '<rect class="sq" x="0" y="0" width="48" height="37"/>';
  const HOVER = '.sq{fill:#ff0000} @media (prefers-reduced-motion: no-preference){.sq{transition:fill 200ms}} svg:hover .sq{fill:#0000ff}';
  const changed = (slug, opts) => ({ slug, state: 'changed', base: mark(slug, opts), head: mark(slug, { ...opts, body: (opts.body ?? RECT) + '<!--head-->' }) });
  const sheet = async (drawn, mode = 'light') => {
    const b = await chromium.launch({ headless: true });
    try { const errors = []; const r = await drawSheet({ browser: b, drawn, mode, errors }); return { ...r, errors }; } finally { await b.close(); }
  };

  await check('marks: the hover pose is drawn', async () => {
    const s = await sheet([changed('h', { css: HOVER })]);
    assert.deepEqual(s.errors, []);
    near(await pixel(s.png, s.rects[cellName(0, 'head', 'hover')]), [0, 0, 255], 'head hover');
    near(await pixel(s.png, s.rects[cellName(0, 'head', 'rest')]), [255, 0, 0], 'head rest');
    near(await pixel(s.png, s.rects[cellName(0, 'base', 'hover')]), [0, 0, 255], 'base hover');
  });

  await check('marks: a loop is frozen', async () => {
    const css = '@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}} .sq{fill:#141410;transform-box:fill-box;transform-origin:center} svg:hover .sq{animation:spin 1s linear infinite}';
    const row = changed('loop', { css, body: '<rect class="sq" x="9" y="14" width="30" height="9"/>', durationMs: 250 });
    const one = await sheet([row]), two = await sheet([row]);
    const bh = await crop(one.png, one.rects[cellName(0, 'base', 'hover')]);
    assert.deepEqual(bh, await crop(one.png, one.rects[cellName(0, 'head', 'hover')]), 'base and head hover draw the same frame');
    assert.deepEqual(bh, await crop(two.png, two.rects[cellName(0, 'base', 'hover')]), 'the same frame on a second run');
    assert.notDeepEqual(bh, await crop(one.png, one.rects[cellName(0, 'base', 'rest')]), 'the frozen frame is a turned pose, not the rest pose');
  });

  await check('marks: a short hover animation without fill is still running at the freeze (followups 6)', async () => {
    // Hover is forced one cell at a time, and the freeze comes after. A finite animation that does
    // not fill could end before it and leave the cell at rest. 10 ms, frozen at 5: the from frame.
    const css = '@keyframes go{from{fill:#00ff00}to{fill:#0000ff}} .sq{fill:#ff0000} svg:hover .sq{animation:go 10ms steps(1,end)}';
    // 24 rows, so 48 hover cells are forced one after another (review of ac85f06).
    const rows = Array.from({ length: 24 }, (_, i) => changed(`brief-${i}`, { css, durationMs: 5 }));
    const s = await sheet(rows);
    assert.deepEqual(s.errors, []);
    for (let i = 0; i < rows.length; i++) {
      near(await pixel(s.png, s.rects[cellName(i, 'base', 'hover')]), [0, 255, 0], `row ${i} base hover`);
      near(await pixel(s.png, s.rects[cellName(i, 'head', 'hover')]), [0, 255, 0], `row ${i} head hover`);
      near(await pixel(s.png, s.rects[cellName(i, 'head', 'rest')]), [255, 0, 0], `row ${i} head rest`);
    }
  });

  await check('marks: hover looks like rest', async () => {
    const s = await sheet([changed('still', {}), changed('h', { css: HOVER })]);
    assert.deepEqual(s.hoverLikeRest, [{ base: true, head: true }, { base: false, head: false }]);
    assert.deepEqual(s.labels, ['hover looks like rest', '']);
  });

  await check('marks: the accent', async () => {
    const row = { slug: 'acc', state: 'added', base: null, head: mark('acc', { css: '.sq{fill:var(--color-interactive-accent, #1f618d)}' }) };
    const l = await sheet([row], 'light'), d = await sheet([row], 'dark');
    near(await pixel(l.png, l.rects[cellName(0, 'head', 'rest')]), [31, 97, 141], 'light accent');
    near(await pixel(d.png, d.rects[cellName(0, 'head', 'rest')]), [52, 152, 219], 'dark accent');
    assert.equal(l.rects[cellName(0, 'base', 'rest')], undefined, 'an added mark has no base cells');
  });

  await check('marks: no clash', async () => {
    const fill = (c) => `.sq:where(.dg-dream-x-n, .dg-dream-x-n *){fill:${c}}`;
    const s = await sheet([{ slug: 'x', state: 'changed', base: mark('x', { css: fill('#ff0000') }), head: mark('x', { css: fill('#00ff00') }) }]);
    near(await pixel(s.png, s.rects[cellName(0, 'base', 'rest')]), [255, 0, 0], 'base keeps its own fill');
    near(await pixel(s.png, s.rects[cellName(0, 'head', 'rest')]), [0, 255, 0], 'head keeps its own fill');
  });

  await check('marks: light and dark', async () => {
    const row = { slug: 'ink', state: 'added', base: null, head: mark('ink', { body: '<rect x="0" y="0" width="48" height="37" style="fill:currentColor"/>' }) };
    const l = await sheet([row], 'light'), d = await sheet([row], 'dark');
    near(await pixel(l.png, l.rects[cellName(0, 'head', 'rest')]), [20, 20, 16], 'light ink');
    near(await pixel(d.png, d.rects[cellName(0, 'head', 'rest')]), [237, 237, 235], 'dark ink');
  });

  await check('marks: an oversize sheet shot is a "marks: " error (followups 8)', async () => {
    const row = { slug: 'o', state: 'added', base: null, head: mark('o', {}) };
    const cap = SHOT.maxBytes;
    SHOT.maxBytes = 64;
    let s;
    try { s = await sheet([row], 'light'); } finally { SHOT.maxBytes = cap; }
    assert.ok(s.errors.length >= 1, 'the oversize shot is reported');
    for (const e of s.errors) assert.match(e, /^marks: light sheet: /);
  });

  await check('marks: a script inside a mark cannot reach the sheet', async () => {
    // Review of ddc63e5: a srcdoc cell runs scripts in the sheet's own realm, so one mark could
    // fake the hover-like-rest compare (or the freeze) for every cell. Cells are sandboxed.
    const tamper = '<script>try{parent.Uint8ClampedArray.prototype.every=()=>true;parent.Animation.prototype.pause=()=>{}}catch(e){}</script>';
    const row = { slug: 't', state: 'changed', base: mark('t', { css: HOVER }), head: mark('t', { css: HOVER, body: RECT + tamper }) };
    const s = await sheet([row]);
    assert.deepEqual(s.hoverLikeRest, [{ base: false, head: false }]);
    near(await pixel(s.png, s.rects[cellName(0, 'head', 'hover')]), [0, 0, 255], 'head hover still forced');
  });

  await check('marks: through capture()', async () => {
    const b = project('site-base'), h = project('site-head');
    brand(b, { version: '0.1.0-alpha.10', marks: [{ slug: 'a' }, { slug: 'gone' }, { slug: 'same' }] });
    brand(h, { version: '0.1.0-alpha.14', marks: [{ slug: 'a', css: HOVER }, { slug: 'new' }, { slug: 'same' }] });
    const out = join(tmp, 'out-marks');
    const rep = await capture({ baseDir: b, headDir: h, config: mk(), outDir: out, chromium });
    assert.deepEqual(rep.errors, []);
    assert.equal(rep.marks.base, '0.1.0-alpha.10'); assert.equal(rep.marks.head, '0.1.0-alpha.14');
    assert.deepEqual(rep.marks.rows.map((r) => [r.slug, r.state]), [['a', 'changed'], ['new', 'added'], ['gone', 'removed']]);
    assert.deepEqual(rep.marks.rows[0].hoverLikeRest, { light: { base: true, head: false }, dark: { base: true, head: false } });
    assert.deepEqual(rep.marks.rows[1].hoverLikeRest, { light: { base: false, head: true }, dark: { base: false, head: true } });
    assert.deepEqual(rep.marks.omitted, []);
    assert.deepEqual([rep.marks.light, rep.marks.dark], ['marks-light.png', 'marks-dark.png']);
    for (const f of ['marks-light.png', 'marks-dark.png']) assert.ok(existsSync(join(out, f)), f);
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).marks, rep.marks);
    assert.equal(incomplete(rep), false);
  });

  await check('marks: none differ / no package / only head / unresolved / unreadable', async () => {
    const run = async (setup) => {
      const b = join(mkdtempSync(join(tmp, 'mk-')), 'b'), h = join(mkdtempSync(join(tmp, 'mk-')), 'h'), out = mkdtempSync(join(tmp, 'mo-'));
      mkdirSync(b); mkdirSync(h); setup(b, h);
      const errors = [];
      const marks = await captureMarks({ chromium, baseDir: b, headDir: h, outDir: out, errors });
      for (const e of errors) assert.ok(!NOT_COMPARED.test(e) && e.startsWith('marks: '), e);
      return { marks, errors, files: readdirSync(out) };
    };
    const same = [{ slug: 'a' }, { slug: 'b' }];
    let r = await run((b, h) => { brand(b, { marks: same }); brand(h, { marks: same }); });
    assert.deepEqual([r.marks, r.errors, r.files], [undefined, [], []], 'none differ');
    r = await run(() => {});
    assert.deepEqual([r.marks, r.errors], [undefined, []], 'no package on either side');
    r = await run((b, h) => brand(h, { marks: same }));
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.marks.rows.map((x) => [x.slug, x.state]), [['a', 'added'], ['b', 'added']], 'only head has it');
    assert.equal(r.marks.base, null);
    r = await run((b, h) => { brand(b, { install: false }); brand(h, { marks: same }); });
    assert.equal(r.marks, undefined);
    assert.deepEqual(r.errors, ['marks: base: @dataimago/brand is declared in package.json but not installed']);
    r = await run((b, h) => { brand(b, { marks: same }); writeFileSync(join(brand(h, { marks: same }), 'dist', 'marks.json'), '{'); });
    assert.equal(r.marks, undefined);
    assert.equal(r.errors.length, 1); assert.match(r.errors[0], /^marks: head: /);
  });

  await check('marks: the deadline', async () => {
    const b = join(tmp, 'dl-b'), h = join(tmp, 'dl-h');
    brand(b, { marks: [{ slug: 'a' }] }); brand(h, { marks: [{ slug: 'a', css: HOVER }] });
    const errors = []; const t0 = Date.now();
    const marks = await captureMarks({ chromium, baseDir: b, headDir: h, outDir: mkdtempSync(join(tmp, 'dl-o-')), errors, deadline: 1 });
    assert.equal(marks, undefined);
    assert.deepEqual(errors, ['marks: the marks step passed its 0.001 s deadline; the marks are not shown']);
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0}ms`);
  });

  await check('marks: 90 changed marks draw under the deadline and overflow to omitted', async () => {
    const b = join(tmp, 'many-b'), h = join(tmp, 'many-h'), out = mkdtempSync(join(tmp, 'many-o-'));
    const slugs = Array.from({ length: 90 }, (_, i) => `mark-${String(i).padStart(2, '0')}`);
    brand(b, { marks: slugs.map((slug) => ({ slug, css: HOVER })) });
    brand(h, { marks: slugs.map((slug) => ({ slug, css: HOVER, body: RECT + '<!--rescoped-->' })) });
    const errors = []; const t0 = Date.now();
    const marks = await captureMarks({ chromium, baseDir: b, headDir: h, outDir: out, errors });
    const took = Date.now() - t0;
    assert.deepEqual(errors, []);
    assert.equal(marks.rows.length, 79); assert.equal(marks.omitted.length, 11);
    assert.deepEqual(marks.omitted[0], { slug: 'mark-79', state: 'changed' });
    for (const f of [marks.light, marks.dark]) assert.ok(readFileSync(join(out, f)).readUInt32BE(20) <= SHOT.maxHeight, f);
    assert.ok(took < MARKS.deadline, `took ${took}ms`);
    console.log(`    (90 marks: ${took} ms)`);
  });
  await decoder.close();

  rmSync(tmp, { recursive: true, force: true });
  if (failed) { console.error(`\n✗ design-update-diff capture self-test: ${failed} failed`); process.exit(1); }
  console.log('\n✓ design-update-diff capture self-test passed');
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (process.argv.includes('--self-test') ? selfTest() : main()).catch((e) => { console.error(`design-update-diff capture: ${e.message}`); process.exit(1); });
}
