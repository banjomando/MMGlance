// Minimal Home Assistant WebSocket client.
//
// Why WebSocket and not REST: browser fetch() to a Home Assistant server is
// subject to CORS (HA only allows origins listed in its `cors_allowed_origins`
// setting), which a store plugin can't ask every user to configure. WebSocket
// connections aren't CORS-checked, and the same connection gives live
// state_changed pushes instead of polling.
//
// Protocol (https://developers.home-assistant.io/docs/api/websocket):
//   server: auth_required -> client: auth{access_token} -> server: auth_ok
//   then client sends numbered commands; server answers with `result`
//   messages and, for subscriptions, `event` messages carrying the same id.
//
// Pure JS, no DOM: runs in the plugin WebView and under Node for tests.

// Accepts what people actually paste: "xxxx.ui.nabu.casa", a full
// https://... URL, or a dashboard URL with a path. Only the origin matters.
export function toWebSocketUrl(input) {
  let raw = (input || '').trim();
  if (!raw) throw new Error('Enter your Home Assistant URL');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('That does not look like a valid URL');
  }
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
    throw new Error('URL must start with https:// (or wss://)');
  }
  return `${url.protocol}//${url.host}/api/websocket`;
}

export class HAClient {
  constructor(opts = {}) {
    this.WS = opts.WebSocketImpl || globalThis.WebSocket;
    this.pingMs = opts.pingMs ?? 30000;
    this.minBackoffMs = opts.minBackoffMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30000;
    this.onStatus = opts.onStatus || (() => {});
    this.onStates = opts.onStates || (() => {});
    this.onChange = opts.onChange || (() => {});
    this.onRegistry = opts.onRegistry || (() => {});

    this.states = new Map(); // entity_id -> HA state object
    // Areas/devices/entity metadata, used only to organise the phone list.
    // null until loaded, and stays null if the token can't read it (those
    // commands need an admin user) - the UI then falls back to grouping by type.
    this.registry = null;
    this.status = 'idle';
    this.statusDetail = '';

    this._ws = null;
    this._nextId = 1;
    this._pending = new Map();
    this._eventSubId = null;
    this._wsUrl = '';
    this._token = '';
    this._wantOpen = false;
    this._authFailed = false;
    this._attempt = 0;
    this._lastMsg = 0;
    this._pingTimer = null;
    this._retryTimer = null;
  }

  // Throws synchronously on a bad URL so the UI can show the message.
  connect(url, token) {
    this._teardown(); // quiet: no 'closed' status flicker before 'connecting'
    this._wsUrl = toWebSocketUrl(url);
    this._token = (token || '').trim();
    if (!this._token) throw new Error('Enter a long-lived access token');
    this._wantOpen = true;
    this._authFailed = false;
    this._attempt = 0;
    this._open();
  }

  close() {
    this._teardown();
    this._setStatus('closed');
  }

  _teardown() {
    this._wantOpen = false;
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    this._dropSocket();
    this.states = new Map();
    this.registry = null;
  }

  _setStatus(status, detail = '') {
    this.status = status;
    this.statusDetail = detail;
    this.onStatus(status, detail);
  }

  _open() {
    this._setStatus(this._attempt === 0 ? 'connecting' : 'reconnecting');
    let ws;
    try {
      ws = new this.WS(this._wsUrl);
    } catch (err) {
      this._setStatus('error', err.message);
      return;
    }
    this._ws = ws;
    ws.onopen = () => {
      if (ws !== this._ws) return;
      this._lastMsg = Date.now();
      this._setStatus('authenticating');
    };
    ws.onmessage = (ev) => this._onMessage(ws, ev);
    // Browsers fire error then close on a failed connection, but Node's
    // WebSocket fires only error (found by the mock-server test), so both
    // paths drive the same drop-and-retry. _dropSocket() detaches handlers,
    // so whichever fires second is ignored.
    const onGone = () => {
      if (ws !== this._ws) return;
      this._dropSocket();
      this._maybeReconnect();
    };
    ws.onerror = onGone;
    ws.onclose = onGone;
  }

