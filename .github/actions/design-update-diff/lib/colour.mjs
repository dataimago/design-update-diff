/**
 * Zero-dependency colour maths for the design-update-diff action.
 *
 * A consumer's runner downloads only this action directory, so nothing here
 * may import from the rest of the repo or from npm. Shared with
 * tools/quarto-fixture-check.mjs. Tested against culori (devDependency, test
 * oracle only) in ../self-test.mjs.
 *
 * Parses what Chromium reports for computed colours: rgb()/rgba(), hex,
 * color(display-p3 …), color(srgb …), oklab(), oklch(). Out-of-gamut values
 * are clamped to [0,1] in gamma-encoded sRGB before hex rounding.
 */

const clamp01 = (x) => Math.max(0, Math.min(1, x));

// --- transfer function + matrices (CSS Color 4, XYZ D65) -----------------
const toLinear = (c) => (Math.abs(c) <= 0.04045 ? c / 12.92 : Math.sign(c) * ((Math.abs(c) + 0.055) / 1.055) ** 2.4);
const toGamma = (c) => (Math.abs(c) <= 0.0031308 ? c * 12.92 : Math.sign(c) * (1.055 * Math.abs(c) ** (1 / 2.4) - 0.055));

const mul = (m, v) => [
  m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
  m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
  m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
];

const SRGB_TO_XYZ = [
  [506752 / 1228815, 87881 / 245763, 12673 / 70218],
  [87098 / 409605, 175762 / 245763, 12673 / 175545],
  [7918 / 409605, 87881 / 737289, 1001167 / 1053270],
];
const XYZ_TO_SRGB = [
  [12831 / 3959, -329 / 214, -1974 / 3959],
  [-851781 / 878810, 1648619 / 878810, 36519 / 878810],
  [705 / 12673, -2585 / 12673, 705 / 667],
];
const P3_TO_XYZ = [
  [608311 / 1250200, 189793 / 714400, 198249 / 1000160],
  [35783 / 156275, 247089 / 357200, 198249 / 2500400],
  [0, 32229 / 714400, 5220557 / 5000800],
];

// Björn Ottosson's OKLab (linear sRGB <-> LMS <-> OKLab).
const OKLAB_TO_LMS_G = [
  [1, 0.3963377773761749, 0.2158037573099136],
  [1, -0.1055613458156586, -0.0638541728258133],
  [1, -0.0894841775298119, -1.2914855480194092],
];
const LMS_TO_LINEAR_SRGB = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.707614701],
];

function oklabToSrgb(L, a, b) {
  const lms = mul(OKLAB_TO_LMS_G, [L, a, b]).map((x) => x ** 3);
  return mul(LMS_TO_LINEAR_SRGB, lms).map(toGamma);
}

// --- parsing ---------------------------------------------------------------
function splitArgs(inner) {
  const [main, alphaPart] = inner.split('/').map((s) => s.trim());
  if (inner.split('/').length > 2) return null;
  const tokens = main.split(/[\s,]+/).filter(Boolean);
  return { tokens, alphaTok: alphaPart };
}

/** Number token → number; `pct` is what 100% means; 'none' → 0. */
function num(tok, pct = 1) {
  if (tok === undefined) return NaN;
  if (tok === 'none') return 0;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%|deg|grad|rad|turn)?$/i.exec(tok);
  if (!m) return NaN;
  const v = parseFloat(m[1]);
  return m[2] === '%' ? (v / 100) * pct : v;
}

function hue(tok) {
  if (tok === undefined) return NaN;
  if (tok === 'none') return 0;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|grad|rad|turn)?$/i.exec(tok);
  if (!m) return NaN;
  const v = parseFloat(m[1]);
  const u = (m[2] || 'deg').toLowerCase();
  return u === 'grad' ? v * 0.9 : u === 'rad' ? (v * 180) / Math.PI : u === 'turn' ? v * 360 : v;
}

function alphaOf(tok) {
  if (tok === undefined) return 1;
  const a = num(tok, 1);
  return Number.isNaN(a) ? NaN : clamp01(a);
}

