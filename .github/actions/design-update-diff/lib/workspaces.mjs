/**
 * Reading a pnpm workspace's member list. One copy, used by the action (the marks
 * step finds each side's brand package through it) and by tools/design-update
 * (consumer.mjs, coverage.mjs). It lives in the action because the public mirror
 * ships only the action directory. Zero dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeRead } from './safe-read.mjs';

const norm = (p) => path.posix.normalize(p).replace(/\/+$/, '') || '.';
/** True when `full` is `base` or inside it. */
const contained = (base, full) => full === base || full.startsWith(base + path.sep);
const isFile = (f) => fs.existsSync(f) && fs.statSync(f).isFile();
const WORKSPACE_CAP = 64 * 1024;

/**
 * Minimal `packages:` list parser for pnpm-workspace.yaml (block or inline list). With `root`
 * (the marks step, reading an untrusted checkout), it is read like the package's own files
 * (safe-read.mjs): inside the project, at most 64 KB, one descriptor; tools/design-update reads
 * its own clones without one.
 */
export function readWorkspacePatterns(file, root) {
  if (root === undefined) return isFile(file) ? parseWorkspacePatterns(fs.readFileSync(file, 'utf8')) : [];
  if (!fs.existsSync(file)) return [];
  // One descriptor, like the package's own files (review of ac85f06): a FIFO is refused, never read.
  return parseWorkspacePatterns(safeRead(fs.realpathSync(root), file, WORKSPACE_CAP, path.basename(file)));
}

/** The `packages:` list of a pnpm-workspace.yaml's text (block or inline form). coverage.mjs reads it too. */
export function parseWorkspacePatterns(text) {
  const unquote = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
  const out = [];
  let inList = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    const inline = /^packages\s*:\s*\[(.*)\]\s*$/.exec(line);
    if (inline) {
      out.push(...inline[1].split(',').map(unquote).filter(Boolean));
      continue;
    }
    if (/^packages\s*:\s*$/.test(line)) { inList = true; continue; }
    if (!inList) continue;
    const m = /^\s*-\s+(.+?)\s*$/.exec(line);
    if (m) out.push(unquote(m[1]));
    else if (/^\S/.test(line)) inList = false;
  }
  return out;
}

/**
 * Expand plain `dir` and `dir/*` patterns to member dirs (relative to abs).
 * Anything else throws: a silently ignored pattern would silently shrink the
 * allowlist's view of the project. `!` negations are skipped on purpose: they
 * only remove members, and over-including a manifest never widens the bump
 * beyond files the project already declares as workspace packages.
 */
export function expandWorkspaces(abs, patterns) {
  const dirs = [];
  for (const p of patterns) {
    if (p.startsWith('!')) continue;
    const pat = norm(p);
    const parent = pat.endsWith('/*') ? pat.slice(0, -2) : pat;
    if (path.isAbsolute(p) || p.split('/').includes('..') || parent.includes('*')) {
      throw new Error(`unsupported or unsafe workspace pattern: ${p}`);
    }
    const dir = path.join(abs, parent);
    if (!contained(abs, path.resolve(dir))) throw new Error(`workspace pattern escapes the project: ${p}`);
    if (pat === parent) {
      if (fs.existsSync(dir)) dirs.push(pat);
      continue;
    }
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory() && d.name !== 'node_modules') dirs.push(`${parent}/${d.name}`);
    }
  }
  return dirs;
}
