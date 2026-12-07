/**
 * Scripts evaluated inside the page. They are plain JavaScript source, not
 * functions, so no build tool can inject helpers that do not exist in the
 * browser. Every measurement is deterministic: the same page at the same
 * viewport gives the same findings, in the same order.
 */

/** Shared helpers, prepended to each script. */
const PRELUDE = String.raw`
  const cssEscape = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  const sel = (el) => {
    if (!el || el.nodeType !== 1) return null;
    if (el.id && document.querySelectorAll('#' + cssEscape(el.id)).length === 1) return '#' + cssEscape(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 4) {
      let part = node.tagName.toLowerCase();
      if (node.id && document.querySelectorAll('#' + cssEscape(node.id)).length === 1) { parts.unshift('#' + cssEscape(node.id)); break; }
      const classes = Array.from(node.classList).filter((c) => /^[a-zA-Z_-][\w-]*$/.test(c) && c.length < 40).slice(0, 2);
      if (classes.length) part += '.' + classes.map(cssEscape).join('.');
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      if (node === document.body) break;
      node = parent;
    }
    return parts.join(' > ');
  };
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const visible = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' || Number(s.opacity) === 0) return false;
      if (n === document.body) break;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const ownText = (el) => {
    let t = '';
    for (const c of el.childNodes) if (c.nodeType === 3) t += c.nodeValue;
    return t.replace(/\s+/g, ' ').trim();
  };
  const textLeaves = (limit) => {
    const out = [];
    for (const el of document.body ? document.body.querySelectorAll('*') : []) {
      if (out.length >= limit) break;
      const tag = el.tagName.toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || el instanceof SVGElement) continue;
      if (ownText(el) && visible(el)) out.push(el);
    }
    return out;
  };
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const c2d = canvas.getContext('2d', { willReadFrequently: true });
  /** Any CSS color (including oklch, color(), named) to [r, g, b, a] in sRGB. */
  const rgba = (color) => {
    c2d.clearRect(0, 0, 1, 1);
    c2d.fillStyle = 'rgba(0, 0, 0, 0)';
    c2d.fillStyle = color;
    c2d.fillRect(0, 0, 1, 1);
    const d = c2d.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const blend = (top, bottom) => {
    const a = top[3] + bottom[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    return [0, 1, 2].map((i) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a).concat([a]);
  };
  const luminance = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  /** The opaque color behind an element, or null when an image or gradient is involved. */
  const backgroundOf = (el) => {
    const layers = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.backgroundImage && s.backgroundImage !== 'none') return null;
      const c = rgba(s.backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let out = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) out = blend(layers[i], out);
    return out;
  };
  const opacityOf = (el) => {
    let o = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
    return o;
  };
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
`;

export interface DiagnosticsOptions {
  /** Report text smaller than this (CSS px). */
  minFontPx: number;
  /** Check touch target size (WCAG 2.2 SC 2.5.8, 24×24 CSS px). */
  checkTargets: boolean;
  /** At most this many findings per kind are listed (all are counted). */
  maxPerKind: number;
}

