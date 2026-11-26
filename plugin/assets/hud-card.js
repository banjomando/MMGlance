// Renders the glasses HUD as a 4-bit grayscale bitmap: a card of up to six
// "name ........ value unit" rows. Same pipeline Rock Bottom proved out on
// the glass preview: offscreen canvas -> GRAY_4 quantize -> nibble-pack ->
// display.updateImage().
//
// Wire format (GlassSDK/docs/HUD_PROTOCOL.md, channel 6 raw bitmap):
// x:u16 y:u16 width:u16 height:u16 stride:u16 pixels... - two pixels per
// byte, HIGH nibble = left/even pixel, 0 = black, 15 = white, no object id.
//
// Size: a full 600x350 frame is ~105,000 bytes, over the ~81,901-byte
// application-message cap, and no LZ4 encoder is bundled. 528x308 =
// 81,312 bytes fits with ~590 to spare, centered in the 600x350 panel.

export const CARD = { width: 528, height: 308, x: 36, y: 21 };
export const ROWS_PER_PAGE = 6;

// GRAY_4 has 16 levels and 255/15 = 17 exactly, so level*17 survives
// quantization with zero rounding error. Pick colors by level, not by eye in
// RGB: two colors that look different at 8 bits can land on adjacent levels.
export function gray(level) {
  const v = level * 17;
  return `rgb(${v},${v},${v})`;
}
const LEVEL = {
  black: 0,
  grid: 5,
  rule: 4,
  stale: 7,
  divider: 8,
  border: 11,
  unit: 11,
  name: 12,
  accent: 13,
  value: 15,
};

// RGBA bytes -> packed GRAY_4. Exported so the exact bit layout can be tested
// without a canvas.
export function packGray4(rgba, w, h) {
  const pixelCount = w * h;
  const packed = new Uint8Array(Math.ceil(pixelCount / 2));
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const lum = rgba[o] * 0.299 + rgba[o + 1] * 0.587 + rgba[o + 2] * 0.114;
    const level = Math.min(15, Math.round((lum / 255) * 15));
    const b = i >> 1;
    if ((i & 1) === 0) packed[b] = (packed[b] & 0x0f) | (level << 4);
    else packed[b] = (packed[b] & 0xf0) | level;
  }
  return packed;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

let canvas = null;
let ctx = null;
function getContext() {
  if (!ctx) {
    canvas = document.createElement('canvas');
    canvas.width = CARD.width;
    canvas.height = CARD.height;
    ctx = canvas.getContext('2d', { willReadFrequently: true });
  }
  return ctx;
}

let fontsReady = null;
function ensureFonts() {
  if (!fontsReady) {
    fontsReady = Promise.all([
      document.fonts.load('700 22px "Space Mono"'),
      document.fonts.load('400 16px "Space Mono"'),
    ]).catch((err) => console.warn('Space Mono failed to load, using fallback font:', err));
  }
  return fontsReady;
}

