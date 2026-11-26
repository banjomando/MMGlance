// Quick actions: a short list of things the glasses can trigger.
//
// Deliberately a whitelist of "harmless" domains. Locks, covers (garage
// doors), alarm panels and climate are NOT here: a mistaken double-click must
// never be able to open something or change the house's security state.

export const ACTION_LIMIT = 5; // rows on the HUD menu, leaving one for "Back"

// domain -> service called when the action runs
const SERVICE = {
  light: 'toggle',
  switch: 'toggle',
  input_boolean: 'toggle',
  fan: 'toggle',
  script: 'turn_on',
  scene: 'turn_on',
  automation: 'trigger',
  button: 'press',
  input_button: 'press',
};

export function domainOf(entityId) {
  const i = entityId.indexOf('.');
  return i < 0 ? '' : entityId.slice(0, i);
}

export function isActionable(entityId) {
  return typeof entityId === 'string' && Object.hasOwn(SERVICE, domainOf(entityId));
}

// { domain, service } or null when the entity isn't allowed as an action.
export function actionFor(entityId) {
  if (!isActionable(entityId)) return null;
  const domain = domainOf(entityId);
  return { domain, service: SERVICE[domain] };
}

// Right-hand text on the menu row: current state for things that have one,
// otherwise what the action does.
export function actionValue(entityId, st) {
  const d = domainOf(entityId);
  if (SERVICE[d] === 'toggle') {
    const s = st && st.state;
    if (s === 'on') return 'ON';
    if (s === 'off') return 'OFF';
    return '--';
  }
  return d === 'scene' || d === 'script' ? 'RUN' : d === 'automation' ? 'TRIGGER' : 'PRESS';
}

export function actionDoneText(entityId) {
  const d = domainOf(entityId);
  return SERVICE[d] === 'toggle' ? 'Toggled' : d === 'scene' ? 'Scene set' : 'Done';
}