export const DIAGNOSTICS_SCRIPT = String.raw`(options) => {
  ${PRELUDE}
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const findings = [];
  const counts = {};
  const add = (kind, severity, el, message, details) => {
    counts[kind] = (counts[kind] || 0) + 1;
    if (counts[kind] > options.maxPerKind) return;
    findings.push({ kind, severity, selector: el ? sel(el) : null, rect: el ? rectOf(el) : null, message, details: details || {} });
  };
  const all = Array.from(document.body ? document.body.querySelectorAll('*') : []);

  // Horizontal overflow: the page is wider than the viewport.
  const docWidth = document.documentElement.scrollWidth;
  if (docWidth > vw + 1) {
    const clippedByAncestor = (el) => {
      for (let n = el.parentElement; n && n !== document.documentElement; n = n.parentElement) {
        const ox = getComputedStyle(n).overflowX;
        if ((ox === 'hidden' || ox === 'clip' || ox === 'auto' || ox === 'scroll') && n.getBoundingClientRect().right <= vw + 1) return true;
      }
      return false;
    };
    const wide = new Set(all.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > vw + 1 && !clippedByAncestor(el); }));
    const outermost = Array.from(wide).filter((el) => !wide.has(el.parentElement));
    add('horizontal-overflow', 'error', outermost[0] || null,
      'The page is ' + docWidth + 'px wide in a ' + vw + 'px viewport, so it scrolls sideways.',
      { documentWidth: docWidth, viewportWidth: vw, elements: outermost.slice(0, 5).map(sel) });
  }

  const leaves = textLeaves(1500);

  // Clipped text: content cut off by overflow hidden/clip.
  for (const el of leaves) {
    const s = getComputedStyle(el);
    const clipsX = s.overflowX === 'hidden' || s.overflowX === 'clip';
    const clipsY = s.overflowY === 'hidden' || s.overflowY === 'clip';
    const overX = clipsX && el.scrollWidth > el.clientWidth + 1;
    const overY = clipsY && el.scrollHeight > el.clientHeight + 1;
    if (!overX && !overY) continue;
    const intended = s.textOverflow === 'ellipsis' || (s.webkitLineClamp && s.webkitLineClamp !== 'none');
    add('clipped-text', intended ? 'info' : 'warning', el,
      intended ? 'Text is truncated with an ellipsis or line clamp.' : 'Text is cut off: its content is larger than its box and overflow is hidden.',
      { text: ownText(el).slice(0, 80), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight });
  }

  // Overlapping text: two text boxes cover each other.
  const boxes = leaves.slice(0, 400).map((el) => ({ el, r: el.getBoundingClientRect() }));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (w <= 2 || h <= 2) continue;
      const smaller = Math.min(a.r.width * a.r.height, b.r.width * b.r.height);
      if (smaller > 0 && (w * h) / smaller > 0.25) {
        add('overlapping-text', 'warning', a.el, 'Text overlaps other text.', { other: sel(b.el), overlap: Math.round((w * h) / smaller * 100) + '%' });
      }
    }
  }

  // Broken images.
  for (const img of document.images) {
    if (!img.getAttribute('src') && !img.currentSrc) continue;
    if (img.loading === 'lazy' && !img.complete) continue;
    if (img.complete && img.naturalWidth === 0) add('broken-image', 'error', img, 'The image failed to load.', { src: img.currentSrc || img.getAttribute('src') });
  }

  // Missing text alternatives.
  for (const img of document.images) {
    if (!img.hasAttribute('alt') && img.getAttribute('role') !== 'presentation' && img.getAttribute('aria-hidden') !== 'true') {
      add('missing-alt', 'error', img, 'The image has no alt attribute (use alt="" if it is decorative).', { src: (img.currentSrc || img.getAttribute('src') || '').slice(0, 200) });
    }
  }

  // Controls without an accessible name.
  const labelledBy = (el) => (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)).filter(Boolean).map((n) => n.textContent.trim()).join(' ');
  const nameOf = (el) => {
    const aria = (el.getAttribute('aria-label') || '').trim() || labelledBy(el).trim();
    if (aria) return aria;
    if (el.labels && el.labels.length) return Array.from(el.labels).map((l) => l.textContent.trim()).join(' ');
    const text = (el.innerText || el.textContent || '').trim();
    if (text) return text;
    const img = el.querySelector('img[alt]:not([alt=""])');
    if (img) return img.getAttribute('alt');
    const svgTitle = el.querySelector('svg title');
    if (svgTitle && svgTitle.textContent.trim()) return svgTitle.textContent.trim();
    return (el.getAttribute('title') || '').trim();
  };
  for (const el of document.querySelectorAll('input, select, textarea')) {
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'hidden' || !visible(el)) continue;
    if (type === 'submit' || type === 'reset' || type === 'button') { if (!el.value && !nameOf(el)) add('unlabeled-control', 'error', el, 'The button has no text or label.'); continue; }
    if (!nameOf(el)) {
      const placeholder = (el.getAttribute('placeholder') || '').trim();
      add('unlabeled-control', placeholder ? 'warning' : 'error', el,
        placeholder ? 'The field is labeled only by its placeholder, which disappears while typing.' : 'The form field has no label.', { placeholder });
    }
  }
  for (const el of document.querySelectorAll('button, a[href], [role="button"], [role="link"], summary')) {
    if (!visible(el)) continue;
    if (!nameOf(el)) add('unlabeled-control', 'error', el, 'The ' + (el.tagName === 'A' ? 'link' : 'button') + ' has no accessible name.');
  }

  // Small text.
  let smallest = null;
  for (const el of leaves) {
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (size < options.minFontPx) {
      add('small-text', 'warning', el, 'Text is ' + size + 'px, below ' + options.minFontPx + 'px.', { fontSize: size, text: ownText(el).slice(0, 60) });
      if (smallest === null || size < smallest) smallest = size;
    }
  }

  // Touch targets (WCAG 2.2 SC 2.5.8). Inline links inside text are exempt.
  if (options.checkTargets) {
    for (const el of document.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], summary')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 24 && r.height >= 24) continue;
      if (el.tagName === 'A' && el.parentElement && ownText(el.parentElement).length > 0) continue;
      add('small-target', 'warning', el, 'The target is ' + Math.round(r.width) + '×' + Math.round(r.height) + 'px; touch targets should be at least 24×24px.', { width: Math.round(r.width), height: Math.round(r.height) });
    }
  }

  // Contrast (WCAG 2.2 SC 1.4.3). Text over images or gradients cannot be measured and is counted, not guessed.
  let unmeasured = 0;
  for (const el of leaves) {
    const s = getComputedStyle(el);
    const bg = backgroundOf(el);
    if (!bg) { unmeasured++; continue; }
    const fg = rgba(s.color);
    fg[3] *= opacityOf(el);
    const shown = blend(fg, bg);
    const ratio = contrast(shown, bg);
    const size = parseFloat(s.fontSize);
    const bold = Number(s.fontWeight) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    const required = large ? 3 : 4.5;
    if (ratio + 0.005 < required) {
      add('low-contrast', 'error', el, 'Contrast is ' + ratio.toFixed(2) + ':1; ' + (large ? 'large' : 'normal') + ' text needs ' + required + ':1.',
        { ratio: Math.round(ratio * 100) / 100, required, foreground: hex(shown), background: hex(bg), fontSize: size, text: ownText(el).slice(0, 60) });
    }
  }

  const order = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.kind.localeCompare(b.kind) || ((a.rect ? a.rect.y : 0) - (b.rect ? b.rect.y : 0)) || ((a.rect ? a.rect.x : 0) - (b.rect ? b.rect.x : 0)));
  return {
    viewport: { width: vw, height: vh },
    document: { width: docWidth, height: document.documentElement.scrollHeight, title: document.title, lang: document.documentElement.lang || null },
    findings,
    counts,
    textElements: leaves.length,
    contrastUnmeasured: unmeasured,
  };
}`;

