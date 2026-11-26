import { createGMPlugin } from '../vendor/gm-plugin-web-sdk.esm.js';
import { HAClient } from './ha-client.js';
import { displayName, formatValue, chunk } from './format.js';
import { renderCard, ROWS_PER_PAGE } from './hud-card.js';
import { Marquee } from './marquee.js';
import { buildTree, moveItem } from './grouping.js';
import { ACTION_LIMIT, isActionable, actionFor, actionValue, actionDoneText } from './actions.js';

const $ = (id) => document.getElementById(id);
const urlEl = $('url');
const tokenEl = $('token');
const connectBtn = $('connectBtn');
const msgEl = $('msg');
const dotEl = $('dot');
const statusTextEl = $('statusText');
const pickerEl = $('pickerSection');
const searchEl = $('search');
const pinnedEl = $('pinned');
const pinInfoEl = $('pinInfo');
const treeEl = $('tree');
const treeInfoEl = $('treeInfo');
const grpHintEl = $('grpHint');
const rotateEl = $('rotate');
const actListEl = $('actList');
const actInfoEl = $('actInfo');
const actSearchEl = $('actSearch');
const actResultsEl = $('actResults');

// On-screen diagnostics: the phone has no console, so key events are shown in
// the Diagnostics box at the bottom of the page.
let diagCount = 0;
function diag(msg) {
  console.log('[diag]', msg);
  try {
    if (window.__diagPut && diagCount < 80) { diagCount += 1; window.__diagPut(msg); }
  } catch { /* diagnostics must never break the plugin */ }
}

const HUD_TITLE = 'GLANCE';
const HUD_MIN_GAP_MS = 2000; // each frame is ~81KB over Bluetooth - don't flood it
const GROUP_ROW_LIMIT = 100; // rows drawn per group before asking for a search

// --- persisted config ----------------------------------------------------
const KEY_URL = 'ha.url';
const KEY_TOKEN = 'ha.token';
const KEY_ENTITIES = 'ha.entities';
const KEY_ACTIONS = 'ha.actions'; // entities the glasses can trigger
const KEY_ROTATE = 'ha.rotate'; // seconds between auto page flips; 0 = off
const DEFAULT_ROTATE_S = 8;
const config = { url: '', token: '', entities: [], actions: [], rotate: DEFAULT_ROTATE_S };

// gm.storage.get() resolves to {"value": ...}, not a bare value.
function unwrap(stored) {
  if (stored && typeof stored === 'object' && 'value' in stored) return stored.value;
  return stored;
}

async function loadConfig(gm) {
  const read = async (key) => {
    try { return unwrap(await gm.storage.get(key)); } catch { return null; }
  };
  config.url = (await read(KEY_URL)) || '';
  config.token = (await read(KEY_TOKEN)) || '';
  const rotRaw = await read(KEY_ROTATE);
  const rot = rotRaw === null || rotRaw === undefined || rotRaw === '' ? NaN : Number(rotRaw);
  config.rotate = Number.isFinite(rot) && rot >= 0 ? rot : DEFAULT_ROTATE_S;
  try {
    const raw = await read(KEY_ENTITIES);
    const parsed = raw ? JSON.parse(raw) : [];
    config.entities = Array.isArray(parsed) ? parsed.filter((e) => typeof e === 'string') : [];
  } catch {
    config.entities = [];
  }
  try {
    const raw = await read(KEY_ACTIONS);
    const parsed = raw ? JSON.parse(raw) : [];
    config.actions = Array.isArray(parsed) ? parsed.filter(isActionable).slice(0, ACTION_LIMIT) : [];
  } catch {
    config.actions = [];
  }
}

function save(gm, key, value) {
  return gm.storage.set(key, value).catch((err) => console.warn(`Could not save ${key}:`, err));
}

// --- glasses HUD ---------------------------------------------------------
// `display` is optional: with no glasses paired the phone UI still works.
let hudReady = false;
const HUD_ID = 1; // host has one implicit page and ignores ids

