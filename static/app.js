import { icon, iconFor, WEATHER } from './icons.js';

const $ = (sel, el = document) => el.querySelector(sel);
const CLIENT_ID = location.origin + '/';
const AUTH_KEY = 'casa.auth';
// Ordem das divisões (nomes das áreas do HA, sem maiúsculas); as que não estão aqui vêm depois, por ordem alfabética.
const AREA_ORDER = ['sala', 'sala de estar', 'cozinha', 'quarto', 'escritório', 'casa de banho', 'hall', 'lavandaria', 'despensa', 'garagem'];
const DOMAINS = ['light', 'cover', 'switch'];

/* ---------- autenticação (login do próprio Home Assistant) ---------- */

const authStore = {
  get() { try { return JSON.parse(localStorage.getItem(AUTH_KEY)); } catch { return null; } },
  set(v) { try { v ? localStorage.setItem(AUTH_KEY, JSON.stringify(v)) : localStorage.removeItem(AUTH_KEY); } catch {} },
};

function goToLogin() {
  const state = Math.random().toString(36).slice(2);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: CLIENT_ID + '?auth_callback=1',
    state,
  });
  location.href = '/auth/authorize?' + params;
}

async function tokenRequest(params) {
  const res = await fetch('/auth/token', { method: 'POST', body: new URLSearchParams({ ...params, client_id: CLIENT_ID }) });
  if (!res.ok) { const err = new Error('token ' + res.status); err.status = res.status; throw err; }
  const t = await res.json();
  return { access: t.access_token, refresh: t.refresh_token, expires: Date.now() + t.expires_in * 1000 };
}

async function accessToken() {
  const q = new URLSearchParams(location.search);
  if (q.get('auth_callback') && q.get('code')) {
    history.replaceState(null, '', '/');
    const t = await tokenRequest({ grant_type: 'authorization_code', code: q.get('code') });
    authStore.set(t);
    return t.access;
  }
  const saved = authStore.get();
  if (!saved?.refresh) return null;
  if (saved.expires - 60_000 > Date.now()) return saved.access;
  try {
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: saved.refresh });
    t.refresh = saved.refresh;
    authStore.set(t);
    return t.access;
  } catch (err) {
    if (err.status === 400 || err.status === 401 || err.status === 403) { authStore.set(null); return null; }
    throw err;
  }
}

async function logout() {
  const saved = authStore.get();
  authStore.set(null);
  if (saved?.refresh) {
    try { await fetch('/auth/revoke', { method: 'POST', body: new URLSearchParams({ token: saved.refresh }) }); } catch {}
  }
  location.reload();
}

/* ---------- ligação WebSocket ---------- */

class Connection {
  constructor() { this.nextId = 1; this.pending = new Map(); this.subs = new Map(); this.ws = null; this.onclose = null; }

