import { icon, iconFor, WEATHER } from './icons.js';

const $ = (sel, el = document) => el.querySelector(sel);
const CLIENT_ID = location.origin + '/';
const AUTH_KEY = 'casa.auth';
// Ordem das divisões (nomes das áreas do HA, sem maiúsculas); as que não estão aqui vêm depois, por ordem alfabética.
const AREA_ORDER = ['hall', 'sala', 'sala de estar', 'cozinha', 'quarto', 'escritório', 'casa de banho', 'lavandaria', 'despensa', 'garagem'];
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
    if (!target) return;
    const ids = [].concat(target.entity_id);
    const c = {};
    for (const id of ids) {
      const s = states[id];
      if (!s) continue;
      const p = { a: {} };
      if (domain === 'media_player') {
        if (service === 'media_pause') { p.s = 'paused'; p.lc = Date.now() / 1000; }
        else if (service === 'media_play') p.s = 'playing';
        else if (service === 'media_next_track') p.a = { media_title: 'Noite Longa', media_artist: 'Artista Três', media_position: 0, media_position_updated_at: new Date().toISOString() };
        else if (service === 'volume_set') p.a.volume_level = data.volume_level;
      } else if (domain === 'cover') {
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
  if (ev.a) for (const [id, s] of Object.entries(ev.a)) states[id] = { state: s.s, attributes: s.a || {}, lc: s.lc };
  if (ev.c) for (const [id, d] of Object.entries(ev.c)) {
    const cur = states[id];
    if (!cur) continue;
    if (d['+']) {
      if (d['+'].s !== undefined) cur.state = d['+'].s;
      if (d['+'].lc !== undefined) cur.lc = d['+'].lc;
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

const extras = { locks: new Set(), timers: [], asLights: new Set(), critical: new Set(), cinema: false, cinemaAuto: true, plex: false, tvFav: null, offset: 0, version: 0 };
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
  if (data.music) applyQueues(data.music);
  const sig = JSON.stringify([data.locks, data.timers, data.as_lights, data.critical, data.music_lights, data.cinema, data.tv_favorites]);
  if (sig === extrasSig) return;
  extrasSig = sig;
  extras.locks = new Set(data.locks);
  extras.timers = data.timers;
  extras.asLights = new Set(data.as_lights || []);
  extras.critical = new Set(data.critical || []);
  if (data.music_lights) Object.assign(ml, data.music_lights);
  if (data.cinema) { extras.plex = data.cinema.plex; extras.cinemaAuto = data.cinema.auto; }
  if (data.cinema && data.cinema.active !== extras.cinema) { extras.cinema = data.cinema.active; renderScenes(); }
  extras.tvFav = data.tv_favorites || null;
  extras.version++;
  scheduleRender();
}

const demoExtras = { locks: [], timers: [], as_lights: [], critical: [], cinema: false, auto: true };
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
    } else if (path === '/tv-favorites') {
      demoExtras.tvFav = body.sources;
    } else if (path === '/cinema') {
      if ('on' in body) demoExtras.cinema = body.on;
      if ('auto' in body) demoExtras.auto = body.auto;
    } else if (path.startsWith('/music-lights')) {
      demoMusicLights(path, body);
    } else if (path.startsWith('/timers/')) {
      demoExtras.timers = demoExtras.timers.filter((t) => t.id !== path.slice(8));
    }
    const data = { locks: [...demoExtras.locks], timers: [...demoExtras.timers].sort((a, b) => a.due - b.due), as_lights: [...demoExtras.as_lights], critical: [...demoExtras.critical], music_lights: { ...demoMl }, cinema: { active: demoExtras.cinema, auto: demoExtras.auto, plex: true }, tv_favorites: demoExtras.tvFav, now: Date.now() / 1000 };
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
let energyGrid = null;           // { stat, price } da fonte "Rede elétrica" do painel de Energia
async function refreshEnergy() {
  if (DEMO) { energyToday = { kwh: 3.42, cost: 3.42 * DEMO_PRICE }; energyGrid = { stat: 'demo', price: DEMO_PRICE, devices: [] }; scheduleRender(); return; }
  if (!ha.ws) return;
  try {
    const prefs = await ha.send({ type: 'energy/get_prefs' });
    const grid = (prefs?.energy_sources || []).find((s) => s.type === 'grid' && s.stat_energy_from);
    if (!grid) { energyToday = null; energyGrid = null; return; }
    energyGrid = { stat: grid.stat_energy_from, price: grid.number_energy_price ?? null,
      devices: (prefs.device_consumption || []).filter((d) => d.stat_consumption).map((d) => ({ stat: d.stat_consumption, name: d.name || null })) };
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
const LIGHT_RATED_W = { bulb: 9, strip: 14, lamp: 24 };
function lightWatts(id) {
  const s = states[id];
  if (s?.state !== 'on') return 0;
  // Luminárias de pé Govee (Floor Lamp Basic, H6076): 24 W nominais.
  const kind = /lumin[aá]ria/i.test(nameOf(id)) ? 'lamp' : iconFor('light', nameOf(id));
  const rated = LIGHT_RATED_W[kind] ?? 9;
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

// As lâmpadas AiDot (RGBW) mostravam a última cor enviada pelo HA, mesmo depois de voltarem ao
// branco. Desde 2026-12-05 o servidor da app lê o que elas reportam e acerta o HA (lights.py),
// por isso a cor deixou de ser marcada como "não confirmada".
const colorUnconfirmed = () => false;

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
  if (item.domain === 'light') return s.state === 'on' ? `${brightnessPct(s)} % · ${mlActive(item.id) ? 'com a música' : fmtEst(lightWatts(item.id))}` : 'Desligada';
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
  renderMedia();
  renderTv();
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
      (v) => { mlRelease(ids.filter(supportsTemp)); return roomService(areaId, 'turn_on', { color_temp_kelvin: v }, supportsTemp); });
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
      b.addEventListener('click', () => { navigator.vibrate?.(6); mlRelease(ids.filter(supportsColor)); roomService(areaId, 'turn_on', { hs_color: hs }, supportsColor); });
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
  renderScenes();   // o atalho Música depende de haver um Echo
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
  el.classList.toggle('looping', on && mlActive(item.id));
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

// Grupos que se recolhem numa pílula (Status e Atalhos): abertos ou não, neste aparelho.
const FOLD_KEY = 'casa.folds';
const folds = (() => { try { return { status: false, scenes: false, tv: true, ...JSON.parse(localStorage.getItem(FOLD_KEY)) }; } catch { return { status: false, scenes: false, tv: true }; } })();
function setFold(key, open) {
  navigator.vibrate?.(6);
  folds[key] = open;
  try { localStorage.setItem(FOLD_KEY, JSON.stringify(folds)); } catch {}
}
// Abre da esquerda para a direita. A classe sai logo, senão cada redesenho repetia a animação.
function reveal(box) {
  box.classList.add('reveal');
  setTimeout(() => box.classList.remove('reveal'), 380);
}
const foldClose = (cls, label) => `<button type="button" class="${cls} fold-close" data-fold="0" aria-label="Recolher ${label}" title="Recolher">${icon('left')}</button>`;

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
  summaryGroups = { lights, covers, plugs, dnd: items.filter((i) => i.dnd), power: items.filter((i) => drawing(i) >= 0.5) };
  const group = (key, cls, html) => `<button type="button" class="chip chip-btn ${cls} ${summaryOpen === key ? 'open' : ''}" data-group="${key}" aria-expanded="${summaryOpen === key}">${html}<em class="chev">${icon('down')}</em></button>`;
  const chips = [];
  chips.push(group('lights', lit ? 'lit' : '', lit ? `<i></i><b>${lit}</b> ${lit === 1 ? 'luz acesa' : 'luzes acesas'}` : '<i></i>Luzes apagadas'));
  if (covers.length) chips.push(group('covers', open ? 'sky' : '', open ? `<i></i><b>${open}</b> ${open === 1 ? 'estore aberto' : 'estores abertos'}` : '<i></i>Estores fechados'));
  if (plugs.length) chips.push(group('plugs', plugsOn ? 'lit' : '', plugsOn ? `<i></i><b>${plugsOn}</b> ${plugsOn === 1 ? 'tomada ligada' : 'tomadas ligadas'}` : '<i></i>Tomadas desligadas'));
  if (dndOn.length) chips.push(group('dnd', 'dnd', `${icon('bellOff')}Não perturbe${dndOn.length > 1 ? ` <b>${dndOn.length}</b>` : `: ${escapeHtml(displayName(dndOn[0]))}`}`));
  if (energyToday && energyToday.kwh > 0) {
    const kwh = energyToday.kwh.toLocaleString('pt-PT', { maximumFractionDigits: energyToday.kwh < 10 ? 2 : 1 });
    const cost = energyToday.cost != null ? ` · <b>≈${energyToday.cost.toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' })}</b>` : '';
    chips.push(`<button type="button" class="chip chip-btn pow" data-energy title="Aparelhos medidos e luzes estimadas, desde a meia-noite. Toca para ver o histórico."><i></i><b>≈${kwh} kWh</b> hoje${cost}<em class="chev">${icon('chart')}</em></button>`);
  }
  const status = folds.status
    ? `<span class="fold-in">${chips.join('')}${foldClose('chip chip-btn', 'o status')}</span>`
    : `<button type="button" class="chip chip-btn fold-pill" data-fold="1" aria-expanded="false"><i></i>Status<em class="chev">${icon('right')}</em></button>`;
  const rest = [];
  if (total >= 1) rest.push(group('power', 'pow', `<i></i><b>${lightsW ? '≈' : ''}${fmtWatts(total)}</b> agora`));
  if (mediaPlayers().length) rest.push(`<button type="button" class="chip chip-btn chip-music" data-music>${icon('music')}Música</button>`);
  rest.push(...tvChips(), ...mediaChips());
  const html = status + rest.join('');
  const box = $('#summary');
  if (box.innerHTML !== html) box.innerHTML = html;
  renderSummaryDetail();
  scenes.lights = lights.map((i) => i.id);
  scenes.covers = covers.map((i) => i.id);
}

// O que um aparelho está a gastar agora (luzes: estimativa).
const drawing = (i) => (i.domain === 'light' ? lightWatts(i.id) : i.power ? watts(i.power) || 0 : 0);

// Lista completa do grupo aberto: ligados primeiro; tocar abre o painel do aparelho.
function renderSummaryDetail() {
  const box = $('#summary-detail');
  const list = summaryOpen ? summaryGroups[summaryOpen] || [] : [];
  box.hidden = !list.length;
  if (!list.length) { box.innerHTML = ''; return; }
  const sorted = [...list].sort((a, b) => (summaryOpen === 'power' ? drawing(b) - drawing(a) : 0) || isOn(b.id) - isOn(a.id) || nameOf(a.id).localeCompare(nameOf(b.id), 'pt'));
  const html = sorted.map((i) => {
    const area = currentRooms.find((r) => r.items.some((x) => x.id === i.id))?.name || '';
    return `<button type="button" class="sd-item ${isOn(i.id) ? 'on' : ''} ${unavailable(i.id) ? 'unavailable' : ''}" data-id="${escapeHtml(i.id)}" style="--glow:${glowOf(i.id)}">
      <i></i><span class="sd-name">${escapeHtml(displayName(i))}${isLocked(i.id) ? ` <span class="sd-lock">${icon('lock')}</span>` : ''}</span>
      <span class="sd-state">${escapeHtml(summaryOpen === 'power' ? (i.domain === 'light' ? fmtEst(drawing(i)) : fmtWatts(drawing(i))) : stateText(i))}</span><small>${escapeHtml(area)}</small></button>`;
  }).join('');
  if (box.innerHTML !== html) box.innerHTML = html;
}

$('#summary').addEventListener('click', (e) => {
  const fold = e.target.closest('[data-fold]');
  if (fold) {
    const open = fold.dataset.fold === '1';
    setFold('status', open);
    if (open) reveal($('#summary')); else if (summaryOpen !== 'power') summaryOpen = null;
    render();
    return;
  }
  if (e.target.closest('[data-music]')) { navigator.vibrate?.(6); openSheet('music'); return; }
  if (e.target.closest('[data-energy]')) { navigator.vibrate?.(6); openSheet('energy'); return; }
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
const rainView = { day: null, hour: null, tab: (() => { try { return localStorage.getItem('casa.wxTab') === 'fc' ? 'fc' : 'rain'; } catch { return 'rain'; } })() };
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
    if (sheetItem === 'alerts') { sheetControls.alertsKey = ''; renderAlerts(); }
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
    const temp = 11 + day * 0.6 + 5 * Math.sin(((h - 9) / 24) * 2 * Math.PI) - mm;
    hourly.push({ t: stamp(d), mm: Math.round(mm * 10) / 10, prob: Math.round(Math.min(95, mm * 25 + 5)), code: mm > 0.1 ? 61 : h > 10 && h < 16 ? 2 : 3,
      temp: Math.round(temp * 10) / 10, feels: Math.round((temp - 2) * 10) / 10, wind: Math.round(8 + 10 * Math.abs(Math.sin(i / 7))), gust: Math.round(18 + 22 * Math.abs(Math.sin(i / 7))),
      hum: 70 + Math.round(mm * 5), cloud: mm > 0.1 ? 95 : 50, day: h >= 8 && h < 18 ? 1 : 0 });
    for (let k = 0; k < 4; k++) q15.push({ t: stamp(new Date(d.getTime() + k * 900e3)), mm: Math.round(mm / 4 * 100) / 100 });
  }
  const daily = [];
  for (let k = 0; k < 8; k++) {
    const rows = hourly.slice(k * 24, k * 24 + 24);
    daily.push({ d: rows[0].t.slice(0, 10), code: rows.some((x) => x.mm > 0.1) ? 61 : 2, max: Math.max(...rows.map((x) => x.temp)), min: Math.min(...rows.map((x) => x.temp)),
      mm: rows.reduce((a, x) => a + x.mm, 0), prob: Math.max(...rows.map((x) => x.prob)), wind: Math.max(...rows.map((x) => x.wind)), sunrise: rows[0].t.slice(0, 10) + 'T07:58', sunset: rows[0].t.slice(0, 10) + 'T17:04' });
  }
  return { forecast: { hourly, q15, daily }, settings: { ...demoRainSettings }, event: {}, levels: LEVEL_MM, now: stamp(now) };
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
  body.dataset.tab = rainView.tab;
  body.innerHTML = `
    <div class="seg wx-tabs" role="tablist">
      <button type="button" data-tab="rain" role="tab">${icon('rain')}<span>Chuva</span></button>
      <button type="button" data-tab="fc" role="tab">${icon('partly')}<span>Previsão</span></button>
    </div>
    <div class="wxf">
      <div class="wxf-days" role="tablist"></div>
      <div class="wx-head"><small class="wx-when"></small><strong class="wxf-temp"></strong><span class="wxf-what"></span></div>
      <div class="wx-sub"><b>Temperatura</b><small class="wxf-range"></small></div>
      <div class="wxf-chart"></div>
      <div class="wxf-icons"></div>
      <div class="wx-sub"><b>Vento</b><small class="wxf-wind-day"></small></div>
      <div class="wxf-wind"></div>
      <div class="wx-ticks"><span>00</span><span>06</span><span>12</span><span>18</span></div>
      <p class="wx-note wxf-note" hidden></p>
    </div>
    <div class="wxf-week"></div>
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
  $('.wx-tabs', body).addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b || b.dataset.tab === rainView.tab) return;
    rainView.tab = b.dataset.tab;
    try { localStorage.setItem('casa.wxTab', rainView.tab); } catch {}
    updateWeatherSheet(true);
  });
  const pickDay = (e) => {
    const b = e.target.closest('[data-day]');
    if (!b) return;
    rainView.day = b.dataset.day; rainView.hour = null;
    updateWeatherSheet(true);
  };
  $('.wxf-days', body).addEventListener('click', pickDay);
  $('.wxf-week', body).addEventListener('click', pickDay);
  const pickHour = (e) => {
    const b = e.target.closest('[data-h]');
    if (!b) return;
    rainView.hour = +b.dataset.h;
    updateWeatherSheet(true);
  };
  $('.wxf-chart', body).addEventListener('click', pickHour);
  $('.wxf-wind', body).addEventListener('click', pickHour);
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
  if (!h) {
    note.hidden = false; note.textContent = rain?.error ? 'Previsão indisponível de momento.' : 'A carregar a previsão…';
    const fn = $('.wxf-note', body); fn.hidden = false; fn.textContent = note.textContent;
    body.dataset.tab = rainView.tab;
    renderRainAuto(); return;
  }
  const { days, today } = rainDays();
  if (!rainView.day || !days.includes(rainView.day)) rainView.day = days[0];
  const dayRows = h.filter((x) => x.t.startsWith(rainView.day));
  const nowHour = rainView.day === today ? hourOf(rain.now) : -1;
  if (rainView.hour === null) {
    const firstWet = dayRows.find((x) => x.mm >= 0.1 && hourOf(x.t) >= Math.max(0, nowHour));
    rainView.hour = nowHour >= 0 ? (dayRows[nowHour]?.mm >= 0.1 || !firstWet ? nowHour : hourOf(firstWet.t)) : firstWet ? hourOf(firstWet.t) : 12;
  }
  const key = [rain.fetched, rainView.tab, rainView.day, rainView.hour, JSON.stringify(rain.settings), JSON.stringify(rain.event)].join('|');
  if (!force && sheetControls.wxKey === key) return;
  sheetControls.wxKey = key;
  note.hidden = true;
  body.dataset.tab = rainView.tab;
  for (const b of body.querySelectorAll('.wx-tabs [data-tab]')) {
    b.classList.toggle('sel', b.dataset.tab === rainView.tab);
    b.setAttribute('aria-selected', b.dataset.tab === rainView.tab);
  }
  renderForecastTab(days, today, dayRows, nowHour);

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
  $('.wx .wx-when', body).textContent = `${dLabel} · ${pad(rainView.hour)}:00 – ${pad((rainView.hour + 1) % 24)}:00`;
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

/* ---------- previsão do tempo (aba "Previsão" da folha Tempo) ---------- */

// Códigos WMO do Open-Meteo → ícone e texto.
function wmo(code, day = 1) {
  const c = +code;
  if (c === 0) return [day ? 'sun' : 'moon', 'Céu limpo'];
  if (c === 1) return [day ? 'partly' : 'moon', 'Quase limpo'];
  if (c === 2) return ['partly', 'Pouco nublado'];
  if (c === 3) return ['cloud', 'Nublado'];
  if (c === 45 || c === 48) return ['fog', 'Nevoeiro'];
  if (c >= 51 && c <= 57) return ['rain', 'Chuvisco'];
  if (c === 61) return ['rain', 'Chuva fraca'];
  if (c === 63) return ['rain', 'Chuva'];
  if (c === 65) return ['rain', 'Chuva forte'];
  if (c === 66 || c === 67) return ['rain', 'Chuva gelada'];
  if (c >= 71 && c <= 77) return ['snow', 'Neve'];
  if (c >= 80 && c <= 82) return ['rain', c === 82 ? 'Aguaceiros fortes' : 'Aguaceiros'];
  if (c === 85 || c === 86) return ['snow', 'Aguaceiros de neve'];
  if (c >= 95) return ['storm', c === 95 ? 'Trovoada' : 'Trovoada com granizo'];
  return ['cloud', '—'];
}
const deg = (v) => (typeof v === 'number' ? `${Math.round(v)}°` : '—');
const kmh = (v) => (typeof v === 'number' ? `${Math.round(v)} km/h` : '—');

function renderForecastTab(days, today, dayRows, nowHour) {
  const body = $('#sheet-body');
  const wrap = $('.wxf', body);
  if (!wrap) return;
  const fnote = $('.wxf-note', body);
  const daily = rain?.forecast?.daily || [];
  const hasTemp = dayRows.some((x) => typeof x.temp === 'number');
  fnote.hidden = hasTemp;
  if (!hasTemp) { fnote.textContent = 'A carregar a previsão…'; return; }
  const pad = (n) => String(n).padStart(2, '0');
  const dayOf = (d) => daily.find((x) => x.d === d);
  const wd = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];

  // Dias (com ícone e máx./mín.)
  $('.wxf-days', body).innerHTML = days.map((d) => {
    const dt = new Date(d + 'T12:00');
    const dd = dayOf(d);
    return `<button type="button" class="wxf-day ${d === rainView.day ? 'sel' : ''}" data-day="${d}" role="tab" aria-selected="${d === rainView.day}">
      <small>${d === today ? 'Hoje' : wd[dt.getDay()]}</small>${icon(wmo(dd?.code).at(0))}<b>${deg(dd?.max)}</b><em>${deg(dd?.min)}</em></button>`;
  }).join('');

  // Hora escolhida
  const sel = dayRows.find((x) => hourOf(x.t) === rainView.hour) || dayRows[0];
  const [, label] = wmo(sel.code, sel.day);
  const dLabel = new Date(rainView.day + 'T12:00').toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long' });
  $('.wxf .wx-when', body).textContent = `${dLabel} · ${pad(rainView.hour)}:00`;
  $('.wxf-temp', body).innerHTML = `${icon(wmo(sel.code, sel.day)[0])}<span>${deg(sel.temp)}</span>`;
  const bits = [label];
  if (typeof sel.feels === 'number' && Math.round(sel.feels) !== Math.round(sel.temp)) bits.push(`sensação ${deg(sel.feels)}`);
  if (typeof sel.wind === 'number') bits.push(`vento ${kmh(sel.wind)}${typeof sel.gust === 'number' && sel.gust > sel.wind + 10 ? ` (rajadas ${Math.round(sel.gust)})` : ''}`);
  if (typeof sel.hum === 'number') bits.push(`humidade ${sel.hum} %`);
  $('.wxf-what', body).textContent = bits.join(' · ');

  // Gráfico de temperatura (SVG)
  const temps = dayRows.map((x) => (typeof x.temp === 'number' ? x.temp : null));
  const valid = temps.filter((v) => v !== null);
  const lo = Math.floor(Math.min(...valid)) - 1, hi = Math.ceil(Math.max(...valid)) + 1;
  const dd = dayOf(rainView.day);
  $('.wxf-range', body).textContent = dd ? `máx. ${deg(dd.max)} · mín. ${deg(dd.min)}` : '';
  const W = 240, H = 100, step = W / 24, top = 14;
  const y = (v) => top + (1 - (v - lo) / Math.max(1, hi - lo)) * (H - top - 4);
  const pts = temps.map((v, i) => (v === null ? null : [i * step + step / 2, y(v)])).filter(Boolean);
  const line = pts.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' ');
  const pastW = nowHour > 0 ? nowHour * step : 0;
  const labels = dayRows.map((x, i) => (i % 3 === 0 && typeof x.temp === 'number'
    ? `<span style="left:${((i * step + step / 2) / W) * 100}%;top:${(y(x.temp) / H) * 100}%">${Math.round(x.temp)}°</span>` : '')).join('');
  $('.wxf-chart', body).innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <pattern id="wxf-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" class="wx-hatch-line"/></pattern>
        <linearGradient id="wxf-grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="wxf-g1"/><stop offset="1" class="wxf-g2"/></linearGradient>
      </defs>
      ${pastW ? `<rect x="0" y="0" width="${pastW}" height="${H}" fill="url(#wxf-hatch)"/>` : ''}
      <polygon points="${pts[0][0]},${H} ${line} ${pts.at(-1)[0]},${H}" fill="url(#wxf-grad)"/>
      <polyline points="${line}" class="wxf-line"/>
      <line x1="${rainView.hour * step + step / 2}" x2="${rainView.hour * step + step / 2}" y1="0" y2="${H}" class="wx-cursor"/>
    </svg>
    <div class="wxf-labels">${labels}</div>
    <div class="wxf-hit">${dayRows.map((x) => `<button type="button" data-h="${hourOf(x.t)}" aria-label="${pad(hourOf(x.t))}h: ${deg(x.temp)}"></button>`).join('')}</div>`;
  $('.wxf-icons', body).innerHTML = dayRows.filter((_, i) => i % 3 === 0)
    .map((x) => `<span class="${hourOf(x.t) < nowHour - 2 ? 'past' : ''}">${icon(wmo(x.code, x.day)[0])}<small>${pad(hourOf(x.t))}h</small></span>`).join('');

  // Vento (barras; rajadas mais claras por trás)
  const gmax = Math.max(30, ...dayRows.map((x) => x.gust ?? x.wind ?? 0));
  const wmax = Math.max(...dayRows.map((x) => x.wind ?? 0));
  const gtop = Math.max(...dayRows.map((x) => x.gust ?? 0));
  $('.wxf-wind-day', body).textContent = `máx. ${kmh(wmax)}${gtop ? ` · rajadas ${Math.round(gtop)}` : ''}`;
  $('.wxf-wind', body).innerHTML = dayRows.map((x) => {
    const hh = hourOf(x.t);
    const cls = [hh < nowHour ? 'past' : '', hh === rainView.hour ? 'sel' : ''].join(' ');
    return `<button type="button" class="wxf-wbar ${cls}" data-h="${hh}" aria-label="${pad(hh)}h: vento ${kmh(x.wind)}">
      <i class="g" style="height:${(((x.gust ?? 0) / gmax) * 100).toFixed(1)}%"></i><i style="height:${(((x.wind ?? 0) / gmax) * 100).toFixed(1)}%"></i></button>`;
  }).join('');

  // Próximos dias (lista com barra de temperatura)
  const week = days.map(dayOf).filter(Boolean);
  const wlo = Math.min(...week.map((x) => x.min)), whi = Math.max(...week.map((x) => x.max));
  const pos = (v) => ((v - wlo) / Math.max(1, whi - wlo)) * 100;
  const nowT = dayRows.find((x) => hourOf(x.t) === nowHour)?.temp;
  const tm = (s) => (s ? s.slice(11, 16) : '');
  $('.wxf-week', body).innerHTML = `
    <div class="wxf-week-list">
      ${week.map((x) => {
        const dt = new Date(x.d + 'T12:00');
        const name = x.d === today ? 'Hoje' : dt.toLocaleDateString('pt-PT', { weekday: 'short' }).replace('.', '');
        const dot = x.d === today && typeof nowT === 'number' ? `<i class="dot" style="left:${pos(nowT)}%"></i>` : '';
        return `<button type="button" class="wxf-row ${x.d === rainView.day ? 'sel' : ''}" data-day="${x.d}">
          <b>${escapeHtml(name)}</b>${icon(wmo(x.code).at(0))}<small class="p">${x.prob >= 20 ? `${x.prob} %` : ''}</small>
          <small>${deg(x.min)}</small><span class="bar"><i style="left:${pos(x.min)}%;right:${100 - pos(x.max)}%"></i>${dot}</span><small>${deg(x.max)}</small></button>`;
      }).join('')}
    </div>
    ${dd?.sunrise ? `<div class="wxf-sun"><span>${icon('sunrise')}Nascer ${tm(dd.sunrise)}</span><span>${icon('sunset')}Pôr ${tm(dd.sunset)}</span>${typeof dd.mm === 'number' && dd.mm >= 0.1 ? `<span>${icon('drop')}${dd.mm.toLocaleString('pt-PT', { maximumFractionDigits: 1 })} mm</span>` : ''}</div>` : ''}`;
}

/* ---------- alertas (automações "<nome> terminou" do HA + chuva) ---------- */

// Cada aviso do HA é um par automation.<base>_comecou / automation.<base>_terminou,
// com o marcador input_boolean.<base>_a_funcionar. O interruptor liga/desliga o par.
function alertList() {
  return Object.keys(states).filter((id) => /^automation\..+_terminou$/.test(id)).map((id) => {
    const base = id.slice(11, -9);
    const start = `automation.${base}_comecou`, flag = `input_boolean.${base}_a_funcionar`;
    const name = (states[id].attributes.friendly_name || base).replace(/\s+terminou$/i, '');
    return { id, base, name, start: states[start] ? start : null, flag: states[flag] ? flag : null };
  }).sort((a, b) => a.name.localeCompare(b.name, 'pt'));
}
function alertInfo(a) {
  const n = a.name.toLowerCase();
  // A cor tem de bater com a das automações do HA (script.piscar_luzes_aviso).
  if (/lou[çc]a|loi[çc]a/.test(n)) return { icon: 'dishwasher', color: 'rgb(0,200,160)', text: 'Alexa e luzes do hall a verde-água quando a loiça fica pronta.', run: 'A lavar loiça' };
  if (/lavar|lavagem/.test(n)) return { icon: 'washer', color: 'rgb(0,140,255)', text: 'Alexa e luzes do hall a azul quando a lavagem acaba.', run: 'A lavar' };
  if (/p[ãa]o|panific/.test(n)) return { icon: 'bread', color: 'rgb(139,69,19)', text: 'Alexa e luzes do hall a marrom quando o pão fica pronto.', run: 'A fazer pão' };
  // O marcador do boiler só liga ao fim de 60 min seguidos a aquecer (lag, em segundos).
  if (/boiler|termoacumulador/.test(n)) return { icon: 'drop', color: 'rgb(170,0,255)', text: 'Alexa e luzes do hall a violeta quando a água volta a ficar quente depois de muito uso.', run: 'A aquecer a água', lag: 3600 };
  return { icon: 'bell', color: null, text: 'Alexa e luzes do hall quando acaba.', run: 'A funcionar' };
}
function demoAlerts() {
  if (!DEMO || alertList().length) return;
  const t = Date.now() / 1000;
  states[QUIET_TV] = { state: 'on', attributes: {} };
  states['automation.maquina_de_lavar_terminou'] = { state: 'on', attributes: { friendly_name: 'Máquina de lavar terminou' } };
  states['automation.maquina_de_lavar_comecou'] = { state: 'on', attributes: { friendly_name: 'Máquina de lavar começou' } };
  states['input_boolean.maquina_de_lavar_a_funcionar'] = { state: 'on', attributes: {}, lc: t - 2700 };
  states['automation.panificadora_terminou'] = { state: 'off', attributes: { friendly_name: 'Panificadora terminou' } };
  states['automation.panificadora_comecou'] = { state: 'off', attributes: { friendly_name: 'Panificadora começou' } };
  states['input_boolean.panificadora_a_funcionar'] = { state: 'off', attributes: {} };
  states['automation.lava_loucas_terminou'] = { state: 'on', attributes: { friendly_name: 'Lava-louças terminou' } };
  states['automation.lava_loucas_comecou'] = { state: 'on', attributes: { friendly_name: 'Lava-louças começou' } };
  states['input_boolean.lava_loucas_a_funcionar'] = { state: 'off', attributes: {} };
  states['automation.boiler_terminou'] = { state: 'on', attributes: { friendly_name: 'Boiler terminou' } };
  states['automation.boiler_comecou'] = { state: 'on', attributes: { friendly_name: 'Boiler começou' } };
  states['input_boolean.boiler_a_funcionar'] = { state: 'on', attributes: {}, lc: t - 1800 };
}

/* ---------- música na Alexa e na TV (cartão "a tocar" e folha de busca) ---------- */

const MEDIA_FEAT = { PAUSE: 1, VOLUME: 4, PREV: 16, NEXT: 32 };
const PAUSED_MS = 10 * 60_000;   // em pausa, o cartão fica mais 10 min (para poder retomar)
const haNow = () => Date.now() + extras.offset;
// A Alexa que vem dentro da TV VIDAA também aparece no HA, mas recusa os serviços de música: fica de fora.
const mediaPlayers = () => [...(registry?.entities || [])
  .filter((e) => e.platform === 'alexa_devices' && e.entity_id.startsWith('media_player.') && !e.disabled_by && states[e.entity_id]
    && registry.devices.get(e.device_id)?.manufacturer !== 'VIDAA'), ...(states[TVM] ? [{ entity_id: TVM }] : [])];
const mediaCan = (id, f) => ((states[id]?.attributes.supported_features || 0) & f) > 0;

function mediaActive(id) {
  const s = states[id];
  if (!s?.attributes.media_title) return false;
  return s.state === 'playing' || (s.state === 'paused' && haNow() - (s.lc || 0) * 1000 < PAUSED_MS);
}

// O HA só manda a posição de vez em quando: entre avisos, conta-se o tempo aqui.
function mediaPos(id) {
  const { state, attributes: a } = states[id];
  if (typeof a.media_position !== 'number' || !a.media_duration) return null;
  const extra = state === 'playing' ? (haNow() - Date.parse(a.media_position_updated_at)) / 1000 : 0;
  return Math.max(0, Math.min(a.media_duration, a.media_position + (extra || 0)));
}
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// Cartões escondidos com o X, neste aparelho: { id: última vez que se viu a tocar }. Vale até essa
// música acabar (as faixas seguintes continuam escondidas); a próxima vez o cartão volta sozinho.
const MEDIA_HIDE_KEY = 'casa.mediaHidden';
const mediaHidden = (() => {
  try { return new Map(Object.entries(JSON.parse(localStorage.getItem(MEDIA_HIDE_KEY)) || {}).filter(([, t]) => Date.now() - t < 30 * 60_000)); } catch { return new Map(); }
})();
const saveMediaHidden = () => { try { localStorage.setItem(MEDIA_HIDE_KEY, JSON.stringify(Object.fromEntries(mediaHidden))); } catch {} };
const mediaBetween = (id) => states[id].state === 'idle' && haNow() - (states[id].lc || 0) * 1000 < 6000;
function hideMedia(id, hide) {
  if (hide) mediaHidden.set(id, Date.now()); else mediaHidden.delete(id);
  saveMediaHidden();
  render();
}
function pruneMediaHidden() {
  for (const { entity_id: id } of mediaPlayers()) {
    if (!mediaHidden.has(id)) continue;
    if (mediaActive(id) || mediaBetween(id)) {
      if (Date.now() - mediaHidden.get(id) > 60_000) { mediaHidden.set(id, Date.now()); saveMediaHidden(); }
    } else { mediaHidden.delete(id); saveMediaHidden(); scheduleRender(); }
  }
}
// Pastilha discreta no resumo do topo, só enquanto há música com o cartão escondido.
const mediaChips = () => mediaPlayers().map((e) => e.entity_id).filter((id) => mediaHidden.has(id) && mediaActive(id))
  .map((id) => `<button type="button" class="chip chip-btn chip-media" data-media-show="${id}" title="Mostrar o cartão da música" aria-label="Mostrar o cartão da música: ${escapeHtml(states[id].attributes.media_title)}">${icon('music')}<span>${escapeHtml(states[id].attributes.media_title)}</span></button>`);

let mediaKey = '', mediaTitles = '';
function renderMedia() {
  const box = $('#media');
  const titles = JSON.stringify(mediaPlayers().map((e) => states[e.entity_id].attributes.media_title));
  if (titles !== mediaTitles) { mediaTitles = titles; if (music.sig) refreshExtras(); }   // mudou de música: a fila também
  pruneMediaHidden();
  const shown = mediaPlayers().map((e) => e.entity_id).filter((id) => !mediaHidden.has(id));
  const list = shown.filter(mediaActive);
  // Entre duas músicas a Alexa fica "parada" uns segundos: não esconder o cartão por isso.
  if (!list.length && !box.hidden && shown.some(mediaBetween)) return;
  const key = JSON.stringify(list.map((id) => {
    const { state, attributes: a } = states[id];
    return [id, state, a.ad, a.media_title, a.media_artist, a.media_album_name, a.entity_picture, a.supported_features, a.media_duration, musicQueue(id), ml.enabled];
  }));
  if (key !== mediaKey) {
    mediaKey = key;
    box.hidden = !list.length;
    box.innerHTML = list.map((id) => {
      const { state, attributes: a } = states[id];
      const playing = state === 'playing';
      const art = a.entity_picture ? escapeHtml(a.entity_picture) : '';
      const btn = (act, ic, label, cls = '') => `<button type="button" class="media-btn ${cls}" data-act="${act}" aria-label="${label}">${icon(ic)}</button>`;
      return `<article class="media-card ${playing ? 'playing' : ''}" data-id="${id}">
        ${art ? `<img class="media-bg" src="${art}" alt="">` : ''}
        <button type="button" class="media-main" data-act="open" aria-label="Abrir música">
          <span class="media-art">${icon('music')}${art ? `<img src="${art}" alt="">` : ''}</span>
          <span class="media-text"><small>${escapeHtml(nameOf(id))}${a.ad ? ' · anúncio' : playing ? '' : ' · em pausa'}</small><b>${escapeHtml(a.media_title)}</b><span>${escapeHtml([a.media_artist, a.media_album_name].filter(Boolean).join(' · '))}</span></span>
        </button>
        <button type="button" class="media-x" data-act="hide" aria-label="Esconder o cartão" title="Esconder (a música continua)">${icon('close')}</button>
        <div class="media-ctl">
          <button type="button" class="media-btn ml-btn ${ml.enabled ? 'on' : ''}" data-act="lights" aria-pressed="${ml.enabled}" aria-label="Luzes com a música" title="Luzes com a música">${icon('bulb')}</button>
          ${mediaCan(id, MEDIA_FEAT.PREV) ? btn('prev', 'prev', 'Anterior') : ''}
          ${mediaCan(id, MEDIA_FEAT.PAUSE) ? btn(playing ? 'pause' : 'play', playing ? 'pause' : 'play', playing ? 'Pausar' : 'Retomar', 'main') : ''}
          ${mediaCan(id, MEDIA_FEAT.NEXT) || musicQueue(id).items.length ? btn('next', 'next', 'Saltar música') : ''}
        </div>
        ${mediaPos(id) != null ? '<div class="media-prog"><small class="t0"></small><span class="bar"><i></i></span><small class="t1"></small></div>' : ''}
        ${mediaUpNext(id)}
      </article>`;
    }).join('');
    for (const img of box.querySelectorAll('img')) img.addEventListener('error', () => img.remove());
  }
  tickMedia();
}

function tickMedia() {
  for (const card of document.querySelectorAll('#media .media-card')) {
    const id = card.dataset.id, prog = $('.media-prog', card);
    if (!prog || !states[id]) continue;
    const pos = mediaPos(id), dur = states[id].attributes.media_duration;
    if (pos == null) continue;
    $('i', prog).style.width = (pos / dur) * 100 + '%';
    $('.t0', prog).textContent = mmss(pos);
    $('.t1', prog).textContent = mmss(dur);
  }
}
setInterval(() => {
  if (document.visibilityState !== 'visible' || !registry || ($('#media').hidden && !mediaHidden.size)) return;
  renderMedia();   // também esconde o cartão quando a pausa passa do prazo
}, 1000);

$('#summary').addEventListener('click', (e) => {
  const b = e.target.closest('[data-media-show]');
  if (b) hideMedia(b.dataset.mediaShow, false);
});

const MEDIA_SERVICE = { play: 'media_play', pause: 'media_pause', next: 'media_next_track', prev: 'media_previous_track' };
$('#media').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const id = b.closest('.media-card').dataset.id;
  if (b.dataset.act === 'hide') { hideMedia(id, true); return; }
  if (b.dataset.act === 'open') { musicTarget = id; openSheet('music'); return; }
  if (b.dataset.act === 'queue') { musicTarget = id; musicQuery = ''; setMusicTab('queue'); openSheet('music'); return; }
  if (b.dataset.act === 'lights') { musicTarget = id; mlToggle(); return; }
  navigator.vibrate?.(8);
  b.disabled = true;
  try {
    if (b.dataset.act === 'next' && musicQueue(id).items.length) await queueNext(id);
    else await playerDo(id, b.dataset.act);
  } catch (err) { toast('Não deu: ' + (err?.message || 'sem ligação')); }
  setTimeout(() => { b.disabled = false; }, 700);
});

/* ---------- televisão (integração VIDAA no Home Assistant) ---------- */

const TV_FEAT = { SET: 4, MUTE: 8, ON: 128, OFF: 256, SOURCE: 2048 };
const tvIds = () => (registry?.entities || []).filter((e) => ['vidaa', 'hisense_tv'].includes(e.platform) && e.entity_id.startsWith('media_player.') && !e.disabled_by && states[e.entity_id]).map((e) => e.entity_id);
const tvOn = (id) => !['off', 'standby', 'unavailable', 'unknown'].includes(states[id].state);
// Com a TV desligada não há cartão: só uma pastilha no resumo, se ela aceitar ser ligada.
const tvChips = () => tvIds().filter((id) => ['off', 'standby'].includes(states[id].state) && mediaCan(id, TV_FEAT.ON))
  .map((id) => `<button type="button" class="chip chip-btn chip-media" data-tv-on="${id}" aria-label="Ligar ${escapeHtml(nameOf(id))}">${icon('film')}<span>Ligar a TV</span></button>`);
// Fontes favoritas (no servidor, valem em todos os aparelhos). Até ele escolher, estas.
const TV_FAVS = ['YouTube', 'Plex', 'HDMI 1', 'HDMI 2', 'HDMI 3'];
const srcKey = (s) => s.toLowerCase().replace(/\s+/g, '');
const tvFavs = (list) => (extras.tvFav || TV_FAVS).map((f) => list.find((s) => srcKey(s) === srcKey(f))).filter(Boolean);
let tvKey = '', tvVol = {}, tvShown = null;
function renderTv() {
  const box = $('#tv');
  syncTvm();
  if (dragging) return;
  const list = tvIds().filter(tvOn);
  if (tvShown !== !!list.length) { tvShown = !!list.length; renderScenes(); }   // o botão do cinema muda de sítio
  const key = JSON.stringify(list.map((id) => { const a = states[id].attributes; return [id, folds.tv, extras.cinema, extras.tvFav, a.source, a.source_list, a.is_volume_muted, a.app_name, a.supported_features]; }));
  if (key !== tvKey) {
    tvKey = key;
    box.hidden = !list.length;
    box.innerHTML = list.map((id) => {
      const a = states[id].attributes, all = a.source_list || [], favs = tvFavs(all);
      const sources = a.source && all.includes(a.source) && !favs.includes(a.source) ? [a.source, ...favs] : favs;
      const btn = (act, ic, label, cls = '') => `<button type="button" class="media-btn ${cls}" data-tv="${act}" aria-label="${label}" title="${label}">${icon(ic)}</button>`;
      return `<article class="media-card tv-card ${folds.tv ? '' : 'folded'}" data-id="${id}">
        <div class="media-main"><span class="media-art">${icon('film')}</span><span class="media-text"><small>${escapeHtml(nameOf(id))}</small><b>${escapeHtml(a.app_name || a.source || 'Ligada')}</b></span></div>
        <div class="media-ctl">${btn('cinema', 'film', extras.cinema ? 'Sair do cinema' : 'Modo cinema', extras.cinema ? 'ml-btn on' : '')}${mediaCan(id, TV_FEAT.MUTE) ? btn('mute', a.is_volume_muted ? 'muted' : 'volume', a.is_volume_muted ? 'Repor o som' : 'Tirar o som', a.is_volume_muted ? 'ml-btn on' : '') : ''}${mediaCan(id, TV_FEAT.OFF) ? btn('off', 'power', 'Desligar a TV') : ''}${btn('fold', folds.tv ? 'up' : 'down', folds.tv ? 'Recolher o cartão' : 'Expandir o cartão')}</div>
        <div class="tv-src"><button type="button" class="pill" data-tv="music">${icon('music')}Pedir música na TV</button></div>
        ${folds.tv && mediaCan(id, TV_FEAT.SET) ? '<div class="tv-vol"></div>' : ''}
        ${folds.tv && all.length && mediaCan(id, TV_FEAT.SOURCE) ? `<div class="tv-src">${sources.map((s) => `<button type="button" class="pill ${s === a.source ? 'sel' : ''}" data-source="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('')}<button type="button" class="pill tv-all" data-tv="sources">Todas</button></div>` : ''}
      </article>`;
    }).join('');
    tvVol = {};
    for (const card of box.querySelectorAll('.tv-card')) {
      const slot = $('.tv-vol', card), id = card.dataset.id;
      if (!slot) continue;
      tvVol[id] = rangeControl('Volume', 'volume', 0, 100, (v) => `${v} %`, (v) => ha.service('media_player', 'volume_set', id, { volume_level: v / 100 }).catch(() => toast('Não foi possível mudar o volume')));
      slot.appendChild(tvVol[id].wrap);
    }
  }
  for (const [id, c] of Object.entries(tvVol)) if (typeof states[id]?.attributes.volume_level === 'number') c.set(Math.round(states[id].attributes.volume_level * 100));
}
async function tvDo(id, service, data) {
  navigator.vibrate?.(8);
  try { await ha.service('media_player', service, id, data); } catch (err) { toast('Não deu: ' + (err?.message || 'sem ligação')); }
}
$('#tv').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tv], [data-source]');
  if (!b) return;
  const id = b.closest('.tv-card').dataset.id;
  if (b.dataset.tv === 'music') { musicTarget = TVM; openSheet('music'); return; }
  if (b.dataset.tv === 'cinema') { toggleCinema(); return; }
  if (b.dataset.tv === 'fold') { setFold('tv', !folds.tv); renderTv(); return; }
  if (b.dataset.tv === 'sources') { openSources(id); return; }
  if (b.dataset.source) tvDo(id, 'select_source', { source: b.dataset.source });
  else if (b.dataset.tv === 'mute') tvDo(id, 'volume_mute', { is_volume_muted: !states[id].attributes.is_volume_muted });
  else tvDo(id, 'turn_off');
});
$('#summary').addEventListener('click', (e) => { const b = e.target.closest('[data-tv-on]'); if (b) tvDo(b.dataset.tvOn, 'turn_on'); });

/* ---------- música na TV, pela app do YouTube (servidor do painel) ---------- */

// A TV é mais um leitor da folha Música. O estado vem do servidor do painel, que fala com a app da TV.
const TVM = 'media_player.painel_youtube_tv';
const tvm = { rev: -1, linked: false, online: false, tv: '', last: null, running: false };
const tvmTv = () => (states[tvm.tv] ? tvm.tv : tvIds()[0]);
// Leitor na lista enquanto a TV está ligada; o HA não o conhece, por isso repõe-se a cada desenho.
function syncTvm() {
  const id = registry && tvIds().find(tvOn);
  if (!id) { delete states[TVM]; return; }
  states[TVM] = tvm.last || { state: 'idle', lc: 0, attributes: { friendly_name: `${nameOf(id)} (YouTube)` } };
  tvmLoop();
}
function applyTvm(d) {
  const linked = tvm.linked !== d.linked || tvm.online !== d.online;
  Object.assign(tvm, { rev: d.rev, linked: d.linked, online: d.online, tv: d.tv, last: d.state });
  if (linked) renderTvmLink();
  scheduleRender();
}
// Fica à espera de novidades (o servidor responde quando algo muda), só com a página à vista.
async function tvmLoop() {
  if (tvm.running || DEMO) return;
  tvm.running = true;
  try {
    while (document.visibilityState === 'visible' && states[TVM]) {
      const stop = new AbortController(), late = setTimeout(() => stop.abort(), 40_000);
      try {
        const res = await fetch(`/_casa/api/tv-youtube?rev=${tvm.rev}`, { headers: { Authorization: 'Bearer ' + await accessToken() }, signal: stop.signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        applyTvm(await res.json());
      } catch { tvm.rev = -1; await new Promise((r) => setTimeout(r, 5000)); }
      clearTimeout(late);
    }
  } finally { tvm.running = false; }
}
async function tvmDo(action, body = {}) { applyTvm(DEMO ? demoTvm(action, body) : await apiJson('POST', '/tv-youtube/' + action, body)); }

// Comandos do leitor: os Echo vão pelo Home Assistant, a TV pelo servidor do painel.
const playerDo = (id, act) => (id === TVM ? tvmDo('cmd', { cmd: act }) : ha.service('media_player', MEDIA_SERVICE[act], id));
const volumeOf = (id) => (id === TVM ? tvmTv() : id);
const asked = (id) => (id === TVM ? 'à TV' : 'à Alexa');

let tvmLinkOpen = false;
function renderTvmLink() {
  const box = $('.music-link');
  if (!box) return;
  box.hidden = musicTarget !== TVM;
  if (box.hidden) { box.innerHTML = ''; return; }
  if ($('input', box) && !tvm.linked) return;       // não apagar o código a meio
  if (tvm.linked) {
    box.innerHTML = `<p class="note">${tvm.online ? 'Ligado ao YouTube da TV.' : 'O YouTube não está aberto na TV. Pede uma música para o abrir.'} <button type="button" class="link" data-tvm="unlink">Desligar do painel</button></p>`;
    return;
  }
  box.innerHTML = tvmLinkOpen ? `<form class="tvm-form"><b>Ligar o YouTube da TV</b>
      <p class="note">Na TV, abre o YouTube e vai a Definições → Ligar com código da TV. Escreve aqui o código que aparecer. É só uma vez.</p>
      <div><input inputmode="numeric" autocomplete="off" maxlength="20" placeholder="Código da TV" aria-label="Código da TV"><button type="submit" class="pill sel">Ligar</button></div>
      <p class="note tvm-error" role="alert"></p></form>`
    : `<p class="note">${icon('alert')}<span>Já dá para pedir músicas. Para ter pausa, saltar e fila, <button type="button" class="link" data-tvm="open">liga o YouTube da TV ao painel</button>.</span></p>`;
}
function bindTvmLink() {
  const box = $('.music-link');
  renderTvmLink();
  box.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-tvm]')?.dataset.tvm;
    if (act === 'open') { tvmLinkOpen = true; renderTvmLink(); $('input', box).focus(); }
    if (act === 'unlink') { try { await tvmDo('unlink'); } catch (err) { toast('Não deu: ' + (err?.message || 'sem ligação')); } }
  });
  box.addEventListener('submit', async (e) => {
    e.preventDefault();
    const b = $('button', e.target), error = $('.tvm-error', box);
    b.disabled = true; error.textContent = '';
    try { await tvmDo('link', { code: $('input', box).value }); tvmLinkOpen = false; renderTvmLink(); toast('YouTube da TV ligado'); }
    catch (err) { error.textContent = err?.message || 'Sem ligação'; }
    b.disabled = false;
  });
}
function demoTvm(action, body) {
  const s = structuredClone(states[TVM]);
  if (action === 'cmd') { s.state = body.cmd === 'pause' ? 'paused' : 'playing'; s.lc = Date.now() / 1000; }
  if (action === 'link' && !/^\D*(\d\D*){12}$/.test(body.code || '')) throw new Error('O código da TV tem 12 algarismos.');
  const linked = action === 'link' || (action !== 'unlink' && tvm.linked);
  if (!linked) Object.assign(s, { state: 'idle', attributes: { friendly_name: s.attributes.friendly_name } });
  return { rev: tvm.rev + 1, linked, online: linked, tv: 'media_player.demo_tv', state: s };
}

// Todas as fontes: tocar no nome abre-a na TV, a estrela põe ou tira dos favoritos.
function openSources(id) {
  const list = states[id].attributes.source_list || [], favs = tvFavs(list);
  const dlg = document.createElement('dialog');
  dlg.className = 'where sources';
  dlg.setAttribute('aria-label', 'Fontes da televisão');
  dlg.innerHTML = `<div class="src-head"><b>Fontes da TV</b><small>A estrela põe a fonte no cartão</small></div>
    <div class="src-list">${[...favs, ...list.filter((s) => !favs.includes(s))].map((s) => `<div class="src-row ${s === states[id].attributes.source ? 'now' : ''}"><button type="button" class="src-go" data-go="${escapeHtml(s)}">${escapeHtml(s)}</button><button type="button" class="src-star" data-star="${escapeHtml(s)}" aria-pressed="${favs.includes(s)}" aria-label="Favorita: ${escapeHtml(s)}">${icon('star')}</button></div>`).join('')}</div>
    <button type="button" class="where-no" data-close>Fechar</button>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('keydown', (e) => e.stopPropagation());
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (e.target === dlg || b?.hasAttribute('data-close')) { dlg.close(); return; }
    if (b?.dataset.go) { tvDo(id, 'select_source', { source: b.dataset.go }); dlg.close(); return; }
    if (!b?.dataset.star) return;
    navigator.vibrate?.(6);
    const s = b.dataset.star, on = b.getAttribute('aria-pressed') === 'true';
    b.setAttribute('aria-pressed', !on);
    // Favoritas que a TV não anuncia agora (uma app que saiu da lista) não se perdem.
    const now = (extras.tvFav || TV_FAVS).filter((f) => srcKey(f) !== srcKey(s));
    try { await api('POST', '/tv-favorites', { sources: on ? now : [...now, s] }); }
    catch (err) { b.setAttribute('aria-pressed', on); toast('Não deu: ' + (err?.message || 'sem ligação')); }
  });
  dlg.showModal();
}
function demoTv() {
  registry.entities.push({ entity_id: 'media_player.demo_tv', platform: 'vidaa', device_id: 'demo_tv' });
  states['media_player.demo_tv'] = { state: 'on', attributes: { friendly_name: 'TV da sala', volume_level: 0.22, is_volume_muted: false, supported_features: 2444, source: 'Plex', source_list: ['AV', 'HDMI1', 'HDMI2', 'HDMI3', 'TV', 'APP STORE', 'AccuWeather', 'Amazon Music', 'E-Manual', 'HBO Max', 'Kids', 'Plex', 'Pluto TV – TV Ao vivo e Filmes', 'TV Browser', 'YouTube'] } };
}

let musicTarget = null;          // leitor escolhido na folha (um Echo ou a TV)
let musicQuery = '', musicResults = null, musicSeq = 0, musicTitle;

// Fila e ranking vivem no servidor do painel: { entity_id: { items, active, starting, notice } }.
const music = { queues: {}, sig: '', top: null, topError: false, days: 30 };
const musicQueue = (id) => music.queues[id] || { items: [], active: false, starting: null, notice: '' };
const MUSIC_TAB_KEY = 'casa.musicTab';
let musicTab = (() => { try { return localStorage.getItem(MUSIC_TAB_KEY) === 'queue' ? 'queue' : 'top'; } catch { return 'top'; } })();
function setMusicTab(tab) { musicTab = tab; try { localStorage.setItem(MUSIC_TAB_KEY, tab); } catch {} }

function applyQueues(queues) {
  const sig = JSON.stringify(queues);
  if (sig === music.sig) return;
  music.sig = sig;
  music.queues = queues;
  scheduleRender();
}

async function musicApi(action, body) {
  const data = DEMO ? demoMusic(action, body) : await apiJson(body ? 'POST' : 'GET', '/music' + action, body);
  applyQueues(data.queues);
  return data;
}

async function loadTop() {
  try { music.top = (await musicApi(music.days ? `?days=${music.days}` : '')).top; music.topError = false; }
  catch { music.topError = true; }
  renderMusicList();
}

const songOf = ({ title, artist, cover, duration }) => ({ title, artist, cover, duration });

async function queueAdd(song, top = false) {
  const r = await musicApi('/add', { entity_id: musicTarget, song: songOf(song), top });
  toast(r.starting ? `Pedido ${asked(musicTarget)}: ${song.title}` : `Na fila, em ${r.position}.º: ${song.title}${r.paused ? '. Começa depois da que está em pausa.' : ''}`);
}

// A música da lista que o texto escrito nomeia ("título" ou "título artista"), se houver.
const plainText = (s) => (s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function songNamed(text) {
  const q = plainText(text), has = (s) => s && ` ${q} `.includes(` ${s} `);
  return (musicResults || []).find((t) => { const title = plainText(t.title); return title && (q === title || (has(title) && has(plainText(t.artist)))); });
}

// Com algo a tocar ou na fila, tocar numa música pergunta o que fazer: 'play', 'top', 'end' ou null (desistiu).
// Com `text` (o botão "Pedir …"), `song` só existe se o texto for uma música: o resto não entra na fila.
function askWhere(song, text = '') {
  const n = musicQueue(musicTarget).items.length;
  const opt = (v, ic, label, hint) => `<button type="button" value="${v}">${icon(ic)}<span><b>${label}</b><small>${hint}</small></span></button>`;
  const dlg = document.createElement('dialog');
  dlg.className = 'where';
  dlg.setAttribute('aria-label', 'Onde pôr a música');
  dlg.innerHTML = `<div class="where-song">${songCover(song || {})}${songText(text ? { title: `Pedir “${text}”`, artist: song ? `${song.title} · ${song.artist}` : '' } : song)}</div>
    ${opt('play', 'play', 'Tocar agora', n ? 'Interrompe a atual; a fila continua depois' : 'Interrompe a atual')}
    ${song ? opt('top', 'up', n ? 'No topo da fila' : 'A seguir', n ? 'É a próxima a tocar' : 'Entra na fila e toca quando a atual acabar') : '<p class="note">Artistas, álbuns e playlists não entram na fila. Para não interromper, escolhe uma música da lista.</p>'}
    ${!n || !song ? '' : opt('end', 'queueAdd', 'No fim da fila', `Depois ${n === 1 ? 'da música que já lá está' : `das ${n} que já lá estão`}`)}
    <button type="button" class="where-no" value="">Cancelar</button>`;
  for (const img of dlg.querySelectorAll('img')) img.addEventListener('error', () => img.remove());
  document.body.appendChild(dlg);
  return new Promise((done) => {
    dlg.addEventListener('keydown', (e) => e.stopPropagation());     // Esc fecha só isto, não a folha
    dlg.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b || e.target === dlg) dlg.close(b?.value || ''); });
    dlg.addEventListener('close', () => { dlg.remove(); done(dlg.returnValue || null); });
    dlg.showModal();
  });
}

async function queueNext(id, itemId) {
  const r = await musicApi('/next', { entity_id: id, id: itemId });
  if (!r.sent) toast(`${id === TVM ? 'A TV' : 'A Alexa'} ainda está a responder ao pedido anterior`);
}

// Linha "A seguir" no cartão do que está a tocar.
function mediaUpNext(id) {
  const q = musicQueue(id), song = q.starting || q.items[0];
  if (!song) return '';
  const more = q.items.length - (q.starting ? 0 : 1);
  const label = q.starting ? `A pedir ${asked(id)}` : q.active ? 'A seguir' : 'Fila parada';
  return `<button type="button" class="media-up" data-act="queue" aria-label="Abrir a fila">${icon('queue')}<span>${label}: <b>${escapeHtml(song.title)}</b>${song.artist ? ` · ${escapeHtml(song.artist)}` : ''}</span>${more > 0 ? `<small>+${more}</small>` : ''}</button>`;
}

// Igual a falar com a Alexa: ela procura no serviço de música predefinido da conta.
// `what` é { song } (do catálogo) ou { text } ("toca …": artistas, álbuns, playlists).
// Na TV, é o servidor do painel que escolhe o vídeo do YouTube.
async function askPlayer(what, label) {
  const id = musicTarget;
  if (!id) { toast('Nenhum Echo nem TV disponível'); return; }
  const before = states[id]?.attributes.media_title;
  const sentAt = Date.now() / 1000 - 2;
  await musicApi('/play', { entity_id: id, ...what });
  toast(`Pedido ${asked(id)}: ${label}`);
  if (id === TVM) return;                  // a própria TV mostra o que aconteceu
  setTimeout(async () => {
    const s = states[id];
    if (s?.state === 'playing' && s.attributes.media_title) {
      if (s.attributes.media_title === before) toast(`Continua a tocar: ${before}`);
      return;
    }
    const refusal = await amazonRefusal(sentAt);
    if (refusal?.kind === 'rate') toast('A Amazon recusou o pedido: recebeu demasiados pedidos seguidos. Espere uns minutos antes de tentar de novo, ou peça por voz.');
    else if (refusal) toast('A Amazon recusou o pedido. Tente mais tarde, ou peça por voz.');
    else toast('A Alexa ainda não começou a tocar. Pode não ter encontrado a música.');
  }, 15_000);
}

// O Home Assistant aceita o comando logo; se a Amazon o recusar, só fica no registo dele.
async function amazonRefusal(since) {
  if (DEMO) return null;
  try {
    const res = await fetch('/_casa/api/music/refusal?since=' + since, { headers: { Authorization: 'Bearer ' + await accessToken() } });
    return res.ok ? (await res.json()).refusal : null;
  } catch { return null; }
}
const DEMO_SONGS = [['Canção de Exemplo', 'Artista Um', 'Álbum A', 201], ['Outra Canção (feat. Alguém)', 'Artista Dois', 'Álbum B', 185], ['Noite Longa', 'Artista Três', 'Álbum C', 254]]
  .map(([title, artist, album, duration]) => ({ title, artist, album, duration, cover: '' }));
async function musicSearch(q) {
  if (DEMO) return DEMO_SONGS;
  const res = await fetch('/_casa/api/music/search?q=' + encodeURIComponent(q), { headers: { Authorization: 'Bearer ' + await accessToken() } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return (await res.json()).results;
}

let musicPlayersShown = '';
function buildMusic() {
  const players = mediaPlayers().map((e) => e.entity_id);
  if (!players.includes(musicTarget)) musicTarget = players.find(mediaActive) || players[0] || null;
  musicPlayersShown = players.join();
  $('#sheet-body').innerHTML = `
    ${players.length > 1 ? `<div class="pills music-players">${players.map((id) => `<button type="button" class="pill ${id === musicTarget ? 'sel' : ''}" data-player="${id}">${escapeHtml(nameOf(id))}</button>`).join('')}</div>` : ''}
    <div class="music-link"></div>
    <div class="music-vol"></div>
    <div class="music-lights"></div>
    <form class="music-form" role="search">${icon('search')}<input type="search" enterkeyhint="search" autocomplete="off" maxlength="120" placeholder="Música, artista ou álbum" aria-label="Procurar música" value="${escapeHtml(musicQuery)}"></form>
    <div class="music-list" aria-live="polite"></div>`;
  const vol = rangeControl('Volume', 'volume', 0, 100, (v) => `${v} %`, (v) => {
    ha.service('media_player', 'volume_set', volumeOf(musicTarget), { volume_level: v / 100 }).catch(() => toast('Não foi possível mudar o volume'));
  });
  $('.music-vol').appendChild(vol.wrap);
  sheetControls = { vol };
  buildMusicLights();
  bindTvmLink();
  for (const b of document.querySelectorAll('.music-players button')) b.addEventListener('click', () => {
    musicTarget = b.dataset.player;
    for (const o of b.parentElement.children) o.classList.toggle('sel', o === b);
    renderTvmLink();
    updateSheet();
    renderMusicList();
  });
  const input = $('.music-form input');
  let wait = null;
  const run = () => { clearTimeout(wait); musicQuery = input.value.trim(); runMusicSearch(); };
  input.addEventListener('input', () => { clearTimeout(wait); wait = setTimeout(run, 450); });
  $('.music-form').addEventListener('submit', (e) => { e.preventDefault(); input.blur(); run(); });
  $('.music-list').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    navigator.vibrate?.(8);
    const { do: act, i, id, v } = b.dataset;
    if (act === 'tab') { setMusicTab(v); renderMusicList(); if (v === 'top') loadTop(); return; }
    if (act === 'days') { music.days = +v; music.top = null; renderMusicList(); loadTop(); return; }
    const text = act === 'text' ? musicQuery : '';
    const song = i !== undefined ? (musicQuery.length >= 2 ? musicResults : music.top)[+i] : text ? songNamed(text) : null;
    const row = b.closest('.music-item') || b;
    let where = 'play';
    if ((act === 'play' || text) && (mediaActive(musicTarget) || musicQueue(musicTarget).items.length || musicQueue(musicTarget).starting)) { where = await askWhere(song, text); if (!where) return; }
    row.classList.add('busy');
    try {
      if (where !== 'play') await queueAdd(song, where === 'top');
      else if (act === 'play') await askPlayer({ song: songOf(song) }, `${song.title}, de ${song.artist}`);
      else if (text) await askPlayer({ text }, text);
      else if (act === 'add') await queueAdd(song);
      else if (act === 'next') await queueNext(musicTarget, id);
      else await musicApi('/' + act, { entity_id: musicTarget, id, to: v ? +v : 0 });   // move, remove, clear
    } catch (err) { toast('Não deu: ' + (err?.message || 'sem ligação')); }
    row.classList.remove('busy');
  });
  musicShown = '';
  renderMusicList();
  loadTop();
  if (matchMedia('(pointer: fine)').matches) input.focus();
}

async function runMusicSearch() {
  const seq = ++musicSeq;
  if (musicQuery.length < 2) { musicResults = null; renderMusicList(); return; }
  renderMusicList('A procurar…');
  let error = '';
  try { const r = await musicSearch(musicQuery); if (seq !== musicSeq) return; musicResults = r; }
  catch { if (seq !== musicSeq) return; musicResults = null; error = 'A lista de músicas não respondeu, mas podes pedir na mesma pelo botão acima.'; }
  renderMusicList(error);
}

const songCover = (t) => `<span class="music-cover">${icon('music')}${t.cover ? `<img src="${escapeHtml(t.cover)}" alt="" loading="lazy">` : ''}</span>`;
const songText = (t, extra = '') => `<span class="music-text"><b>${escapeHtml(t.title)}</b><small>${escapeHtml([t.artist, extra].filter(Boolean).join(' · '))}</small></span>`;
const sideBtn = (act, ic, label, data = '') => `<button type="button" class="music-side" data-do="${act}" ${data} aria-label="${escapeHtml(label)}" title="${escapeHtml(label.split(':')[0])}">${icon(ic)}</button>`;
// Tocar na linha toca já (com algo a tocar ou na fila, pergunta onde); o botão ao lado põe na fila.
const songRow = (t, i, end, lead = '', extra = '') => `<div class="music-item"><button type="button" class="music-row" data-do="play" data-i="${i}" title="Tocar">${lead}${songCover(t)}${songText(t, extra)}${end}</button>${sideBtn('add', 'queueAdd', `Pôr na fila: ${t.title}`, `data-i="${i}"`)}</div>`;

let musicShown = '';
function renderMusicList(note = '') {
  const box = $('.music-list');
  if (!box) return;
  const html = musicQuery.length < 2 ? musicHome() : musicFound(note);
  if (html === musicShown) return;    // a releitura da fila não mexe no que está igual
  musicShown = html;
  box.innerHTML = html;
  for (const img of box.querySelectorAll('img')) img.addEventListener('error', () => img.remove());
}

function musicFound(note) {
  const direct = `<button type="button" class="music-row direct" data-do="text"><span class="music-cover">${icon('music')}</span><span class="music-text"><b>Pedir “${escapeHtml(musicQuery)}”</b><small>${musicTarget === TVM ? 'Toca o primeiro resultado do YouTube' : 'Serve para artistas, álbuns, playlists e rádios'}</small></span></button>`;
  const rows = (musicResults || []).map((t, i) => songRow(t, i, `<small class="music-dur">${t.duration ? mmss(t.duration) : ''}</small>`, '', t.album)).join('');
  const msg = note || (musicResults && !musicResults.length ? 'Nada encontrado com esse nome.' : '');
  return direct + (msg ? `<p class="note">${escapeHtml(msg)}</p>` : '') + (note === 'A procurar…' ? '' : rows);
}

// Sem nada escrito na busca: as mais pedidas e a fila.
function musicHome() {
  const n = musicQueue(musicTarget).items.length;
  const tab = (key, ic, label) => `<button type="button" role="tab" aria-selected="${musicTab === key}" class="${musicTab === key ? 'sel' : ''}" data-do="tab" data-v="${key}">${icon(ic)}${label}</button>`;
  return `<div class="seg music-tabs" role="tablist">${tab('top', 'chart', 'Mais pedidas')}${tab('queue', 'queue', `Fila${n ? ` · ${n}` : ''}`)}</div>${musicTab === 'queue' ? musicQueueHtml() : musicTopHtml()}`;
}

function musicTopHtml() {
  const days = [[30, '30 dias'], [0, 'Sempre']].map(([d, label]) => `<button type="button" class="pill ${music.days === d ? 'sel' : ''}" aria-pressed="${music.days === d}" data-do="days" data-v="${d}">${label}</button>`).join('');
  const head = `<div class="music-head"><p class="note">Músicas pedidas por voz ou aqui. As que a rádio escolhe não contam.</p><div class="pills">${days}</div></div>`;
  if (!music.top) return head + `<p class="note">${music.topError ? 'Não consegui ler as mais pedidas.' : 'A carregar…'}</p>`;
  if (!music.top.length) return head + '<p class="note">Ainda não há músicas pedidas neste período.</p>';
  let place = 0, last = null;
  return head + music.top.map((t, i) => {
    if (t.count !== last) { place = i + 1; last = t.count; }    // empates ficam no mesmo lugar
    return songRow(t, i, `<small class="music-count" aria-label="${t.count} ${t.count === 1 ? 'pedido' : 'pedidos'}">${t.count}×</small>`, `<span class="music-place ${place <= 3 && t.count > 1 ? 'high' : ''}">${place}</span>`);
  }).join('');
}

function musicQueueHtml() {
  const q = musicQueue(musicTarget), s = states[musicTarget];
  const playing = s?.state === 'playing', paused = !playing && musicTarget && mediaActive(musicTarget);
  const notice = q.notice ? `<p class="note music-notice">${icon('alert')}<span>${escapeHtml(q.notice)}</span></p>` : '';
  const starting = q.starting ? `<div class="music-item starting"><div class="music-row">${songCover(q.starting)}${songText(q.starting)}<small class="music-dur">a pedir…</small></div></div>` : '';
  if (!q.items.length) return notice + starting + '<p class="note">A fila está vazia. Procura uma música, ou vai às mais pedidas, e toca em ' + icon('queueAdd', 'inline') + ' para a pôr a seguir.</p>';
  const state = !q.active || (!playing && !paused && !q.starting) ? 'Fila parada' : paused ? 'Em pausa: a fila continua quando a música for retomada' : 'Avança sozinha, mesmo com a app fechada';
  const rows = q.items.map((t, i) => `<div class="music-item"><button type="button" class="music-row" data-do="next" data-id="${t.id}" title="Tocar já"><span class="music-place">${i + 1}</span>${songCover(t)}${songText(t)}</button>${i ? sideBtn('move', 'up', `Subir na fila: ${t.title}`, `data-id="${t.id}" data-v="${i - 1}"`) : ''}${sideBtn('remove', 'close', `Tirar da fila: ${t.title}`, `data-id="${t.id}"`)}</div>`).join('');
  return `${notice}<div class="music-head"><p class="note">${state}</p><div class="pills"><button type="button" class="pill" data-do="next">${playing || paused ? 'Passar à seguinte' : 'Tocar a fila'}</button><button type="button" class="pill" data-do="clear">Esvaziar</button></div></div>${starting}${rows}`;
}

/* ---------- luzes com a música (corre no servidor do painel) ---------- */

const ml = { enabled: false, lights: [], mode: '50', sens: 80, active: [], palette: [], govee: [], cover_modes: [], single_modes: [], missing: [] };
const mlActive = (id) => ml.active.includes(id);
// Nomes dos modos na app Govee, traduzidos.
const ML_MODES = { 50: 'Tocha', '4d': 'Skittles', '4e': 'Candy Crush', '4f': 'Fusão', 51: 'Brilhante', 32: 'Separação', '04': 'Ritmo', '00': 'Energia', '02': 'Saltitar', '06': 'Batida', '08': 'Ressalto', '07': 'Spray' };
const mlModeName = (m) => ML_MODES[m] || m;
const mlCanUse = () => registry ? registry.entities.map((e) => e.entity_id).filter((id) => id.startsWith('light.') && states[id] && supportsColor(id)) : [];
const areaName = (id) => { const e = registry.entities.find((x) => x.entity_id === id); return registry.areas.get(e?.area_id || registry.devices.get(e?.device_id)?.area_id)?.name || 'Outros'; };

async function mlSet(body) {
  try { await api('POST', '/music-lights', body); } catch (err) { toast('Não deu: ' + (err?.message || 'sem ligação')); }
  renderMusicLights();
}
function mlToggle() {
  navigator.vibrate?.(8);
  if (!ml.enabled && !ml.lights.length) { mlOpen = true; renderMusicLights(); if (sheetItem !== 'music') openSheet('music'); toast('Escolhe primeiro as luzes'); return; }
  mlSet({ enabled: !ml.enabled });
}
// Escolher à mão uma cor, tom ou efeito tira essas luzes da música, até à próxima vez.
function mlRelease(ids) {
  const on = ids.filter(mlActive);
  if (on.length) api('POST', '/music-lights/release', { entity_ids: on }).catch(() => {});
}

let mlOpen = false, mlShown = '';
function mlStatus() {
  const n = ml.lights.length, count = `${n} ${n === 1 ? 'luz' : 'luzes'}`;
  if (!n) return 'Nenhuma luz escolhida';
  if (!ml.enabled) return `Desligado · ${count}`;
  return ml.active.length ? `A seguir a música em ${ml.active.length} de ${count}` : `Ligado: ${count} à espera de música`;
}
function renderMusicLights() {
  const box = $('.music-lights');
  if (!box) return;
  const dots = ml.active.length ? `<span class="ml-dots">${ml.palette.map((c) => `<i style="--c:${hsCss(c)}"></i>`).join('')}</span>` : '';
  const rooms = new Map();
  for (const id of mlCanUse()) { const a = areaName(id); rooms.set(a, [...(rooms.get(a) || []), id]); }
  const pill = (id) => `<button type="button" class="pill ${ml.lights.includes(id) ? 'sel' : ''}" aria-pressed="${ml.lights.includes(id)}" data-ml-light="${id}" ${isLocked(id) ? 'disabled' : ''}>${escapeHtml(nameOf(id))}${isLocked(id) ? ' 🔒' : ''}</button>`;
  const mode = (m) => `<button type="button" class="pill ${ml.mode === m ? 'sel' : ''}" aria-pressed="${ml.mode === m}" data-ml-mode="${m}">${mlModeName(m)}</button>`;
  const beat = ml.lights.some((id) => ml.govee.includes(id));
  const html = `<div class="extra-row alert-row ${ml.enabled ? 'on' : ''}">
      <span class="extra-icon">${icon('bulb')}</span>
      <button type="button" class="ml-head" data-ml="open" aria-expanded="${mlOpen}"><b>Luzes com a música ${dots}</b><small>${mlStatus()} · ${mlOpen ? 'fechar opções' : 'opções'}</small></button>
      <button class="switch ${ml.enabled ? 'on' : ''}" type="button" role="switch" aria-checked="${ml.enabled}" aria-label="Luzes com a música" data-ml="toggle"><i></i></button>
    </div>${!mlOpen ? '' : `<div class="ml-body">
      ${[...rooms].map(([name, ids]) => `<div class="ml-room"><small>${escapeHtml(name)}</small><div class="chips">${ids.map(pill).join('')}</div></div>`).join('')}
      ${beat ? `<div class="ml-room"><small>Ritmo das luminárias: várias cores da capa ao mesmo tempo</small><div class="chips">${ml.cover_modes.map(mode).join('')}</div></div>
      <div class="ml-room"><small>Ritmo das luminárias: uma cor da capa de cada vez</small><div class="chips">${ml.single_modes.map(mode).join('')}</div></div>
      <div class="ml-sens"></div>` : ''}
      ${ml.missing.length ? `<p class="note music-notice">${icon('alert')}<span>Não encontrei na rede: ${ml.missing.map((id) => escapeHtml(nameOf(id))).join(', ')}. Confirma o Controlo LAN na app Govee.</span></p>` : ''}
      <p class="note">As luzes acendem quando a música começa e voltam ao que estavam quando acaba. Mudar uma luz à mão tira-a da música até à próxima vez.</p>
    </div>`}`;
  if (html === mlShown && box.firstChild) { mlSens?.set(ml.sens); return; }
  mlShown = html;
  box.innerHTML = html;
  const slot = $('.ml-sens', box);
  mlSens = null;
  if (slot) {
    mlSens = rangeControl('Sensibilidade ao som', '', 0, 99, (v) => `${v}`, throttle((v) => mlSet({ sens: v }), 600));
    slot.appendChild(mlSens.wrap);
    mlSens.set(ml.sens);
  }
}
let mlSens = null;
function buildMusicLights() {
  mlShown = '';
  renderMusicLights();
  $('.music-lights').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const { ml: act, mlLight: id, mlMode: m } = b.dataset;
    if (act === 'toggle') { mlToggle(); return; }
    navigator.vibrate?.(6);
    if (act === 'open') { mlOpen = !mlOpen; renderMusicLights(); }
    else if (id) mlSet({ lights: ml.lights.includes(id) ? ml.lights.filter((x) => x !== id) : [...ml.lights, id] });
    else if (m) mlSet({ mode: m });
  });
}

