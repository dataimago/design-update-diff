#!/usr/bin/env node
/**
 * Post job of the design-update-diff action: render the report as ONE marker
 * comment and create-or-edit it. Runs with contents:write + pull-requests:write
 * and NO install, build or browser. The report was written by the capture job
 * from consumer-controlled pages, so every string in it is untrusted: it is
 * sanitised before it reaches markdown, and image URLs are built only from
 * workflow context (repo, sha) plus validated file names. The check goes red
 * only when the comparison could not run, after the comment says why; never
 * because something changed. Zero dependencies.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync, lstatSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MARKER = '<!-- dataimago-design-update-diff -->';
const MAX_COMMENT = 65536;
const BUDGET = 60000;
export const BOT = 'github-actions[bot]';
import { MAX_PAGES, MAX_VERCEL_ROOTS, isVercelRoot } from './lib/config.mjs';
import { SLUG } from './lib/marks.mjs';
const PNG = /^[A-Za-z0-9._-]+\.png$/;
const BRANCH = /^dataimago-design-update-shots\/[a-z0-9][a-z0-9-]*$/;

// ---- sanitising -----------------------------------------------------------
// Control, C1, line/paragraph separators, zero-width and bidi-control characters.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;
const clean = (v, max = 300) => {
  let s;
  try { s = typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v); } catch { s = '?'; }
  s = String(s ?? '?').replace(INVISIBLE, ' ');
  if (s.length > max) s = s.slice(0, max) + '…';
  return s;
};
/**
 * Inline code span, safe in a table cell. Inside a code span markdown and HTML
 * are literal, so only the backtick (which would end it) and the pipe (which
 * would end the cell) need handling; `@` mentions do not fire in code.
 */
