/**
 * Computed-style differ for the design-update-diff action. Zero-dependency.
 * A colour-only check missed real changes (abstract padding 25.5px -> 17px,
 * dark-mode heading sizes); this table catches them.
 */
import { sameColour } from './colour.mjs';

export const DEFAULT_ELEMENTS = [
  'body', 'h1', 'h2', 'h3', 'main p', 'main p a', 'code', 'pre',
  '.card, div.abstract, .callout', 'nav, #TOC',
];

// Longhands that mirror another colour property (currentcolor aliases).
const ALIAS_COLOURS = new Set([
  'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-block-start-color', 'border-block-end-color',
  'border-inline-start-color', 'border-inline-end-color',
  'caret-color', 'column-rule-color', 'row-rule-color', 'rule-color', 'outline-color',
  'text-decoration-color', 'text-emphasis-color',
  '-webkit-text-fill-color', '-webkit-text-stroke-color', '-webkit-text-emphasis-color',
]);

// Layout-derived: follow the box, not the stylesheet.
const LAYOUT = new Set([
  'grid-template-rows', 'grid-template-columns', 'top', 'left', 'right', 'bottom',
  'width', 'height', 'inline-size', 'block-size', 'transform-origin', 'perspective-origin',
]);

function ignored(prop) {
  return (
    ALIAS_COLOURS.has(prop) || LAYOUT.has(prop) || prop.startsWith('inset-') ||
    prop.startsWith('transition') || prop.startsWith('animation') || prop.startsWith('--') ||
    /^-webkit-text-.*color$/.test(prop)
  );
}

function same(prop, a, b, pageHex) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (/color$|^fill$|^stroke$/.test(prop) || /^(rgb|color|#|hsl|oklch|lab)/i.test(a)) {
    return sameColour(a, b, pageHex);
  }
  return false;
}

export function diffStyles(base, head, { pageHex } = {}) {
  const rows = [];
  const selectors = [...new Set([...Object.keys(base || {}), ...Object.keys(head || {})])];
  for (const selector of selectors) {
    const b = base?.[selector] ?? null;
    const h = head?.[selector] ?? null;
    if (!b && !h) continue;
    if (!b || !h) {
      rows.push({ selector, prop: '(element)', base: b ? 'present' : 'absent', head: h ? 'present' : 'absent' });
      continue;
    }
    const props = [...new Set([...Object.keys(b), ...Object.keys(h)])];
    for (const prop of props) {
      if (ignored(prop)) continue;
      if (!same(prop, b[prop], h[prop], pageHex)) {
        rows.push({ selector, prop, base: b[prop] ?? null, head: h[prop] ?? null });
      }
    }
  }
  return rows;
}