  // Detach and close the current socket without touching reconnect policy.
  _dropSocket() {
    clearInterval(this._pingTimer);
    this._pingTimer = null;
    const ws = this._ws;
    this._ws = null;
    this._eventSubId = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try { ws.close(); } catch { /* already closed */ }
    }
    for (const { reject } of this._pending.values()) reject(new Error('socket closed'));
    this._pending.clear();
  }

  _maybeReconnect() {
    if (!this._wantOpen || this._authFailed) return;
    const delay = Math.min(this.maxBackoffMs, this.minBackoffMs * 2 ** this._attempt);
    this._attempt += 1;
    this._setStatus('reconnecting', `retrying in ${Math.round(delay / 1000)}s`);
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => {
      if (this._wantOpen) this._open();
    }, delay);
  }

  _onMessage(ws, ev) {
    if (ws !== this._ws) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    this._lastMsg = Date.now();

    switch (msg.type) {
      case 'auth_required':
        ws.send(JSON.stringify({ type: 'auth', access_token: this._token }));
        break;
      case 'auth_ok':
        this._attempt = 0;
        this._setStatus('connected', msg.ha_version || '');
        this._startPing();
        this._bootstrap();
        break;
      case 'auth_invalid':
        this._authFailed = true;
        this._dropSocket();
        this._setStatus('auth_failed', msg.message || 'Token rejected');
        break;
      case 'result':
      case 'pong': {
        const p = this._pending.get(msg.id);
        if (!p) break;
        this._pending.delete(msg.id);
        if (msg.type === 'result' && msg.success === false) {
          p.reject(new Error((msg.error && msg.error.message) || 'command failed'));
        } else {
          p.resolve(msg.result);
        }
        break;
      }
      case 'event':
        if (msg.id === this._eventSubId) this._handleEvent(msg.event);
        break;
      default:
        break;
    }
  }

  // Runs a Home Assistant service on one entity. Rejects if HA refuses it, the
  // socket drops, or nothing comes back within `timeoutMs`.
  callService(domain, service, entityId, timeoutMs = 8000) {
    const { promise } = this._call({ type: 'call_service', domain, service, target: { entity_id: entityId } });
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  _call(payload) {
    const ws = this._ws;
    const id = this._nextId++;
    const promise = new Promise((resolve, reject) => {
      if (!ws) { reject(new Error('not connected')); return; }
      this._pending.set(id, { resolve, reject });
      try {
        ws.send(JSON.stringify({ id, ...payload }));
      } catch (err) {
        this._pending.delete(id);
        reject(err);
      }
    });
    return { id, promise };
  }

  // Subscribe first, then snapshot: the server delivers in order over one
  // socket, so anything that changed before the snapshot arrives is already
  // reflected in it and anything after arrives as an event.
  //
  // This subscribes to every state_changed event and filters on the client.
  // Fine for a phone, wasteful on a very large install - subscribe_entities
  // (filtered server-side) is the upgrade path if that ever matters.
  async _bootstrap() {
    try {
      const sub = this._call({ type: 'subscribe_events', event_type: 'state_changed' });
      this._eventSubId = sub.id;
      const snap = this._call({ type: 'get_states' });
      await sub.promise;
      const list = await snap.promise;
      const next = new Map();
      for (const s of list || []) next.set(s.entity_id, s);
      this.states = next;
      this.onStates(this.states);
      this._loadRegistry(); // not awaited: organising the list never blocks live values
    } catch (err) {
      // Socket dropped mid-bootstrap; the close handler drives reconnection.
      if (this._ws) this._setStatus('error', err.message);
    }
  }

  async _loadRegistry() {
    try {
      const [areas, devices, entities] = await Promise.all([
        this._call({ type: 'config/area_registry/list' }).promise,
        this._call({ type: 'config/device_registry/list' }).promise,
        this._call({ type: 'config/entity_registry/list' }).promise,
      ]);
      if (!Array.isArray(areas) || !Array.isArray(devices) || !Array.isArray(entities)) {
        throw new Error('unexpected registry reply');
      }
      this.registry = { areas, devices, entities };
    } catch {
      this.registry = null; // non-admin token, older HA, or socket dropped
    }
    this.onRegistry(this.registry);
  }

  _handleEvent(event) {
    if (!event || event.event_type !== 'state_changed' || !event.data) return;
    const { entity_id: id, new_state: next } = event.data;
    if (!id) return;
    if (next) this.states.set(id, next);
    else this.states.delete(id);
    this.onChange(id, next || null);
  }

  // Detects half-open connections (phone switched networks, NAT dropped the
  // socket) that never fire a close event: if nothing - not even a pong -
  // arrives for 2.5 ping intervals, give up on the socket and reconnect.
  _startPing() {
    clearInterval(this._pingTimer);
    this._pingTimer = setInterval(() => {
      if (Date.now() - this._lastMsg > this.pingMs * 2.5) {
        this._dropSocket();
        this._maybeReconnect();
        return;
      }
      this._call({ type: 'ping' }).promise.catch(() => {});
    }, this.pingMs);
  }
}
