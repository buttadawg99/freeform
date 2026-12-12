import test from 'node:test';
import assert from 'node:assert/strict';
import {MultiplayerTransport} from '../src/multiplayer/transport.js';
import {BUILD, PROTOCOL, normalizeMaps, resolveRoom, parseInvite, sanitizeProfile, sanitizeScore, selectMembers, validateHello} from '../src/multiplayer/protocol.js';

const maps = [{id: 'winter', group: 'winter', name: 'Winter', seed: 'authored-winter'}, {id: 'park', group: 'bike', name: 'Park', seed: 'authored-park'}];
const pause = () => new Promise(resolve => setTimeout(resolve, 10));
const id = number => String(number).padStart(22, '0');

// Deterministic protocol/lifecycle unit fixture. This is deliberately NOT a
// WebRTC test; browser-network.cjs exercises the actual Trystero transport.
function fixture({enforceCap = true, delayedLeave = false} = {}) {
  let nextId = 1;
  const rooms = new Set();
  const joinRoom = (config, roomId) => {
    const listeners = {join: [], leave: [], error: []};
    const actions = new Map();
    const remote = new Set();
    let closed = false;
    const selfId = config.identity.userId;
    const key = `${config.appId}|${roomId}|${config.password || ''}`;
    const room = {
      selfId, key, listeners, remote, actions,
      ready: Promise.resolve().then(() => {
        if (closed) return;
        const others = [...rooms].filter(item => item.key === key);
        if (enforceCap && others.length >= config.maxUsers) {
          queueMicrotask(() => listeners.error.forEach(fn => fn({code: 'room-full'})));
          return;
        }
        rooms.add(room);
        for (const other of others) {
          remote.add(other); other.remote.add(room);
          queueMicrotask(() => {
            if (closed) return;
            listeners.join.forEach(fn => fn({userId: other.selfId}));
            other.listeners.join.forEach(fn => fn({userId: selfId}));
          });
        }
      }),
      getSelf: async () => ({userId: selfId}),
      getPeers: () => Object.fromEntries([...remote].map(item => [item.selfId, {userId: item.selfId, connection: {close: () => room.leave()}}])),
      onUserJoin: fn => { listeners.join.push(fn); },
      onUserLeave: fn => { listeners.leave.push(fn); },
      onError: fn => { listeners.error.push(fn); },
      ping: async () => 5,
      makeAction(name) {
        if (actions.has(name)) return actions.get(name);
        const action = {
          handler: null,
          onReceive() {},
          onMessage(fn) { this.handler = fn; },
          async send(data, options = {}) {
            if (closed) throw new Error('closed');
            const targets = options.target == null ? null : [options.target].flat();
            for (const other of [...remote]) {
              if (targets && !targets.includes(other.selfId)) continue;
              const otherAction = other.actions.get(name);
              const payload = structuredClone(data);
              queueMicrotask(() => {
                if (remote.has(other)) otherAction?.handler?.(payload, {userId: selfId});
              });
            }
          }
        };
        actions.set(name, action);
        return action;
      },
      async leave() {
        if (closed) return;
        closed = true;
        rooms.delete(room);
        for (const other of remote) {
          other.remote.delete(room);
          queueMicrotask(() => other.listeners.leave.forEach(fn => fn({userId: selfId})));
        }
        remote.clear();
        if (delayedLeave) await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    return room;
  };
  const library = {joinRoom, createUserIdentity: async () => ({userId: id(nextId++)})};
  return {rooms, create: () => new MultiplayerTransport({maps, loadTrystero: async () => library})};
}

test('private codes preserve authored terrain and resolve with a differently ordered catalogue', () => {
  const world = resolveRoom({kind: 'private', mapId: 'winter'}, maps, bytes => bytes.fill(5));
  const joined = resolveRoom({kind: 'private', code: world.code}, [...maps].reverse());
  assert.equal(world.seed, 'authored-winter');
  assert.equal(joined.key, world.key);
  assert.equal(joined.mapId, 'winter');
  assert.equal(joined.password.length, 16);
  const url = `https://freeforming.online/#ffroom=${world.code}&sport=snowboard`;
  assert.deepEqual(parseInvite(url), {code: world.code, sport: 'snowboard'});
  assert.equal(resolveRoom({code: url}, maps).key, world.key);
  assert.throws(() => resolveRoom({code: 'F22-R-1-INVALID'}, maps), /Invalid private room/);
});

test('protocol rejects different versions, mountains and invalid identities', () => {
  const world = resolveRoom({kind: 'public', mapId: 'park'}, maps);
  const hello = {v: PROTOCOL, build: BUILD, world: world.key, self: {id: id(1), joinedAt: 1}, profile: {name: 'Rider', sport: 'bike'}, score: {}, members: []};
  assert.ok(validateHello(hello, id(1), world));
  assert.equal(validateHello({...hello, v: 99}, id(1), world), null);
  assert.equal(validateHello({...hello, world: 'wrong mountain'}, id(1), world), null);
  assert.equal(validateHello(hello, id(2), world), null);
  assert.equal(validateHello({...hello, profile: {sport: 'ski'}}, id(1), world), null);
  assert.throws(() => normalizeMaps([...maps, maps[0]]), /Duplicate/);
});

test('untrusted profiles and scores are bounded, finite and renderable as plain text', () => {
  const profile = sanitizeProfile({name: '<script>\u202e' + 'x'.repeat(60), sport: 'snowboard', loadout: {frame: 'bike-red', bad: 10}, outfit: {jacket: 'orange'}, stance: 'goofy'}, 'winter');
  assert.equal(profile.name.length, 24);
  assert.ok(!/[<>\u202e]/.test(profile.name));
  assert.deepEqual(profile.loadout, {frame: 'bike-red'});
  assert.equal(profile.sport, 'snowboard');
  assert.deepEqual(sanitizeScore({score: Infinity, bestCombo: -5, trick: '<b>flip</b>'}), {score: 0, bestCombo: 0, trick: 'bflip/b', landed: false});
});

test('admission converges to the same oldest eight tickets regardless of message order', () => {
  const tickets = Array.from({length: 12}, (_, i) => ({id: id(i + 1), joinedAt: 100 + i}));
  const expected = tickets.slice(0, 8);
  assert.deepEqual(selectMembers(tickets), expected);
  assert.deepEqual(selectMembers([...tickets].reverse()), expected);
  assert.deepEqual(selectMembers([...tickets, tickets[0], {id: 'invalid', joinedAt: -1}]), expected);
});

test('mixed winter users exchange bounded snapshots and scores; retry keeps identity', async () => {
  const network = fixture();
  const a = network.create(), b = network.create();
  try {
    await a.connect({kind: 'private', mapId: 'winter', sport: 'ski', name: 'Skier'});
    const code = a.getSnapshot().code;
    await b.connect({code, sport: 'snowboard', name: 'Boarder'});
    await pause();
    assert.equal(a.getSnapshot().players.length, 2);
    assert.equal(b.getSnapshot().players.length, 2);
    assert.equal(a.getSnapshot().players.find(player => !player.self).sport, 'snowboard');
    let received;
    b.addEventListener('state', event => { received = event.detail; });
    const packet = new Uint8Array(264); packet[0] = 1;
    assert.equal(a.sendState(packet), true);
    assert.equal(a.sendState(new Uint8Array(1000)), false);
    await pause();
    assert.deepEqual(received.state, packet);
    assert.equal(received.peerId, a.getSnapshot().selfId);
    a.setScore({score: 7000, bestCombo: 5000, trick: '360'});
    await pause();
    assert.equal(b.getSnapshot().leaderboard[0].score, 7000);
    const originalId = a.getSnapshot().selfId;
    await a.retry();
    await pause();
    assert.equal(a.getSnapshot().selfId, originalId);
    assert.equal(a.getSnapshot().players.find(player => player.self).score, 7000);
    assert.equal(b.getSnapshot().players.length, 2);
    await a.leave();
    await pause();
    assert.equal(b.getSnapshot().players.length, 1);
    assert.equal(b.getSnapshot().hostId, b.getSnapshot().selfId);
    assert.equal(a.getSnapshot().phase, 'idle');
  } finally { await Promise.all([a.dispose(), b.dispose()]); }
});

test('ninth private rider gets a full result without replacing the eight seated riders', async () => {
  const network = fixture();
  const riders = Array.from({length: 9}, () => network.create());
  try {
    await riders[0].connect({kind: 'private', mapId: 'park', name: 'Host'});
    const code = riders[0].getSnapshot().code;
    for (const rider of riders.slice(1)) { await rider.connect({code, sport: 'bike'}); await pause(); }
    assert.equal(riders[8].getSnapshot().phase, 'full');
    assert.equal(network.rooms.size, 8);
    for (const rider of riders.slice(0, 8)) assert.equal(rider.getSnapshot().players.length, 8);
  } finally { await Promise.all(riders.map(rider => rider.dispose())); }
});

test('a full public room falls back to the next deterministic public slot', async () => {
  const network = fixture();
  const riders = Array.from({length: 9}, () => network.create());
  try {
    for (const rider of riders) { await rider.connect({kind: 'public', mapId: 'park', slot: 0, sport: 'bike'}); await pause(); }
    assert.equal(riders[8].getSnapshot().world.slot, 1);
    assert.equal(riders[8].getSnapshot().players.length, 1);
    assert.equal(riders[0].getSnapshot().players.length, 8);
  } finally { await Promise.all(riders.map(rider => rider.dispose())); }
});

test('application admission converges after simultaneous joins even before transport caps settle', async () => {
  const network = fixture({enforceCap: false});
  const riders = Array.from({length: 9}, () => network.create());
  try {
    const world = resolveRoom({kind: 'private', mapId: 'park'}, maps);
    await Promise.all(riders.map(rider => rider.connect({code: world.code, sport: 'bike'})));
    await pause();
    await pause();
    const seated = riders.filter(rider => rider.getSnapshot().phase !== 'full');
    assert.equal(seated.length, 8);
    assert.equal(network.rooms.size, 8);
    const expectedIds = seated[0].getSnapshot().players.map(player => player.id).sort();
    for (const rider of seated) assert.deepEqual(rider.getSnapshot().players.map(player => player.id).sort(), expectedIds);
  } finally { await Promise.all(riders.map(rider => rider.dispose())); }
});

test('late cleanup from a previous leave cannot erase a newly connected room', async () => {
  const network = fixture({delayedLeave: true});
  const rider = network.create();
  try {
    await rider.connect({kind: 'private', mapId: 'park'});
    const leaving = rider.leave();
    await rider.connect({kind: 'private', mapId: 'winter', sport: 'ski'});
    await leaving;
    assert.equal(rider.getSnapshot().world.mapId, 'winter');
    assert.equal(rider.getSnapshot().phase, 'waiting');
    assert.equal(network.rooms.size, 1);
  } finally { await rider.dispose(); }
});