const demoMl = { enabled: false, lights: [], mode: '50', sens: 80, active: [], palette: [], govee: [], cover_modes: ['50', '4d', '4e', '4f', '51', '32'], single_modes: ['04', '00', '02', '06', '08', '07'], missing: [] };
function demoMusicLights(path, body) {
  if (path.endsWith('/release')) { demoMl.active = demoMl.active.filter((id) => !body.entity_ids.includes(id)); return; }
  Object.assign(demoMl, body);
  demoMl.govee = mlCanUse().slice(0, 1);
  demoMl.active = demoMl.enabled ? [...demoMl.lights] : [];
  demoMl.palette = demoMl.enabled ? [[285, 65], [225, 75], [325, 70]] : [];
}

function demoMedia() {
  registry.entities.push({ entity_id: 'media_player.demo_echo', platform: 'alexa_devices', device_id: 'demo_echo' });
  states['media_player.demo_echo'] = { state: 'playing', lc: Date.now() / 1000, attributes: {
    friendly_name: 'Echo da sala', media_title: 'Canção de Exemplo', media_artist: 'Artista Um', media_album_name: 'Álbum A', media_duration: 201,
    media_position: 42, media_position_updated_at: new Date().toISOString(), volume_level: 0.4, supported_features: 22061, entity_picture: '/_casa/icon-512.png' } };
}