// The glasses-side plugin may not be running yet when this page starts: the
// host answers display.createPage with CAPABILITY_UNAVAILABLE ("device plugin
// is not ready for this runtime generation"). That is temporary, so keep
// retrying instead of giving up for the whole session.
let hudRetryTimer = null;
let hudAttempts = 0;

async function trySetupHud(gm) {
  hudAttempts += 1;
  try {
    const caps = await gm.runtime.getCapabilities();
    if (hudAttempts === 1) diag('capabilities: ' + JSON.stringify(caps));
    if (!caps || !caps.display) {
      if (hudAttempts === 1) diag('no display capability - glasses output off (is display granted, and glasses connected?)');
      return false;
    }
    const created = await gm.display.createPage(); // resolves {"created":true}; no id comes back
    diag(`createPage ok (attempt ${hudAttempts}): ` + JSON.stringify(created));
    hudReady = true;
    // The card is smaller than the 600x350 panel and neither updateText nor
    // updateImage clears outside its own rectangle, so blank the whole
    // surface once before the first draw.
    await gm.display.updateText({
      id: HUD_ID, x: 0, y: 0, width: 600, height: 350, border: 0, radius: 0, text: ' ', // the device rejects an empty string
    }).catch((err) => { console.warn('HUD clear failed (non-fatal):', err); diag('HUD clear failed (non-fatal): ' + (err && (err.reason || err.message))); });
    return true;
  } catch (err) {
    const why = (err && (err.code ? err.code + ': ' : '')) + (err && (err.reason || err.message) ? (err.reason || err.message) : JSON.stringify(err));
    if (hudAttempts <= 3 || hudAttempts % 10 === 0) diag(`HUD not ready (attempt ${hudAttempts}): ${why}`);
    return false;
  }
}

function setupHud(gm) {
  clearTimeout(hudRetryTimer);
  hudRetryTimer = null;
  return trySetupHud(gm).then((ok) => {
    if (ok) { requestHud({ immediate: true }); return; }
    const delay = Math.min(15000, 1000 * 2 ** Math.min(hudAttempts - 1, 4)); // 1,2,4,8,15,15...
    hudRetryTimer = setTimeout(() => setupHud(gm), delay);
  });
}

let page = 0;
let client = null;

function statusMessage() {
  const s = client ? client.status : 'idle';
  if (s === 'auth_failed') return 'Home Assistant rejected the access token. Open the phone app to enter a new one.';
  if (s === 'error') return `Connection problem: ${client.statusDetail || 'unknown error'}.`;
  if (!config.url || !config.token) return 'Open the phone app to connect to Home Assistant.';
  if (s === 'connected') return 'Open the phone app and pick the sensors to show here.';
  return 'Connecting to Home Assistant...';
}

// --- glasses modes -------------------------------------------------------
// 'sensors' is the normal page view. Double-click opens 'actions', a small
// menu: single-click moves the highlight, double-click runs the highlighted
// row ("Back" leaves). It closes itself after a few idle seconds. A long
// press is never used - that is the system's exit gesture.
const ACTION_IDLE_MS = 8000;
const ACTION_RESULT_MS = 2500;
let mode = 'sensors';
let actionIdx = 0;
let actionMsg = '';
let actionBusy = false;
let modeTimer = null;

function buildActionModel() {
  const status = client ? client.status : 'idle';
  const states = client ? client.states : new Map();
  if (actionMsg) return { title: 'ACTIONS', status, page: 0, pages: 1, rows: [], message: actionMsg };
  const rows = config.actions.map((id, i) => {
    const st = states.get(id);
    return { name: displayName(id, st), value: actionValue(id, st), unit: '', stale: false, active: i === actionIdx };
  });
  rows.push({ name: 'Back', value: '', unit: '', stale: false, active: actionIdx === config.actions.length });
  return { title: 'ACTIONS', status, page: 0, pages: 1, rows, message: '' };
}