/** @returns {{r:number,g:number,b:number,alpha:number}|null} sRGB 0–1, unclamped. */
export function parseColour(css) {
  if (typeof css !== 'string') return null;
  const s = css.trim().toLowerCase();
  let m = /^#([0-9a-f]+)$/.exec(s);
  if (m) {
    let h = m[1];
    if (![3, 4, 6, 8].includes(h.length)) return null;
    if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    const v = (i) => parseInt(h.slice(i, i + 2), 16) / 255;
    return { r: v(0), g: v(2), b: v(4), alpha: h.length === 8 ? v(6) : 1 };
  }
  m = /^([a-z0-9-]+)\((.*)\)$/.exec(s);
  if (!m) return null;
  const fn = m[1];
  const args = splitArgs(m[2]);
  if (!args) return null;
  const { tokens: t } = args;
  const alpha = alphaOf(args.alphaTok);
  if (Number.isNaN(alpha)) return null;
  let out;
  if (fn === 'rgb' || fn === 'rgba') {
    // Legacy syntax carries alpha as a fourth comma-separated value.
    let alphaV = alpha;
    if (t.length === 4 && args.alphaTok === undefined) {
      alphaV = alphaOf(t[3]);
      if (Number.isNaN(alphaV)) return null;
    } else if (t.length !== 3) return null;
    const ch = t.slice(0, 3).map((x) => (/%$/.test(x) ? num(x, 1) : num(x, 1) / 255));
    if (ch.some(Number.isNaN)) return null;
    return { r: ch[0], g: ch[1], b: ch[2], alpha: alphaV };
  }
  if (fn === 'color') {
    if (t.length !== 4) return null;
    const space = t[0];
    const ch = t.slice(1).map((x) => num(x, 1));
    if (ch.some(Number.isNaN)) return null;
    if (space === 'srgb') out = ch;
    else if (space === 'display-p3') out = mul(XYZ_TO_SRGB, mul(P3_TO_XYZ, ch.map(toLinear))).map(toGamma);
    else return null;
    return { r: out[0], g: out[1], b: out[2], alpha };
  }
  if (fn === 'oklab') {
    if (t.length !== 3) return null;
    const L = num(t[0], 1), a = num(t[1], 0.4), b = num(t[2], 0.4);
    if ([L, a, b].some(Number.isNaN)) return null;
    out = oklabToSrgb(L, a, b);
    return { r: out[0], g: out[1], b: out[2], alpha };
  }
  if (fn === 'oklch') {
    if (t.length !== 3) return null;
    const L = num(t[0], 1), C = num(t[1], 0.4), H = hue(t[2]);
    if ([L, C, H].some(Number.isNaN)) return null;
    const rad = (H * Math.PI) / 180;
    out = oklabToSrgb(L, C * Math.cos(rad), C * Math.sin(rad));
    return { r: out[0], g: out[1], b: out[2], alpha };
  }
  return null;
}

const toHex = (rgb255) => '#' + rgb255.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('').toUpperCase();

function hexToRgb255(hex) {
  const c = parseColour(hex);
  return c ? [c.r * 255, c.g * 255, c.b * 255] : null;
}

/** Opaque sRGB hex (uppercase) of a CSS colour, alpha composited over `pageHex`. */
export function toOpaqueHex(css, pageHex) {
  const c = parseColour(css);
  if (!c) return null;
  const fg = [c.r, c.g, c.b].map((x) => Math.round(clamp01(x) * 255));
  if (c.alpha >= 1) return toHex(fg);
  const back = hexToRgb255(pageHex);
  if (!back) return null;
  return toHex(fg.map((v, i) => c.alpha * v + (1 - c.alpha) * back[i]));
}

// --- CIEDE2000 (Sharma, Wu & Dalal 2005) ------------------------------------
const D65 = [0.3127 / 0.329, 1, (1 - 0.3127 - 0.329) / 0.329];

function hexToLab(hex) {
  const c = hexToRgb255(hex);
  if (!c) throw new Error(`bad hex ${hex}`);
  const xyz = mul(SRGB_TO_XYZ, c.map((x) => toLinear(x / 255)));
  const e = 216 / 24389, k = 24389 / 27;
  const f = xyz.map((v, i) => {
    const r = v / D65[i];
    return r > e ? Math.cbrt(r) : (k * r + 16) / 116;
  });
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
}

const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
const hueDeg = (b, a) => (b === 0 && a === 0 ? 0 : (deg(Math.atan2(b, a)) + 360) % 360);

export function deltaE2000(hexA, hexB) {
  const [L1, a1, b1] = hexToLab(hexA);
  const [L2, a2, b2] = hexToLab(hexB);
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
  const Cbar7 = ((C1 + C2) / 2) ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 25 ** 7)));
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
  const h1p = hueDeg(b1, a1p), h2p = hueDeg(b2, a2p);
  const dLp = L2 - L1, dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(rad(dhp / 2));
  const Lbp = (L1 + L2) / 2, Cbp = (C1p + C2p) / 2;
  let hbp;
  if (C1p * C2p === 0) hbp = h1p + h2p;
  else if (Math.abs(h1p - h2p) <= 180) hbp = (h1p + h2p) / 2;
  else hbp = h1p + h2p < 360 ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2;
  const T = 1 - 0.17 * Math.cos(rad(hbp - 30)) + 0.24 * Math.cos(rad(2 * hbp)) + 0.32 * Math.cos(rad(3 * hbp + 6)) - 0.2 * Math.cos(rad(4 * hbp - 63));
  const dTheta = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbp - 50) ** 2) / Math.sqrt(20 + (Lbp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp;
  const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(rad(2 * dTheta)) * Rc;
  const l = dLp / Sl, c = dCp / Sc, h = dHp / Sh;
  return Math.sqrt(l * l + c * c + h * h + Rt * c * h);
}

/** Same colour when alpha agrees within 0.02 and ΔE2000 < 1 over the page. */
export function sameColour(a, b, pageHex) {
  const pa = parseColour(a), pb = parseColour(b);
  if (!pa || !pb) return false;
  if (Math.abs(pa.alpha - pb.alpha) > 0.02) return false;
  const ha = toOpaqueHex(a, pageHex), hb = toOpaqueHex(b, pageHex);
  return ha !== null && hb !== null && deltaE2000(ha, hb) < 1;
}
