// Organises Home Assistant entities for the phone's picker. Pure functions,
// no DOM - tested under Node.
//
// With registry data (areas, devices, entity metadata) it groups
// Area -> Device -> entity, the way Home Assistant itself thinks about a
// home. Without it (the token can't read the registries, or an older HA) it
// falls back to one group per entity type.

import { displayName } from './format.js';

// What the picker shows when nothing has been searched for. Everything else
// (lights, automations, updates...) is still reachable by searching.
const DEFAULT_DOMAINS = new Set(['sensor', 'binary_sensor']);

const DOMAIN_LABEL = {
  sensor: 'Sensors',
  binary_sensor: 'Binary sensors',
  light: 'Lights',
  switch: 'Switches',
  climate: 'Climate',
  cover: 'Covers',
  lock: 'Locks',
  fan: 'Fans',
  media_player: 'Media players',
  weather: 'Weather',
  person: 'People',
  device_tracker: 'Device trackers',
  input_boolean: 'Toggles',
  input_number: 'Numbers',
  number: 'Numbers',
  select: 'Selects',
  button: 'Buttons',
  update: 'Updates',
  automation: 'Automations',
  script: 'Scripts',
  scene: 'Scenes',
};

export function domainOf(entityId) {
  const i = entityId.indexOf('.');
  return i < 0 ? '' : entityId.slice(0, i);
}

export function domainLabel(domain) {
  if (DOMAIN_LABEL[domain]) return DOMAIN_LABEL[domain];
  if (!domain) return 'Other';
  const d = domain.replace(/_/g, ' ');
  return d.charAt(0).toUpperCase() + d.slice(1);
}

const byText = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });

// "Office Outlet 2 (Computers) Current consumption" under the device
// "Office Outlet 2 (Computers)" reads better as "Current consumption" in a
// list that already shows the device. Display only: the glasses keep the
// full friendly name.
export function shortName(name, deviceTitle) {
  if (!deviceTitle) return name;
  const n = name.toLowerCase();
  const d = deviceTitle.toLowerCase();
  if (n.length > d.length && n.startsWith(d)) {
    const rest = name.slice(deviceTitle.length).replace(/^[\s:\-–—_.]+/, '').trim();
    if (rest) return rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  return name;
}

function indexRegistry(reg) {
  const areaName = new Map();
  for (const a of reg.areas || []) if (a && a.area_id) areaName.set(a.area_id, a.name || a.area_id);

  const device = new Map(); // device_id -> { title, areaId }
  for (const d of reg.devices || []) {
    if (!d || !d.id) continue;
    device.set(d.id, { title: d.name_by_user || d.name || 'Unnamed device', areaId: d.area_id || null });
  }

  const entity = new Map(); // entity_id -> metadata
  for (const e of reg.entities || []) {
    if (e && e.entity_id) entity.set(e.entity_id, e);
  }
  return { areaName, device, entity };
}

// states: Map(entity_id -> state)   registry: { areas, devices, entities } | null
// query: search text ('' = browse)
// Returns { mode: 'area' | 'type', total, groups: [{ key, title, count,
//   devices: [{ key, title, entities: [{ id, name, short, st }] }] }] }
export function buildTree({ states, registry, query = '' }) {
  const q = query.trim().toLowerCase();
  const idx = registry ? indexRegistry(registry) : null;
  const groups = new Map();
  let total = 0;

  const add = (groupKey, groupTitle, devKey, devTitle, item) => {
    let g = groups.get(groupKey);
    if (!g) { g = { key: groupKey, title: groupTitle, count: 0, devices: new Map() }; groups.set(groupKey, g); }
    let d = g.devices.get(devKey);
    if (!d) { d = { key: devKey, title: devTitle, entities: [] }; g.devices.set(devKey, d); }
    d.entities.push(item);
    g.count += 1;
    total += 1;
  };

  for (const [id, st] of states) {
    const meta = idx ? idx.entity.get(id) : null;
    const name = displayName(id, st);

    const dev = meta && meta.device_id ? idx.device.get(meta.device_id) : null;
    const areaId = (meta && meta.area_id) || (dev && dev.areaId) || null;
    const areaTitle = areaId ? idx.areaName.get(areaId) || areaId : null;
    const devTitle = dev ? dev.title : '';

    if (q) {
      const hay = `${name} ${id} ${devTitle} ${areaTitle || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    } else {
      if (!DEFAULT_DOMAINS.has(domainOf(id))) continue;
      if (meta) {
        // Entities Home Assistant itself hides or files as diagnostics are
        // noise in a "what do I want to glance at" list.
        if (meta.disabled_by || meta.hidden_by) continue;
        if (meta.entity_category === 'diagnostic' || meta.entity_category === 'config') continue;
      }
    }

    const item = { id, name, short: shortName(name, devTitle), st };
    if (idx) {
      if (areaId) add(`area:${areaId}`, areaTitle, dev ? `dev:${meta.device_id}` : '', devTitle, item);
      else add('area:', 'No area', dev ? `dev:${meta.device_id}` : '', devTitle, item);
    } else {
      const dom = domainOf(id);
      add(`type:${dom}`, domainLabel(dom), '', '', item);
    }
  }

  const out = [...groups.values()].map((g) => ({
    key: g.key,
    title: g.title,
    count: g.count,
    devices: [...g.devices.values()]
      .map((d) => ({ ...d, entities: d.entities.sort((a, b) => byText(a.short, b.short)) }))
      // entities with no device first, then devices by name
      .sort((a, b) => (a.title === '' ? -1 : b.title === '' ? 1 : byText(a.title, b.title))),
  }));
  out.sort((a, b) => {
    if (a.key === 'area:') return 1; // "No area" always last
    if (b.key === 'area:') return -1;
    return byText(a.title, b.title);
  });
  return { mode: idx ? 'area' : 'type', total, groups: out };
}

// Moves list[index] one place up (-1) or down (+1). Returns a new array;
// out-of-range moves return the list unchanged.
export function moveItem(list, index, dir) {
  const to = index + dir;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return list.slice();
  const next = list.slice();
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}