function buildModel() {
  if (mode === 'actions') return buildActionModel();
  const status = client ? client.status : 'idle';
  const states = client ? client.states : new Map();
  const ids = config.entities;
  const pages = Math.max(1, Math.ceil(ids.length / ROWS_PER_PAGE));
  if (page >= pages) page = pages - 1;

  if (ids.length === 0) {
    return { title: HUD_TITLE, status, page: 0, pages: 1, rows: [], message: statusMessage() };
  }
  const rows = chunk(ids, ROWS_PER_PAGE)[page].map((id) => {
    const st = states.get(id);
    const { value, unit, stale, active } = formatValue(id, st);
    return { name: displayName(id, st), value, unit, stale, active: !!active };
  });
  const dead = status === 'auth_failed' || status === 'error';
  return { title: HUD_TITLE, status, page, pages, rows, message: dead ? statusMessage() : '' };
}

function textFallback(model) {
  const lines = model.message
    ? [model.message]
    : model.rows.map((r) => `${r.name}: ${r.value}${r.unit ? ' ' + r.unit : ''}`);
  return `[ ${model.title} ]${model.pages > 1 ? `  ${model.page + 1}/${model.pages}` : ''}\n${'='.repeat(44)}\n${lines.join('\n')}`;
}

let gmRef = null;

let sendCount = 0;
function sendBitmap(bmp) {
  const n = ++sendCount;
  return gmRef.display.updateImage({
    x: bmp.x, y: bmp.y, width: bmp.width, height: bmp.height,
    stride: bmp.stride, dataBase64: bmp.dataBase64,
  }).then((res) => {
    if (n <= 3) diag(`updateImage #${n} ${bmp.width}x${bmp.height} ok: ${JSON.stringify(res)}`);
    return res;
  }, (err) => {
    diag(`updateImage #${n} ${bmp.width}x${bmp.height} FAILED: ${err && err.message ? err.message : JSON.stringify(err)}`);
    throw err;
  });
}

// --- scrolling long names ------------------------------------------------
// Names too long for their row show their start plus "...", and take turns
// scrolling to the end and restarting (see marquee.js). Each step writes only
// that row's name strip, a few KB, not the whole 81KB card.
//
// A full redraw (a value changed, page flipped) wipes the strips back to
// their resting state. If the same rows are still on screen the scroll
// carries on from where it was instead of restarting, otherwise a sensor
// that updates every few seconds would never let a name finish scrolling.
let marquee = null;
let marqueeTimer = null;
let marqueeSig = '';
let scrollers = [];

function stopMarquee() {
  clearTimeout(marqueeTimer);
  marqueeTimer = null;
  marquee = null;
  marqueeSig = '';
  scrollers = [];
}

function scrollerSignature(list) {
  return JSON.stringify(list.map((sc) => [sc.index, sc.key, sc.maxOffset]));
}

async function adoptScrollers(list) {
  const sig = scrollerSignature(list);
  scrollers = list;
  if (list.length === 0) { stopMarquee(); return; }
  if (marquee && sig === marqueeSig) {
    // Same rows: keep the schedule, put the strip back where it was.
    const cur = marquee.current;
    if (cur && cur.type === 'frame' && scrollers[cur.index]) {
      await sendBitmap(scrollers[cur.index].frame(cur.offset)).catch(() => {});
    }
    return;
  }
  clearTimeout(marqueeTimer);
  marqueeSig = sig;
  marquee = new Marquee(list.map((sc) => ({ maxOffset: sc.maxOffset })));
  scheduleMarquee(marquee);
}

function scheduleMarquee(m, pending = null) {
  const ev = pending || m.next();
  if (!ev) return;
  marqueeTimer = setTimeout(async () => {
    if (m !== marquee) return; // superseded by a different set of rows
    if (hudBusy) { scheduleMarquee(m, { ...ev, delay: 80 }); return; } // retry, don't drop
    const sc = scrollers[ev.index];
    if (!sc) { scheduleMarquee(m); return; }
    hudBusy = true;
    try {
      await sendBitmap(ev.type === 'rest' ? sc.rest : sc.frame(ev.offset));
      m.markDrawn(ev);
    } catch (err) {
      console.warn('Name scroll write failed - scrolling off for now:', err);
      hudBusy = false;
      stopMarquee();
      return;
    }
    hudBusy = false;
    if (hudDirty) requestHud();
    if (m === marquee) scheduleMarquee(m);
  }, ev.delay);
}