export function code(v, max = 300) {
  const s = clean(v, max).replace(/`/g, "'").replace(/\\/g, '\u29f5').replace(/\|/g, '\\|');
  return '`' + (s || ' ') + '`';
}

// ---- rendering ------------------------------------------------------------
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRow = (r) => isObj(r);
const validRoots = (v) => v === undefined || (Array.isArray(v) && v.length <= MAX_VERCEL_ROOTS && v.every(isVercelRoot));
const MARK_STATES = ['changed', 'added', 'removed'];
const MAX_MARK_ROWS = 500;
const MAX_MARKS_MORE = 1_000_000;
const isVersion = (v) => v === null || (typeof v === 'string' && v.length <= 80);
const isMarkRef = (r) => isObj(r) && typeof r.slug === 'string' && SLUG.test(r.slug) && MARK_STATES.includes(r.state);
/** report.marks (capture's captureMarks): absent, or exactly this shape. */
function validMarks(m) {
  return m === undefined || (isObj(m) && isVersion(m.base) && isVersion(m.head) &&
    Array.isArray(m.rows) && m.rows.length <= MAX_MARK_ROWS &&
    m.rows.every((r) => isMarkRef(r) && isObj(r.hoverLikeRest) && Object.keys(r.hoverLikeRest).length === 2 &&
      ['light', 'dark'].every((md) => isObj(r.hoverLikeRest[md]) && typeof r.hoverLikeRest[md].base === 'boolean' && typeof r.hoverLikeRest[md].head === 'boolean')) &&
    Array.isArray(m.omitted) && m.omitted.length <= MAX_MARK_ROWS && m.omitted.every(isMarkRef) &&
    (m.more === undefined || (isObj(m.more) && Object.keys(m.more).length === MARK_STATES.length &&
      MARK_STATES.every((st) => Number.isInteger(m.more[st]) && m.more[st] >= 0 && m.more[st] <= MAX_MARKS_MORE))) &&
    typeof m.light === 'string' && PNG.test(m.light) && typeof m.dark === 'string' && PNG.test(m.dark));
}
function validReport(r) {
  return isObj(r) && Array.isArray(r.targets) && (r.errors === undefined || Array.isArray(r.errors)) && validRoots(r.vercelRoots) && validMarks(r.marks) &&
    r.targets.every((t) => isObj(t) && (t.lightOnly === undefined || typeof t.lightOnly === 'boolean') && Array.isArray(t.pages) && t.pages.every((p) => isObj(p) &&
      (p.darkChanges === undefined || typeof p.darkChanges === 'boolean') &&
      (p.modes === undefined || (isObj(p.modes) && ['light', 'dark'].every((m) => p.modes[m] === undefined ||
        (isObj(p.modes[m]) && (p.modes[m].rows === undefined || (Array.isArray(p.modes[m].rows) && p.modes[m].rows.every(isRow)))))))));
}

const HEX40 = /^[0-9a-f]{40}$/;
/** What the comment measures; it names the marks sheet only when one is drawn. */
const scope = (marks) => '_Measured: computed styles of the listed elements and full-page screenshots, in light and dark, with reduced motion on. ' +
  'Motion (transitions, smooth scrolling), hover and focus states, and elements not on the list are not compared' +
  (marks ? " (the daily marks are drawn separately, with hover forced and motion frozen at each mark's duration)" : '') +
  '; the changelog in the PR description covers those._';
const MARK_LABEL = { changed: 'changed', added: 'new', removed: 'removed' };

/** The daily marks section (spec 2026-12-18-design-update-marks-comparison). */
function marksSection(m, img) {
  const all = [...m.rows, ...m.omitted];
  // Past the listed ones, capture sends only a count per state.
  const n = (st) => all.filter((r) => r.state === st).length + (m.more?.[st] ?? 0);
  const more = MARK_STATES.reduce((t, st) => t + (m.more?.[st] ?? 0), 0);
  // The package name in code: a bare @org/team is GitHub's team-mention syntax.
  const out = [`### Daily marks (\`@dataimago/brand\` ${code(m.base ?? 'none', 80)} → ${code(m.head ?? 'none', 80)})`, '',
    `${n('changed')} changed, ${n('added')} added, ${n('removed')} removed. Navbar form; hover forced with motion allowed, frozen at each mark's duration.`, ''];
  for (const mode of ['light', 'dark']) {
    out.push(`**${mode}**`, '');
    const u = img(m[mode]);
    if (u) out.push(`![marks ${mode}](${u})`, '');
  }
  // Each sheet labels its own mode, so a flag seen on one sheet only names that mode.
  const flags = (r) => {
    const modes = (side) => ['light', 'dark'].filter((md) => r.hoverLikeRest[md][side]);
    const parts = ['base', 'head'].map((side) => [side, modes(side)]).filter(([, ms]) => ms.length);
    const where = (ms) => (ms.length === 1 ? ` in ${ms[0]}` : '');
    if (parts.length === 2 && parts[0][1].join() === parts[1][1].join()) return `base and head${where(parts[0][1])}`;
    // The sides differ (review of ac85f06): each names its own modes, so none is read as the other's.
    if (parts.length === 2) return parts.map(([side, ms]) => `${side} in ${ms.join(' and ')}`).join(', ');
    return parts.map(([side, ms]) => side + where(ms)).join(' and ');
  };
  const flat = m.rows.filter((r) => flags(r));
  if (flat.length) {
    out.push('Hover looks like rest (the hover cell matches the rest cell, on both sheets unless one is named):', '');
    for (const r of flat) out.push(`- ${code(r.slug, 90)} (${flags(r)})`);
    out.push('');
  }
  if (m.omitted.length) {
    out.push("Not drawn (past the sheet's height):", '');
    for (const r of m.omitted) out.push(`- ${code(r.slug, 90)} (${MARK_LABEL[r.state]})`);
    if (more) out.push(`- … and ${more} more, not listed`);
    out.push('');
  }
  return out;
}
/**
 * "Compared with `<tag>` (tree `<12 hex>`). Head `<12 hex>`." The tree is the
 * git tree hash of the action directory that ran (actionTree); it maps back to
 * a commit through the promotion log. Parts that are absent or malformed are
 * left out, never rendered empty.
 */