/** Measurements for layout and consistency review: type scale, colors, spacing rhythm, alignment, structure. */
export const LAYOUT_SCRIPT = String.raw`(options) => {
  ${PRELUDE}
  const root = options.selector ? document.querySelector(options.selector) : document.body;
  if (!root) return { error: 'No element matches ' + options.selector };
  const leaves = textLeaves(3000).filter((el) => root.contains(el));
  const tally = (map, key, el) => { const e = map.get(key) || { count: 0, sample: sel(el) }; e.count++; map.set(key, e); };
  const type = new Map(), textColors = new Map(), backgrounds = new Map(), families = new Map();
  for (const el of leaves) {
    const s = getComputedStyle(el);
    tally(type, s.fontSize + ' / ' + s.fontWeight + ' / ' + s.lineHeight, el);
    tally(families, s.fontFamily, el);
    tally(textColors, hex(rgba(s.color)), el);
  }
  for (const el of root.querySelectorAll('*')) {
    const c = rgba(getComputedStyle(el).backgroundColor);
    if (c[3] > 0 && visible(el)) tally(backgrounds, hex(c) + (c[3] < 1 ? ' @' + c[3].toFixed(2) : ''), el);
  }
  const top = (map, n) => Array.from(map.entries()).sort((a, b) => b[1].count - a[1].count).slice(0, n).map(([value, e]) => ({ value, count: e.count, sample: e.sample }));

  // Vertical gaps between consecutive visible block siblings.
  const gaps = new Map();
  for (const parent of [root, ...root.querySelectorAll('*')]) {
    const kids = Array.from(parent.children).filter((k) => visible(k) && getComputedStyle(k).position !== 'absolute' && getComputedStyle(k).position !== 'fixed');
    for (let i = 1; i < kids.length; i++) {
      const a = kids[i - 1].getBoundingClientRect(), b = kids[i].getBoundingClientRect();
      const gap = Math.round(b.top - a.bottom);
      if (gap > 0 && gap < 400 && Math.abs(a.left - b.left) < 2) gaps.set(gap, (gaps.get(gap) || 0) + 1);
    }
  }
  // Left edges of text: many distinct edges usually mean inconsistent alignment.
  const edges = new Map();
  for (const el of leaves) { const x = Math.round(el.getBoundingClientRect().left); edges.set(x, (edges.get(x) || 0) + 1); }

  const outline = [];
  for (const el of root.querySelectorAll('header, nav, main, footer, aside, section, article, form, [role="banner"], [role="navigation"], [role="main"], [role="contentinfo"], h1, h2, h3, h4, h5, h6')) {
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const heading = /^h[1-6]$/.test(tag);
    outline.push({ tag, selector: sel(el), rect: rectOf(el), text: heading ? (el.textContent || '').trim().slice(0, 100) : undefined });
    if (outline.length >= 150) break;
  }
  const grids = [];
  for (const el of root.querySelectorAll('*')) {
    const s = getComputedStyle(el);
    if ((s.display === 'grid' || s.display === 'inline-grid' || s.display === 'flex' || s.display === 'inline-flex') && visible(el) && el.children.length > 1) {
      grids.push({ selector: sel(el), display: s.display, columns: s.gridTemplateColumns !== 'none' ? s.gridTemplateColumns : undefined, direction: s.display.includes('flex') ? s.flexDirection : undefined, gap: s.gap, children: el.children.length });
      if (grids.length >= 60) break;
    }
  }
  const sortedCounts = (m) => Array.from(m.entries()).sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count }));
  return {
    viewport: { width: document.documentElement.clientWidth, height: innerHeight },
    typeScale: top(type, 20),
    fontFamilies: top(families, 8),
    textColors: top(textColors, 16),
    backgrounds: top(backgrounds, 16),
    verticalGaps: sortedCounts(gaps).slice(0, 20),
    leftEdges: sortedCounts(edges).slice(0, 20),
    outline,
    layoutContainers: grids,
  };
}`;