// A failed bitmap write must not switch the bitmap HUD off for the rest of the
// session. On a real phone the write times out whenever the app is in the
// background or the Bluetooth link stalls, and that is temporary. So a failure
// shows the text HUD for now and the bitmap is tried again after a cooldown.
let bitmapRetryAt = 0;
let bitmapFailStreak = 0;
let bitmapRetryTimer = null;

function noteBitmapFailure(err) {
  bitmapFailStreak += 1;
  const msg = String((err && (err.reason || err.message)) || err);
  const transient = (err && err.code === 'TIMEOUT') || /time.?out/i.test(msg);
  const cooldown = transient ? 8000 : Math.min(60000, 10000 * bitmapFailStreak);
  bitmapRetryAt = Date.now() + cooldown;
  diag(`bitmap HUD failed (${transient ? 'transient' : 'other'}, streak ${bitmapFailStreak}): ${msg}; text HUD for ${cooldown / 1000}s, then retry`);
  clearTimeout(bitmapRetryTimer);
  bitmapRetryTimer = setTimeout(() => requestHud({ immediate: true }), cooldown + 50);
}

async function renderHud() {
  if (!hudReady || !gmRef) return;
  const model = buildModel();

  if (Date.now() >= bitmapRetryAt) {
    try {
      const bmp = await renderCard(model);
      await sendBitmap(bmp);
      if (bitmapFailStreak > 0) diag('bitmap HUD recovered');
      bitmapFailStreak = 0;
      // Scroll bookkeeping must never be able to flag the bitmap path as failed.
      await adoptScrollers(bmp.scrollers || []).catch((err) => console.warn('Name scrolling unavailable:', err));
      return;
    } catch (err) {
      console.warn('HUD bitmap write failed:', err);
      noteBitmapFailure(err);
    }
  }
  stopMarquee(); // text fallback has no strips to scroll
  try {
    await gmRef.display.updateText({
      id: HUD_ID, x: 16, y: 16, width: 568, height: 318, border: 1, radius: 6,
      text: textFallback(model),
    });
  } catch (err) {
    console.warn('HUD update failed:', err);
    diag('text HUD update failed: ' + (err && (err.reason || err.message)));
  }
}

// Coalesce bursts of updates into at most one frame per HUD_MIN_GAP_MS.
let hudTimer = null;
let hudBusy = false;
let hudDirty = false;
let hudLastSent = 0;

function requestHud({ immediate = false } = {}) {
  hudDirty = true;
  if (hudBusy) return; // the in-flight render re-queues itself when done
  if (immediate) { flushHud(); return; }
  if (hudTimer) return;
  const wait = Math.max(0, HUD_MIN_GAP_MS - (Date.now() - hudLastSent));
  hudTimer = setTimeout(flushHud, wait);
}

async function flushHud() {
  clearTimeout(hudTimer);
  hudTimer = null;
  hudBusy = true;
  hudDirty = false;
  try {
    await renderHud();
  } finally {
    hudBusy = false;
    hudLastSent = Date.now();
    if (hudDirty) requestHud();
  }
}

function armModeTimer(ms = ACTION_IDLE_MS) {
  clearTimeout(modeTimer);
  modeTimer = setTimeout(exitActions, ms);
}

function enterActions() {
  if (!config.actions.length || !client || client.status !== 'connected') return;
  mode = 'actions';
  actionIdx = 0;
  actionMsg = '';
  armModeTimer();
  requestHud({ immediate: true });
}

