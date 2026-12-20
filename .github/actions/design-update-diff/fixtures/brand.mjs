/**
 * Test helper: writes a tiny fake @dataimago/brand into a project directory, in the shape
 * the real package ships (package.json with a ./marks.json export, dist/marks.json,
 * dist/marks/<navId>.navbar.svg in the built, scoped form). Used by self-test.mjs and by
 * capture.mjs --self-test. Never used at run time.
 */
import { mkdirSync, writeFileSync, symlinkSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A navbar SVG in the build's scoped form: the root carries dg-<navId>-n. */
export const markSvg = (slug, { css = '', body = '<rect class="sq" x="0" y="0" width="48" height="37"/>' } = {}) =>
  `<svg class="dg-dream-${slug}-n" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 37" width="48" height="37"><style>${css}</style>${body}</svg>`;

/**
 * marks: [{ slug, css?, body?, svg?, durationMs?, w?, navbarH?, navId? }].
 * declare: the project's package.json lists the dependency; install: the package exists;
 * pnpm: installed under node_modules/.pnpm and symlinked in, as pnpm does.
 */
export function brand(project, { version = '0.1.0-alpha.1', marks = [], declare = true, install = true, pnpm = false, exportsMarks = true } = {}) {
  mkdirSync(project, { recursive: true });
  const pj = join(project, 'package.json');
  const own = existsSync(pj) ? JSON.parse(readFileSync(pj, 'utf8')) : { name: 'consumer', private: true };
  if (declare) own.dependencies = { ...(own.dependencies ?? {}), '@dataimago/brand': version };
  writeFileSync(pj, JSON.stringify(own, null, 2));
  if (!install) return null;
  const link = join(project, 'node_modules', '@dataimago', 'brand');
  const dir = pnpm ? join(project, 'node_modules', '.pnpm', `@dataimago+brand@${version}`, 'node_modules', '@dataimago', 'brand') : link;
  mkdirSync(join(dir, 'dist', 'marks'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: '@dataimago/brand', version, ...(exportsMarks ? { exports: { './marks.json': './dist/marks.json' } } : { exports: { '.': './dist/index.mjs' } }),
  }));
  const entries = marks.map((m) => ({
    navId: m.navId ?? `dream-${m.slug}`, slug: m.slug, navbar: `marks/${m.slug}.navbar.svg`,
    w: m.w ?? 48, h: 48, navbarH: m.navbarH ?? 37, durationMs: m.durationMs ?? 300, accent: '#141210',
  }));
  writeFileSync(join(dir, 'dist', 'marks.json'), JSON.stringify(entries, null, 2));
  for (const m of marks) writeFileSync(join(dir, 'dist', 'marks', `${m.navId ?? `dream-${m.slug}`}.navbar.svg`), m.svg ?? markSvg(m.slug, m));
  if (pnpm) { mkdirSync(join(project, 'node_modules', '@dataimago'), { recursive: true }); symlinkSync(dir, link); }
  return dir;
}
