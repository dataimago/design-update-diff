/**
 * The daily marks in the comparison (spec 2026-12-18-design-update-marks-comparison): find the
 * @dataimago/brand each side installed, read its marks, say which differ, and write the sheet
 * page the capture draws. No browser here; capture.mjs draws it. Zero dependencies.
 *
 * Everything read comes out of node_modules after the consumer's own build ran, so it is
 * untrusted: every file must realpath inside the side's project and is size-capped before it
 * is read, and a bad entry is an error for that mark, never a crash.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';
import { readWorkspacePatterns, expandWorkspaces } from './workspaces.mjs';

/** omitted: post accepts at most 500 listed past the sheet; the rest are only counted. */
export const MARKS = { json: 512 * 1024, svg: 256 * 1024, rowH: 100, headerH: 40, deadline: 60_000, omitted: 500 };
export const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
/** The house --color-surface-page, --contrast-readable and --color-interactive-accent per mode. */
export const PALETTE = {
  light: { paper: '#ededeb', ink: '#141410', accent: '#1f618d' },
  dark: { paper: '#141410', ink: '#ededeb', accent: '#3498db' },
};
const PKG = '@dataimago/brand';
const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const PKG_JSON_CAP = 64 * 1024;

const inside = (root, real) => real === root || real.startsWith(root + sep);

/** Read `file` only if it realpaths inside `root` and is a regular file of at most `cap` bytes. */
function safeRead(root, file, cap, what) {
  let real;
  try { real = realpathSync(file); } catch { throw new Error(`${what} is missing`); }
  if (!inside(root, real)) throw new Error(`${what} resolves outside the project`);
  const st = statSync(real);
  if (!st.isFile()) throw new Error(`${what} is not a file`);
  if (st.size > cap) throw new Error(`${what} is too large (${st.size} bytes; at most ${cap})`);
  return readFileSync(real, 'utf8');
}

/**
 * Which brand package this project installed. 'none': no manifest (root or pnpm workspace
 * member) declares it. 'unresolved': one does, but it is not installed or resolves outside the
 * project; or the root does not declare it and the workspace list cannot be read. 'found': the
 * package's real directory. The root manifest is looked at first, so an unreadable workspace
 * list only matters when the root does not declare the package. Lookup follows Node's own
 * node_modules search from each declaring manifest, without going through the package's
 * exports (its package.json is not exported). `why` completes "@dataimago/brand …".
 */
export function findBrand(projectDir) {
  let root;
  try { root = realpathSync(projectDir); } catch { return { state: 'none' }; }
  let declared = null;
  const look = (m) => {
    const mdir = join(root, m);
    let pj;
    try { pj = JSON.parse(safeRead(root, join(mdir, 'package.json'), PKG_JSON_CAP, 'package.json')); } catch { return null; }
    if (!FIELDS.some((f) => pj?.[f] && typeof pj[f] === 'object' && Object.hasOwn(pj[f], PKG))) return null;
    declared ??= relative(root, join(mdir, 'package.json')) || 'package.json';
    const paths = createRequire(join(mdir, 'package.json')).resolve.paths(PKG) ?? [];
    for (const p of paths) {
      const cand = join(p, ...PKG.split('/'));
      if (!existsSync(join(cand, 'package.json'))) continue;
      const real = realpathSync(cand);
      if (!inside(root, real)) return { state: 'unresolved', why: 'resolves outside the project' };
      return { state: 'found', dir: real };
    }
    return null;
  };
  const atRoot = look('.');
  if (atRoot) return atRoot;
  let members;
  try { members = expandWorkspaces(root, readWorkspacePatterns(join(root, 'pnpm-workspace.yaml'))); } catch (e) {
    return { state: 'unresolved', why: declared
      ? `is declared in ${declared} but not installed there, and the workspace members could not be looked at (${e.message})`
      : `could not be looked for in the workspace members (${e.message})` };
  }
  for (const m of members) {
    const r = look(m);
    if (r) return r;
  }
  return declared ? { state: 'unresolved', why: `is declared in ${declared} but not installed` } : { state: 'none' };
}

const posNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 10_000;

/**
 * The package's version and marks, keyed by slug. Throws for a failure of the whole side
 * (package.json or dist/marks.json unreadable, too large, not a list, or outside the project).
 * A package without a ./marks.json export (before the marks shipped) has zero marks.
 */