function exitActions() {
  clearTimeout(modeTimer);
  modeTimer = null;
  mode = 'sensors';
  actionMsg = '';
  actionBusy = false;
  armRotate();
  requestHud({ immediate: true });
}

async function runAction() {
  const id = config.actions[actionIdx];
  if (!id) { exitActions(); return; } // "Back"
  const spec = actionFor(id);
  if (!spec || !client || actionBusy) return;
  actionBusy = true;
  const name = displayName(id, client.states.get(id));
  try {
    await client.callService(spec.domain, spec.service, id);
    actionMsg = `${name}\n${actionDoneText(id)}`;
  } catch (err) {
    actionMsg = `${name}\nFailed: ${err.message}`;
  }
  armModeTimer(ACTION_RESULT_MS);
  requestHud({ immediate: true });
}

function onGlassesButton(ev) {
  diag('button event: ' + JSON.stringify(ev));
  const action = String((ev && ev.action) || '').toLowerCase();
  if (action === 'single') {
    if (actionBusy) return;
    if (mode === 'actions') {
      if (actionMsg) return;
      actionIdx = (actionIdx + 1) % (config.actions.length + 1);
      armModeTimer();
    } else {
      page = (page + 1) % pageCount();
      armRotate(); // restart the countdown from this press
    }
    requestHud({ immediate: true });
  } else if (action === 'double') {
    if (mode === 'actions') { if (!actionMsg) runAction(); } else enterActions();
  }
  // 'long' (and anything unknown) is ignored on purpose: long press exits the plugin.
}

// --- auto page flip ------------------------------------------------------
// With more than one page of sensors the HUD advances on its own. Each flip
// is one frame, so it stays within the same frame budget as everything else.
// Pressing the glasses button flips immediately and restarts the countdown,
// so you never get yanked off a page you just chose.
let rotateTimer = null;

function pageCount() {
  return Math.max(1, Math.ceil(config.entities.length / ROWS_PER_PAGE));
}

function armRotate() {
  clearTimeout(rotateTimer);
  rotateTimer = null;
  if (!(config.rotate > 0) || pageCount() < 2) return;
  rotateTimer = setTimeout(() => {
    if (mode === 'actions') { armRotate(); return; }
    page = (page + 1) % pageCount();
    requestHud({ immediate: true });
    armRotate();
  }, config.rotate * 1000);
}

// --- phone UI ------------------------------------------------------------
function setStatusUi(status, detail) {
  const map = {
    connected: ['live', 'connected'],
    connecting: ['warn', 'connecting...'],
    authenticating: ['warn', 'connecting...'],
    reconnecting: ['warn', 'reconnecting...'],
    auth_failed: ['bad', 'token rejected'],
    error: ['bad', 'error'],
    closed: ['', 'not connected'],
    idle: ['', 'not connected'],
  };
  const [cls, text] = map[status] || ['', status];
  dotEl.className = cls;
  statusTextEl.textContent = text;
  pickerEl.hidden = status !== 'connected' && !(client && client.states.size > 0);
  if (status === 'auth_failed') setMsg(detail || 'Token rejected', true);
  else if (status === 'error') setMsg(detail || 'Connection error', true);
  else if (status === 'connected') setMsg('');
  connectBtn.disabled = status === 'connecting' || status === 'authenticating';
}

function setMsg(text, bad = false) {
  msgEl.textContent = text;
  msgEl.className = bad ? 'bad' : '';
}

// --- entity picker -------------------------------------------------------
// Top: the "On your glasses" list, in glasses order, with move/remove.
// Below: every entity grouped Area -> Device (or by type when the token can't
// read Home Assistant's registries), collapsed until opened.
const openGroups = new Set();
const GROUP_LIMIT_NOTE = 'More than shown - search to narrow down.';

function valueText(id) {
  const st = client ? client.states.get(id) : null;
  if (!st) return '';
  const f = formatValue(id, st);
  return f.stale ? '' : `${f.value}${f.unit ? ' ' + f.unit : ''}`;
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text; // remote strings only ever go in via textContent
  return n;
}

