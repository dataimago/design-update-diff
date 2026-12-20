/**
 * Loader/validator for <dir>/.dataimago/design-update.json. Hand-rolled
 * (the action ships with zero dependencies); design-update.schema.json
 * documents the same shape. Errors name the offending field.
 *
 * TRUST BOUNDARY. build.command / build.serve are arbitrary code from the
 * consumer's own repo. They run only in the capture job, which has
 * `permissions: contents: read` and no secrets. The base is built with the
 * base commit's config and the head with the head commit's config. B's commit
 * job never lets the bump change design-update.json (it is outside the
 * allowlist), so the head config equals the consumer's own reviewed config.
 * Everything else here (url, ready, page paths, static dir) is constrained so
 * the capture step can act on it without further trust.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const isStr = (v) => typeof v === 'string' && v.length > 0;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function fail(field, msg) {
  throw new Error(`design-update.json: ${field} ${msg}`);
}

const CTRL = /[\u0000-\u001f\u007f\\]/;

function checkPath(v, f) {
  if (!isStr(v) || !v.startsWith('/') || v.startsWith('//') || CTRL.test(v) ||
      v.split('/').includes('..') || /^[a-z][a-z0-9+.-]*:/i.test(v)) {
    fail(f, 'must be a path starting with a single "/", with no "..", backslash or control characters');
  }
}

function checkLocalUrl(v, f) {
  let u;
  try { u = new URL(v); } catch { return fail(f, 'must be a valid URL'); }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.username || u.password) {
    fail(f, 'must be an http URL on 127.0.0.1, localhost or [::1] without credentials');
  }
}

function checkCommand(v, f) {
  if (!isStr(v)) fail(f, 'must be a non-empty string');
  if (/[\u0000\r\n]/.test(v)) fail(f, 'must not contain NUL or newlines');
}

function validateBuild(b, f) {
  if (!isObj(b)) fail(f, 'must be an object');
  const out = {};
  if (b.command !== undefined) { checkCommand(b.command, `${f}.command`); out.command = b.command; }
  if (b.static !== undefined && b.serve !== undefined) fail(f, 'must not set both "static" and "serve"');
  if (b.static !== undefined) {
    // Capture must also realpath this and confirm it stays under the project root.
    if (!isStr(b.static) || b.static.startsWith('/') || /^[a-zA-Z]:/.test(b.static) ||
        b.static.includes('\u0000') || b.static.split(/[\\/]/).includes('..')) {
      fail(`${f}.static`, 'must be a relative path without ".." segments or NUL');
    }
    out.static = b.static;
    return out;
  }
  if (b.serve !== undefined) {
    checkCommand(b.serve, `${f}.serve`);
    if (!isStr(b.url)) fail(`${f}.url`, 'is required with serve');
    checkLocalUrl(b.url, `${f}.url`);
    out.serve = b.serve;
    out.url = b.url;
    if (b.ready !== undefined) {
      if (!isStr(b.ready)) fail(`${f}.ready`, 'must be a non-empty string');
      if (b.ready.startsWith('/')) checkPath(b.ready, `${f}.ready`);
      else checkLocalUrl(b.ready, `${f}.ready`);
      out.ready = b.ready;
    }
    return out;
  }
  return fail(f, 'needs either "static" or "serve" + "url"');
}

function validateDark(d, f) {
  if (d === undefined) return 'emulate';
  if (d === 'emulate' || d === 'quarto-toggle') return d;
  if (isObj(d)) {
    if (isStr(d.attribute) && isStr(d.value)) return { attribute: d.attribute, value: d.value };
    if (isStr(d.class)) return { class: d.class };
  }
  return fail(f, 'must be "emulate", "quarto-toggle", {attribute, value} or {class}');
}

export const MAX_PAGES = 50;

/**
 * vercelRoots: the repo-relative Root Directory of each Vercel project that deploys this repo.
 * The post job writes a fixed {"git":{"deploymentEnabled":false}} there in the screenshots
 * commit, so Vercel does not try to deploy it (it reads vercel.json from the commit, inside its
 * Root Directory). Plain directories only: no leading dot, "..", absolute path or backslash.
 */
export const MAX_VERCEL_ROOTS = 8;
const VERCEL_ROOT = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
export const isVercelRoot = (v) => typeof v === 'string' && v.length <= 200 && VERCEL_ROOT.test(v);

export function loadConfig(dir) {
  const file = join(dir, '.dataimago', 'design-update.json');
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`design-update.json: cannot read ${file}: ${e.message}`);
  }
  if (!isObj(raw) || !Array.isArray(raw.targets) || raw.targets.length === 0) {
    fail('targets', 'must be a non-empty array');
  }
  const targets = raw.targets.map((t, i) => {
    const f = `targets[${i}]`;
    if (!isObj(t)) fail(f, 'must be an object');
    if (!isStr(t.name)) fail(`${f}.name`, 'must be a non-empty string');
    // Capture's page errors start with the target's name; "marks: " is the marks step's own prefix,
    // which post's incomplete() never counts as a page left uncompared.
    if (/^marks:/i.test(t.name)) fail(`${f}.name`, 'must not start with "marks:" (the daily marks step\'s prefix for its errors)');
    if (!Array.isArray(t.pages) || t.pages.length === 0) fail(`${f}.pages`, 'must be a non-empty array');
    const pages = t.pages.map((p, j) => {
      if (!isObj(p) || !isStr(p.name) || !isStr(p.path)) fail(`${f}.pages[${j}]`, 'needs string name and path');
      checkPath(p.path, `${f}.pages[${j}].path`);
      return { name: p.name, path: p.path };
    });
    const out = { name: t.name, pages, build: validateBuild(t.build, `${f}.build`), dark: validateDark(t.dark, `${f}.dark`) };
    if (t.elements !== undefined) {
      if (!Array.isArray(t.elements) || !t.elements.every(isStr)) fail(`${f}.elements`, 'must be an array of strings');
      out.elements = [...t.elements];
    }
    // A light-only target (sesh-ai relay, 2026-11-11): dark is still captured, but the expected outcome is "no
    // difference", so the comment stays silent then and warns when dark styles do reach the page.
    if (t.lightOnly !== undefined && typeof t.lightOnly !== 'boolean') fail(`${f}.lightOnly`, 'must be true or false');
    if (t.lightOnly === true) out.lightOnly = true;
    return out;
  });
  const total = targets.reduce((n, t) => n + t.pages.length, 0);
  if (total > MAX_PAGES) fail('targets', `have ${total} pages in total; the limit is ${MAX_PAGES}`);
  if (raw.vercelRoots === undefined) return { targets };
  if (!Array.isArray(raw.vercelRoots) || raw.vercelRoots.length > MAX_VERCEL_ROOTS) {
    fail('vercelRoots', `must be an array of at most ${MAX_VERCEL_ROOTS} directories`);
  }
  raw.vercelRoots.forEach((r, i) => {
    if (!isVercelRoot(r)) fail(`vercelRoots[${i}]`, 'must be a relative directory like "apps/hub" (no leading dot, "..", "/" or backslash)');
  });
  return { targets, vercelRoots: [...new Set(raw.vercelRoots)] };
}