function wrapLines(c, text, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (line && c.measureText(test).width > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Rest state for a name that doesn't fit: its start plus "…". The marquee
// (see marquee.js) scrolls the full name; this is what shows between turns.
function fitHead(c, text, maxWidth) {
  if (c.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && c.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

function toBitmap(packed, x, y, w, h) {
  return {
    x: CARD.x + x,
    y: CARD.y + y,
    width: w,
    height: h,
    stride: Math.ceil(w / 2),
    dataBase64: bytesToBase64(packed),
  };
}

// A scrollable name strip: the card's own pixels under the name (captured
// before any text is drawn there) plus a function that redraws the name at a
// given horizontal offset onto them. Each frame is only a few KB, versus
// ~81KB for the whole card, which is what makes scrolling affordable.
function makeScroller({ index, text, region, baseline, font, fillStyle, baseCrop, restCrop }) {
  const sc = document.createElement('canvas');
  sc.width = region.w;
  sc.height = region.h;
  const sctx = sc.getContext('2d', { willReadFrequently: true });
  sctx.textBaseline = 'alphabetic';
  sctx.textAlign = 'left';
  sctx.font = font;
  const textW = sctx.measureText(text).width;
  return {
    index,
    key: text,
    // +6 so the last character clears the edge instead of touching it
    maxOffset: Math.max(0, Math.ceil(textW - region.w) + 6),
    rest: toBitmap(packGray4(restCrop.data, region.w, region.h), region.x, region.y, region.w, region.h),
    frame(offset) {
      sctx.putImageData(baseCrop, 0, 0);
      sctx.font = font;
      sctx.fillStyle = fillStyle;
      sctx.fillText(text, -offset, baseline - region.y);
      const { data } = sctx.getImageData(0, 0, region.w, region.h);
      return toBitmap(packGray4(data, region.w, region.h), region.x, region.y, region.w, region.h);
    },
  };
}

// Row sizing adapts to how many readings are on the page: a few sensors get
// big, glanceable rows; a full page of six stays compact. Pure, so it can be
// tested without a canvas.
const AREA_TOP = 62;
const AREA_BOTTOM = 288;
export function rowMetrics(n) {
  const count = Math.max(1, Math.min(n, ROWS_PER_PAGE));
  const avail = AREA_BOTTOM - AREA_TOP;
  const rowH = Math.max(36, Math.min(64, Math.floor(avail / count)));
  const offset = Math.floor((avail - rowH * count) / 2); // center short lists
  let valuePx = 22, namePx = 16, unitPx = 14;
  if (rowH >= 56) { valuePx = 34; namePx = 18; unitPx = 16; }
  else if (rowH >= 46) { valuePx = 28; namePx = 17; unitPx = 15; }
  else if (rowH >= 40) { valuePx = 24; namePx = 16; unitPx = 14; }
  return { count, rowH, offset, top: AREA_TOP + offset, valuePx, namePx, unitPx };
}

function drawBackground(c, w, h) {
  c.fillStyle = gray(LEVEL.black);
  c.fillRect(0, 0, w, h);

  // Quiet dot grid: reads as "instrument panel" rather than texture. Level 5
  // so that after the 60% black plate below it still lands on a distinct
  // level (2) instead of dithering between 1 and 0.
  c.fillStyle = gray(LEVEL.grid);
  for (let gy = 14; gy < h - 8; gy += 16) {
    for (let gx = 14; gx < w - 8; gx += 16) c.fillRect(gx, gy, 2, 2);
  }

  c.strokeStyle = gray(LEVEL.border);
  c.lineWidth = 3;
  c.beginPath();
  if (c.roundRect) c.roundRect(6, 6, w - 12, h - 12, 8);
  else c.rect(6, 6, w - 12, h - 12);
  c.stroke();

  // Near-black plate behind all text so legibility doesn't depend on where
  // the glow lands underneath (learned the hard way: text drawn straight on
  // the texture washed out once everything was flattened to 16 levels).
  c.fillStyle = 'rgba(0,0,0,0.6)';
  c.beginPath();
  if (c.roundRect) c.roundRect(12, 20, w - 24, h - 34, 6);
  else c.rect(12, 20, w - 24, h - 34);
  c.fill();
}

const STATUS_LABEL = {
  connected: 'LIVE',
  connecting: 'CONNECTING',
  authenticating: 'CONNECTING',
  reconnecting: 'RECONNECTING',
  auth_failed: 'AUTH FAILED',
  error: 'ERROR',
  closed: 'OFFLINE',
  idle: 'OFFLINE',
};

// rows: [{ name, value, unit, stale }]   message: shown instead of rows
export async function renderCard({ title, status, page, pages, rows, message }) {
  await ensureFonts();
  const c = getContext();
  const { width: w, height: h } = CARD;
  const padX = 20;

  drawBackground(c, w, h);
  c.textBaseline = 'alphabetic';

  // --- header: title left, status right, page dots between
  let y = 36;
  c.fillStyle = gray(LEVEL.value);
  c.font = '700 20px "Space Mono", monospace';
  c.textAlign = 'left';
  if ('letterSpacing' in c) c.letterSpacing = '3px';
  c.fillText(title, padX, y);
  const titleW = c.measureText(title).width;
  if ('letterSpacing' in c) c.letterSpacing = '0px';

  const live = status === 'connected';
  const label = STATUS_LABEL[status] || 'OFFLINE';
  c.font = '700 13px "Space Mono", monospace';
  c.textAlign = 'right';
  c.fillStyle = gray(live ? LEVEL.accent : LEVEL.stale);
  c.fillText(label, w - padX, y);
  const labelW = c.measureText(label).width;
  const statusDotX = w - padX - labelW - 12;
  c.beginPath();
  c.arc(statusDotX, y - 5, 5, 0, Math.PI * 2);
  if (live) c.fill();
  else {
    // hollow when not live: state stays readable without relying on tone
    c.strokeStyle = gray(LEVEL.stale);
    c.lineWidth = 2;
    c.stroke();
  }

  if (pages > 1) {
    // Pagination dots: filled = this page. Falls back to "n/N" past 8 pages.
    if (pages <= 8) {
      const gap = 13;
      let dx = statusDotX - 34; // clear gap so the page dots don't merge with the status dot
      for (let i = pages - 1; i >= 0; i--) {
        c.beginPath();
        c.arc(dx, y - 5, 3.5, 0, Math.PI * 2);
        if (i === page) {
          c.fillStyle = gray(LEVEL.value);
          c.fill();
        } else {
          c.strokeStyle = gray(LEVEL.stale);
          c.lineWidth = 1.5;
          c.stroke();
        }
        dx -= gap;
      }
    } else {
      c.font = '700 13px "Space Mono", monospace';
      c.fillStyle = gray(LEVEL.stale);
      c.fillText(`${page + 1}/${pages}`, statusDotX - 20, y);
    }
  }

  y += 12;
  c.strokeStyle = gray(LEVEL.divider);
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(padX, y);
  c.lineTo(w - padX, y);
  c.stroke();
  // Bright segment under the title, like a selected tab.
  c.fillStyle = gray(LEVEL.accent);
  c.fillRect(padX, y - 1, titleW, 3);

  c.textAlign = 'left';
  const top = y + 14;

  const scrollers = [];
  if (message || !rows || rows.length === 0) {
    c.font = '400 16px "Space Mono", monospace';
    c.fillStyle = gray(LEVEL.name);
    let my = top + 24;
    for (const para of (message || 'Nothing to show yet.').split('\n')) {
      for (const line of wrapLines(c, para, w - padX * 2)) {
        c.fillText(line, padX, my);
        my += 22;
      }
      my += 8;
    }
  } else {
    const visible = rows.slice(0, ROWS_PER_PAGE);
    const m = rowMetrics(visible.length);
    visible.forEach((row, i) => {
      const center = m.top + i * m.rowH + m.rowH / 2;
      const base = Math.round(center + m.valuePx * 0.36);

      // measure value + unit first: the name gets whatever width is left
      c.font = `700 ${m.valuePx}px "Space Mono", monospace`;
      const valueW = c.measureText(row.value).width;
      c.font = `400 ${m.unitPx}px "Space Mono", monospace`;
      const unitW = row.unit ? c.measureText(row.unit).width + 6 : 0;
      const rightEdge = w - padX;
      const blockLeft = rightEdge - valueW - unitW;

      if (row.active) {
        // Attention state (door open, motion, leak): inverted pill.
        const ph = m.valuePx + 12;
        c.fillStyle = gray(14);
        c.beginPath();
        if (c.roundRect) c.roundRect(blockLeft - 10, center - ph / 2, rightEdge - blockLeft + 16, ph, 6);
        else c.rect(blockLeft - 10, center - ph / 2, rightEdge - blockLeft + 16, ph);
        c.fill();
      }

      c.textAlign = 'right';
      if (row.unit) {
        c.font = `400 ${m.unitPx}px "Space Mono", monospace`;
        c.fillStyle = gray(row.active ? LEVEL.black : LEVEL.unit);
        c.fillText(row.unit, rightEdge, base);
      }
      c.font = `700 ${m.valuePx}px "Space Mono", monospace`;
      c.fillStyle = gray(row.active ? LEVEL.black : row.stale ? LEVEL.stale : LEVEL.value);
      c.fillText(row.value, rightEdge - unitW, base);

      c.textAlign = 'left';
      const nameFont = `400 ${m.namePx}px "Space Mono", monospace`;
      c.font = nameFont;
      c.fillStyle = gray(LEVEL.name);
      const nameMax = blockLeft - padX - (row.active ? 24 : 14);
      if (c.measureText(row.name).width <= nameMax) {
        c.fillText(row.name, padX, base);
      } else {
        // Too long: draw its start + "…" now, and hand back a scroller. The
        // strip's x and width are kept even, so the packed rows stay byte-aligned.
        const rowTop = m.top + i * m.rowH;
        // Only as tall as the glyphs (ascent above the baseline, descenders
        // below), clamped inside the row so separators are never overwritten.
        const y0 = Math.max(rowTop + 2, base - m.namePx - 2);
        const y1 = Math.min(rowTop + m.rowH - 2, base + Math.ceil(m.namePx * 0.4) + 2);
        const region = { x: padX, y: y0, w: Math.floor(nameMax / 2) * 2, h: y1 - y0 };
        const baseCrop = c.getImageData(region.x, region.y, region.w, region.h);
        c.fillText(fitHead(c, row.name, nameMax), padX, base);
        const restCrop = c.getImageData(region.x, region.y, region.w, region.h);
        scrollers.push(makeScroller({
          index: i, text: row.name, region, baseline: base,
          font: nameFont, fillStyle: gray(LEVEL.name), baseCrop, restCrop,
        }));
      }

      if (i < visible.length - 1) {
        c.strokeStyle = gray(LEVEL.rule);
        c.lineWidth = 1;
        c.beginPath();
        c.moveTo(padX, m.top + (i + 1) * m.rowH + 0.5);
        c.lineTo(w - padX, m.top + (i + 1) * m.rowH + 0.5);
        c.stroke();
      }
    });
  }

  const { data } = c.getImageData(0, 0, w, h);
  const packed = packGray4(data, w, h);
  return {
    x: CARD.x,
    y: CARD.y,
    width: w,
    height: h,
    stride: Math.ceil(w / 2), // minimum stride per the protocol doc
    dataBase64: bytesToBase64(packed),
    scrollers,
  };
}