/** Elements matching a selector, with the computed styles a designer looks at. */
export const INSPECT_SCRIPT = String.raw`(options) => {
  ${PRELUDE}
  let nodes;
  try { nodes = Array.from(document.querySelectorAll(options.selector)); } catch (e) { return { error: 'Invalid selector: ' + options.selector }; }
  const props = ['display', 'position', 'width', 'height', 'margin', 'padding', 'gap', 'flex-direction', 'justify-content', 'align-items',
    'grid-template-columns', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'color',
    'background-color', 'background-image', 'border', 'border-radius', 'box-shadow', 'opacity', 'z-index', 'overflow', 'transition'];
  return {
    total: nodes.length,
    elements: nodes.slice(0, options.limit).map((el) => {
      const s = getComputedStyle(el);
      const styles = {};
      for (const p of props) { const v = s.getPropertyValue(p); if (v && v !== 'none' && v !== 'normal' && v !== 'auto' && v !== '0px') styles[p] = v; }
      const attrs = {};
      for (const a of el.attributes) if (a.name === 'id' || a.name === 'class' || a.name === 'role' || a.name === 'href' || a.name === 'src' || a.name === 'alt' || a.name === 'type' || a.name.startsWith('aria-') || a.name.startsWith('data-')) attrs[a.name] = a.value.slice(0, 200);
      return { selector: sel(el), tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 200), attributes: attrs, rect: rectOf(el), visible: visible(el), styles, children: el.children.length };
    }),
  };
}`;