function versionLine({ tag, sha, head }) {
  const t = clean(tag || 'unknown', 80).replace(/`/g, "'");
  const tree = typeof sha === 'string' && /^[0-9a-f]{7,40}$/.test(sha) ? ` (tree \`${sha.slice(0, 12)}\`)` : '';
  const h = typeof head === 'string' && HEX40.test(head) ? ` Head \`${head.slice(0, 12)}\`.` : '';
  return `Compared with \`${t}\`${tree}.${h}`;
}

/**
 * Report errors that left a page uncompared (build error, navigation failure, timeout). The
 * marks step's errors ("marks: …") never count: they can quote a consumer's own paths. No page
 * error starts that way, because loadConfig refuses a target named "marks:…" (review of 467e3d8).
 */
const NOT_COMPARED = /: not compared\b/;
export function incomplete(report) {
  return validReport(report) && (report.errors ?? []).some((e) => typeof e === 'string' && !e.startsWith('marks: ') && NOT_COMPARED.test(e));
}
const MAX_TOP_ERRORS = 20;

/**
 * `notes` are post's own warnings (e.g. screenshots that could not be hosted), shown first.
 * When a page was not compared, every capture error is shown at the top as a ⚠ line.
 */
export function renderComment({ report, error, version, runUrl, images, notes = [] }) {
  if (report && !validReport(report)) { report = null; error = 'report.json has an unexpected shape'; }
  const head = [MARKER, '## Design update: visual diff', ''];
  const ver = version ? versionLine(version) : '';
  const run = runUrl && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(\/attempts\/\d+)?$/.test(runUrl) ? ` [Workflow run](${runUrl})` : '';
  head.push(ver + run, '');
  if (!report) {
    head.push('The visual diff could not run, so there is nothing to compare for this update.', '', code(error ?? 'unknown error', 1000), '');
    return head.join('\n');
  }
  // What "no computed-style changes" covers (B3 pilot: #305's smooth scroll, gated on
  // prefers-reduced-motion: no-preference, read as no change).
  const out = [...head, scope(report.marks), ''];
  for (const n of notes) out.push(`> ⚠ ${n}`);
  if (notes.length) out.push('');
  const failing = incomplete(report);
  if (failing) {
    const errs = report.errors;
    out.push('> ⚠ **Some pages could not be compared.** The capture reported:');
    for (const e of errs.slice(0, MAX_TOP_ERRORS)) out.push(`> ⚠ ${code(e, 500)}`);
    if (errs.length > MAX_TOP_ERRORS) out.push(`> ⚠ … and ${errs.length - MAX_TOP_ERRORS} more; see the workflow run`);
    out.push('');
  }
  const img = (file) => (typeof file === 'string' && PNG.test(file) ? images(file) : null);
  const clipped = (r) => r.length;
  let any = false;
  for (const t of report.targets ?? []) {
    for (const p of t.pages ?? []) {
      out.push(`### ${code(t.name, 80)} / ${code(p.name, 80)}`, '');
      if (t.lightOnly === true) {
        if (p.darkChanges === true) out.push('> ⚠ dark mode changed this light-only page: a dark style reached it past the light pin', '');
      } else if (p.darkNoEffect) out.push('> dark mode made no visible difference — check `dark` in design-update.json', '');
      for (const mode of ['light', 'dark']) {
        const m = p.modes?.[mode];
        if (!m) continue;
        const rows = m.rows ?? [];
        out.push(`**${mode}**: ${rows.length === 0 ? 'no computed-style changes' : `${clipped(rows)} computed-style change${rows.length === 1 ? '' : 's'}`}`, '');
        const b = img(m.base), h = img(m.head);
        if (b || h) {
          out.push('| base | head |', '| --- | --- |', `| ${b ? `![base](${b})` : ' '} | ${h ? `![head](${h})` : ' '} |`, '');
        }
        if (rows.length) {
          out.push('| element | property | base | head |', '| --- | --- | --- | --- |');
          for (const r of rows) out.push(`| ${code(r.selector)} | ${code(r.prop)} | ${code(r.base)} | ${code(r.head)} |`);
          out.push('');
        }
        any = true;
      }
    }
  }
  if (!any) out.push('No pages were compared.', '');
  if (report.marks) out.push(...marksSection(report.marks, img));
  if (!failing && (report.errors ?? []).length) {
    out.push('### Capture errors', '');
    for (const e of report.errors) out.push(`- ${code(e, 500)}`);
    out.push('');
  }
  let md = out.join('\n');
  if (md.length > BUDGET) {
    const cut = md.slice(0, BUDGET);
    md = cut.slice(0, cut.lastIndexOf('\n')) + '\n\n_Comment truncated: the full report is in the workflow run artifacts._\n';
  }
  return md.slice(0, MAX_COMMENT);
}

// ---- GitHub client: list/create/edit issue comments, nothing else ----------
export function githubClient({ token, fetch: f = globalThis.fetch, api = 'https://api.github.com' }) {
  const call = async (method, path, body) => {
    const res = await f(`${api}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status}`);
    return res.json();
  };
  const repoPath = (repo) => {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('bad repo');
    return `/repos/${repo}`;
  };
  return {
    async listComments(repo, pr) {
      const all = [];
      for (let page = 1; page <= 20; page++) {
        const batch = await call('GET', `${repoPath(repo)}/issues/${Number(pr)}/comments?per_page=100&page=${page}`);
        all.push(...batch);
        if (batch.length < 100) break;
      }
      return all;
    },
    /** The PR's live head commit, for the stale-run guard. */
    getPull: (repo, pr) => call('GET', `${repoPath(repo)}/pulls/${Number(pr)}`),
    createComment: (repo, pr, body) => call('POST', `${repoPath(repo)}/issues/${Number(pr)}/comments`, { body }),
    editComment: (repo, id, body) => call('PATCH', `${repoPath(repo)}/issues/comments/${Number(id)}`, { body }),
  };
}

/** Edit the marker comment, or create it. */
export async function post({ client, repo, pr, body }) {
  const existing = (await client.listComments(repo, pr)).find((c) => typeof c.body === 'string' && c.body.startsWith(MARKER) && c.user?.login === BOT);
  if (existing) return client.editComment(repo, existing.id, body);
  return client.createComment(repo, pr, body);
}

// ---- artifact vetting ---------------------------------------------------------
// The artifact comes from a job that ran consumer code: trust nothing in it.
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** count: light and dark, base and head, per page; 8 spare; the two marks sheets. */
export const CAPS = { png: 10 * 1024 * 1024, report: 5 * 1024 * 1024, count: 4 * MAX_PAGES + 10 };

/** lstat + magic + size: a regular, non-symlink PNG file. Throws otherwise. */
export function vetPng(dir, name) {
  if (!PNG.test(name)) throw new Error(`bad image name ${name}`);
  const p = join(dir, name);
  const st = lstatSync(p);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`${name} is not a regular file`);
  if (st.size > CAPS.png) throw new Error(`${name} is too large`);
  const fd = openSync(p, 'r');
  try {
    const b = Buffer.alloc(8);
    readSync(fd, b, 0, 8, 0);
    if (!b.equals(PNG_MAGIC)) throw new Error(`${name} is not a PNG`);
  } finally { closeSync(fd); }
  return p;
}

/**
 * Refuse unless the dir holds only report.json and regular *.png files.
 * Returns the PNG names. A .git, a subdirectory or a symlink all refuse.
 */
export function vetArtifact(dir) {
  const names = readdirSync(dir);
  const pngs = [];
  for (const n of names) {
    const st = lstatSync(join(dir, n));
    if (n === 'report.json') {
      if (!st.isFile() || st.isSymbolicLink() || st.size > CAPS.report) throw new Error('report.json is not a regular file of acceptable size');
    } else if (PNG.test(n)) {
      vetPng(dir, n);
      pngs.push(n);
    } else {
      throw new Error(`unexpected entry in the artifact: ${JSON.stringify(n.slice(0, 40))}`);
    }
  }
  if (pngs.length > CAPS.count) throw new Error('too many images in the artifact');
  return pngs;
}

// ---- image hosting ----------------------------------------------------------
/**
 * Hygienic git runner on an explicit --git-dir/--work-tree OUTSIDE the
 * artifact. The env is an allowlist (never the job's secrets); the token is
 * added only for calls that pass { auth: true }, via GIT_CONFIG_COUNT env,
 * never argv.
 */
export function makeGit({ gitDir, workTree, home, token, protocols = ['https'] }) {
  const base = ['--no-pager', `--git-dir=${gitDir}`, `--work-tree=${workTree}`, '--literal-pathspecs',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
    '-c', 'commit.gpgsign=false', '-c', 'protocol.allow=never',
    ...protocols.flatMap((p) => ['-c', `protocol.${p}.allow=always`])];
  return (args, { auth = false } = {}) => {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    if (auth && token) {
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
      env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    }
    return execFileSync('git', [...base, ...args], { cwd: workTree, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
}

// The screenshots commit holds no app, so no Vercel project should try to deploy it.
const NO_DEPLOY = '{"git":{"deploymentEnabled":false}}\n';

/**
 * Copy the vetted PNGs from `srcDir` into the fresh `workTree`, commit them as
 * an orphan commit and force-push it to `branch`, which must be
 * dataimago-design-update-shots/<id>. `remote` is the push URL. The commit also
 * carries NO_DEPLOY as vercel.json at the root and at each of `roots` (the
 * consumer's vercelRoots), which Vercel reads from the deployed commit.
 */
export async function hostImages({ git, repo, branch, srcDir, workTree, files, roots = [], remote = `https://github.com/${repo}.git` }) {
  if (!BRANCH.test(branch ?? '')) throw new Error(`refusing to push to ${branch}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('bad repo');
  if (files.length > CAPS.count) throw new Error('too many images');
  if (!validRoots(roots)) throw new Error(`refusing vercel root ${JSON.stringify(roots)}`);
  for (const f of files) {
    const from = vetPng(srcDir, f);
    copyFileSync(from, join(workTree, f));
  }
  const configs = ['vercel.json', ...roots.map((r) => `${r}/vercel.json`)];
  for (const r of roots) mkdirSync(join(workTree, r), { recursive: true });
  for (const c of configs) writeFileSync(join(workTree, c), NO_DEPLOY);
  git(['init', '-q']);
  git(['checkout', '-q', '--orphan', 'shots']);
  git(['add', '--', ...files, ...configs]);
  git(['-c', 'user.name=dataimago-design-update', '-c', 'user.email=noreply@users.noreply.github.com', 'commit', '-q', '-m', 'design update screenshots']);
  const sha = git(['rev-parse', 'HEAD']).trim();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error('unexpected sha');
  git(['push', '--force', remote, `HEAD:refs/heads/${branch}`], { auth: true });
  return (file) => {
    if (!PNG.test(file)) throw new Error(`bad image name ${file}`);
    return `https://github.com/${repo}/blob/${sha}/${file}?raw=true`;
  };
}

// ---- CLI ----------------------------------------------------------------------
/** Vet and read the capture artifact. Never throws: a missing or refused artifact becomes a could-not-run report. */
export function prepareArtifact(dir, error) {
  if (!existsSync(dir)) return { report: null, images: [], error: error ?? 'the capture job produced no artifact' };
  let images;
  try { images = vetArtifact(dir); } catch (e) { return { report: null, images: [], error: `artifact refused: ${e.message}` }; }
  try {
    const st = lstatSync(join(dir, 'report.json'));
    if (st.isFile() && !st.isSymbolicLink() && st.size <= CAPS.report) return { report: JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')), images, error };
    return { report: null, images: [], error: 'artifact refused: report.json is not an acceptable file' };
  } catch (e) {
    return { report: null, images: [], error: e.code === 'ENOENT' ? (error ?? 'the capture job produced no report') : `report.json is unreadable: ${e.message}` };
  }
}

/**
 * The git tree hash of `dir` (the action directory as the runner downloaded
 * it), computed in a fresh repo outside `dir` with a hygienic env and no
 * token. It equals `git rev-parse <commit>:.github/actions/design-update-diff`
 * for the commit the tag resolved to, so a comment names exactly what ran.
 */
export function actionTree(dir) {
  const tmp = mkdtempSync(join(tmpdir(), 'ddiff-tree-'));
  const home = join(tmp, 'home');
  mkdirSync(home);
  const git = makeGit({ gitDir: join(tmp, 'git'), workTree: dir, home, protocols: [] });
  git(['init', '-q']);
  git(['-c', 'core.autocrlf=false', '-c', 'core.excludesFile=/dev/null', 'add', '-A', '-f', '--', '.']);
  const tree = git(['write-tree']).trim();
  if (!HEX40.test(tree)) throw new Error('unexpected tree hash');
  return tree;
}

/**
 * The post CLI as a function: every effect goes through `client`, `host` and
 * `log`, so the self-test drives it with fakes. Returns the exit code.
 * Before hosting images or touching the comment it reads the PR's live head:
 * a run for a superseded head posts nothing and exits 0.
 */
export async function runPost({ args: a, repo, token, client, host = hostImages, tree = actionTree, log = console.log }) {
  if (!repo || !a['report-dir'] || !a.pr || !a.id) throw new Error('usage: post.mjs --report-dir D --pr N --id ID --head-sha S [--tag T --sha S | --action-tree DIR] [--run-url U --error E]');
  if (!HEX40.test(a['head-sha'] ?? '')) throw new Error('--head-sha must be a 40-character commit');
  const live = (await client.getPull(repo, a.pr))?.head?.sha;
  if (typeof live !== 'string' || !HEX40.test(live)) throw new Error('could not read the pull request head');
  if (live !== a['head-sha']) {
    log(`design-update-diff: superseded by ${live}; not posting`);
    return 0;
  }
  let sha = a.sha ?? '';
  if (!sha && a['action-tree']) {
    try { sha = tree(a['action-tree']); } catch (e) { log(`design-update-diff: could not hash the action tree: ${e.message}`); }
  }
  const dir = a['report-dir'];
  let { report, error, images } = prepareArtifact(dir, a.error);
  // Vet the shape before anything is pushed: an unusable report hosts no screenshots.
  if (report && !validReport(report)) { report = null; images = []; error = 'report.json has an unexpected shape'; }
  let url = () => null;
  const notes = [];
  if (report && images.length) {
    try {
      const tmp = mkdtempSync(join(tmpdir(), 'ddiff-shots-'));
      const workTree = join(tmp, 'wt'), home = join(tmp, 'home');
      mkdirSync(workTree); mkdirSync(home);
      const git = makeGit({ gitDir: join(tmp, 'git'), workTree, home, token });
      url = await host({ git, repo, branch: `dataimago-design-update-shots/${a.id}`, srcDir: dir, workTree, files: images, roots: report.vercelRoots ?? [] });
    } catch (e) {
      // e.g. a ruleset blocks dataimago-design-update-shots/*: still post the tables, and say why.
      url = () => null;
      notes.push(`screenshots could not be hosted: ${code(hostFailure(e, token), 300)}`);
    }
  }
  const body = renderComment({ report, error, version: { tag: a.tag ?? 'unknown', sha, head: a['head-sha'] }, runUrl: a['run-url'], images: url, notes });
  await post({ client, repo, pr: a.pr, body });
  log('design-update-diff: comment posted');
  // Red only when the comparison could not run (no report, unhosted screenshots, a page
  // not compared); never merely because something changed. The comment says why.
  return report && !notes.length && !incomplete(report) ? 0 : 1;
}

/** The tail of a hosting error (git's stderr ends with the cause), with the token in every form removed. */
function hostFailure(e, token) {
  let s = String(e?.stderr || e?.message || e).trim();
  if (token) {
    const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
    for (const t of [token, b64, b64.replace(/=+$/, ''), Buffer.from(token).toString('base64')]) s = s.split(t).join('***');
  }
  s = s.replace(INVISIBLE, ' ').replace(/\s+/g, ' ');
  return s.length > 300 ? `…${s.slice(-299)}` : s;
}

async function main() {
  const a = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, arr) => (v.startsWith('--') ? [...acc, [v.slice(2), arr[i + 1]]] : acc), []));
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is not set');
  process.exit(await runPost({ args: a, repo, token, client: githubClient({ token }) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`design-update-diff post: ${e.message}`); process.exit(1); });
}
