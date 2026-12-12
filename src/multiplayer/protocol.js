/** Wire rules for the static, peer-to-peer freeform rooms. */
export const PROTOCOL = 1;
export const BUILD = 'freeform-0.22.0';
export const MAX_PLAYERS = 8;
export const PUBLIC_SLOTS = 4;
export const MAX_STATE_BYTES = 768;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ID = /^[A-Za-z0-9]{22}$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function hash32(value) {
  let result = 2166136261;
  for (let i = 0; i < String(value).length; i++) result = Math.imul(result ^ String(value).charCodeAt(i), 16777619);
  return result >>> 0;
}

export function cleanText(value, length = 24, fallback = '') {
  if (typeof value !== 'string') return fallback;
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]/g, '').trim().slice(0, length) || fallback;
}

function cosmeticMap(value) {
  const result = {};
  if (!isObject(value)) return result;
  for (const [key, item] of Object.entries(value).slice(0, 24)) {
    if (/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(key) && typeof item === 'string') {
      result[key] = cleanText(item, 64);
    }
  }
  return result;
}

export function sanitizeProfile(value = {}, group = 'bike') {
  const appearance = isObject(value.appearance) ? value.appearance : value;
  return {
    name: cleanText(value.name, 24, 'Rider'),
    sport: group === 'winter' ? (value.sport === 'snowboard' ? 'snowboard' : 'ski') : 'bike',
    loadout: cosmeticMap(appearance.loadout),
    outfit: cosmeticMap(appearance.outfit),
    stance: appearance.stance === 'goofy' ? 'goofy' : 'regular'
  };
}

export function sanitizeScore(value = {}) {
  const number = field => Number.isFinite(value[field]) ? Math.max(0, Math.min(1e9, Math.floor(value[field]))) : 0;
  return {score: number('score'), bestCombo: number('bestCombo'), trick: cleanText(value.trick, 72), landed: value.landed === true};
}

export function normalizeMaps(maps) {
  if (!Array.isArray(maps) || !maps.length || maps.length > 64) throw new Error('A fixed map catalogue is required.');
  const result = maps.map(map => {
    if (!map || typeof map.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(map.id)) throw new Error('Invalid multiplayer map.');
    if (!['bike', 'winter'].includes(map.group)) throw new Error('Invalid multiplayer map group.');
    const seed = typeof map.seed === 'string' ? cleanText(map.seed, 128) : Number.isFinite(map.seed) ? map.seed >>> 0 : `authored-${map.id}`;
    return {id: map.id, name: cleanText(map.name, 80, map.id), group: map.group, seed, revision: cleanText(map.revision, 96, BUILD)};
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (new Set(result.map(map => map.id)).size !== result.length) throw new Error('Duplicate multiplayer map.');
  return result;
}

export function parseInvite(value) {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      const params = new URLSearchParams(url.hash.slice(1));
      const code = params.get('ffroom') || params.get('room') || url.searchParams.get('ffroom') || url.searchParams.get('room');
      return code ? {code: code.toUpperCase(), sport: params.get('sport') || url.searchParams.get('sport')} : null;
    } catch { return null; }
  }
  text = text.toUpperCase().replace(/\s+/g, '');
  return /^F22-[PR]-[0-9A-Z]{1,2}-[A-Z2-9\d]{1,16}$/.test(text) ? {code: text} : null;
}

export function resolveRoom(options, maps, random = bytes => crypto.getRandomValues(bytes)) {
  const catalogue = normalizeMaps(maps);
  let kind = options.kind === 'public' ? 'public' : 'private';
  let map = catalogue.find(item => item.id === options.mapId);
  let slot = Math.max(0, Math.min(PUBLIC_SLOTS - 1, Math.floor(Number(options.slot) || 0)));
  let secret = '';
  let code = '';
  if (options.code) {
    const parsed = parseInvite(options.code);
    if (!parsed) throw new Error('Enter a freeform room code or invite link.');
    code = parsed.code;
    const [, type, mapKey, token] = code.split('-');
    map = catalogue[parseInt(mapKey, 36)];
    if (!map) throw new Error('This room uses a different map version. Reload the game.');
    kind = type === 'P' ? 'public' : 'private';
    if (kind === 'public') {
      slot = Number(token) - 1;
      if (!Number.isInteger(slot) || slot < 0 || slot >= PUBLIC_SLOTS) throw new Error('Invalid public room.');
    } else {
      if (token.length !== 16 || [...token].some(char => !ALPHABET.includes(char))) throw new Error('Invalid private room code.');
      secret = token;
    }
  }
  if (!map) throw new Error('Choose a multiplayer mountain or bike park.');
  const mapKey = catalogue.indexOf(map).toString(36).toUpperCase();
  if (!code && kind === 'private') {
    secret = [...random(new Uint8Array(16))].map(value => ALPHABET[value % ALPHABET.length]).join('');
    code = `F22-R-${mapKey}-${secret}`;
  }
  if (!code) code = `F22-P-${mapKey}-${slot + 1}`;
  const seed = map.seed;
  const key = `${BUILD}|${map.revision}|${map.id}|${seed}|${code}`;
  return {
    kind, mapId: map.id, name: map.name, group: map.group, seed, revision: map.revision, slot, code,
    roomId: `${BUILD}/${kind}/${map.id}/${kind === 'public' ? slot : secret}`,
    password: kind === 'private' ? secret : undefined,
    key
  };
}

export function validTicket(value) {
  return isObject(value) && typeof value.id === 'string' && ID.test(value.id) && Number.isFinite(value.joinedAt) && value.joinedAt > 0 && value.joinedAt < 1e15;
}

/** All honest peers select the same eight tickets, including during a simultaneous join. */
export function selectMembers(tickets) {
  const unique = new Map();
  for (const ticket of tickets) {
    if (!validTicket(ticket)) continue;
    const previous = unique.get(ticket.id);
    if (!previous || ticket.joinedAt < previous.joinedAt) unique.set(ticket.id, {id: ticket.id, joinedAt: ticket.joinedAt});
  }
  return [...unique.values()].sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, MAX_PLAYERS);
}

export function validateHello(value, senderId, world) {
  if (!isObject(value) || value.v !== PROTOCOL || value.build !== BUILD || value.world !== world.key) return null;
  if (!validTicket(value.self) || value.self.id !== senderId || !isObject(value.profile)) return null;
  const sport = value.profile.sport;
  if (world.group === 'bike' ? sport !== 'bike' : !['ski', 'snowboard'].includes(sport)) return null;
  if (!Array.isArray(value.members) || value.members.length > 16 || value.members.some(member => !validTicket(member))) return null;
  return {
    ticket: {id: senderId, joinedAt: value.self.joinedAt},
    profile: sanitizeProfile(value.profile, world.group),
    score: sanitizeScore(value.score),
    members: value.members.map(member => ({id: member.id, joinedAt: member.joinedAt}))
  };
}