const demoQueues = {};
function demoMusic(action, body) {
  const id = body?.entity_id || 'media_player.demo_echo', extra = {};
  const q = demoQueues[id] ||= { items: [], active: false, starting: null, notice: '' };
  const play = (t) => (id === TVM ? applyTvm({ ...tvm, rev: tvm.rev + 1, state: { state: tvm.linked ? 'playing' : 'idle', lc: Date.now() / 1000, attributes: { friendly_name: nameOf(TVM), ...(tvm.linked ? {
    media_title: t.title, media_artist: t.artist, media_duration: t.duration || 200, media_position: 0, media_position_updated_at: new Date().toISOString(), supported_features: 16433 } : {}) } } }) : ha.emit({ c: { [id]: { '+': { s: 'playing', lc: Date.now() / 1000, a: { media_title: t.title, media_artist: t.artist, media_album_name: t.album || '', media_duration: t.duration || 200, media_position: 0, media_position_updated_at: new Date().toISOString(), entity_picture: t.cover || '' } } } } }));
  if (action === '/play' && body.song) play(body.song);
  else if (action === '/add') { q.items.splice(body.top ? 0 : q.items.length, 0, { id: String(Math.random()).slice(2, 10), ...body.song }); q.active = true; extra.position = body.top ? 1 : q.items.length; }
  else if (action === '/next') { const i = Math.max(0, q.items.findIndex((t) => t.id === body.id)); const [t] = q.items.splice(i, 1); if (t) play(t); extra.sent = !!t; }
  else if (action === '/remove') q.items = q.items.filter((t) => t.id !== body.id);
  else if (action === '/move') { const i = q.items.findIndex((t) => t.id === body.id); q.items.splice(body.to, 0, ...q.items.splice(i, 1)); }
  else if (action === '/clear') q.items = [];
  return { queues: structuredClone(demoQueues), top: DEMO_SONGS.map((t, i) => ({ ...t, count: 7 - 3 * i })), ...extra };
}