  open(token) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/websocket');
      let authed = false;
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: token }));
        else if (msg.type === 'auth_ok') { authed = true; this.ws = ws; resolve(); }
        else if (msg.type === 'auth_invalid') { reject(new Error('auth_invalid')); ws.close(); }
        else if (msg.type === 'result') {
          const p = this.pending.get(msg.id);
          if (p) { this.pending.delete(msg.id); msg.success ? p.resolve(msg.result) : p.reject(msg.error); }
        } else if (msg.type === 'event') {
          this.subs.get(msg.id)?.(msg.event);
        } else if (msg.type === 'pong') {
          const p = this.pending.get(msg.id);
          if (p) { this.pending.delete(msg.id); p.resolve(); }
        }
      };
      ws.onclose = () => {
        if (!authed) { reject(new Error('closed')); return; }
        if (this.ws !== ws) return; // ligação antiga, já substituída
        for (const p of this.pending.values()) p.reject(new Error('closed'));
        this.pending.clear(); this.subs.clear();
        this.ws = null;
        this.onclose?.();
      };
    });
  }

  send(msg) {
    return new Promise((resolve, reject) => {
      if (!this.ws) { reject(new Error('offline')); return; }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  subscribe(msg, cb) {
    const id = this.nextId;
    this.subs.set(id, cb);
    return this.send(msg);
  }

  service(domain, service, entityId, data = {}) {
    return this.send({ type: 'call_service', domain, service, service_data: data, target: { entity_id: entityId } });
  }

  close() { this.ws?.close(); }

  // Responde em até `ms`? Serve para apanhar ligações "zombie" (ex.: Safari voltou do segundo plano).
  ping(ms = 4000) {
    return Promise.race([this.send({ type: 'ping' }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  }

  // Larga a ligação atual sem esperar pelo evento de fecho (que pode nunca chegar).
  drop() {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    for (const p of this.pending.values()) p.reject(new Error('closed'));
    this.pending.clear(); this.subs.clear();
    try { ws.close(); } catch {}
    this.onclose?.();
  }
}

/* Modo demonstração (?demo): usa um retrato da casa (demo.json) e simula os comandos, sem login. */
class DemoConnection extends Connection {
  async open() {
    const d = await (await fetch('/_casa/demo.json', { cache: 'no-store' })).json();
    this.data = d;
    this.ws = { close() {} };
  }
  async send(msg) {
    const d = this.data;
    if (msg.type === 'config/area_registry/list') return d.areas;
    if (msg.type === 'config/device_registry/list') return d.devices;
    if (msg.type === 'config/entity_registry/list') return d.entities;
    if (msg.type === 'subscribe_entities') { this.emit({ a: structuredClone(d.states) }); return null; }
    if (msg.type === 'call_service') { setTimeout(() => this.simulate(msg), 250); return null; }
    return null;
  }
  subscribe(msg, cb) { this.cb = cb; return this.send(msg); }
  emit(ev) { this.cb?.(ev); }
  simulate({ domain, service, service_data: data, target }) {
    const ids = [].concat(target.entity_id);
    const c = {};
    for (const id of ids) {
      const s = states[id];
      if (!s) continue;
      const p = { a: {} };
      if (domain === 'cover') {
        const pos = service === 'open_cover' ? 100 : service === 'close_cover' ? 0 : service === 'set_cover_position' ? data.position : s.attributes.current_position;
        p.a.current_position = pos;
        p.s = pos > 0 ? 'open' : 'closed';
      } else if (service === 'toggle') p.s = s.state === 'on' ? 'off' : 'on';
      else if (service === 'turn_off') p.s = 'off';
      else if (service === 'turn_on') {
        p.s = 'on';
        if (data.brightness_pct) p.a.brightness = Math.round(data.brightness_pct * 2.55);
        if (data.color_temp_kelvin) { p.a.color_temp_kelvin = data.color_temp_kelvin; p.a.rgb_color = kelvinRgb(data.color_temp_kelvin); }
        if (data.hs_color) p.a.rgb_color = hsRgb(...data.hs_color);
        if (data.effect) p.a.effect = data.effect;
      }
      c[id] = { '+': p };
    }
    this.emit({ c });
  }
}
function kelvinRgb(k) { const t = (k - 1800) / (6500 - 1800); return [255, Math.round(140 + 105 * t), Math.round(60 + 190 * t)]; }
function hsRgb(h, s) {
  s /= 100; const f = (n) => { const k = (n + h / 30) % 12; return 1 - s * Math.max(0, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)].map((v) => Math.round(v * 255));
}

/* ---------- estado ---------- */

const DEMO = new URLSearchParams(location.search).has('demo');
const ha = DEMO ? new DemoConnection() : new Connection();
const states = {};
let registry = null;
let structureKey = '';
let retryTimer = null;
let backoff = 1000;
const pendingIds = new Set();

function applyDiff(ev) {
  if (ev.a) for (const [id, s] of Object.entries(ev.a)) states[id] = { state: s.s, attributes: s.a || {} };
  if (ev.c) for (const [id, d] of Object.entries(ev.c)) {
    const cur = states[id];
    if (!cur) continue;
    if (d['+']) {
      if (d['+'].s !== undefined) cur.state = d['+'].s;
      if (d['+'].a) Object.assign(cur.attributes, d['+'].a);
    }
    if (d['-']?.a) for (const k of d['-'].a) delete cur.attributes[k];
    pendingIds.delete(id);
  }
  if (ev.r) for (const id of ev.r) delete states[id];
}

function buildRegistry(areas, devices, entities) {
  const devMap = new Map(devices.map((d) => [d.id, d]));
  const byDevice = new Map();
  for (const e of entities) {
    if (!e.device_id) continue;
    if (!byDevice.has(e.device_id)) byDevice.set(e.device_id, []);
    byDevice.get(e.device_id).push(e);
  }
  return { areas: new Map(areas.map((a) => [a.area_id, a])), devices: devMap, entities, byDevice };
}

function model() {
  const rooms = new Map();
  for (const e of registry.entities) {
    const domain = e.entity_id.split('.')[0];
    if (!DOMAINS.includes(domain) || e.entity_category || e.hidden_by || e.disabled_by) continue;
    if (!states[e.entity_id]) continue;
    const dev = registry.devices.get(e.device_id);
    const areaId = e.area_id || dev?.area_id || '_';
    // Luzes: o consumo é estimado aqui (lightWatts); os sensores "Potência estimada" do HA dão o mesmo valor.
    const power = domain === 'light' ? null : (registry.byDevice.get(e.device_id) || [])
      .map((x) => x.entity_id)
      .find((id) => id.startsWith('sensor.') && states[id]?.attributes.device_class === 'power') || null;
    if (!rooms.has(areaId)) rooms.set(areaId, []);
    rooms.get(areaId).push({ id: e.entity_id, domain, power, light: isLightId(e.entity_id), dnd: isDnd(e.entity_id) });
  }
  const order = (name) => { const i = AREA_ORDER.indexOf(name.toLowerCase()); return i < 0 ? 99 : i; };
  const rank = (i) => (i.light ? 0 : i.dnd ? 3 : { cover: 1, switch: 2 }[i.domain] ?? 3);
  return [...rooms.entries()]
    .map(([areaId, items]) => ({
      areaId,
      name: registry.areas.get(areaId)?.name || 'Outros',
      items: items.sort((a, b) => rank(a) - rank(b) || nameOf(a.id).localeCompare(nameOf(b.id), 'pt')),
    }))
    .sort((a, b) => order(a.name) - order(b.name) || a.name.localeCompare(b.name, 'pt'));
}

/* ---------- bloqueios e temporizadores (guardados no servidor da app) ---------- */

const extras = { locks: new Set(), timers: [], asLights: new Set(), critical: new Set(), offset: 0, version: 0 };
const isLocked = (id) => extras.locks.has(id);
const isCritical = (id) => extras.critical.has(id);
const UNLOCK_WORD = 'desbloquear';
// Tomadas marcadas como luz (ex.: candeeiro numa tomada): contam como luz e respondem a
// ligar/desligar todas, mas não a brilho/tom/cor.
const isLightId = (id) => id.startsWith('light.') || extras.asLights.has(id);
// Interruptores "Não perturbe" (Echo, Fire TV): não são tomadas; ligado = sem avisos nem notificações.
const isDnd = (id) => id.startsWith('switch.') && /nao_perturbe|do_not_disturb/.test(id);
const DND_GLOW = '167, 139, 250';
const displayName = (item) => (item.dnd ? nameOf(item.id).replace(/\s*n[aã]o perturbe$/i, '') || nameOf(item.id) : nameOf(item.id));
const itemIcon = (item) => (item.dnd ? (isOn(item.id) ? 'bellOff' : 'bell') : item.light ? iconFor('light', nameOf(item.id)) : iconFor(item.domain, nameOf(item.id)));

let extrasSig = '';
function applyExtras(data) {
  if (data.now) extras.offset = data.now * 1000 - Date.now();
  // A releitura a cada 15 s não redesenha o painel se nada mudou (não apaga o que se está a escrever).
  const sig = JSON.stringify([data.locks, data.timers, data.as_lights, data.critical]);
  if (sig === extrasSig) return;
  extrasSig = sig;
  extras.locks = new Set(data.locks);
  extras.timers = data.timers;
  extras.asLights = new Set(data.as_lights || []);
  extras.critical = new Set(data.critical || []);
  extras.version++;
  scheduleRender();
}

const demoExtras = { locks: [], timers: [], as_lights: [], critical: [] };
async function api(method, path, body) {
  if (DEMO) {
    if (path === '/locks') {
      if (!body.locked && demoExtras.critical.includes(body.entity_id) && (body.confirm || '').trim().toLowerCase() !== UNLOCK_WORD) {
        throw new Error(`Equipamento crítico: escreve '${UNLOCK_WORD}' para desbloquear`);
      }
      demoExtras.locks = demoExtras.locks.filter((id) => id !== body.entity_id);
      if (body.locked) demoExtras.locks.push(body.entity_id);
    } else if (path === '/critical') {
      if (!body.critical && demoExtras.locks.includes(body.entity_id)) throw new Error('Desbloqueia primeiro (com a palavra-chave) para deixar de ser crítico');
      demoExtras.critical = demoExtras.critical.filter((id) => id !== body.entity_id);
      if (body.critical) { demoExtras.critical.push(body.entity_id); if (!demoExtras.locks.includes(body.entity_id)) demoExtras.locks.push(body.entity_id); }
    } else if (path === '/as-light') {
      demoExtras.as_lights = demoExtras.as_lights.filter((id) => id !== body.entity_id);
      if (body.light) demoExtras.as_lights.push(body.entity_id);
    } else if (path === '/timers' && method === 'POST') {
      demoExtras.timers.push({ id: Math.random().toString(36).slice(2), ...body });
    } else if (path.startsWith('/timers/')) {
      demoExtras.timers = demoExtras.timers.filter((t) => t.id !== path.slice(8));
    }
    const data = { locks: [...demoExtras.locks], timers: [...demoExtras.timers].sort((a, b) => a.due - b.due), as_lights: [...demoExtras.as_lights], critical: [...demoExtras.critical], now: Date.now() / 1000 };
    applyExtras(data);
    return data;
  }
  const token = await accessToken();
  const res = await fetch('/_casa/api' + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error((await res.text()) || 'HTTP ' + res.status);
  const data = await res.json();
  applyExtras(data);
  return data;
}

function refreshExtras() { api('GET', '/state').catch(() => {}); }

// Consumo e custo de hoje, a partir do painel de Energia do HA (fonte "Rede elétrica" e o preço lá configurado).
let energyToday = null;
async function refreshEnergy() {
  if (DEMO || !ha.ws) return;
  try {
    const prefs = await ha.send({ type: 'energy/get_prefs' });
    const grid = (prefs?.energy_sources || []).find((s) => s.type === 'grid' && s.stat_energy_from);
    if (!grid) { energyToday = null; return; }
    const res = await ha.send({
      type: 'recorder/statistic_during_period',
      statistic_id: grid.stat_energy_from,
      calendar: { period: 'day' },
      types: ['change'],
    });
    const kwh = Math.max(0, res?.change ?? 0);
    energyToday = { kwh, cost: grid.number_energy_price != null ? kwh * grid.number_energy_price : null };
    scheduleRender();
  } catch { /* sem painel de Energia ou sem estatísticas ainda */ }
}

// No modo demo, os temporizadores correm aqui mesmo.
setInterval(() => {
  if (!DEMO) return;
  const now = Date.now() / 1000;
  const due = demoExtras.timers.filter((t) => t.due <= now);
  if (!due.length) return;
  demoExtras.timers = demoExtras.timers.filter((t) => t.due > now);
  for (const t of due) {
    if (demoExtras.locks.includes(t.entity_id)) continue;
    const domain = t.action.endsWith('_cover') ? 'cover' : t.entity_id.split('.')[0];
    ha.service(domain, t.action, t.entity_id);
  }
  applyExtras({ locks: demoExtras.locks, timers: demoExtras.timers });
}, 1000);

const ACTION_LABEL = { turn_on: 'Ligar', turn_off: 'Desligar', open_cover: 'Abrir', close_cover: 'Fechar' };

function timeLeft(due) {
  const s = Math.max(0, Math.round(due - (Date.now() + extras.offset) / 1000));
  if (s < 60) return 'menos de 1 min';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${String(r).padStart(2, '0')}` : `${h} h`;
}
const clockAt = (due) => new Date(due * 1000 - extras.offset).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
const timersOf = (id) => extras.timers.filter((t) => t.entity_id === id);

/* ---------- formatação ---------- */

const nameOf = (id) => states[id]?.attributes.friendly_name || id;
const isOn = (id) => {
  const s = states[id]?.state;
  return id.startsWith('cover.') ? s === 'open' || s === 'opening' || s === 'closing' : s === 'on';
};
const unavailable = (id) => ['unavailable', 'unknown', undefined].includes(states[id]?.state);
const brightnessPct = (s) => Math.max(1, Math.round(((s.attributes.brightness ?? 255) / 255) * 100));

// As luzes não medem consumo: estimativa pela potência nominal (lâmpadas E27 9 W, fita LED 14 W)
// e pelo brilho. LED não é linear; 10 % fixo + 90 % proporcional ao brilho é uma aproximação razoável.
const LIGHT_RATED_W = { bulb: 9, strip: 14 };
function lightWatts(id) {
  const s = states[id];
  if (s?.state !== 'on') return 0;
  const rated = LIGHT_RATED_W[iconFor('light', nameOf(id))] ?? 9;
  return rated * (0.1 + 0.9 * brightnessPct(s) / 100);
}
const fmtEst = (w) => '≈' + (w < 10 ? w.toLocaleString('pt-PT', { maximumFractionDigits: 1 }) : Math.round(w)) + ' W';

function watts(id) {
  const v = parseFloat(states[id]?.state);
  return Number.isFinite(v) ? v : null;
}
function fmtWatts(w) {
  if (w >= 1000) return (w / 1000).toLocaleString('pt-PT', { maximumFractionDigits: 1 }) + ' kW';
  return Math.round(w).toLocaleString('pt-PT') + ' W';
}

// Lâmpadas RGBW em integrações de nuvem: o HA repete a última cor enviada e não lê a da lâmpada,
// que volta ao branco depois de um corte de energia. Em modo RGBW a cor não é confirmada.
const colorUnconfirmed = (id) => {
  const a = states[id]?.attributes;
  return !!a && a.color_mode === 'rgbw' && (a.supported_color_modes || []).includes('rgbw');
};

function glowOf(id) {
  const s = states[id];
  if (id.startsWith('light.')) {
    if (colorUnconfirmed(id)) return '255, 244, 229';
    const rgb = s?.attributes.rgb_color;
    return rgb ? rgb.join(', ') : '255, 178, 74';
  }
  if (id.startsWith('cover.')) return '140, 202, 255';
  if (isDnd(id)) return DND_GLOW;
  return '255, 178, 74';
}

function stateText(item) {
  const s = states[item.id];
  if (unavailable(item.id)) return 'Indisponível';
  if (item.domain === 'light') return s.state === 'on' ? `${brightnessPct(s)} % · ${fmtEst(lightWatts(item.id))}${colorUnconfirmed(item.id) ? ' · cor não confirmada' : ''}` : 'Desligada';
  if (item.domain === 'cover') {
    const pos = s.attributes.current_position;
    if (s.state === 'opening') return 'A abrir…';
    if (s.state === 'closing') return 'A fechar…';
    if (s.state === 'closed' || pos === 0) return 'Fechado';
    if (pos === undefined || pos === 100) return 'Aberto';
    return `Aberto ${pos} %`;
  }
  if (item.dnd) return s.state === 'on' ? 'Não perturbe · sem avisos' : 'Avisos ativos';
  const w = item.power ? watts(item.power) : null;
  if (s.state === 'on') return w && w >= 1 ? `Ligado · ${fmtWatts(w)}` : 'Ligado';
  return 'Desligado';
}

/* ---------- desenho ---------- */

const roomsEl = $('#rooms');
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

function render() {
  if (!registry) return;
  const rooms = model();
  currentRooms = rooms;
  const key = rooms.map((r) => r.areaId + ':' + r.items.map((i) => i.id + (i.light ? '*' : '')).join(',')).join('|');
  if (key !== structureKey) { structureKey = key; build(rooms); }
  for (const room of rooms) {
    for (const item of room.items) updateTile(item);
    const lit = room.items.filter((i) => i.light && isOn(i.id)).length;
    const sec = roomsEl.querySelector(`[data-area="${CSS.escape(room.areaId)}"]`);
    if (!sec) continue;
    $('.room-count', sec).textContent = lit ? `${lit} ${lit === 1 ? 'luz acesa' : 'luzes acesas'}` : '';
    $('.room-power', sec)?.classList.toggle('on', lit > 0);
    $('.room-power', sec)?.setAttribute('aria-label', lit ? `Apagar as luzes de ${room.name}` : `Acender as luzes de ${room.name}`);
  }
  renderSummary(rooms);
  renderWeather();
  if (sheetItem) updateSheet();
}

/* ---------- luzes por divisão ---------- */

let currentRooms = [];
// '*' = todas as divisões (atalho "Luzes" do topo).
const ALL = '*';
const roomOf = (areaId) => (areaId === ALL
  ? { areaId: ALL, name: 'Todas as luzes', items: currentRooms.flatMap((r) => r.items) }
  : currentRooms.find((r) => r.areaId === areaId));
// Luzes da divisão, incluindo tomadas marcadas como luz.
const roomLights = (areaId) => (roomOf(areaId)?.items || []).filter((i) => i.light).map((i) => i.id);
const itemOf = (id) => tiles.get(id)?.item;

// Manda um comando às luzes da divisão, saltando as bloqueadas. Tomadas marcadas como luz
// só entram em ligar/desligar sem parâmetros (não têm brilho nem cor).
function roomService(areaId, service, data = {}, filter = () => true) {
  const onOff = !Object.keys(data).length;
  const ids = roomLights(areaId).filter(filter).filter((id) => onOff || id.startsWith('light.'));
  return lightsService(ids, service, data);
}

function lightsService(ids, service, data = {}) {
  const free = ids.filter((id) => !isLocked(id));
  const skipped = ids.length - free.length;
  if (skipped) toast(`${skipped} ${skipped === 1 ? 'luz bloqueada ficou' : 'luzes bloqueadas ficaram'} como estava${skipped === 1 ? '' : 'm'}`);
  if (!free.length) return Promise.resolve();
  for (const id of free) pendingIds.add(id);
  scheduleRender();
  const lights = free.filter((id) => id.startsWith('light.'));
  const plugs = free.filter((id) => id.startsWith('switch.'));
  const calls = [];
  if (lights.length) calls.push(ha.service('light', service, lights, data));
  if (plugs.length) calls.push(ha.service('switch', service, plugs));
  return Promise.all(calls).catch(() => toast('Não foi possível falar com a casa'))
    .finally(() => setTimeout(() => { free.forEach((id) => pendingIds.delete(id)); scheduleRender(); }, 4000));
}
// Consumo de uma luz: estimado nas lâmpadas, medido nas tomadas marcadas como luz.
const lightPower = (id) => (id.startsWith('light.') ? lightWatts(id) : (isOn(id) && itemOf(id)?.power ? watts(itemOf(id).power) || 0 : 0));

function roomToggle(areaId) {
  navigator.vibrate?.(8);
  const anyOn = roomLights(areaId).some((id) => isOn(id));
  roomService(areaId, anyOn ? 'turn_off' : 'turn_on');
}

const supportsTemp = (id) => (states[id]?.attributes.supported_color_modes || []).includes('color_temp');
const supportsColor = (id) => (states[id]?.attributes.supported_color_modes || []).some((m) => ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'].includes(m));

function buildRoom(areaId) {
  const body = $('#sheet-body');
  const ids = roomLights(areaId);
  sheetControls = {};
  // Cada luz da divisão, para ligar/desligar uma a uma sem sair do painel.
  const listWrap = document.createElement('div');
  listWrap.className = 'control';
  listWrap.innerHTML = `<div class="control-label"><span>Luzes</span></div><div class="chips room-lights"></div>`;
  const list = $('.room-lights', listWrap);
  for (const id of ids) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pill light-pill';
    b.dataset.id = id;
    b.innerHTML = `<i></i><span></span>`;
    b.addEventListener('click', () => { const item = tiles.get(id)?.item; if (item) primaryAction(item); });
    list.appendChild(b);
  }
  body.appendChild(listWrap);
  sheetControls.lights = list;

  const bright = rangeControl('Brilho de todas', '', 1, 100, (v) => v + ' %', (v) => roomService(areaId, 'turn_on', { brightness_pct: v }));
  body.appendChild(bright.wrap);
  sheetControls.bright = bright;

  const temps = ids.filter(supportsTemp);
  if (temps.length) {
    const min = Math.max(...temps.map((id) => states[id].attributes.min_color_temp_kelvin || 2000));
    const max = Math.min(...temps.map((id) => states[id].attributes.max_color_temp_kelvin || 6500));
    const temp = rangeControl('Tom de todas', 'temp', min, max, (v) => (v < 3300 ? 'Quente' : v < 4800 ? 'Neutro' : 'Frio') + ` · ${v} K`,
      (v) => roomService(areaId, 'turn_on', { color_temp_kelvin: v }, supportsTemp));
    body.appendChild(temp.wrap);
    sheetControls.temp = temp;
  }
  if (ids.some(supportsColor)) {
    const wrap = document.createElement('div');
    wrap.className = 'control';
    wrap.innerHTML = `<div class="control-label"><span>Cor de todas</span></div><div class="swatches"></div>`;
    const grid = $('.swatches', wrap);
    grid.style.gridTemplateColumns = `repeat(${SWATCHES.length}, 1fr)`;
    for (const hs of SWATCHES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch';
      b.style.setProperty('--c', hsCss(hs));
      b.setAttribute('aria-label', `Cor ${hs[0]}°`);
      b.addEventListener('click', () => { navigator.vibrate?.(6); roomService(areaId, 'turn_on', { hs_color: hs }, supportsColor); });
      grid.appendChild(b);
    }
    body.appendChild(wrap);
  }
}

function updateRoomSheet(areaId) {
  const room = roomOf(areaId);
  if (!room) { closeSheet(); return; }
  const ids = roomLights(areaId);
  const lit = ids.filter((id) => isOn(id));
  const w = lit.reduce((acc, id) => acc + lightPower(id), 0);
  $('#sheet-title').textContent = room.name;
  $('#sheet-sub').textContent = lit.length ? `${lit.length} de ${ids.length} acesas · ${fmtEst(w)}` : `${ids.length} ${ids.length === 1 ? 'luz apagada' : 'luzes apagadas'}`;
  const icEl = $('#sheet-icon');
  icEl.innerHTML = icon('bulb');
  icEl.classList.toggle('on', lit.length > 0);
  icEl.style.setProperty('--glow', lit.length ? glowOf(lit[0]) : '255, 178, 74');
  const power = $('#sheet-power');
  power.hidden = false;
  power.disabled = false;
  power.classList.toggle('on', lit.length > 0);
  const avg = (arr) => Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
  const litBulbs = lit.filter((id) => id.startsWith('light.'));
  if (litBulbs.length) sheetControls.bright?.set(avg(litBulbs.map((id) => brightnessPct(states[id]))));
  const litTemps = lit.filter((id) => states[id].attributes.color_mode === 'color_temp' && states[id].attributes.color_temp_kelvin);
  if (litTemps.length) sheetControls.temp?.set(avg(litTemps.map((id) => states[id].attributes.color_temp_kelvin)));
  for (const b of sheetControls.lights?.children || []) {
    const on = isOn(b.dataset.id);
    b.classList.toggle('on', on);
    b.style.setProperty('--glow', glowOf(b.dataset.id));
    $('span', b).textContent = nameOf(b.dataset.id) + (isLocked(b.dataset.id) ? ' 🔒' : '');
  }
}

function build(rooms) {
  roomsEl.innerHTML = '';
  if (!rooms.length) { roomsEl.innerHTML = '<p class="empty">Nenhum aparelho encontrado no Home Assistant.</p>'; return; }
  for (const room of rooms) {
    const sec = document.createElement('section');
    sec.className = 'room';
    sec.dataset.area = room.areaId;
    const hasLights = room.items.some((i) => i.light);
    sec.innerHTML = `
      <div class="room-head">
        <div class="room-title"><h2></h2><span class="room-count"></span></div>
        ${hasLights ? `<div class="room-actions">
          <button class="room-btn" type="button" data-room-sheet aria-label="Luzes de ${escapeHtml(room.name)}">${icon('sliders')}</button>
          <button class="room-btn room-power" type="button">${icon('power')}</button>
        </div>` : ''}
      </div>
      <div class="grid"></div>`;
    $('h2', sec).textContent = room.name;
    $('.room-power', sec)?.addEventListener('click', () => roomToggle(room.areaId));
    $('[data-room-sheet]', sec)?.addEventListener('click', () => openSheet({ room: room.areaId }));
    const grid = $('.grid', sec);
    for (const item of room.items) grid.appendChild(makeTile(item));
    roomsEl.appendChild(sec);
  }
}

const tiles = new Map();
function makeTile(item) {
  const el = document.createElement('article');
  el.className = 'tile';
  el.dataset.id = item.id;
  const hasMore = true;
  el.innerHTML = `
    <button class="tile-main" type="button">
      <span class="tile-icon">${icon(itemIcon(item))}</span>
      <span class="tile-text"><span class="tile-badges"></span><span class="tile-name"></span><span class="tile-state"></span></span>
    </button>
    <button class="tile-more" type="button" aria-label="Ajustar">${icon('sliders')}</button>
    <span class="tile-bar"><i></i></span>`;
  const main = $('.tile-main', el);
  let longTimer = null, longFired = false;
  main.addEventListener('pointerdown', () => {
    longFired = false;
    if (!hasMore) return;
    longTimer = setTimeout(() => { longFired = true; navigator.vibrate?.(10); openSheet(item); }, 480);
  });
  const cancel = () => clearTimeout(longTimer);
  main.addEventListener('pointerup', cancel);
  main.addEventListener('pointerleave', cancel);
  main.addEventListener('pointercancel', cancel);
  main.addEventListener('contextmenu', (e) => e.preventDefault());
  main.addEventListener('click', () => { if (!longFired) primaryAction(item); });
  $('.tile-more', el)?.addEventListener('click', () => openSheet(item));
  tiles.set(item.id, { el, item });
  return el;
}

function updateTile(item) {
  const t = tiles.get(item.id);
  if (!t) return;
  t.item = item;
  const { el } = t;
  const s = states[item.id];
  const on = isOn(item.id);
  el.classList.toggle('on', on);
  el.classList.toggle('unavailable', unavailable(item.id));
  el.classList.toggle('pending', pendingIds.has(item.id));
  el.classList.toggle('moving', s.state === 'opening' || s.state === 'closing');
  el.style.setProperty('--glow', glowOf(item.id));
  $('.tile-name', el).textContent = displayName(item);
  el.classList.toggle('dnd', !!item.dnd);
  if (item.dnd) { const ic = $('.tile-icon', el); const want = icon(itemIcon(item)); if (ic.innerHTML !== want) ic.innerHTML = want; }
  $('.tile-state', el).textContent = stateText(item);
  $('.tile-main', el).setAttribute('aria-pressed', on ? 'true' : 'false');
  $('.tile-main', el).setAttribute('aria-label', `${nameOf(item.id)}: ${stateText(item)}`);
  let pct = null;
  if (item.domain === 'light' && on) pct = brightnessPct(s);
  if (item.domain === 'cover' && typeof s.attributes.current_position === 'number') pct = s.attributes.current_position;
  el.classList.toggle('has-bar', pct !== null);
  if (pct !== null) el.style.setProperty('--pct', pct + '%');
  if (item.domain === 'light') el.style.setProperty('--glow-strength', on ? (0.45 + 0.55 * brightnessPct(s) / 100).toFixed(2) : '1');
  const locked = isLocked(item.id);
  el.classList.toggle('locked', locked);
  el.classList.toggle('critical', locked && isCritical(item.id));
  const next = timersOf(item.id)[0];
  const badges = [];
  if (locked) badges.push(`<span class="badge" title="${isCritical(item.id) ? 'Equipamento crítico: desbloqueia com a palavra-chave' : 'Estado bloqueado'}">${icon('lock')}</span>`);
  if (next) badges.push(`<span class="badge timer" title="${ACTION_LABEL[next.action]} às ${clockAt(next.due)}">${icon('timer')}<em>${timeLeft(next.due)}</em></span>`);
  const html = badges.join('');
  const box = $('.tile-badges', el);
  if (box.innerHTML !== html) box.innerHTML = html;
}

// Grupo do resumo aberto (lista completa por baixo dos chips): 'lights' | 'covers' | 'plugs' | null.
let summaryOpen = null;
let summaryGroups = {};

function renderSummary(rooms) {
  const items = rooms.flatMap((r) => r.items);
  const lights = items.filter((i) => i.light);
  const covers = items.filter((i) => i.domain === 'cover');
  const plugs = items.filter((i) => i.domain === 'switch' && !i.light && !i.dnd);
  const dndOn = items.filter((i) => i.dnd && isOn(i.id));
  const lit = lights.filter((i) => isOn(i.id)).length;
  const open = covers.filter((i) => isOn(i.id)).length;
  const plugsOn = plugs.filter((i) => isOn(i.id)).length;
  const lightsW = items.filter((i) => i.domain === 'light').reduce((acc, i) => acc + lightWatts(i.id), 0);
  const total = items.reduce((acc, i) => acc + (i.power ? watts(i.power) || 0 : 0), 0) + lightsW;
  summaryGroups = { lights, covers, plugs, dnd: items.filter((i) => i.dnd) };
  const group = (key, cls, html) => `<button type="button" class="chip chip-btn ${cls} ${summaryOpen === key ? 'open' : ''}" data-group="${key}" aria-expanded="${summaryOpen === key}">${html}<em class="chev">${icon('down')}</em></button>`;
  const chips = [];
  chips.push(group('lights', lit ? 'lit' : '', lit ? `<i></i><b>${lit}</b> ${lit === 1 ? 'luz acesa' : 'luzes acesas'}` : '<i></i>Luzes apagadas'));
  if (covers.length) chips.push(group('covers', open ? 'sky' : '', open ? `<i></i><b>${open}</b> ${open === 1 ? 'estore aberto' : 'estores abertos'}` : '<i></i>Estores fechados'));
  if (plugs.length) chips.push(group('plugs', plugsOn ? 'lit' : '', plugsOn ? `<i></i><b>${plugsOn}</b> ${plugsOn === 1 ? 'tomada ligada' : 'tomadas ligadas'}` : '<i></i>Tomadas desligadas'));
  if (dndOn.length) chips.push(group('dnd', 'dnd', `${icon('bellOff')}Não perturbe${dndOn.length > 1 ? ` <b>${dndOn.length}</b>` : `: ${escapeHtml(displayName(dndOn[0]))}`}`));
  if (energyToday && energyToday.kwh > 0) {
    const kwh = energyToday.kwh.toLocaleString('pt-PT', { maximumFractionDigits: energyToday.kwh < 10 ? 2 : 1 });
    const cost = energyToday.cost != null ? ` · <b>≈${energyToday.cost.toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' })}</b>` : '';
    chips.push(`<span class="chip pow" title="Aparelhos medidos e luzes estimadas, desde a meia-noite"><i></i><b>≈${kwh} kWh</b> hoje${cost}</span>`);
  }
  if (total >= 1) chips.push(`<span class="chip pow" title="${lightsW ? `Inclui ${fmtEst(lightsW)} estimados das luzes` : ''}"><i></i><b>${lightsW ? '≈' : ''}${fmtWatts(total)}</b> agora</span>`);
  const html = chips.join('');
  const box = $('#summary');
  if (box.innerHTML !== html) box.innerHTML = html;
  renderSummaryDetail();
  scenes.lights = lights.map((i) => i.id);
  scenes.covers = covers.map((i) => i.id);
}

// Lista completa do grupo aberto: ligados primeiro; tocar abre o painel do aparelho.
function renderSummaryDetail() {
  const box = $('#summary-detail');
  const list = summaryOpen ? summaryGroups[summaryOpen] || [] : [];
  box.hidden = !list.length;
  if (!list.length) { box.innerHTML = ''; return; }
  const sorted = [...list].sort((a, b) => isOn(b.id) - isOn(a.id) || nameOf(a.id).localeCompare(nameOf(b.id), 'pt'));
  const html = sorted.map((i) => {
    const area = currentRooms.find((r) => r.items.some((x) => x.id === i.id))?.name || '';
    return `<button type="button" class="sd-item ${isOn(i.id) ? 'on' : ''} ${unavailable(i.id) ? 'unavailable' : ''}" data-id="${escapeHtml(i.id)}" style="--glow:${glowOf(i.id)}">
      <i></i><span class="sd-name">${escapeHtml(displayName(i))}${isLocked(i.id) ? ` <span class="sd-lock">${icon('lock')}</span>` : ''}</span>
      <span class="sd-state">${escapeHtml(stateText(i))}</span><small>${escapeHtml(area)}</small></button>`;
  }).join('');
  if (box.innerHTML !== html) box.innerHTML = html;
}

$('#summary').addEventListener('click', (e) => {
  const b = e.target.closest('[data-group]');
  if (!b) return;
  navigator.vibrate?.(6);
  summaryOpen = summaryOpen === b.dataset.group ? null : b.dataset.group;
  scheduleRender();
});
$('#summary-detail').addEventListener('click', (e) => {
  const b = e.target.closest('[data-id]');
  const item = b && itemOf(b.dataset.id);
  if (item) openSheet(item);
});

const weatherState = () => states['weather.casa'] || Object.entries(states).find(([id]) => id.startsWith('weather.'))?.[1];

/* ---------- chuva (previsão Open-Meteo pelo servidor da app) ---------- */

let rain = null;                 // resposta de /_casa/api/rain
const rainView = { day: null, hour: null };
// Intensidade em mm/h. Escala usual: leve < 2,5; moderada < 7,6; forte ≥ 7,6.
const LEVEL_MM = { moderate: 2.5, heavy: 7.6 };
const rainLevel = (mm) => (mm < 0.1 ? null : mm < LEVEL_MM.moderate ? 'Leve' : mm < LEVEL_MM.heavy ? 'Moderada' : 'Forte');
// Altura da barra: cada nível ocupa um terço do gráfico (como no iPhone).
function rainY(mm) {
  if (mm <= 0) return 0;
  if (mm < LEVEL_MM.moderate) return (mm / LEVEL_MM.moderate) * 33.3;
  if (mm < LEVEL_MM.heavy) return 33.3 + ((mm - LEVEL_MM.moderate) / (LEVEL_MM.heavy - LEVEL_MM.moderate)) * 33.3;
  return Math.min(100, 66.6 + ((mm - LEVEL_MM.heavy) / 12) * 33.4);
}

async function apiJson(method, path, body) {
  if (DEMO) return demoRain(path, body);
  const token = await accessToken();
  const res = await fetch('/_casa/api' + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error((await res.text()) || 'HTTP ' + res.status);
  return res.json();
}

async function refreshRain() {
  try {
    rain = await apiJson('GET', '/rain');
    renderForecastLine();
    if (sheetItem === 'weather') updateWeatherSheet(true);
  } catch { /* sem previsão: a frase fica escondida */ }
}

// Modo demonstração: uma tarde de chuva inventada.
let demoRainSettings = { enabled: false, level: 'heavy', announce: true, reopen: 'sun', reopen_from: '08:00', reopen_to: '20:00' };
function demoRain(path, body) {
  if (path === '/rain-settings') Object.assign(demoRainSettings, body);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const start = new Date(now); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - 1);
  const hourly = [], q15 = [];
  for (let i = 0; i < 24 * 8; i++) {
    const d = new Date(start.getTime() + i * 3600e3);
    const day = Math.floor(i / 24), h = d.getHours();
    const bump = (c, w, a) => a * Math.exp(-((h - c) ** 2) / (2 * w * w));
    const mm = day === 1 ? bump(now.getHours(), 1.6, 3.2) : day === 3 ? bump(9, 2, 9) : day === 5 ? bump(17, 1.2, 1.2) : 0;
    hourly.push({ t: stamp(d), mm: Math.round(mm * 10) / 10, prob: Math.round(Math.min(95, mm * 25 + 5)), code: mm > 0.1 ? 61 : 3 });
    for (let k = 0; k < 4; k++) q15.push({ t: stamp(new Date(d.getTime() + k * 900e3)), mm: Math.round(mm / 4 * 100) / 100 });
  }
  return { forecast: { hourly, q15 }, settings: { ...demoRainSettings }, event: {}, levels: LEVEL_MM, now: stamp(now) };
}

const hourOf = (t) => +t.slice(11, 13);
function rainNowIndex() {
  const h = rain?.forecast?.hourly || [];
  const now = rain?.now || '';
  let idx = -1;
  for (let i = 0; i < h.length; i++) if (h[i].t <= now) idx = i;
  return idx;
}

// Frase das próximas horas, por baixo da saudação.
function forecastSentence() {
  const h = rain?.forecast?.hourly;
  const i0 = rainNowIndex();
  if (!h || i0 < 0) return null;
  const next = h.slice(i0, i0 + 12);
  const wet = (x) => x.mm >= 0.1;
  const worst = (arr) => rainLevel(Math.max(...arr.map((x) => x.mm)))?.toLowerCase();
  if (wet(next[0])) {
    const end = next.findIndex((x) => !wet(x));
    const span = end < 0 ? next : next.slice(0, end);
    return end < 0 ? `Chuva ${worst(span)} nas próximas horas` : `Chuva ${worst(span)} até às ${hourOf(next[end].t)}h`;
  }
  const first = next.findIndex(wet);
  if (first > 0) {
    const rest = next.slice(first);
    const stop = rest.findIndex((x) => !wet(x));
    const span = stop < 0 ? rest : rest.slice(0, stop);
    const prob = Math.max(...span.map((x) => x.prob ?? 0));
    return `Chuva ${worst(span)} a partir das ${hourOf(next[first].t)}h${prob ? ` · ${prob} %` : ''}`;
  }
  return 'Sem chuva nas próximas 12 horas';
}

function renderForecastLine() {
  const el = $('#forecast-line');
  const text = forecastSentence();
  el.hidden = !text;
  if (!text) return;
  const ev = rain?.event;
  const html = `${icon(/^Sem/.test(text) ? 'cloud' : 'rain')}<span>${escapeHtml(text)}${ev?.active ? ' · estores fechados pela chuva' : ''}</span>`;
  if (el.innerHTML !== html) el.innerHTML = html;
}

function rainDays() {
  const h = rain?.forecast?.hourly || [];
  const today = (rain?.now || '').slice(0, 10);
  const days = [...new Set(h.map((x) => x.t.slice(0, 10)))].filter((d) => d >= today).slice(0, 7);
  return { days, today };
}

function buildWeather() {
  const body = $('#sheet-body');
  rainView.day = null; rainView.hour = null;
  body.innerHTML = `
    <div class="wx">
      <div class="wx-days" role="tablist"></div>
      <div class="wx-head"><small class="wx-when"></small><strong class="wx-level"></strong><span class="wx-what"></span></div>
      <div class="wx-chart" aria-label="Intensidade da chuva por hora">
        <div class="wx-bands"><span>Forte</span><span>Moderada</span><span>Leve</span></div>
        <div class="wx-bars"></div>
      </div>
      <div class="wx-ticks"><span>00</span><span>06</span><span>12</span><span>18</span></div>
      <div class="wx-sub"><b>Probabilidade de chuva</b><small class="wx-prob-day"></small></div>
      <div class="wx-prob"></div>
      <div class="wx-ticks"><span>00</span><span>06</span><span>12</span><span>18</span></div>
      <p class="wx-note" hidden></p>
    </div>
    <div class="wx-auto"></div>
    <div class="wx-conn"></div>`;
  $('.wx-days', body).addEventListener('click', (e) => {
    const b = e.target.closest('[data-day]');
    if (!b) return;
    rainView.day = b.dataset.day; rainView.hour = null;
    updateWeatherSheet(true);
  });
  $('.wx-bars', body).addEventListener('click', (e) => {
    const b = e.target.closest('[data-h]');
    if (!b) return;
    rainView.hour = +b.dataset.h;
    updateWeatherSheet(true);
  });
  if (!rain) refreshRain();
  sheetControls = { wxKey: '' };
}

function updateWeatherSheet(force) {
  const body = $('#sheet-body');
  if (!$('.wx', body)) return;
  const h = rain?.forecast?.hourly;
  const note = $('.wx-note', body);
  if (!h) { note.hidden = false; note.textContent = rain?.error ? 'Previsão indisponível de momento.' : 'A carregar a previsão…'; renderRainAuto(); return; }
  const { days, today } = rainDays();
  if (!rainView.day || !days.includes(rainView.day)) rainView.day = days[0];
  const dayRows = h.filter((x) => x.t.startsWith(rainView.day));
  const nowHour = rainView.day === today ? hourOf(rain.now) : -1;
  if (rainView.hour === null) {
    const firstWet = dayRows.find((x) => x.mm >= 0.1 && hourOf(x.t) >= Math.max(0, nowHour));
    rainView.hour = nowHour >= 0 ? (dayRows[nowHour]?.mm >= 0.1 || !firstWet ? nowHour : hourOf(firstWet.t)) : firstWet ? hourOf(firstWet.t) : 12;
  }
  const key = [rain.fetched, rainView.day, rainView.hour, JSON.stringify(rain.settings), JSON.stringify(rain.event)].join('|');
  if (!force && sheetControls.wxKey === key) return;
  sheetControls.wxKey = key;
  note.hidden = true;

  // Dias
  const wd = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];
  $('.wx-days', body).innerHTML = days.map((d) => {
    const dt = new Date(d + 'T12:00');
    const wetDay = h.some((x) => x.t.startsWith(d) && x.mm >= 0.1);
    return `<button type="button" class="wx-day ${d === rainView.day ? 'sel' : ''}" data-day="${d}" role="tab" aria-selected="${d === rainView.day}">
      <small>${wd[dt.getDay()]}</small><b>${dt.getDate()}</b><i class="${wetDay ? 'wet' : ''}"></i></button>`;
  }).join('');

  // Hora escolhida
  const sel = dayRows.find((x) => hourOf(x.t) === rainView.hour) || dayRows[0];
  const lvl = rainLevel(sel.mm);
  const pad = (n) => String(n).padStart(2, '0');
  const dLabel = new Date(rainView.day + 'T12:00').toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long' });
  $('.wx-when', body).textContent = `${dLabel} · ${pad(rainView.hour)}:00 – ${pad((rainView.hour + 1) % 24)}:00`;
  $('.wx-level', body).textContent = lvl || 'Sem chuva';
  $('.wx-what', body).textContent = lvl
    ? `${sel.mm.toLocaleString('pt-PT', { maximumFractionDigits: 1 })} mm${sel.prob != null ? ` · ${sel.prob} % de probabilidade` : ''}`
    : sel.prob != null ? `${sel.prob} % de probabilidade` : '';

  // Barras de intensidade
  $('.wx-bars', body).innerHTML = dayRows.map((x) => {
    const hh = hourOf(x.t);
    const cls = [hh < nowHour ? 'past' : '', hh === rainView.hour ? 'sel' : '', hh === nowHour ? 'now' : ''].join(' ');
    return `<button type="button" class="wx-bar ${cls}" data-h="${hh}" aria-label="${pad(hh)}h: ${rainLevel(x.mm) || 'sem chuva'}"><i style="height:${rainY(x.mm).toFixed(1)}%"></i></button>`;
  }).join('');

  // Probabilidade (SVG)
  const probs = dayRows.map((x) => x.prob ?? 0);
  $('.wx-prob-day', body).textContent = `máx. ${Math.max(...probs)} %`;
  const W = 240, H = 90, step = W / 24;
  const pts = probs.map((p, i) => `${(i * step + step / 2).toFixed(1)},${(H - (p / 100) * H).toFixed(1)}`);
  const pastW = nowHour > 0 ? nowHour * step : 0;
  $('.wx-prob', body).innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <defs><pattern id="wx-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" class="wx-hatch-line"/></pattern></defs>
      ${[25, 50, 75].map((p) => `<line x1="0" x2="${W}" y1="${H - (p / 100) * H}" y2="${H - (p / 100) * H}" class="wx-grid"/>`).join('')}
      ${pastW ? `<rect x="0" y="0" width="${pastW}" height="${H}" fill="url(#wx-hatch)"/>` : ''}
      <polygon points="${step / 2},${H} ${pts.join(' ')} ${W - step / 2},${H}" class="wx-area"/>
      <polyline points="${pts.join(' ')}" class="wx-line"/>
      <line x1="${rainView.hour * step + step / 2}" x2="${rainView.hour * step + step / 2}" y1="0" y2="${H}" class="wx-cursor"/>
    </svg>
    <div class="wx-prob-axis"><span>100 %</span><span>50 %</span><span>0 %</span></div>`;
  renderRainAuto();
}

// Automação de mau tempo (corre no servidor da app)
function renderRainAuto() {
  const box = $('#sheet-body .wx-auto');
  if (!box) return;
  const s = rain?.settings || { enabled: false, level: 'heavy', announce: true, reopen: 'sun', reopen_from: '08:00', reopen_to: '20:00' };
  const ev = rain?.event || {};
  const dnd = Object.entries(states).find(([id, st]) => /^switch\..*nao_perturbe$/.test(id) && st.state === 'on');
  const since = ev.active && ev.since ? new Date(ev.since * 1000).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' }) : '';
  box.innerHTML = `
    <div class="extra-row">
      <span class="extra-icon">${icon('blinds')}</span>
      <span class="extra-text"><b>Fechar estores com chuva</b><small>Fecha os estores, acende as luzes dessas divisões e avisa pela Alexa. Reabre quando passar, se ainda for dia.</small></span>
      <button class="switch ${s.enabled ? 'on' : ''}" type="button" role="switch" aria-checked="${s.enabled}" aria-label="Fechar estores com chuva" id="rain-enabled"><i></i></button>
    </div>
    <div class="extra-block ${s.enabled ? '' : 'disabled'}">
      <div class="extra-row plain"><span class="extra-text"><b>A partir de chuva</b></span></div>
      <div class="seg">${[['moderate', 'Moderada'], ['heavy', 'Forte']].map(([k, l]) => `<button type="button" class="${s.level === k ? 'sel' : ''}" data-level="${k}">${l}</button>`).join('')}</div>
      <div class="extra-row plain">
        <span class="extra-text"><b>Aviso pela Alexa</b><small>“Fechando janelas devido a mau tempo”${dnd ? ` · <span class="warn-text">o Echo está em Não perturbe e pode não falar</span>` : ''}</small></span>
        <button class="switch ${s.announce ? 'on' : ''}" type="button" role="switch" aria-checked="${s.announce}" aria-label="Aviso pela Alexa" id="rain-announce"><i></i></button>
      </div>
      <div class="extra-row plain"><span class="extra-text"><b>Reabrir quando passar</b><small>${s.reopen === 'window' ? `Só se a chuva acabar entre as ${s.reopen_from} e as ${s.reopen_to}; fora disso ficam fechados.` : 'Só se a chuva acabar com sol acima do horizonte; de noite ficam fechados.'}</small></span></div>
      <div class="seg">${[['sun', 'Enquanto houver sol'], ['window', 'Horário']].map(([k, l]) => `<button type="button" class="${(s.reopen || 'sun') === k ? 'sel' : ''}" data-reopen="${k}">${l}</button>`).join('')}</div>
      ${s.reopen === 'window' ? `<div class="reopen-times">
        <label class="pill time-pill">das <input type="time" id="reopen-from" value="${s.reopen_from}" aria-label="Reabrir a partir das"></label>
        <label class="pill time-pill">às <input type="time" id="reopen-to" value="${s.reopen_to}" aria-label="Reabrir até às"></label>
      </div>` : ''}
      ${ev.active ? `<p class="wx-event">${icon('rain')}<span>Estores fechados pela chuva desde as ${since}</span></p>` : ''}
    </div>`;
  const save = async (patch) => {
    navigator.vibrate?.(8);
    try { rain = await apiJson('POST', '/rain-settings', patch); updateWeatherSheet(true); renderForecastLine(); } catch (e) { toast('Não deu: ' + e.message); }
  };
  $('#rain-enabled', box).addEventListener('click', () => save({ enabled: !s.enabled }));
  $('#rain-announce', box).addEventListener('click', () => save({ announce: !s.announce }));
  for (const b of box.querySelectorAll('[data-level]')) b.addEventListener('click', () => save({ level: b.dataset.level }));
  for (const b of box.querySelectorAll('[data-reopen]')) b.addEventListener('click', () => save({ reopen: b.dataset.reopen }));
  for (const [id, key] of [['#reopen-from', 'reopen_from'], ['#reopen-to', 'reopen_to']]) {
    $(id, box)?.addEventListener('change', (e) => { if (e.target.value) save({ [key]: e.target.value }); });
  }
  const conn = $('#sheet-body .wx-conn');
  if (conn && !conn.childElementCount) {
    conn.innerHTML = `<p class="note">${ha.ws ? 'Ligado ao Home Assistant.' : 'Sem ligação ao Home Assistant. A tentar de novo…'} Previsão: Open-Meteo.</p>
      <button class="link-btn" type="button" id="logout">${icon('logout')}<span>Sair neste aparelho</span></button>`;
    $('#logout', conn).addEventListener('click', logout);
  }
}

function renderWeather() {
  const w = weatherState();
  if (!w) return;
  const [ic, label] = WEATHER[w.state] || ['cloud', w.state];
  $('#weather-icon').innerHTML = icon(ic);
  const t = w.attributes.temperature;
  $('#weather-temp').textContent = typeof t === 'number' ? `${Math.round(t)}°` : '—';
  $('#weather-cond').textContent = label;
}

function renderClock() {
  const now = new Date();
  const h = now.getHours();
  $('#greeting').textContent = h < 6 ? 'Boa noite' : h < 12 ? 'Bom dia' : h < 20 ? 'Boa tarde' : 'Boa noite';
  $('#date').textContent = now.toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long' });
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- ações ---------- */

function act(id, promise) {
  pendingIds.add(id);
  scheduleRender();
  promise.catch((err) => {
    toast(err?.message ? `Não deu: ${err.message}` : 'Não foi possível falar com a casa');
  }).finally(() => setTimeout(() => { pendingIds.delete(id); scheduleRender(); }, 4000));
}

function primaryAction(item) {
  if (unavailable(item.id)) { toast(`${nameOf(item.id)} está indisponível`); return; }
  if (isLocked(item.id)) { navigator.vibrate?.([10, 60, 10]); toast(`${nameOf(item.id)} está bloqueado`); shake(item.id); return; }
  navigator.vibrate?.(8);
  if (item.domain === 'cover') {
    const s = states[item.id];
    if (s.state === 'opening' || s.state === 'closing') act(item.id, ha.service('cover', 'stop_cover', item.id));
    else act(item.id, ha.service('cover', s.state === 'closed' ? 'open_cover' : 'close_cover', item.id));
    return;
  }
  act(item.id, ha.service(item.domain, 'toggle', item.id));
}

function shake(id) {
  const el = tiles.get(id)?.el;
  if (!el) return;
  el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake');
}

const scenes = { lights: [], covers: [] };
function sceneRun(domain, service, ids) {
  const free = ids.filter((id) => !isLocked(id));
  const skipped = ids.length - free.length;
  if (skipped) toast(`${skipped} ${skipped === 1 ? 'aparelho bloqueado ficou' : 'aparelhos bloqueados ficaram'} como estava${skipped === 1 ? '' : 'm'}`);
  return free.length ? ha.service(domain, service, free) : null;
}
function renderScenes() {
  const list = [
    { key: 'on', icon: 'bulb', label: 'Acender luzes', run: () => lightsService(scenes.lights, 'turn_on') },
    { key: 'off', icon: 'moonOff', label: 'Apagar luzes', run: () => lightsService(scenes.lights, 'turn_off') },
    { key: 'color', icon: 'palette', label: 'Cor das luzes', run: () => openSheet({ room: ALL }) },
    { key: 'open', icon: 'sunrise', label: 'Abrir estores', run: () => sceneRun('cover', 'open_cover', scenes.covers) },
    { key: 'close', icon: 'sunset', label: 'Fechar estores', run: () => sceneRun('cover', 'close_cover', scenes.covers) },
  ];
  const el = $('#scenes');
  el.innerHTML = '';
  for (const sc of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'scene';
    b.innerHTML = `${icon(sc.icon)}<span>${sc.label}</span>`;
    b.addEventListener('click', async () => {
      b.classList.add('busy');
      try { await sc.run(); } catch { toast('Não foi possível falar com a casa'); }
      setTimeout(() => b.classList.remove('busy'), 600);
    });
    el.appendChild(b);
  }
}

/* ---------- painel de detalhe ---------- */

const sheet = $('#sheet');
const backdrop = $('#backdrop');
let sheetItem = null;
let dragging = false;

function openSheet(item) {
  sheetItem = item;
  $('#sheet-body').innerHTML = '';
  $('#sheet-extras').innerHTML = '';
  extrasShown = -1;
  unlockAsk = false;
  timerDraft = { action: null, minutes: 30, at: '' };
  sheet.classList.toggle('wide', item === 'weather');
  if (item === 'settings') buildSettings();
  else if (item === 'weather') buildWeather();
  else if (item.room) buildRoom(item.room);
  else if (item.domain === 'light') buildLight(item);
  else if (item.domain === 'cover') buildCover(item);
  else buildSwitch(item);
  backdrop.hidden = false; sheet.hidden = false;
  requestAnimationFrame(() => { backdrop.classList.add('show'); sheet.classList.add('show'); });
  updateSheet();
}

function closeSheet() {
  sheetItem = null;
  backdrop.classList.remove('show'); sheet.classList.remove('show');
  setTimeout(() => { if (!sheetItem) { backdrop.hidden = true; sheet.hidden = true; } }, 320);
}
backdrop.addEventListener('click', closeSheet);
$('#sheet-close').innerHTML = icon('close');
$('#sheet-close').addEventListener('click', closeSheet);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sheetItem) closeSheet(); });
$('#sheet-power').innerHTML = icon('power');
$('#sheet-power').addEventListener('click', () => {
  if (!sheetItem || typeof sheetItem === 'string') return;
  if (sheetItem.room) roomToggle(sheetItem.room); else primaryAction(sheetItem);
});

function throttle(fn, ms) {
  let last = 0, timer = null, args = null;
  return (...a) => {
    args = a;
    const run = () => { last = Date.now(); timer = null; fn(...args); };
    const wait = ms - (Date.now() - last);
    if (wait <= 0) run(); else if (!timer) timer = setTimeout(run, wait);
  };
}

function rangeControl(label, cls, min, max, format, onSend) {
  const wrap = document.createElement('div');
  wrap.className = 'control';
  wrap.innerHTML = `<div class="control-label"><span>${label}</span><b></b></div><input class="range ${cls}" type="range" min="${min}" max="${max}" step="1" aria-label="${label}">`;
  const input = $('input', wrap);
  const out = $('b', wrap);
  const paint = () => {
    input.style.setProperty('--pct', ((input.value - min) / (max - min)) * 100 + '%');
    out.textContent = format(+input.value);
  };
  const send = throttle((v) => onSend(v), 350);
  input.addEventListener('pointerdown', () => { dragging = true; });
  input.addEventListener('input', () => { dragging = true; paint(); send(+input.value); });
  input.addEventListener('change', () => { onSend(+input.value); setTimeout(() => { dragging = false; }, 1200); });
  return { wrap, set(v) { if (!dragging) { input.value = v; paint(); } } };
}

const SWATCHES = [[0, 80], [22, 90], [42, 85], [95, 60], [150, 65], [195, 75], [230, 70], [285, 60], [325, 65]];
const hsCss = ([h, s]) => `hsl(${h} ${Math.min(100, s + 10)}% ${78 - s * 0.25}%)`;

let sheetControls = {};
function buildLight(item) {
  const a = states[item.id].attributes;
  const body = $('#sheet-body');
  sheetControls = {};
  const bright = rangeControl('Brilho', '', 1, 100, (v) => v + ' %', (v) => ha.service('light', 'turn_on', item.id, { brightness_pct: v }));
  body.appendChild(bright.wrap);
  sheetControls.bright = bright;
  const modes = a.supported_color_modes || [];
  if (modes.includes('color_temp')) {
    const min = a.min_color_temp_kelvin || 2000, max = a.max_color_temp_kelvin || 6500;
    const temp = rangeControl('Tom', 'temp', min, max, (v) => (v < 3300 ? 'Quente' : v < 4800 ? 'Neutro' : 'Frio') + ` · ${v} K`, (v) => ha.service('light', 'turn_on', item.id, { color_temp_kelvin: v }));
    body.appendChild(temp.wrap);
    sheetControls.temp = temp;
  }
  if (modes.some((m) => ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'].includes(m))) {
    const wrap = document.createElement('div');
    wrap.className = 'control';
    wrap.innerHTML = `<div class="control-label"><span>Cor</span>${(a.supported_color_modes || []).includes('rgbw') ? '<small title="A integração não informa a cor real da lâmpada">não confirmada</small>' : ''}</div><div class="swatches"></div>`;
    const grid = $('.swatches', wrap);
    grid.style.gridTemplateColumns = `repeat(${SWATCHES.length}, 1fr)`;
    for (const hs of SWATCHES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch';
      b.style.setProperty('--c', hsCss(hs));
      b.setAttribute('aria-label', `Cor ${hs[0]}°`);
      b.addEventListener('click', () => { navigator.vibrate?.(6); ha.service('light', 'turn_on', item.id, { hs_color: hs }); });
      grid.appendChild(b);
    }
    body.appendChild(wrap);
  }
  const effects = (a.effect_list || []).filter((e) => e.toLowerCase() !== 'off');
  if (effects.length) {
    const wrap = document.createElement('div');
    wrap.className = 'control';
    wrap.innerHTML = `<div class="control-label"><span>Efeitos</span></div><div class="chips"></div>`;
    const box = $('.chips', wrap);
    for (const name of ['Off', ...effects]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pill';
      b.dataset.effect = name;
      b.textContent = name === 'Off' ? 'Nenhum' : name;
      b.addEventListener('click', () => ha.service('light', 'turn_on', item.id, { effect: name }));
      box.appendChild(b);
    }
    body.appendChild(wrap);
    sheetControls.effects = box;
  }
}

function buildCover(item) {
  const body = $('#sheet-body');
  body.innerHTML = `
    <div class="cover-ui">
      <div class="shutter" role="slider" aria-label="Posição" aria-valuemin="0" aria-valuemax="100" tabindex="0">
        <div class="shutter-slats"></div><div class="shutter-pct"></div>
      </div>
      <div class="cover-btns">
        <button class="cover-btn" type="button" data-s="open_cover" aria-label="Abrir">${icon('up')}</button>
        <button class="cover-btn" type="button" data-s="stop_cover" aria-label="Parar">${icon('stop')}</button>
        <button class="cover-btn" type="button" data-s="close_cover" aria-label="Fechar">${icon('down')}</button>
      </div>
    </div>`;
  for (const b of body.querySelectorAll('.cover-btn')) {
    b.addEventListener('click', () => { navigator.vibrate?.(8); act(item.id, ha.service('cover', b.dataset.s, item.id)); });
  }
  const shutter = $('.shutter', body);
  const supportsPos = (states[item.id].attributes.supported_features & 4) === 4;
  const setVisual = (pos) => {
    shutter.style.setProperty('--pos', pos);
    $('.shutter-pct', body).textContent = pos + ' %';
    shutter.setAttribute('aria-valuenow', pos);
  };
  let target = null;
  const posFromEvent = (e) => {
    const r = shutter.getBoundingClientRect();
    return Math.round(Math.min(100, Math.max(0, 100 - ((e.clientY - r.top) / r.height) * 100)));
  };
  if (supportsPos) {
    shutter.addEventListener('pointerdown', (e) => {
      dragging = true; shutter.classList.add('dragging'); shutter.setPointerCapture(e.pointerId);
      target = posFromEvent(e); setVisual(target);
    });
    shutter.addEventListener('pointermove', (e) => { if (shutter.classList.contains('dragging')) { target = posFromEvent(e); setVisual(target); } });
    const end = () => {
      if (!shutter.classList.contains('dragging')) return;
      shutter.classList.remove('dragging');
      if (target !== null) act(item.id, ha.service('cover', 'set_cover_position', item.id, { position: target }));
      setTimeout(() => { dragging = false; }, 1500);
    };
    shutter.addEventListener('pointerup', end);
    shutter.addEventListener('pointercancel', end);
    shutter.addEventListener('keydown', (e) => {
      const cur = states[item.id].attributes.current_position ?? 0;
      const step = e.key === 'ArrowUp' ? 10 : e.key === 'ArrowDown' ? -10 : 0;
      if (step) { e.preventDefault(); const p = Math.min(100, Math.max(0, cur + step)); setVisual(p); act(item.id, ha.service('cover', 'set_cover_position', item.id, { position: p })); }
    });
  }
  sheetControls = { setVisual, shutter };
}

function buildSwitch(item) {
  const body = $('#sheet-body');
  body.innerHTML = `<button class="big-toggle" type="button"></button>${item.dnd ? '<p class="note dnd-note"></p>' : ''}<div class="stat-row"></div>`;
  $('.big-toggle', body).addEventListener('click', () => primaryAction(item));
  const stats = [];
  for (const e of registry.byDevice.get(registry.entities.find((x) => x.entity_id === item.id)?.device_id) || []) {
    const st = states[e.entity_id];
    if (!e.entity_id.startsWith('sensor.') || !st) continue;
    const dc = st.attributes.device_class;
    if (['power', 'energy', 'voltage', 'current'].includes(dc)) stats.push(e.entity_id);
  }
  sheetControls = { stats };
}

function buildSettings() {
  const body = $('#sheet-body');
  const online = !!ha.ws;
  body.innerHTML = `
    <p class="note">${online ? 'Ligado ao Home Assistant.' : 'Sem ligação ao Home Assistant. A tentar de novo…'}</p>
    <button class="link-btn" type="button" id="logout">${icon('logout')}<span>Sair neste aparelho</span></button>`;
  $('#logout', body).addEventListener('click', logout);
}

/* Bloqueio e temporizador, no fim do painel de cada aparelho */
let extrasShown = -1;
let timerDraft = { action: null, minutes: 30, at: '' };
const DURATIONS = [[15, '15 min'], [30, '30 min'], [60, '1 h'], [120, '2 h'], [240, '4 h']];

function actionsFor(item) {
  return item.domain === 'cover' ? ['open_cover', 'close_cover'] : ['turn_on', 'turn_off'];
}

let unlockAsk = false; // equipamento crítico: a pedir a palavra-chave para desbloquear

function renderExtras(item) {
  const box = $('#sheet-extras');
  const locked = isLocked(item.id);
  const critical = isCritical(item.id);
  const acts = actionsFor(item);
  if (!timerDraft.action) timerDraft.action = isOn(item.id) ? acts[1] : acts[0];
  const list = timersOf(item.id);
  const lockHint = locked
    ? (critical ? `Equipamento crítico: só desbloqueia escrevendo «${UNLOCK_WORD}».` : 'Esta app não deixa ligar nem desligar.')
    : 'Evita ligar ou desligar sem querer.';
  box.innerHTML = `
    <div class="extra-row">
      <span class="extra-icon">${icon(locked ? 'lock' : 'unlock')}</span>
      <span class="extra-text"><b>Bloquear estado</b><small>${lockHint}</small></span>
      <button class="switch ${locked ? 'on' : ''}" type="button" role="switch" aria-checked="${locked}" aria-label="Bloquear estado" id="lock-toggle"><i></i></button>
    </div>
    ${locked && critical && unlockAsk ? `
    <form class="unlock-ask" id="unlock-form" autocomplete="off">
      <label>Escreve <b>${UNLOCK_WORD}</b> para confirmar</label>
      <div class="unlock-row">
        <input type="text" id="unlock-word" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="${UNLOCK_WORD}" aria-label="Palavra-chave">
        <button class="btn-primary small" type="submit" disabled>${icon('unlock')}<span>Desbloquear</span></button>
      </div>
    </form>` : ''}
    <div class="extra-row">
      <span class="extra-icon ${critical ? 'warn' : ''}">${icon('alert')}</span>
      <span class="extra-text"><b>Equipamento crítico</b><small>${critical && locked ? 'Desbloqueia primeiro para deixar de ser crítico.' : 'Fica bloqueado e só desbloqueia com a palavra-chave.'}</small></span>
      <button class="switch ${critical ? 'on' : ''}" type="button" role="switch" aria-checked="${critical}" aria-label="Equipamento crítico" id="critical-toggle" ${critical && locked ? 'disabled' : ''}><i></i></button>
    </div>
    ${item.domain === 'switch' ? `
    <div class="extra-row">
      <span class="extra-icon">${icon('bulb')}</span>
      <span class="extra-text"><b>É uma luz</b><small>Entra em acender e apagar todas as luzes, sem brilho nem cor.</small></span>
      <button class="switch ${extras.asLights.has(item.id) ? 'on' : ''}" type="button" role="switch" aria-checked="${extras.asLights.has(item.id)}" aria-label="É uma luz" id="light-toggle"><i></i></button>
    </div>` : ''}
    <div class="extra-block ${locked ? 'disabled' : ''}">
      <div class="extra-row plain">
        <span class="extra-icon">${icon('timer')}</span>
        <span class="extra-text"><b>Temporizador</b><small>${locked ? 'Desbloqueia para agendar.' : 'Corre na casa, mesmo com a app fechada.'}</small></span>
      </div>
      ${list.map((t) => `
        <div class="timer-item">
          <span><b>${ACTION_LABEL[t.action]}</b> daqui a <span class="tm-left" data-due="${t.due}">${timeLeft(t.due)}</span> <small>· às ${clockAt(t.due)}</small></span>
          <button class="round-btn small ghost" type="button" data-cancel="${t.id}" aria-label="Cancelar temporizador">${icon('close')}</button>
        </div>`).join('')}
      <div class="seg">${acts.map((a) => `<button type="button" class="${a === timerDraft.action ? 'sel' : ''}" data-act="${a}">${ACTION_LABEL[a]}</button>`).join('')}</div>
      <div class="chips durations">
        ${DURATIONS.map(([m, l]) => `<button type="button" class="pill ${!timerDraft.at && timerDraft.minutes === m ? 'sel' : ''}" data-min="${m}">${l}</button>`).join('')}
        <label class="pill time-pill ${timerDraft.at ? 'sel' : ''}">às <input type="time" value="${timerDraft.at}" aria-label="Hora"></label>
      </div>
      <button class="btn-primary small" type="button" id="timer-add">${icon('timer')}<span></span></button>
    </div>`;
  const label = () => {
    const when = timerDraft.at ? `às ${timerDraft.at}` : `daqui a ${DURATIONS.find(([m]) => m === timerDraft.minutes)?.[1]}`;
    $('#timer-add span', box).textContent = `${ACTION_LABEL[timerDraft.action]} ${when}`;
  };
  label();

  const rerender = () => { extrasShown = -1; updateSheet(); };
  $('#lock-toggle', box).addEventListener('click', async () => {
    navigator.vibrate?.(8);
    if (isLocked(item.id) && isCritical(item.id)) {
      unlockAsk = !unlockAsk;
      rerender();
      if (unlockAsk) setTimeout(() => $('#unlock-word')?.focus(), 50);
      return;
    }
    try { await api('POST', '/locks', { entity_id: item.id, locked: !isLocked(item.id) }); } catch (e) { toast('Não deu: ' + e.message); }
  });
  const form = $('#unlock-form', box);
  if (form) {
    const input = $('#unlock-word', form);
    const submit = $('button[type=submit]', form);
    input.addEventListener('input', () => { submit.disabled = input.value.trim().toLowerCase() !== UNLOCK_WORD; });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('POST', '/locks', { entity_id: item.id, locked: false, confirm: input.value });
        unlockAsk = false;
        toast(`${nameOf(item.id)} desbloqueado`);
      } catch (err) { navigator.vibrate?.([10, 60, 10]); toast('Não deu: ' + err.message); }
    });
  }
  $('#critical-toggle', box).addEventListener('click', async () => {
    navigator.vibrate?.(8);
    const next = !isCritical(item.id);
    try {
      await api('POST', '/critical', { entity_id: item.id, critical: next });
      if (next) toast(`${nameOf(item.id)} é crítico e ficou bloqueado`);
    } catch (e) { toast('Não deu: ' + e.message); }
  });
  $('#light-toggle', box)?.addEventListener('click', async () => {
    navigator.vibrate?.(8);
    try { await api('POST', '/as-light', { entity_id: item.id, light: !extras.asLights.has(item.id) }); } catch (e) { toast('Não deu: ' + e.message); }
  });
  for (const b of box.querySelectorAll('[data-cancel]')) {
    b.addEventListener('click', async () => {
      try { await api('DELETE', '/timers/' + b.dataset.cancel); toast('Temporizador cancelado'); } catch (e) { toast('Não deu: ' + e.message); }
    });
  }
  for (const b of box.querySelectorAll('[data-act]')) {
    b.addEventListener('click', () => {
      timerDraft.action = b.dataset.act;
      box.querySelectorAll('[data-act]').forEach((x) => x.classList.toggle('sel', x === b));
      label();
    });
  }
  const timeInput = $('.time-pill input', box);
  for (const b of box.querySelectorAll('[data-min]')) {
    b.addEventListener('click', () => {
      timerDraft.minutes = +b.dataset.min; timerDraft.at = ''; timeInput.value = '';
      box.querySelectorAll('.durations .pill').forEach((x) => x.classList.toggle('sel', x === b));
      label();
    });
  }
  timeInput.addEventListener('change', () => {
    timerDraft.at = timeInput.value;
    box.querySelectorAll('[data-min]').forEach((x) => x.classList.toggle('sel', !timerDraft.at && +x.dataset.min === timerDraft.minutes));
    $('.time-pill', box).classList.toggle('sel', !!timerDraft.at);
    label();
  });
  $('#timer-add', box).addEventListener('click', async () => {
    const nowMs = Date.now() + extras.offset;
    let due;
    if (timerDraft.at) {
      const [h, m] = timerDraft.at.split(':').map(Number);
      const d = new Date(); d.setHours(h, m, 0, 0);
      if (d.getTime() <= Date.now() + 30_000) d.setDate(d.getDate() + 1);
      due = (d.getTime() + extras.offset) / 1000;
    } else {
      due = (nowMs + timerDraft.minutes * 60_000) / 1000;
    }
    try {
      await api('POST', '/timers', { entity_id: item.id, action: timerDraft.action, due });
      navigator.vibrate?.(10);
      toast(`${ACTION_LABEL[timerDraft.action]} ${nameOf(item.id)} às ${clockAt(due)}`);
    } catch (e) { toast('Não deu: ' + e.message); }
  });
}

function updateSheet() {
  const item = sheetItem;
  if (item?.room) { $('#sheet-body').classList.remove('locked'); updateRoomSheet(item.room); return; }
  if (typeof item !== 'string' && item) {
    if (extrasShown !== extras.version) { extrasShown = extras.version; renderExtras(item); }
    else for (const el of document.querySelectorAll('#sheet-extras .tm-left')) el.textContent = timeLeft(+el.dataset.due);
    const locked = isLocked(item.id);
    $('#sheet-body').classList.toggle('locked', locked);
    $('#sheet-power').disabled = locked;
  } else {
    $('#sheet-body').classList.remove('locked');
    $('#sheet-power').disabled = false;
  }
  const icEl = $('#sheet-icon');
  const power = $('#sheet-power');
  if (item === 'settings') {
    $('#sheet-title').textContent = 'Casa';
    $('#sheet-sub').textContent = ha.ws ? 'Ligado' : 'Sem ligação';
    icEl.innerHTML = icon('home'); icEl.classList.remove('on');
    power.hidden = true;
    return;
  }
  if (item === 'weather') {
    const w = weatherState();
    $('#sheet-title').textContent = 'Tempo';
    $('#sheet-sub').textContent = w ? `${typeof w.attributes.temperature === 'number' ? Math.round(w.attributes.temperature) + '° · ' : ''}${(WEATHER[w.state] || [, w.state])[1]}` : '';
    icEl.innerHTML = icon(w ? (WEATHER[w.state] || ['cloud'])[0] : 'cloud'); icEl.classList.remove('on');
    power.hidden = true;
    updateWeatherSheet();
    return;
  }
  const s = states[item.id];
  if (!s) { closeSheet(); return; }
  const on = isOn(item.id);
  $('#sheet-title').textContent = displayName(item);
  $('#sheet-sub').textContent = stateText(item);
  icEl.innerHTML = icon(itemIcon(item));
  icEl.classList.toggle('on', on);
  icEl.style.setProperty('--glow', glowOf(item.id));
  power.hidden = item.domain === 'cover' || item.domain === 'switch';
  power.classList.toggle('on', on);

  if (item.domain === 'light') {
    sheetControls.bright?.set(on ? brightnessPct(s) : 1);
    if (sheetControls.temp && s.attributes.color_temp_kelvin) sheetControls.temp.set(s.attributes.color_temp_kelvin);
    if (sheetControls.effects) {
      const cur = (s.attributes.effect || 'off').toLowerCase();
      for (const b of sheetControls.effects.children) b.classList.toggle('sel', b.dataset.effect.toLowerCase() === cur);
    }
  } else if (item.domain === 'cover') {
    const sun = states['sun.sun'];
    sheetControls.shutter?.classList.toggle('night', sun?.state === 'below_horizon');
    if (!dragging) sheetControls.setVisual?.(s.attributes.current_position ?? (s.state === 'closed' ? 0 : 100));
  } else {
    const btn = $('#sheet-body .big-toggle');
    if (btn && item.dnd) {
      btn.classList.toggle('on', on); btn.classList.add('dnd');
      btn.innerHTML = `${icon(on ? 'bellOff' : 'bell')}<span>${on ? 'Não perturbe ligado' : 'Não perturbe desligado'}</span>`;
      const note = $('#sheet-body .dnd-note');
      const txt = on ? 'Sem anúncios nem notificações (o aviso de chuva também não toca). Toca para voltar a ouvir.' : 'Anúncios e notificações tocam normalmente. Toca para silenciar.';
      if (note && note.textContent !== txt) note.textContent = txt;
    } else if (btn) { btn.classList.toggle('on', on); btn.innerHTML = `${icon('power')}<span>${on ? 'Ligado' : 'Desligado'}</span>`; }
    const row = $('#sheet-body .stat-row');
    if (row) {
      const labels = { power: 'Agora', energy: 'Energia', voltage: 'Tensão', current: 'Corrente' };
      row.innerHTML = (sheetControls.stats || []).map((id) => {
        const st = states[id];
        const v = parseFloat(st.state);
        const unit = st.attributes.unit_of_measurement || '';
        const txt = Number.isFinite(v) ? `${v.toLocaleString('pt-PT', { maximumFractionDigits: v < 10 ? 2 : 1 })} ${unit}` : '—';
        const label = (st.attributes.friendly_name || '').replace(nameOf(item.id), '').trim() || labels[st.attributes.device_class];
        return `<div class="stat"><small>${escapeHtml(label)}</small><strong>${escapeHtml(txt)}</strong></div>`;
      }).join('');
    }
  }
}

$('#weather').addEventListener('click', () => openSheet('weather'));
$('#forecast-line').addEventListener('click', () => openSheet('weather'));

/* ---------- arranque e religação ---------- */

function setStatus(kind) {
  const dot = $('#status');
  dot.className = 'status-dot ' + kind;
  dot.title = { online: 'Ligado', offline: 'Sem ligação', connecting: 'A ligar…' }[kind];
}

let toastTimer = null;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

function scheduleRetry() {
  if (retryTimer) return;
  setStatus('offline');
  retryTimer = setTimeout(() => { retryTimer = null; start(); }, backoff);
  backoff = Math.min(backoff * 2, 30_000);
}

ha.onclose = scheduleRetry;

async function start() {
  setStatus('connecting');
  let token;
  try { token = DEMO ? 'demo' : await accessToken(); } catch { scheduleRetry(); return; }
  if (!token) { $('#loading').hidden = true; $('#login').hidden = false; return; }
  try {
    await ha.open(token);
  } catch (err) {
    if (err.message === 'auth_invalid') {
      const saved = authStore.get();
      if (saved) { saved.expires = 0; authStore.set(saved); }
    }
    scheduleRetry();
    return;
  }
  backoff = 1000;
  try {
    const [areas, devices, entities] = await Promise.all([
      ha.send({ type: 'config/area_registry/list' }),
      ha.send({ type: 'config/device_registry/list' }),
      ha.send({ type: 'config/entity_registry/list' }),
    ]);
    registry = buildRegistry(areas, devices, entities);
    for (const k of Object.keys(states)) delete states[k];
    structureKey = '';
    await ha.subscribe({ type: 'subscribe_entities' }, (ev) => { applyDiff(ev); scheduleRender(); });
    refreshExtras();
    refreshEnergy();
    refreshRain();
    setStatus('online');
    $('#loading').hidden = true;
    $('#login').hidden = true;
  } catch {
    ha.close();
  }
}

let checking = false;
async function healthCheck() {
  if (DEMO || !ha.ws || checking) return;
  checking = true;
  try { await ha.ping(); }
  catch { backoff = 500; ha.drop(); }
  finally { checking = false; }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!ha.ws && !retryTimer) { backoff = 1000; start(); return; }
  healthCheck();
  refreshExtras();
});
window.addEventListener('pageshow', (e) => { if (e.persisted) healthCheck(); });
window.addEventListener('online', healthCheck);
setInterval(() => { if (document.visibilityState === 'visible') healthCheck(); }, 20_000);

$('#login-mark').innerHTML = icon('home');
$('#login-btn').addEventListener('click', goToLogin);
renderClock();
setInterval(renderClock, 30_000);
setInterval(scheduleRender, 15_000); // contagem dos temporizadores
setInterval(() => { if (document.visibilityState === 'visible') refreshEnergy(); }, 5 * 60_000);
setInterval(() => { if (document.visibilityState === 'visible') refreshRain(); }, 10 * 60_000);
setInterval(() => { if (ha.ws && document.visibilityState === 'visible') refreshExtras(); }, 15_000);
renderScenes();
start();