function saveEntities(gm) {
  save(gm, KEY_ENTITIES, JSON.stringify(config.entities));
  armRotate();
  requestHud();
}

function renderPinned(gm) {
  const ids = config.entities;
  pinnedEl.textContent = '';
  const pages = pageCount();
  pinInfoEl.textContent = ids.length ? `${ids.length} selected${pages > 1 ? ` · ${pages} pages` : ''}` : '';
  if (!ids.length) {
    pinnedEl.appendChild(el('li', 'none', 'Nothing yet. Open a group below and tick the sensors you want.'));
    return;
  }
  ids.forEach((id, i) => {
    if (i > 0 && i % ROWS_PER_PAGE === 0) pinnedEl.appendChild(el('li', 'brk', `Page ${i / ROWS_PER_PAGE + 1}`));
    const st = client ? client.states.get(id) : null;
    const li = el('li', 'pin');
    li.appendChild(el('span', 'name', st ? displayName(id, st) : id));
    li.appendChild(el('span', 'val', valueText(id)));
    const mk = (label, glyph, disabled, fn) => {
      const b = el('button', 'ib', glyph);
      b.type = 'button';
      b.setAttribute('aria-label', `${label} ${st ? displayName(id, st) : id}`);
      b.disabled = disabled;
      b.addEventListener('click', fn);
      return b;
    };
    li.append(
      mk('Move up', '▲', i === 0, () => { config.entities = moveItem(config.entities, i, -1); afterPinChange(gm, false); }),
      mk('Move down', '▼', i === ids.length - 1, () => { config.entities = moveItem(config.entities, i, 1); afterPinChange(gm, false); }),
      mk('Remove', '✕', false, () => { config.entities = config.entities.filter((e) => e !== id); afterPinChange(gm, true); }),
    );
    pinnedEl.appendChild(li);
  });
}

function afterPinChange(gm, syncTree) {
  saveEntities(gm);
  renderPinned(gm);
  if (syncTree) syncTreeMarks();
}

// Keep the tree's ticks and "n on" badges in step without rebuilding it.
function syncTreeMarks() {
  const picked = new Set(config.entities);
  treeEl.querySelectorAll('li.e').forEach((li) => {
    const on = picked.has(li.dataset.id);
    li.classList.toggle('on', on);
    li.querySelector('input').checked = on;
  });
  treeEl.querySelectorAll('details').forEach((d) => {
    const n = d._ids.filter((id) => picked.has(id)).length;
    const badge = d.querySelector('summary .on');
    badge.textContent = `${n} on`;
    badge.hidden = n === 0;
  });
}

function fillGroup(gm, d, group) {
  if (d._filled) return;
  d._filled = true;
  const picked = new Set(config.entities);
  let drawn = 0;
  let cut = false;
  for (const dev of group.devices) {
    if (drawn >= GROUP_ROW_LIMIT) { cut = true; break; }
    if (dev.title) d.appendChild(el('p', 'dev', dev.title));
    const ul = el('ul');
    for (const e of dev.entities) {
      if (drawn >= GROUP_ROW_LIMIT) { cut = true; break; }
      drawn += 1;
      const li = el('li', picked.has(e.id) ? 'e on' : 'e');
      li.dataset.id = e.id;
      const label = el('label');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = picked.has(e.id);
      cb.addEventListener('change', () => toggleEntity(gm, e.id, cb.checked));
      const text = el('span', 'name', dev.title ? e.short : e.name);
      text.appendChild(el('span', 'id', e.id));
      label.append(cb, text, el('span', 'val', valueText(e.id)));
      li.appendChild(label);
      ul.appendChild(li);
    }
    d.appendChild(ul);
  }
  if (cut) d.appendChild(el('p', 'dev', GROUP_LIMIT_NOTE));
}