/* ---------- histórico de consumo (folha "Energia", aberta pelo chip de hoje) ---------- */

const DEMO_PRICE = 0.163;
const energyView = { month: null, day: null, data: {}, devs: {}, allDevs: false, loading: false };
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const eur = (v) => v.toLocaleString('pt-PT', { style: 'currency', currency: 'EUR' });
const kwhTxt = (v) => v.toLocaleString('pt-PT', { maximumFractionDigits: v < 10 ? 2 : 1 });

// Consumo por dia de um mês: [{ d: 'AAAA-MM-DD', kwh }]
async function loadEnergyMonth(key) {
  if (energyView.data[key] && key !== monthKey(new Date())) return energyView.data[key];
  const [y, m] = key.split('-').map(Number);
  const start = new Date(y, m - 1, 1), end = new Date(y, m, 1);
  let rows = [];
  if (DEMO) {
    const today = new Date();
    for (let d = new Date(start); d < end && d <= today; d.setDate(d.getDate() + 1)) {
      const n = d.getDate();
      const base = 3.2 + 1.6 * Math.abs(Math.sin(n * 1.7 + m)) + (d.getDay() % 6 === 0 ? 1.4 : 0);
      rows.push({ d: `${key}-${String(n).padStart(2, '0')}`, kwh: +(d.toDateString() === today.toDateString() ? 3.42 : base).toFixed(2) });
    }
  } else {
    const res = await ha.send({ type: 'recorder/statistics_during_period', start_time: start.toISOString(), end_time: end.toISOString(),
      statistic_ids: [energyGrid.stat], period: 'day', types: ['change'] });
    rows = (res?.[energyGrid.stat] || []).map((x) => {
      const dt = new Date(typeof x.start === 'number' ? x.start : Date.parse(x.start));
      return { d: `${monthKey(dt)}-${String(dt.getDate()).padStart(2, '0')}`, kwh: Math.max(0, x.change ?? 0) };
    }).filter((r) => r.d.startsWith(key));   // o HA devolve também o dia que começa no fim do intervalo
  }
  energyView.data[key] = rows;
  return rows;
}

