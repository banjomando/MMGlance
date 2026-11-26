// Sequencer for scrolling names that are too long for their row.
//
// Only ONE row scrolls at a time. Each step is a small bitmap of just that
// row's name strip (a few KB), but scrolling every long row at once would
// multiply that by up to six, so rows take turns instead.
//
// Pure timing logic, no DOM: it hands back "what to draw next, and how long
// to wait first" and the caller does the drawing. Tested under Node.
//
// For each long row, in order:
//   rest state shown -> wait -> frame at offset 0 (drops the "…")
//   -> hold so the start can be read -> step left a few px per tick
//   -> hold at the end -> back to the rest state (the "restart")
// then the next long row, then around again.

export const SCROLL = {
  stepPx: 12,       // pixels per tick; a real device takes ~1s per strip write, so steps are bigger
  tickMs: 500,      // time between steps; each step is one small Bluetooth write
  holdStartMs: 1800, // pause on the start of the name before it moves
  holdEndMs: 1500,   // pause on the end of the name before it restarts
  itemGapMs: 700,    // pause between one row finishing and the next starting
  cycleGapMs: 2500,  // pause before the first row starts, each time around
};

function buildCycle(items, cfg) {
  const events = [];
  items.forEach((item, index) => {
    const max = Math.max(0, Math.ceil(item.maxOffset || 0));
    if (max === 0) return; // fits: nothing to scroll
    const offsets = [0];
    for (let o = cfg.stepPx; o < max; o += cfg.stepPx) offsets.push(o);
    offsets.push(max);

    offsets.forEach((offset, k) => {
      let delay = cfg.tickMs;
      if (k === 0) delay = events.length === 0 ? cfg.cycleGapMs : cfg.itemGapMs;
      else if (k === 1) delay = cfg.holdStartMs;
      events.push({ delay, type: 'frame', index, offset });
    });
    events.push({ delay: cfg.holdEndMs, type: 'rest', index, offset: 0 });
  });
  return events;
}

export class Marquee {
  // items: [{ maxOffset }] - one per scrollable row, in on-screen order.
  constructor(items, opts = {}) {
    this.cfg = { ...SCROLL, ...opts };
    this.events = buildCycle(items, this.cfg);
    this._i = 0;
    this.current = null; // the last event the caller reports as drawn
  }

  get active() {
    return this.events.length > 0;
  }

  // Next event, wrapping around forever. null when nothing needs scrolling.
  next() {
    if (!this.events.length) return null;
    const ev = this.events[this._i];
    this._i = (this._i + 1) % this.events.length;
    return ev;
  }

  // Caller reports what is currently on screen so a redraw can restore it.
  markDrawn(ev) {
    this.current = ev;
  }

  // Total time for one full pass, for tests and tuning.
  cycleMs() {
    return this.events.reduce((sum, e) => sum + e.delay, 0);
  }
}