function renderTree(gm) {
  const states = client ? client.states : new Map();
  const query = searchEl.value;
  const searching = query.trim() !== '';
  const tree = buildTree({ states, registry: client ? client.registry : null, query });
  treeEl.textContent = '';

  treeInfoEl.textContent = searching ? `${tree.total} found` : '';
  grpHintEl.textContent = tree.mode === 'type' && states.size
    ? 'Grouped by type. To group by room and device, use a token from an administrator account.'
    : '';

  if (!tree.groups.length) {
    treeEl.appendChild(el('p', null, searching ? 'No entities match that search.' : 'No sensors found. Try searching.')).id = 'treeNote';
    return;
  }
  const picked = new Set(config.entities);
  for (const g of tree.groups) {
    const d = el('details');
    d._ids = g.devices.flatMap((dev) => dev.entities.map((e) => e.id));
    const sum = el('summary');
    sum.append(el('span', 't', g.title), el('span', 'n', String(g.count)));
    const n = d._ids.filter((id) => picked.has(id)).length;
    const badge = el('span', 'on', `${n} on`);
    badge.hidden = n === 0;
    sum.appendChild(badge);
    d.appendChild(sum);
    d.addEventListener('toggle', () => {
      if (searching) return; // searches force groups open; don't remember that
      if (d.open) { openGroups.add(g.key); fillGroup(gm, d, g); } else openGroups.delete(g.key);
    });
    if (searching || openGroups.has(g.key)) { d.open = true; fillGroup(gm, d, g); }
    treeEl.appendChild(d);
  }
}

function saveActions(gm) {
  save(gm, KEY_ACTIONS, JSON.stringify(config.actions));
  if (mode === 'actions') exitActions();
  renderActions(gm);
}

function renderActions(gm) {
  actListEl.textContent = '';
  actInfoEl.textContent = config.actions.length ? `${config.actions.length} of ${ACTION_LIMIT}` : '';
  if (!config.actions.length) {
    actListEl.appendChild(el('li', 'none', 'No actions yet. Search below to add a light, switch, script or scene.'));
  }
  config.actions.forEach((id, i) => {
    const st = client ? client.states.get(id) : null;
    const nm = st ? displayName(id, st) : id;
    const li = el('li', 'pin');
    const label = el('span', 'name', nm);
    label.appendChild(el('span', 'id', id));
    li.appendChild(label);
    const mk = (what, glyph, disabled, fn) => {
      const b = el('button', 'ib', glyph);
      b.type = 'button';
      b.setAttribute('aria-label', `${what} ${nm}`);
      b.disabled = disabled;
      b.addEventListener('click', fn);
      return b;
    };
    li.append(
      mk('Move up', '\u25B2', i === 0, () => { config.actions = moveItem(config.actions, i, -1); saveActions(gm); }),
      mk('Move down', '\u25BC', i === config.actions.length - 1, () => { config.actions = moveItem(config.actions, i, 1); saveActions(gm); }),
      mk('Remove action', '\u2715', false, () => { config.actions = config.actions.filter((e) => e !== id); saveActions(gm); }),
    );
    actListEl.appendChild(li);
  });
  renderActionResults(gm);
}

function renderActionResults(gm) {
  const q = actSearchEl.value.trim().toLowerCase();
  actResultsEl.textContent = '';
  actResultsEl.hidden = !q;
  if (!q) return;
  const full = config.actions.length >= ACTION_LIMIT;
  const found = [...(client ? client.states.values() : [])]
    .filter((s) => isActionable(s.entity_id) && !config.actions.includes(s.entity_id))
    .map((s) => ({ id: s.entity_id, name: displayName(s.entity_id, s) }))
    .filter((e) => `${e.name} ${e.id}`.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 12);
  if (!found.length) { actResultsEl.appendChild(el('p', null, 'No matching lights, switches, scripts or scenes.')).id = 'actNote'; return; }
  const ul = el('ul');
  for (const e of found) {
    const li = el('li', 'pin');
    const label = el('span', 'name', e.name);
    label.appendChild(el('span', 'id', e.id));
    const add = el('button', 'ib wide', full ? 'Full' : 'Add');
    add.type = 'button';
    add.disabled = full;
    add.setAttribute('aria-label', `Add ${e.name} as a quick action`);
    add.addEventListener('click', () => { config.actions.push(e.id); actSearchEl.value = ''; saveActions(gm); });
    li.append(label, add);
    ul.appendChild(li);
  }
  actResultsEl.appendChild(ul);
}