export function readMarks(dir, projectDir) {
  const root = realpathSync(projectDir);
  const pkg = JSON.parse(safeRead(root, join(dir, 'package.json'), PKG_JSON_CAP, `${PKG}'s package.json`));
  const version = typeof pkg?.version === 'string' && pkg.version.length <= 80 ? pkg.version : null;
  const marks = new Map();
  const errors = [];
  const failed = new Set(); // slugs this side lists but could not read: neither added nor removed
  const exp = pkg?.exports && typeof pkg.exports === 'object' ? pkg.exports['./marks.json'] : undefined;
  if (exp === undefined) return { version, marks, errors, failed };
  if (typeof exp !== 'string' || !exp.startsWith('./')) throw new Error('the ./marks.json export is not a relative path');
  let list;
  try { list = JSON.parse(safeRead(root, join(dir, exp), MARKS.json, 'dist/marks.json')); } catch (e) {
    throw new Error(e instanceof SyntaxError ? `dist/marks.json is not JSON (${e.message.slice(0, 80)})` : e.message);
  }
  if (!Array.isArray(list)) throw new Error('dist/marks.json is not a list');
  list.forEach((e, i) => {
    const slug = typeof e?.slug === 'string' && SLUG.test(e.slug) ? e.slug : null;
    const fail = (why) => errors.push(`${slug ?? `#${i}`}: ${why}`);
    if (!slug) return fail('slug is not a mark slug');
    if (marks.has(slug)) return fail('appears twice in dist/marks.json');
    const bad = (why) => { failed.add(slug); return fail(why); };
    if (e.navId !== `dream-${slug}`) return bad('navId is not dream-<slug>');
    if (!posNum(e.w) || !posNum(e.navbarH)) return bad('w or navbarH is not a positive size');
    if (typeof e.durationMs !== 'number' || !Number.isFinite(e.durationMs) || e.durationMs < 0 || e.durationMs > 60_000) return bad('durationMs is not between 0 and 60000');
    let svg;
    try { svg = safeRead(root, join(dir, 'dist', 'marks', `${e.navId}.navbar.svg`), MARKS.svg, 'its navbar SVG'); } catch (x) { return bad(x.message); }
    marks.set(slug, { slug, navId: e.navId, w: e.w, navbarH: e.navbarH, durationMs: e.durationMs, svg });
  });
  for (const slug of failed) marks.delete(slug);
  return { version, marks, errors, failed };
}

const ORDER = { changed: 0, added: 1, removed: 2 };
/**
 * Changed (built SVG bytes or durationMs differ), then added, then removed, each by slug. `skip`:
 * slugs a side lists but could not read; they are that side's errors, never added or removed.
 */
export function diffMarks(base, head, skip = new Set()) {
  const rows = [];
  for (const slug of new Set([...base.keys(), ...head.keys()])) {
    if (skip.has(slug)) continue;
    const b = base.get(slug) ?? null, h = head.get(slug) ?? null;
    if (b && h && b.svg === h.svg && b.durationMs === h.durationMs) continue;
    rows.push({ slug, state: b && h ? 'changed' : h ? 'added' : 'removed', base: b, head: h });
  }
  return rows.sort((x, y) => ORDER[x.state] - ORDER[y.state] || (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
}

/**
 * The rows that fit a sheet `maxHeight` px high; the next MARKS.omitted are listed by slug and
 * state, and `more` counts any past those, by state.
 */
export function layoutRows(rows, maxHeight) {
  const fit = Math.max(0, Math.floor((maxHeight - MARKS.headerH) / MARKS.rowH));
  const rest = rows.slice(fit);
  return {
    drawn: rows.slice(0, fit),
    omitted: rest.slice(0, MARKS.omitted).map(({ slug, state }) => ({ slug, state })),
    more: Object.fromEntries(['changed', 'added', 'removed'].map((st) => [st, rest.slice(MARKS.omitted).filter((r) => r.state === st).length])),
  };
}

export const cellName = (i, side, pose) => `m${i}-${side}-${pose}`;

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const LABEL = { changed: 'changed', added: 'new', removed: 'removed' };
const CELL = { w: 130, h: 80 };

/** One cell's frame: only that version's SVG, sized to its navbar form within the cell. */
function frame(mark, name, p) {
  let h = CELL.h, w = Math.round((CELL.h * mark.w) / mark.navbarH);
  if (w > CELL.w) { w = CELL.w; h = Math.max(1, Math.round((CELL.w * mark.navbarH) / mark.w)); }
  const doc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src 'none'"><style>:root{--color-interactive-accent:${p.accent}}html,body{margin:0;background:${p.paper};color:${p.ink};overflow:hidden}svg{display:block;width:100%;height:100%}</style>${mark.svg}`;
  // sandbox without allow-scripts: a mark's <script> or on* handler never runs, so it cannot reach the
  // sheet's realm (the freeze, the hover-like-rest compare, the other side's cells). allow-same-origin
  // keeps contentDocument and getAnimations() readable from the sheet, and CDP forcing unaffected.
  return `<iframe name="${name}" sandbox="allow-same-origin" width="${w}" height="${h}" style="width:${w}px;height:${h}px" srcdoc="${attr(doc)}"></iframe>`;
}

/**
 * The sheet for one mode: a header row, then one row per mark with a label and four cells
 * (base rest, base hover, head rest, head hover). A side the row lacks gets an empty cell.
 * Each version sits in its own sandboxed iframe (no scripts), so base and head (same class names)
 * never share a document and neither can reach the sheet.
 */
export function sheetHtml(drawn, mode) {
  const p = PALETTE[mode];
  const cells = (row, i) => ['base', 'head'].flatMap((side) => ['rest', 'hover'].map((pose) =>
    `<div class="c">${row[side] ? frame(row[side], cellName(i, side, pose), p) : '<span class="none">—</span>'}</div>`)).join('');
  const body = drawn.map((row, i) => `<div class="r"><div class="l">${esc(`${row.slug} (${LABEL[row.state]})`)}<span class="hlr" id="hlr-${i}"></span></div>${cells(row, i)}</div>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
html,body{margin:0;background:${p.paper};color:${p.ink};font:13px/1.3 system-ui,sans-serif}
.r{display:grid;grid-template-columns:220px repeat(4,140px);height:${MARKS.rowH}px;align-items:center;overflow:hidden}
.r.h{height:${MARKS.headerH}px;font-weight:600}
.l{padding:0 10px;word-break:break-all}.c{display:flex;justify-content:center;align-items:center}
iframe{border:0;display:block}.hlr{display:block;font-size:11px;opacity:.8}.none{opacity:.5}
</style></head><body>
<div class="r h"><div class="l">mark</div><div class="c">base rest</div><div class="c">base hover</div><div class="c">head rest</div><div class="c">head hover</div></div>
${body}
</body></html>`;
}