// Nome e divisão de um aparelho do painel de Energia (pela entidade de energia e o dispositivo dela).
function energyDeviceLabel(stat, given) {
  const ent = registry?.entities.find((x) => x.entity_id === stat);
  const dev = ent?.device_id ? registry.devices.get(ent.device_id) : null;
  const area = registry?.areas.get(ent?.area_id || dev?.area_id)?.name || '';
  const name = given || dev?.name_by_user || dev?.name || (states[stat]?.attributes.friendly_name || stat).replace(/\s*(energia( estimada)?|consumo de hoje)\s*$/i, '');
  return { name, area };
}

// Consumo de cada aparelho num mês: [{ stat, name, area, kwh }], do maior para o menor.
async function loadEnergyDevices(key) {
  if (energyView.devs[key] && key !== monthKey(new Date())) return energyView.devs[key];
  const [y, m] = key.split('-').map(Number);
  let list = [];
  if (DEMO) {
    const days = (await loadEnergyMonth(key)).reduce((a, r) => a + r.kwh, 0);
    const demo = [['Boiler', 'Despensa', 0.38], ['Aquecedor', 'Quarto', 0.22], ['Geladeira', 'Cozinha', 0.12], ['Computadores', 'Sala de Estar', 0.1],
      ['Máquina de lavar', 'Cozinha', 0.07], ['Fita LED', 'Cozinha', 0.03], ['Luz da TV', 'Sala de Estar', 0.02], ['Luz do quarto', 'Quarto', 0.015]];
    list = demo.map(([name, area, f], i) => ({ stat: 'demo' + i, name, area, kwh: +(days * f).toFixed(2) }));
  } else if (energyGrid.devices?.length) {
    const start = new Date(y, m - 1, 1), end = new Date(y, m, 1);
    const ids = energyGrid.devices.map((d) => d.stat);
    const res = await ha.send({ type: 'recorder/statistics_during_period', start_time: start.toISOString(), end_time: end.toISOString(),
      statistic_ids: ids, period: 'month', types: ['change'] });
    list = energyGrid.devices.map((d) => {
      const kwh = (res?.[d.stat] || []).filter((x) => monthKey(new Date(typeof x.start === 'number' ? x.start : Date.parse(x.start))) === key)
        .reduce((a, x) => a + Math.max(0, x.change ?? 0), 0);
      return { stat: d.stat, ...energyDeviceLabel(d.stat, d.name), kwh };
    });
  }
  list = list.filter((d) => d.kwh >= 0.005).sort((a, b) => b.kwh - a.kwh);
  energyView.devs[key] = list;
  return list;
}

