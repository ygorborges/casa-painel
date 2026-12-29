// Ícones em linha (24×24, traço). Desenhados para este painel.
const P = {
  bulb: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.1V16h5v-.1c0-.8.4-1.6 1.1-2.1A6 6 0 0 0 12 3z"/>',
  strip: '<path d="M3 17c2.5 0 2.5-4 5-4s2.5 4 5 4 2.5-4 5-4 2.5 4 3 4"/><circle cx="5.5" cy="8" r="1"/><circle cx="12" cy="6" r="1"/><circle cx="18.5" cy="8" r="1"/>',
  blinds: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 7.5h16M4 12h16M4 16.5h16"/>',
  drop: '<path d="M12 3s6 6.3 6 10.6a6 6 0 0 1-12 0C6 9.3 12 3 12 3z"/><path d="M9.5 14.5a2.6 2.6 0 0 0 2.5 2.5"/>',
  heater: '<path d="M8 4c-1.5 2 1.5 3 0 5s1.5 3 0 5M12 4c-1.5 2 1.5 3 0 5s1.5 3 0 5M16 4c-1.5 2 1.5 3 0 5s1.5 3 0 5"/><path d="M4 18.5h16"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16v4"/>',
  plug: '<path d="M9 3v5M15 3v5"/><path d="M7 8h10v3a5 5 0 0 1-10 0V8z"/><path d="M12 16v5"/>',
  power: '<path d="M12 3v8"/><path d="M6.3 6.3a8 8 0 1 0 11.4 0"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  up: '<path d="m6 15 6-6 6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  display: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="m9 15.5 3-7.5 3 7.5M10.2 12.8h3.6"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  shrink: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  home: '<path d="M4 11 12 4l8 7"/><path d="M6 10v10h12V10"/><path d="M10 20v-5h4v5"/>',
  wallet: '<path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h12v4M3.5 7.5V17a2 2 0 0 0 2 2H19a1.5 1.5 0 0 0 1.5-1.5v-7A1.5 1.5 0 0 0 19 9H6A2.5 2.5 0 0 1 3.5 7.5z"/><path d="M16.5 14h.01"/>',
  tag: '<path d="M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1.5 1.5 0 0 1 0 2.1l-6.2 6.2a1.5 1.5 0 0 1-2.1 0z"/><circle cx="8" cy="8" r="1.4"/>',
  moonOff: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  sunrise: '<path d="M12 3v3M5.6 7.6l1.4 1.4M18.4 7.6 17 9M3 15h18M7 15a5 5 0 0 1 10 0"/><path d="M8 19h8"/>',
  sunset: '<path d="M3 15h18M7 15a5 5 0 0 1 10 0"/><path d="M8 19h8M12 9V3m0 6-2.5-2.5M12 9l2.5-2.5"/>',
  palette: '<path d="M12 3a9 9 0 0 0 0 18c1.2 0 1.8-.8 1.8-1.7 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-.9.8-1.7 1.7-1.7H16a5 5 0 0 0 5-5C21 6.4 17 3 12 3z"/><circle cx="7.5" cy="11" r="1.2"/><circle cx="10.5" cy="7" r="1.2"/><circle cx="15" cy="7.5" r="1.2"/>',
  bell: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15l1.5-2z"/><path d="M10 21h4"/>',
  bellOff: '<path d="M8.6 5.9A6 6 0 0 1 18 11v4.2M6 11v5.5l-1.5 2H17"/><path d="M10 21h4M3.5 3.5l17 17"/>',
  alert: '<path d="M12 3.5 2.8 19.5h18.4L12 3.5z"/><path d="M12 10v4.5M12 17.2v.01"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/><path d="M12 14.5v2"/>',
  unlock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 7.6-1.7"/>',
  timer: '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 13.5V10M10 2.5h4"/>',
  washer: '<rect x="4" y="3" width="16" height="18" rx="2.5"/><path d="M4 7.5h16M7.5 5.3h.01M10.5 5.3h.01"/><circle cx="12" cy="14" r="4"/><path d="M9.6 14.6c1-.9 1.9.3 2.9-.6s1.5-.2 1.9.2"/>',
  dishwasher: '<rect x="4" y="3" width="16" height="18" rx="2.5"/><path d="M4 7.5h16M7.5 5.3h.01M10.5 5.3h.01M8 12.5h8M8 16h8"/><path d="M9.5 10.3v4M12 10.3v4M14.5 10.3v4"/>',
  volume: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.500 9.5z"/><path d="M15.500 9a4 4 0 0 1 0 6M18 6.500a7.500 7.500 0 0 1 0 11"/>',
  muted: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.500 9.5z"/><path d="M16 9.500l5 5M21 9.500l-5 5"/>',
  star: '<path d="m12 3.800 2.500 5.200 5.700.8-4.100 4 1 5.700-5.100-2.700-5.100 2.700 1-5.700-4.100-4 5.700-.8z"/>',
  film: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7.5 5v14M16.5 5v14M3 9.7h4.5M3 14.3h4.5M16.5 9.7H21M16.5 14.3H21"/>',
  music: '<path d="M9 18V5.5l11-2V16"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
  play: '<path d="M7.5 5.2v13.6L18.5 12z" fill="currentColor"/>',
  pause: '<path d="M8.5 5.5v13M15.5 5.5v13" stroke-width="3"/>',
  next: '<path d="M6 5.8v12.4L15 12z" fill="currentColor"/><path d="M18 5.8v12.4"/>',
  prev: '<path d="M18 5.8v12.4L9 12z" fill="currentColor"/><path d="M6 5.8v12.4"/>',
  queue: '<path d="M4 6.5h16M4 12h9M4 17.5h9"/><path d="M16 11.5v7l5-3.5z" fill="currentColor"/>',
  queueAdd: '<path d="M4 6.5h16M4 12h9M4 17.5h7"/><path d="M17.5 12v8M13.5 16h8"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  bread: '<path d="M6 20.5v-8.6A3.6 3.6 0 0 1 4 8.6C4 5.5 7.6 3.5 12 3.5s8 2 8 5.1a3.6 3.6 0 0 1-2 3.3v8.6z"/><path d="M9.5 8.5l1.3 2M13.3 8l1.3 2"/>',
  chart: '<path d="M4 20h16"/><path d="M7 16v-4M12 16V7M17 16v-7"/>',
  left: '<path d="m15 6-6 6 6 6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  logout:'<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 16l-4-4 4-4M6 12h10"/>',
  // tempo
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  cloud: '<path d="M7 18h10a4 4 0 0 0 .4-8A6 6 0 0 0 6 11.5 3.3 3.3 0 0 0 7 18z"/>',
  partly: '<path d="M8 3.5v1.5M3.5 8H5M4.8 4.8l1 1M11.2 4.8l-1 1"/><path d="M5.6 10.5A3 3 0 0 1 10.7 7"/><path d="M9 20h8.5a3.5 3.5 0 0 0 .3-7 5 5 0 0 0-9.6 1.4A2.8 2.8 0 0 0 9 20z"/>',
  rain: '<path d="M7 15h10a4 4 0 0 0 .4-8A6 6 0 0 0 6 8.5 3.3 3.3 0 0 0 7 15z"/><path d="M8 18l-1 2.5M12 18l-1 2.5M16 18l-1 2.5"/>',
  storm: '<path d="M7 15h10a4 4 0 0 0 .4-8A6 6 0 0 0 6 8.5 3.3 3.3 0 0 0 7 15z"/><path d="m12.5 15-2 3.5h3l-2 3.5"/>',
  snow: '<path d="M7 15h10a4 4 0 0 0 .4-8A6 6 0 0 0 6 8.5 3.3 3.3 0 0 0 7 15z"/><path d="M8 19h.01M12 19h.01M16 19h.01M10 21.5h.01M14 21.5h.01"/>',
  fog: '<path d="M4 9h16M3 13h18M5 17h14"/>',
  wind: '<path d="M3 9h11a3 3 0 1 0-3-3M3 14h15a3 3 0 1 1-3 3M3 19h7"/>',
};