function renderPicker(gm) {
  rotateEl.value = String(config.rotate);
  renderPinned(gm);
  renderTree(gm);
  renderActions(gm);
}

function toggleEntity(gm, id, on) {
  const has = config.entities.includes(id);
  if (on && !has) config.entities.push(id);
  if (!on && has) config.entities = config.entities.filter((e) => e !== id);
  saveEntities(gm);
  renderPinned(gm);
  syncTreeMarks();
}

function connect(gm) {
  const url = urlEl.value.trim();
  const token = tokenEl.value.trim();
  setMsg('');
  try {
    client.connect(url, token);
  } catch (err) {
    setMsg(err.message, true);
    return;
  }
  config.url = url;
  config.token = token;
  save(gm, KEY_URL, url);
  save(gm, KEY_TOKEN, token);
}

async function main() {
  window.__moduleRan = true;
  diag('module script ran');
  const gm = createGMPlugin();
  gmRef = gm;
  await gm.ready();
  diag('gm.ready ok');
  await loadConfig(gm);
  setupHud(gm); // not awaited: retries in the background until the glasses are ready

  urlEl.value = config.url;
  tokenEl.value = config.token;

  client = new HAClient({
    onStatus: (status, detail) => {
      diag('HA status: ' + status + (detail ? ' (' + detail + ')' : ''));
      setStatusUi(status, detail);
      requestHud({ immediate: status === 'connected' });
    },
    onStates: () => {
      pickerEl.hidden = false;
      renderPicker(gm);
      requestHud();
    },
    onRegistry: () => renderPicker(gm),
    onChange: (id) => {
      // The server sends every state change; only redraw for the ones shown.
      if (config.entities.includes(id)) requestHud();
    },
  });

  $('connectForm').addEventListener('submit', (e) => {
    e.preventDefault();
    connect(gm);
  });

  let searchTimer = null;
  searchEl.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => renderTree(gm), 150);
  });

  actSearchEl.addEventListener('input', () => renderActionResults(gm));

  rotateEl.addEventListener('change', () => {
    config.rotate = Number(rotateEl.value);
    save(gm, KEY_ROTATE, String(config.rotate));
    armRotate();
  });

  // Glasses button: single = next page, double = actions menu (see onGlassesButton).
  try {
    const sub = await gm.device.subscribeEvents(['button']);
    diag('subscribeEvents(button): ' + JSON.stringify(sub));
    gm.device.onButton(onGlassesButton);
  } catch (err) {
    console.warn('Button events unavailable (phone-only, or not granted):', err);
    diag('button events unavailable: ' + (err && err.message ? err.message : err));
  }

  // Coming back to the app (or the lifecycle returning to running) repaints the
  // glasses and clears any failure cooldown, since writes made while the app
  // was in the background may have been lost.
  const repaint = (why) => {
    diag('repaint: ' + why);
    bitmapRetryAt = 0;
    requestHud({ immediate: true });
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) repaint('page visible'); });
  try {
    gm.on('runtime.lifecycleChanged', (ev) => {
      const state = ev && (ev.state || (ev.detail && ev.detail.state));
      diag('lifecycle: ' + JSON.stringify(ev));
      if (state === 'running' || state === 'resumed') repaint('lifecycle ' + state);
    });
  } catch (err) {
    diag('lifecycle events unavailable: ' + (err && err.message ? err.message : err));
  }

  armRotate();
  requestHud({ immediate: true }); // shows the "open the phone app" prompt right away
  if (config.url && config.token) connect(gm);
}

main().catch((err) => {
  setMsg(`Startup error: ${err.message}`, true);
  console.error(err);
});
