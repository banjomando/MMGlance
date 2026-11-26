// Turns Home Assistant state objects into short display strings for the HUD.
// Pure functions, no DOM - tested under Node.

export function displayName(entityId, st) {
  const n = st && st.attributes && st.attributes.friendly_name;
  return n ? String(n) : entityId;
}

const OPEN_CLOSED = new Set(['door', 'window', 'garage_door', 'opening', 'lock']);

// Binary sensors whose 'on' means "look at this" (open, detected, wet, alarm).
// Generic On/Online are deliberately excluded or every row would light up.
const ATTENTION = new Set([
  'door', 'window', 'garage_door', 'opening', 'lock',
  'motion', 'occupancy', 'presence', 'moisture', 'smoke', 'gas', 'carbon_monoxide',
]);

function binaryText(deviceClass, on) {
  if (OPEN_CLOSED.has(deviceClass)) return on ? 'Open' : 'Closed';
  if (deviceClass === 'motion' || deviceClass === 'occupancy' || deviceClass === 'presence') {
    return on ? 'Detected' : 'Clear';
  }
  if (deviceClass === 'moisture') return on ? 'Wet' : 'Dry';
  if (deviceClass === 'smoke' || deviceClass === 'gas' || deviceClass === 'carbon_monoxide') {
    return on ? 'ALERT' : 'Clear';
  }
  if (deviceClass === 'connectivity') return on ? 'Online' : 'Offline';
  return on ? 'On' : 'Off';
}

function formatNumber(n, locale) {
  const abs = Math.abs(n);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  return n.toLocaleString(locale, { maximumFractionDigits: digits });
}

// -> { value, unit, stale, active? }. `stale` means "no live reading" (unavailable,
// unknown, or entity missing) so the renderer can dim it.
export function formatValue(entityId, st, locale) {
  if (!st) return { value: '--', unit: '', stale: true };
  const raw = String(st.state);
  if (raw === 'unavailable' || raw === 'unknown' || raw === '') {
    return { value: '--', unit: '', stale: true };
  }
  const attrs = st.attributes || {};
  if (entityId.startsWith('binary_sensor.')) {
    const on = raw === 'on';
    const out = { value: binaryText(attrs.device_class, on), unit: '', stale: false };
    if (on && ATTENTION.has(attrs.device_class)) out.active = true;
    return out;
  }
  const num = Number(raw);
  if (raw.trim() !== '' && Number.isFinite(num)) {
    return { value: formatNumber(num, locale), unit: attrs.unit_of_measurement || '', stale: false };
  }
  const pretty = raw.replace(/_/g, ' ');
  return { value: pretty.charAt(0).toUpperCase() + pretty.slice(1), unit: '', stale: false };
}

export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