function buildEnergy() {
  energyView.month = monthKey(new Date());
  energyView.day = null;
  $('#sheet-body').innerHTML = `
    <div class="en">
     <div class="en-main">
      <div class="en-nav">
        <button type="button" class="round-btn ghost" data-step="-1" aria-label="Mês anterior">${icon('left')}</button>
        <strong class="en-month"></strong>
        <button type="button" class="round-btn ghost" data-step="1" aria-label="Mês seguinte">${icon('right')}</button>
      </div>
      <div class="en-kpi"></div>
      <div class="en-sel"></div>
      <div class="wx-sub"><b>Consumo por dia</b><small class="en-kwh-max"></small></div>
      <div class="en-chart" data-kind="kwh"></div>
      <div class="en-ticks"></div>
      <div class="wx-sub"><b>Custo por dia</b><small class="en-eur-max"></small></div>
      <div class="en-chart eur" data-kind="eur"></div>
      <div class="en-ticks"></div>
      <p class="note en-note"></p>
     </div>
     <div class="en-side">
      <div class="wx-sub en-top-head"><b>Maiores consumidores</b><small class="en-top-sub"></small></div>
      <div class="en-top"></div>
     </div>
    </div>`;
  const body = $('#sheet-body');
  $('.en-nav', body).addEventListener('click', (e) => {
    const b = e.target.closest('[data-step]');
    if (!b || b.disabled) return;
    const [y, m] = energyView.month.split('-').map(Number);
    energyView.month = monthKey(new Date(y, m - 1 + +b.dataset.step, 1));
    energyView.day = null;
    energyView.allDevs = false;
    renderEnergy();
  });
  $('.en-top', body).addEventListener('click', (e) => {
    if (!e.target.closest('[data-more]')) return;
    energyView.allDevs = !energyView.allDevs;
    renderEnergy();
  });
  for (const c of body.querySelectorAll('.en-chart')) c.addEventListener('click', (e) => {
    const b = e.target.closest('[data-d]');
    if (!b) return;
    energyView.day = energyView.day === b.dataset.d ? null : b.dataset.d;
    renderEnergy();
  });
  renderEnergy();
}