export function icon(name, cls = '') {
  return `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || P.plug}</svg>`;
}

export function iconFor(domain, name) {
  const n = (name || '').toLowerCase();
  if (domain === 'cover') return 'blinds';
  if (domain === 'light') return /fita|led strip|tira/.test(n) ? 'strip' : 'bulb';
  if (/boiler|esquentador|termo/.test(n)) return 'drop';
  if (/aquecedor|radiador/.test(n)) return 'heater';
  if (/computador|pc|monitor|tv/.test(n)) return 'monitor';
  return 'plug';
}

export const WEATHER = {
  'clear-night': ['moon', 'Céu limpo'],
  sunny: ['sun', 'Sol'],
  partlycloudy: ['partly', 'Pouco nublado'],
  cloudy: ['cloud', 'Nublado'],
  rainy: ['rain', 'Chuva'],
  pouring: ['rain', 'Chuva forte'],
  'lightning': ['storm', 'Trovoada'],
  'lightning-rainy': ['storm', 'Trovoada'],
  snowy: ['snow', 'Neve'],
  'snowy-rainy': ['snow', 'Chuva e neve'],
  hail: ['snow', 'Granizo'],
  fog: ['fog', 'Nevoeiro'],
  windy: ['wind', 'Vento'],
  'windy-variant': ['wind', 'Vento'],
  exceptional: ['cloud', 'Tempo extremo'],
};