async function renderEnergy() {
  const body = $('#sheet-body');
  if (!$('.en', body)) return;
  const key = energyView.month;
  const [y, m] = key.split('-').map(Number);
  const nowKey = monthKey(new Date());
  $('.en-month', body).textContent = new Date(y, m - 1, 15).toLocaleDateString('pt-PT', { month: 'long', year: 'numeric' });
  $('[data-step="1"]', body).disabled = key >= nowKey;
  const note = $('.en-note', body);
  if (!energyGrid) { note.textContent = 'Sem dados de energia: falta a fonte "Rede elétrica" no painel de Energia do Home Assistant.'; return; }
  let rows;
  try { rows = await loadEnergyMonth(key); } catch (e) { note.textContent = 'Não deu para ler o histórico: ' + e.message; return; }
  if (energyView.month !== key || !$('.en', body)) return;   // mudou de mês entretanto
  const price = energyGrid.price;
  const total = rows.reduce((a, r) => a + r.kwh, 0);
  const days = rows.filter((r) => r.kwh > 0).length;
  $('[data-step="-1"]', body).disabled = !rows.length && key < nowKey;
  const isNow = key === nowKey;
  const daysInMonth = new Date(y, m, 0).getDate();
  const avg = days ? total / days : 0;
  $('.en-kpi', body).innerHTML = rows.length ? `
    <div class="en-kpi-main">
      <small>${isNow ? 'Este mês até agora' : 'Total do mês'}</small>
      <strong>≈${kwhTxt(total)} <span>kWh</span></strong>
      ${price != null ? `<b class="en-kpi-eur">≈${eur(total * price)}</b>` : ''}
    </div>
    <div class="en-kpi-side">
      <div><small>Média por dia</small><b>${kwhTxt(avg)} kWh${price != null ? ` · ${eur(avg * price)}` : ''}</b></div>
      ${isNow && price != null && days ? `<div><small>Ao ritmo atual, o mês fecha em</small><b>≈${eur(avg * daysInMonth * price)}</b></div>` : `<div><small>Dias com registo</small><b>${days} de ${daysInMonth}</b></div>`}
    </div>` : `<div class="en-kpi-main"><small>Sem registo neste mês</small></div>`;

  // Gráficos: um slot por dia do mês
  const byDay = Object.fromEntries(rows.map((r) => [r.d, r.kwh]));
  const today = new Date();
  const todayKey = `${nowKey}-${String(today.getDate()).padStart(2, '0')}`;
  const slots = Array.from({ length: daysInMonth }, (_, i) => `${key}-${String(i + 1).padStart(2, '0')}`);
  const max = Math.max(0.1, ...rows.map((r) => r.kwh));
  for (const [kind, k] of [['kwh', 1], ['eur', price ?? 0]]) {
    const chart = $(`.en-chart[data-kind="${kind}"]`, body);
    const hidden = kind === 'eur' && price == null;
    chart.hidden = hidden; chart.nextElementSibling.hidden = hidden; chart.previousElementSibling.hidden = hidden;
    if (hidden) continue;
    chart.innerHTML = `<div class="en-grid"><span></span><span></span><span></span></div>` + slots.map((d) => {
      const v = byDay[d];
      const cls = [d === energyView.day ? 'sel' : '', d === todayKey ? 'today' : '', v == null ? 'none' : ''].join(' ');
      const label = v == null ? 'sem registo' : kind === 'kwh' ? `${kwhTxt(v)} kWh` : eur(v * k);
      return `<button type="button" class="en-bar ${cls}" data-d="${d}" aria-label="Dia ${+d.slice(8)}: ${label}"><i style="height:${v == null ? 0 : Math.max(2, (v / max) * 100).toFixed(1)}%"></i></button>`;
    }).join('');
  }
  $('.en-kwh-max', body).textContent = rows.length ? `máx. ${kwhTxt(max)} kWh` : '';
  $('.en-eur-max', body).textContent = rows.length && price != null ? `máx. ${eur(max * price)}` : '';
  const ticks = [1, 8, 15, 22, daysInMonth].map((n) => `<span style="left:${((n - 0.5) / daysInMonth) * 100}%">${n}</span>`).join('');
  for (const t of body.querySelectorAll('.en-ticks')) t.innerHTML = ticks;

  // Dia escolhido
  const sel = energyView.day && byDay[energyView.day] != null ? energyView.day : null;
  const selBox = $('.en-sel', body);
  selBox.innerHTML = sel ? `<span>${escapeHtml(new Date(sel + 'T12:00').toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long' }))}${sel === todayKey ? ' (até agora)' : ''}</span>
    <b>${kwhTxt(byDay[sel])} kWh${price != null ? ` · ${eur(byDay[sel] * price)}` : ''}</b>` : '<span>Toca num dia para ver o valor.</span>';
  note.textContent = `Aparelhos medidos e luzes estimadas (não é o contador da casa toda).${price != null ? ` Custo a ${eur(price)}/kWh, o preço do painel de Energia.` : ''}`;

  // Maiores consumidores do mês (aparelhos do painel de Energia do HA)
  const top = $('.en-top', body), topHead = $('.en-top-head', body);
  let devs = [];
  try { devs = await loadEnergyDevices(key); } catch (e) { top.innerHTML = `<p class="note">Não deu para ler os aparelhos: ${escapeHtml(e.message)}</p>`; return; }
  if (energyView.month !== key || !$('.en', body)) return;
  topHead.hidden = top.hidden = !devs.length;
  if (!devs.length) return;
  const sum = devs.reduce((a, d) => a + d.kwh, 0);
  const base = Math.max(total, sum);
  const rest = total - sum;
  const rowsTop = [...devs];
  if (rest >= 0.05) rowsTop.push({ stat: '_rest', name: 'Resto (não atribuído)', area: '', kwh: rest, rest: true });
  const LIMIT = 6;
  const shown = energyView.allDevs ? rowsTop : rowsTop.slice(0, LIMIT);
  const maxDev = rowsTop[0].kwh || 1;
  $('.en-top-sub', body).textContent = isNow ? 'este mês até agora' : 'no mês';
  top.innerHTML = shown.map((d, i) => {
    const pct = base > 0 ? (d.kwh / base) * 100 : 0;
    return `<div class="en-dev ${d.rest ? 'rest' : ''}">
      <span class="en-dev-rank">${d.rest ? '·' : i + 1}</span>
      <div class="en-dev-main">
        <div class="en-dev-line"><b>${escapeHtml(d.name)}</b>${d.area ? `<small>${escapeHtml(d.area)}</small>` : ''}</div>
        <div class="en-dev-bar"><i style="width:${Math.max(1.5, (d.kwh / maxDev) * 100).toFixed(1)}%"></i></div>
      </div>
      <div class="en-dev-val"><b>${kwhTxt(d.kwh)} kWh</b><small>${price != null ? `${eur(d.kwh * price)} · ` : ''}${pct.toLocaleString('pt-PT', { maximumFractionDigits: pct < 10 ? 1 : 0 })} %</small></div>
    </div>`;
  }).join('') + (rowsTop.length > LIMIT ? `<button type="button" class="en-more" data-more>${energyView.allDevs ? 'Mostrar menos' : `Ver todos (${rowsTop.length})`}</button>` : '');
}

const QUIET_TV = 'input_boolean.avisos_discretos_com_a_tv_ligada';
function buildAlerts() {
  demoAlerts();
  $('#sheet-body').innerHTML = `<div class="alerts"></div>`;
  sheetControls = { alertsKey: '' };
  if (!rain) refreshRain();
}

function renderAlerts() {
  const box = $('#sheet-body .alerts');
  if (!box) return;
  const list = alertList();
  const s = rain?.settings;
  const dnd = Object.entries(states).filter(([id, st]) => /^switch\..*nao_perturbe$/.test(id) && st.state === 'on')
    .map(([id]) => nameOf(id).replace(/\s*n[ãa]o perturbe\s*/i, '').trim());
  const quiet = states[QUIET_TV], muted = quiet?.state === 'on';
  const key = JSON.stringify([extras.plex, extras.cinemaAuto, quiet?.state, list.map((a) => [a.id, states[a.id].state, a.start && states[a.start].state, a.flag && states[a.flag].state, a.flag && states[a.flag].lc]), s?.enabled, s?.announce, dnd]);
  if (sheetControls.alertsKey === key) return;
  sheetControls.alertsKey = key;
  const since = (lc) => (lc ? new Date(lc * 1000).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' }) : '');
  const rows = list.map((a) => {
    const on = states[a.id].state === 'on';
    const info = alertInfo(a);
    const running = on && a.flag && states[a.flag].state === 'on';
    return `<div class="extra-row alert-row ${on ? 'on' : ''}">
      <span class="extra-icon">${icon(info.icon)}</span>
      <span class="extra-text"><b>${escapeHtml(a.name)}${info.color ? `<i class="alert-color" style="--c:${info.color}" title="Cor das luzes"></i>` : ''}</b><small>${running ? `<span class="run-text">${info.run} desde as ${since(states[a.flag].lc && states[a.flag].lc - (info.lag || 0))}</span> · aviso quando acabar` : on ? info.text : 'Desligado: não avisa.'}</small></span>
      <button class="switch ${on ? 'on' : ''}" type="button" role="switch" aria-checked="${on}" aria-label="${escapeHtml(a.name)}" data-alert="${a.id}"><i></i></button>
    </div>`;
  });
  rows.push(`<div class="extra-row alert-row ${s?.enabled ? 'on' : ''}">
      <span class="extra-icon">${icon('rain')}</span>
      <span class="extra-text"><b>Chuva<i class="alert-color" style="--c:rgb(255,0,0)" title="Cor das luzes"></i></b><small>${s ? (s.enabled ? `Fecha os estores${s.announce ? ', avisa pela Alexa' : ''} e acende o hall a vermelho. <button type="button" class="inline-link" id="alerts-rain-more">Mais opções</button>` : 'Desligado: não fecha os estores.') : 'A carregar…'}</small></span>
      <button class="switch ${s?.enabled ? 'on' : ''}" type="button" role="switch" aria-checked="${!!s?.enabled}" aria-label="Chuva" id="alerts-rain" ${s ? '' : 'disabled'}><i></i></button>
    </div>`);
  if (quiet) rows.push(`<div class="extra-row alert-row ${muted ? 'on' : ''}">
      <span class="extra-icon">${icon('film')}</span>
      <span class="extra-text"><b>Avisos discretos com a TV ligada</b><small>${muted ? 'A Alexa não fala enquanto a TV está ligada. Ficam as luzes do hall e a notificação.' : 'Desligado: a Alexa fala mesmo com a TV ligada.'}</small></span>
      <button class="switch ${muted ? 'on' : ''}" type="button" role="switch" aria-checked="${muted}" aria-label="Avisos discretos com a TV ligada" id="alerts-quiet"><i></i></button>
    </div>`);
  if (extras.plex) rows.push(`<div class="extra-row alert-row ${extras.cinemaAuto ? 'on' : ''}">
      <span class="extra-icon">${icon('film')}</span>
      <span class="extra-text"><b>Cinema automático com o Plex</b><small>${extras.cinemaAuto ? 'Escurece a sala quando um filme começa, acende de leve na pausa e repõe no fim.' : 'Desligado: só pelo botão Modo cinema.'}</small></span>
      <button class="switch ${extras.cinemaAuto ? 'on' : ''}" type="button" role="switch" aria-checked="${extras.cinemaAuto}" aria-label="Cinema automático com o Plex" id="cinema-auto"><i></i></button>
    </div>`);
  box.innerHTML = `
    ${rows.join('')}
    ${dnd.length ? `<p class="note warn-text">${icon('bellOff')} Não perturbe ligado em ${escapeHtml(dnd.join(', '))}: a Alexa pode não falar (as luzes acendem na mesma).</p>` : ''}
    <p class="note">Os avisos de fim acendem as luzes do hall durante 5 s, mesmo apagadas, e depois repõem como estavam.</p>`;
  for (const b of box.querySelectorAll('[data-alert]')) b.addEventListener('click', async () => {
    const a = list.find((x) => x.id === b.dataset.alert);
    const on = states[a.id].state === 'on';
    navigator.vibrate?.(8);
    b.classList.toggle('on', !on);
    try {
      await ha.service('automation', on ? 'turn_off' : 'turn_on', [a.id, a.start].filter(Boolean));
      if (on && a.flag && states[a.flag].state === 'on') await ha.service('input_boolean', 'turn_off', a.flag);
      toast(`${a.name}: aviso ${on ? 'desligado' : 'ligado'}`);
    } catch (e) { b.classList.toggle('on', on); toast('Não deu: ' + e.message); }
  });
  $('#cinema-auto', box)?.addEventListener('click', async () => {
    navigator.vibrate?.(8);
    try { await api('POST', '/cinema', { auto: !extras.cinemaAuto }); renderAlerts(); } catch (e) { toast('Não deu: ' + e.message); }
  });
  $('#alerts-quiet', box)?.addEventListener('click', async () => {
    navigator.vibrate?.(8);
    try { await ha.service('input_boolean', muted ? 'turn_off' : 'turn_on', QUIET_TV); } catch (e) { toast('Não deu: ' + e.message); }
  });
  $('#alerts-rain', box)?.addEventListener('click', async () => {
    navigator.vibrate?.(8);
    try { rain = await apiJson('POST', '/rain-settings', { enabled: !s.enabled }); renderForecastLine(); renderAlerts(); } catch (e) { toast('Não deu: ' + e.message); }
  });
  $('#alerts-rain-more', box)?.addEventListener('click', () => { rainView.tab = 'rain'; openSheet('weather'); });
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
// Sala às escuras: o servidor guarda como estava e repõe à saída.
async function toggleCinema() {
  navigator.vibrate?.(8);
  const on = !extras.cinema;
  try { await api('POST', '/cinema', { on }); toast(on ? 'Modo cinema: luzes apagadas e estore a fechar' : 'Sala como estava'); }
  catch (err) { toast('Não deu: ' + (err?.message || 'sem ligação')); }
}
function renderScenes() {
  const list = [
    { key: 'on', icon: 'bulb', label: 'Acender luzes', run: () => lightsService(scenes.lights, 'turn_on') },
    { key: 'off', icon: 'moonOff', label: 'Apagar luzes', run: () => lightsService(scenes.lights, 'turn_off') },
    { key: 'color', icon: 'palette', label: 'Cor das luzes', run: () => openSheet({ room: ALL }) },
    // Com a TV ligada o botão do cinema está no cartão dela.
    ...(tvIds().some(tvOn) ? [] : [{ key: 'cinema', icon: 'film', label: extras.cinema ? 'Sair do cinema' : 'Modo cinema', on: extras.cinema, run: toggleCinema }]),
    { key: 'open', icon: 'sunrise', label: 'Abrir estores', run: () => sceneRun('cover', 'open_cover', scenes.covers) },
    { key: 'close', icon: 'sunset', label: 'Fechar estores', run: () => sceneRun('cover', 'close_cover', scenes.covers) },
    { key: 'alerts', icon: 'bell', label: 'Alertas', run: () => openSheet('alerts') },
  ];
  const el = $('#scenes');
  el.innerHTML = '';
  const fold = (open, html, cls, label) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'scene ' + cls;
    b.innerHTML = html;
    b.setAttribute('aria-expanded', !open);
    if (label) b.setAttribute('aria-label', label);
    b.addEventListener('click', () => { setFold('scenes', open); if (open) reveal(el); renderScenes(); });
    return b;
  };
  if (!folds.scenes) { el.appendChild(fold(true, `${icon('sliders')}<span>Atalhos</span>${icon('right')}`, 'fold-pill')); return; }
  const wrap = document.createElement('div');
  wrap.className = 'fold-in';
  el.appendChild(wrap);
  for (const sc of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'scene' + (sc.on ? ' on' : '');
    if ('on' in sc) b.setAttribute('aria-pressed', sc.on);
    b.innerHTML = `${icon(sc.icon)}<span>${sc.label}</span>`;
    b.addEventListener('click', async () => {
      b.classList.add('busy');
      try { await sc.run(); } catch { toast('Não foi possível falar com a casa'); }
      setTimeout(() => b.classList.remove('busy'), 600);
    });
    wrap.appendChild(b);
  }
  wrap.appendChild(fold(false, icon('left'), 'fold-close', 'Recolher os atalhos'));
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
  sheet.classList.toggle('wide', item === 'weather' || item === 'energy');
  if (item === 'settings') buildSettings();
  else if (item === 'weather') buildWeather();
  else if (item === 'alerts') buildAlerts();
  else if (item === 'energy') buildEnergy();
  else if (item === 'music') buildMusic();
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
    const temp = rangeControl('Tom', 'temp', min, max, (v) => (v < 3300 ? 'Quente' : v < 4800 ? 'Neutro' : 'Frio') + ` · ${v} K`, (v) => { mlRelease([item.id]); return ha.service('light', 'turn_on', item.id, { color_temp_kelvin: v }); });
    body.appendChild(temp.wrap);
    sheetControls.temp = temp;
  }
  if (modes.some((m) => ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'].includes(m))) {
    const wrap = document.createElement('div');
    wrap.className = 'control';
    wrap.innerHTML = `<div class="control-label"><span>Cor</span></div><div class="swatches"></div>`;
    const grid = $('.swatches', wrap);
    grid.style.gridTemplateColumns = `repeat(${SWATCHES.length}, 1fr)`;
    for (const hs of SWATCHES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch';
      b.style.setProperty('--c', hsCss(hs));
      b.setAttribute('aria-label', `Cor ${hs[0]}°`);
      b.addEventListener('click', () => { navigator.vibrate?.(6); mlRelease([item.id]); ha.service('light', 'turn_on', item.id, { hs_color: hs }); });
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
      b.addEventListener('click', () => { mlRelease([item.id]); ha.service('light', 'turn_on', item.id, { effect: name }); });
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
  if (item === 'energy') {
    $('#sheet-title').textContent = 'Consumo';
    $('#sheet-sub').textContent = energyToday ? `Hoje ≈${kwhTxt(energyToday.kwh)} kWh${energyToday.cost != null ? ` · ${eur(energyToday.cost)}` : ''}` : 'Histórico por dia';
    icEl.innerHTML = icon('chart'); icEl.classList.add('on'); icEl.style.setProperty('--glow', '120, 214, 160');
    power.hidden = true;
    return;
  }
  if (item === 'music') {
    // A TV ligou ou desligou com a folha aberta: refazer a escolha de leitores (sem apagar o que se escreve).
    if (musicPlayersShown !== mediaPlayers().map((e) => e.entity_id).join() && !$('#sheet-body').contains(document.activeElement)) buildMusic();
    const a = states[musicTarget]?.attributes;
    const active = musicTarget && mediaActive(musicTarget);
    $('#sheet-title').textContent = 'Música';
    $('#sheet-sub').textContent = active ? `${a.media_title}${a.media_artist ? ` · ${a.media_artist}` : ''}` : musicTarget ? nameOf(musicTarget) : 'Nenhum Echo nem TV disponível';
    icEl.innerHTML = icon('music'); icEl.classList.toggle('on', !!active); icEl.style.setProperty('--glow', '140, 202, 255');
    power.hidden = true;
    const v = states[volumeOf(musicTarget)]?.attributes.volume_level;
    $('#sheet-body .music-vol').hidden = typeof v !== 'number';
    if (typeof v === 'number') sheetControls.vol?.set(Math.round(v * 100));
    renderMusicLights();
    if (musicQuery.length < 2) {
      if (musicTitle !== a?.media_title) { musicTitle = a?.media_title; loadTop(); }   // começou outra: pode ter subido no ranking
      renderMusicList();
    }
    return;
  }
  if (item === 'alerts') {
    const list = alertList();
    const n = list.filter((a) => states[a.id].state === 'on').length + (rain?.settings?.enabled ? 1 : 0);
    $('#sheet-title').textContent = 'Alertas';
    $('#sheet-sub').textContent = `${n} de ${list.length + 1} ligados`;
    icEl.innerHTML = icon('bell'); icEl.classList.toggle('on', n > 0); icEl.style.setProperty('--glow', '255, 178, 74');
    power.hidden = true;
    renderAlerts();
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
    if (DEMO) { demoMedia(); demoTv(); }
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

// ---------- ecrã: tela cheia e tamanho ----------
// Botão no topo abre um menu com a tela cheia e o tamanho da interface. Ambos ficam guardados
// neste aparelho (localStorage), não no servidor: cada ecrã tem o seu tamanho.
// Tela cheia: no Android o Chrome só instala a app (sem barras) em HTTPS; em HTTP fica a
// Fullscreen API. Ligada pelo menu, volta no primeiro toque de cada visita (o navegador exige um
// toque e sair da app desliga-a). Tamanho: CSS zoom na página inteira, de 80 % a 200 %.
const FS_KEY = 'casa.fullscreen';
const ZOOM_KEY = 'casa.zoom';
const ZOOM_MIN = 80, ZOOM_MAX = 200, ZOOM_STEP = 10;
const viewBtn = $('#fullscreen');
const viewMenu = $('#view-menu');
const vmFs = $('#vm-fs');
const fsSupported = !!document.documentElement.requestFullscreen
  && !matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches;

function fsActive() { return !!document.fullscreenElement; }

async function fsEnter() {
  try { await document.documentElement.requestFullscreen({ navigationUI: 'hide' }); return true; }
  catch { return false; }
}

function zoomGet() {
  const z = parseInt(localStorage.getItem(ZOOM_KEY), 10);
  return Number.isFinite(z) ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) : 100;
}

function zoomSet(z) {
  z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z / ZOOM_STEP) * ZOOM_STEP));
  if (z === 100) localStorage.removeItem(ZOOM_KEY); else localStorage.setItem(ZOOM_KEY, String(z));
  // O zoom vai no conteúdo (.app e o interior das folhas), não na página: assim as alturas em vh
  // das folhas continuam a medir o ecrã real.
  document.documentElement.style.setProperty('--zoom', String(z / 100));
  viewPaint();
}

function viewPaint() {
  const on = fsActive();
  viewBtn.innerHTML = icon('display');
  viewBtn.classList.toggle('on', on);
  vmFs.hidden = !fsSupported;
  vmFs.classList.toggle('on', on);
  vmFs.setAttribute('aria-checked', String(on));
  vmFs.innerHTML = `${icon(on ? 'shrink' : 'expand')}<span>Tela cheia</span><span class="vm-state">${on ? 'Ligada' : 'Desligada'}</span>`;
  const z = zoomGet();
  $('#vm-val').textContent = `${z} %`;
  $('#vm-minus').disabled = z <= ZOOM_MIN;
  $('#vm-plus').disabled = z >= ZOOM_MAX;
}

function viewMenuOpen(open) {
  viewMenu.hidden = !open;
  viewBtn.setAttribute('aria-expanded', String(open));
}

zoomSet(zoomGet());
viewBtn.addEventListener('click', (e) => { e.stopPropagation(); viewMenuOpen(viewMenu.hidden); });
viewMenu.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => { if (!viewMenu.hidden) viewMenuOpen(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !viewMenu.hidden) viewMenuOpen(false); });
$('#vm-minus').addEventListener('click', () => zoomSet(zoomGet() - ZOOM_STEP));
$('#vm-plus').addEventListener('click', () => zoomSet(zoomGet() + ZOOM_STEP));
$('#vm-val').addEventListener('click', () => zoomSet(100));
document.addEventListener('fullscreenchange', viewPaint);
vmFs.addEventListener('click', async () => {
  if (fsActive()) {
    localStorage.setItem(FS_KEY, '0');
    await document.exitFullscreen().catch(() => {});
  } else if (await fsEnter()) {
    localStorage.setItem(FS_KEY, '1');
  } else {
    toast('Este navegador não deixou abrir em tela cheia');
  }
});
if (fsSupported) {
  // Reentra no primeiro toque se a preferência estiver ligada (pointerup e click contam como gesto).
  const resume = (e) => {
    if (viewBtn.contains(e.target) || viewMenu.contains(e.target)) return; // o menu trata dos seus toques
    if (localStorage.getItem(FS_KEY) === '1' && !fsActive() && document.visibilityState === 'visible') fsEnter();
  };
  document.addEventListener('pointerup', resume, true);
  document.addEventListener('click', resume, true);
}

// Pílulas para os outros sites da casa: mesma máquina, outra porta.
for (const a of document.querySelectorAll('.site-link')) {
  a.href = `http://${location.hostname}:${a.dataset.port}`;
  a.insertAdjacentHTML('afterbegin', icon(a.dataset.icon));
}

$('#login-mark').innerHTML = icon('home');
$('#login-btn').addEventListener('click', goToLogin);
renderClock();
setInterval(renderClock, 30_000);
setInterval(scheduleRender, 15_000); // contagem dos temporizadores
setInterval(() => { if (document.visibilityState === 'visible') refreshEnergy(); }, 5 * 60_000);
setInterval(() => { if (document.visibilityState === 'visible') refreshRain(); }, 10 * 60_000);
setInterval(() => { if (ha.ws && document.visibilityState === 'visible') refreshExtras(); }, 15_000);
setInterval(() => { if (sheetItem === 'music' && ha.ws && document.visibilityState === 'visible') refreshExtras(); }, 3000);   // a fila mexe-se sozinha
renderScenes();
start();
