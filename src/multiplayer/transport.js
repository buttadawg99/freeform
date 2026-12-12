import * as Trystero from 'trystero';
import {PROTOCOL, BUILD, MAX_PLAYERS, PUBLIC_SLOTS, MAX_STATE_BYTES, normalizeMaps, resolveRoom, parseInvite, sanitizeProfile, sanitizeScore, selectMembers, validateHello} from './protocol.js';

export {parseInvite, resolveRoom, PUBLIC_SLOTS, MAX_PLAYERS};

const noop = () => {};
const now = () => performance.now();
const online = () => globalThis.navigator?.onLine !== false;

/** One room per local rider; simulation, inventory and currency remain outside this module. */
export class MultiplayerTransport extends EventTarget {
  constructor({maps, appId = 'freeforming.online/v022', loadTrystero = async () => Trystero, roomConfig = {}, clock = now} = {}) {
    super();
    this.maps = normalizeMaps(maps);
    this.appId = appId;
    this._loadTrystero = loadTrystero;
    this._roomConfig = roomConfig;
    this._clock = clock;
    this._generation = 0;
    this._room = null;
    this._identity = null;
    this._peers = new Map();
    this._members = [];
    this._timers = new Set();
    this._phase = 'idle';
    this._message = 'Solo';
    this._selfId = null;
    this._world = null;
    this._profile = sanitizeProfile();
    this._score = sanitizeScore();
    this._options = null;
    this._attempt = 0;
    this._slotAttempts = 0;
    this._joinedAt = 0;
    this._lastStateAt = -Infinity;
    this._lastScoreAt = -Infinity;
    this._lastHelloAt = -Infinity;
    this._stateBusy = false;
    this._overflowing = false;
    this._stats = {sent: 0, received: 0, dropped: 0, bytesSent: 0, bytesReceived: 0};
    this._offline = () => { if (this._room) this._status('offline', 'Connection lost. Your ride continues locally.'); };
    this._online = () => { if (this._options && this._phase === 'offline') this.retry().catch(noop); };
    globalThis.addEventListener?.('offline', this._offline);
    globalThis.addEventListener?.('online', this._online);
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, {detail})); }
  _status(phase, message) {
    this._phase = phase;
    this._message = message;
    this._emit('status', {phase, message, world: this._publicWorld(), selfId: this._selfId});
  }
  _publicWorld() {
    if (!this._world) return null;
    const {password, key, roomId, ...world} = this._world;
    return world;
  }
  _timer(fn, ms, repeating = false) {
    const id = repeating ? setInterval(fn, ms) : setTimeout(() => { this._timers.delete(id); fn(); }, ms);
    id?.unref?.();
    this._timers.add(id);
    return id;
  }
  _clearTimers() {
    for (const timer of this._timers) { clearTimeout(timer); clearInterval(timer); }
    this._timers.clear();
    this._stateAbort?.abort();
    this._stateAbort = null;
    this._retryTimer = null;
  }

  async connect(options, internal = {}) {
    // Validate before replacing an existing working room.
    const world = resolveRoom(options, this.maps);
    const generation = ++this._generation;
    this._clearTimers();
    const previous = this._room;
    this._room = null;
    if (previous) await previous.leave().catch(noop);
    if (generation !== this._generation) return null;
    for (const [peerId, peer] of this._peers) if (peer.admitted) this._emit('leave', {peerId, profile: peer.profile});
    this._peers.clear();
    this._members = [];
    this._selfId = null;
    this._world = world;
    this._options = {...options, code: world.code, kind: world.kind, mapId: world.mapId, slot: world.slot};
    this._profile = sanitizeProfile({...this._profile, ...options}, world.group);
    if (!internal.reconnect) { this._score = sanitizeScore(); this._joinedAt = Date.now(); this._attempt = 0; }
    if (!internal.overflow) this._slotAttempts = 0;
    this._stateBusy = false;
    this._overflowing = false;
    this._lastStateAt = this._lastScoreAt = this._lastHelloAt = -Infinity;
    this._status(internal.reconnect ? 'reconnecting' : 'connecting', internal.reconnect ? 'Reconnecting to your room…' : 'Connecting to riders…');

    let room;
    try {
      const library = await this._loadTrystero();
      if (generation !== this._generation) return null;
      // One identity per live game instance: independent tabs are independent riders,
      // while a network reconnect preserves the rider's identity and session score.
      if (!this._identity) this._identity = library.createUserIdentity ? await library.createUserIdentity() : 'none';
      if (generation !== this._generation) return null;
      room = library.joinRoom({
        ...this._roomConfig,
        appId: this.appId,
        identity: this._identity,
        maxUsers: MAX_PLAYERS,
        maxReceiveBytes: 65536,
        ...(world.password ? {password: world.password} : {}),
        relayConfig: {warnOnRelayFailure: false, ...(this._roomConfig.relayConfig || {})}
      }, world.roomId);
      this._room = room;
      const active = () => this._room === room && this._generation === generation;
      const hello = room.makeAction('ff.hello');
      const state = room.makeAction('ff.pose');
      const score = room.makeAction('ff.score');
      const bye = room.makeAction('ff.bye');
      const gate = (action, maximum) => action.onReceive?.(({byteLength}) => byteLength <= maximum);
      gate(hello, 8192); gate(state, MAX_STATE_BYTES); gate(score, 512); gate(bye, 256);
      this._actions = {hello, state, score, bye};
      hello.onMessage((data, context) => { if (active()) this._receiveHello(data, context.userId); });
      state.onMessage((data, context) => { if (active()) this._receiveState(data, context.userId); });
      score.onMessage((data, context) => { if (active()) this._receiveScore(data, context.userId); });
      bye.onMessage((data, context) => {
        if (active() && data?.v === PROTOCOL && data.world === world.key) this._removePeer(context.userId);
      });
      room.onUserJoin(({userId}) => {
        if (!active() || userId === this._selfId) return;
        if (!this._peers.has(userId)) this._peers.set(userId, {profile: null, admitted: false, compatible: false, arrivedAt: this._clock(), lastSeen: this._clock(), rates: {}});
        this._sendHello(userId);
      }, {replay: true});
      room.onUserLeave(({userId}) => { if (active()) this._removePeer(userId); });
      room.onError(error => { if (active()) this._handleError(error); });
      await room.ready;
      const self = await room.getSelf();
      if (!active()) { await room.leave().catch(noop); return null; }
      this._selfId = self.userId;
      this._members = [{id: self.userId, joinedAt: this._joinedAt}];
      this._emit('world', this._publicWorld());
      this._reconcile();
      this._sendHello();
      this._timer(() => { if (active()) { this._sendHello(); this._maintenance(); } }, 2000, true);
      this._timer(() => { if (active()) this._pingPeers(); }, 6000, true);
      this._timer(() => {
        if (active() && !this._admittedPeers().length && this._phase === 'waiting') {
          this._status('waiting', 'No riders connected yet. Share the invite, or try another public room.');
        }
      }, 25000);
      if (!online()) this._status('offline', 'You are offline. Reconnection will resume when your connection returns.');
      return this.getSnapshot();
    } catch (error) {
      if (room) await room.leave().catch(noop);
      if (generation === this._generation) {
        this._room = null;
        this._clearTimers();
        this._status('error', error?.message || 'Multiplayer could not start. You can keep riding solo.');
        this._emit('error', {code: 'connect-failed', message: this._message});
      }
      throw error;
    }
  }

  _admittedPeers() { return [...this._peers.entries()].filter(([, peer]) => peer.admitted); }
  _rate(peerId, kind, maximum) {
    const peer = this._peers.get(peerId);
    if (!peer) return false;
    const time = this._clock();
    let rate = peer.rates[kind];
    if (!rate || time - rate.start >= 1000) rate = peer.rates[kind] = {start: time, count: 0};
    return ++rate.count <= maximum;
  }

  _receiveHello(data, peerId) {
    if (!this._world || peerId === this._selfId) return;
    if (!this._peers.has(peerId)) this._peers.set(peerId, {profile: null, admitted: false, compatible: false, arrivedAt: this._clock(), lastSeen: this._clock(), rates: {}});
    if (!this._rate(peerId, 'hello', 5)) return;
    const parsed = validateHello(data, peerId, this._world);
    if (!parsed) {
      this._emit('error', {code: 'incompatible-peer', message: 'A rider is using an incompatible game or mountain version.'});
      this._closePeer(peerId);
      return;
    }
    const peer = this._peers.get(peerId);
    const wasCompatible = peer.compatible;
    Object.assign(peer, parsed, {compatible: true, lastSeen: this._clock()});
    this._reconcile();
    if (!wasCompatible) this._sendHello(peerId);
  }

  _reconcile() {
    if (!this._selfId) return;
    const time = this._clock();
    const directTickets = new Map([[this._selfId, {id: this._selfId, joinedAt: this._joinedAt}]]);
    for (const [id, peer] of this._peers) if (peer.compatible && time - peer.lastSeen < 14000) directTickets.set(id, peer.ticket);
    const candidates = new Map(directTickets);
    // Gossip only admission tickets, not state or profile data. This lets honest
    // peers converge when simultaneous ninth joiners see different mesh edges.
    for (const peer of this._peers.values()) {
      if (!peer.compatible || time - peer.lastSeen > 6000) continue;
      for (const ticket of peer.members || []) if (!candidates.has(ticket.id)) candidates.set(ticket.id, ticket);
    }
    this._members = selectMembers(candidates.values());
    const selected = new Set(this._members.map(ticket => ticket.id));
    for (const [peerId, peer] of this._peers) {
      const admitted = peer.compatible && selected.has(peerId) && time - peer.lastSeen < 14000;
      if (admitted !== peer.admitted) {
        peer.admitted = admitted;
        this._emit(admitted ? 'join' : 'leave', {peerId, profile: peer.profile});
      }
    }
    this._emitRoster();
    if (!selected.has(this._selfId)) { this._overflow(); return; }
    const count = this._admittedPeers().length;
    if (online() && !['error', 'full'].includes(this._phase) && (count || !this._retryTimer)) {
      this._status(count ? 'connected' : 'waiting', count ? `${count + 1} riders connected` : 'Room ready. Waiting for riders…');
      if (count) {
        this._attempt = 0;
        if (this._retryTimer) { clearTimeout(this._retryTimer); this._timers.delete(this._retryTimer); this._retryTimer = null; }
      }
    }
  }

  _emitRoster() {
    const snapshot = this.getSnapshot();
    this._emit('roster', {players: snapshot.players, leaderboard: snapshot.leaderboard, selfId: this._selfId, hostId: snapshot.hostId});
  }

  _helloPayload() {
    const direct = [{id: this._selfId, joinedAt: this._joinedAt}, ...[...this._peers.values()].filter(peer => peer.compatible).map(peer => peer.ticket)];
    // Advertise directly observed seats only. Echoing indirect tickets would let
    // a disconnected rider's seat survive forever through mutual gossip.
    return {v: PROTOCOL, build: BUILD, world: this._world.key, self: {id: this._selfId, joinedAt: this._joinedAt}, profile: this._profile, score: this._score, members: selectMembers(direct)};
  }

  _sendHello(target) {
    if (!this._room || !this._selfId || !this._actions) return;
    if (!target && this._clock() - this._lastHelloAt < 400) return;
    if (!target) this._lastHelloAt = this._clock();
    this._actions.hello.send(this._helloPayload(), target ? {target} : undefined).catch(noop);
  }

  _receiveState(data, peerId) {
    const peer = this._peers.get(peerId);
    if (!peer?.admitted || !(data instanceof Uint8Array) || data.byteLength < 8 || data.byteLength > MAX_STATE_BYTES || !this._rate(peerId, 'state', 35)) {
      this._stats.dropped++;
      return;
    }
    this._stats.received++;
    this._stats.bytesReceived += data.byteLength;
    this._emit('state', {peerId, state: data, receivedAt: this._clock()});
  }

  sendState(data) {
    if (!this._room || !this._selfId || this._stateBusy || this._clock() - this._lastStateAt < 49 || !(data instanceof Uint8Array) || data.byteLength < 8 || data.byteLength > MAX_STATE_BYTES) return false;
    const targets = this._admittedPeers().map(([id]) => id);
    if (!targets.length) return false;
    this._lastStateAt = this._clock();
    this._stateBusy = true;
    const generation = this._generation;
    const controller = new AbortController();
    this._stateAbort = controller;
    const timeout = setTimeout(() => controller.abort(), 250);
    timeout?.unref?.();
    // Copy the caller's reusable pose buffer before handing it to an async sender.
    const packet = data.slice();
    this._actions.state.send(packet, {target: targets, signal: controller.signal}).then(() => {
      this._stats.sent++;
      this._stats.bytesSent += packet.byteLength * targets.length;
    }).catch(() => { this._stats.dropped++; }).finally(() => {
      clearTimeout(timeout);
      if (generation === this._generation) { this._stateBusy = false; this._stateAbort = null; }
    });
    return true;
  }

  _receiveScore(data, peerId) {
    const peer = this._peers.get(peerId);
    if (!peer?.admitted || !data || data.v !== PROTOCOL || data.world !== this._world.key || !this._rate(peerId, 'score', 5)) return;
    peer.score = sanitizeScore(data.score);
    this._emitRoster();
  }

  setScore(score) {
    this._score = sanitizeScore(score);
    if (this._room && this._selfId && this._clock() - this._lastScoreAt > 250) {
      this._lastScoreAt = this._clock();
      this._actions.score.send({v: PROTOCOL, world: this._world.key, score: this._score}).catch(noop);
      this._emitRoster();
    }
  }

  setProfile(profile) {
    this._profile = sanitizeProfile({...this._profile, ...profile}, this._world?.group || (profile.sport === 'bike' ? 'bike' : 'winter'));
    this._sendHello();
    this._emitRoster();
  }

  _removePeer(peerId) {
    const peer = this._peers.get(peerId);
    if (!peer) return;
    this._peers.delete(peerId);
    if (peer.admitted) this._emit('leave', {peerId, profile: peer.profile});
    // An explicit departure removes stale claims about that seat immediately.
    for (const other of this._peers.values()) if (other.members) other.members = other.members.filter(ticket => ticket.id !== peerId);
    this._reconcile();
    this._sendHello();
  }

  _closePeer(userId) {
    this._removePeer(userId);
    for (const peer of Object.values(this._room?.getPeers() || {})) if (peer.userId === userId) peer.connection?.close();
  }

  _maintenance() {
    const time = this._clock();
    for (const [id, peer] of this._peers) {
      if ((!peer.compatible && time - peer.arrivedAt > 12000) || (peer.compatible && time - peer.lastSeen > 18000)) this._closePeer(id);
    }
    this._reconcile();
  }

  async _pingPeers() {
    const room = this._room;
    if (!room) return;
    await Promise.allSettled(this._admittedPeers().map(async ([id, peer]) => {
      if (peer.pinging) return;
      peer.pinging = true;
      try {
        const ping = await room.ping(id);
        if (this._room === room && Number.isFinite(ping)) peer.ping = Math.round(ping);
      } catch { /* Presence and hello deadlines handle a dropped connection. */ }
      finally { peer.pinging = false; }
    }));
    if (this._room === room) this._emitRoster();
  }

  _handleError(error) {
    const count = this._admittedPeers().length;
    if (error.code === 'room-full') {
      if (!count && Object.keys(this._room?.getPeers() || {}).length === 0) this._overflow();
      return;
    }
    let message;
    if (error.code === 'peer-connect-failed') message = 'A direct connection was blocked by the network. Try another network or room; your solo ride still works.';
    else if (error.code === 'relay-failed') message = 'Matchmaking could not reach the free relays. Reconnecting…';
    else if (error.code === 'decrypt-failed') message = 'The room code does not match this room. Check the complete invite.';
    else if (error.code === 'banned') message = 'This connection was removed from the room.';
    else return;
    this._emit('error', {code: error.code, message});
    if (!count && error.code === 'relay-failed') {
      this._status(online() ? 'reconnecting' : 'offline', message);
      this._scheduleRetry();
    } else if (!count && error.code === 'peer-connect-failed') this._status('waiting', message);
    else if (error.code === 'decrypt-failed') this._status('error', message);
  }

  _scheduleRetry() {
    if (this._retryTimer || !this._options || !online() || this._attempt >= 4) return;
    const generation = this._generation;
    const delay = Math.min(30000, 2500 * (2 ** this._attempt++));
    this._retryTimer = this._timer(() => {
      this._retryTimer = null;
      if (generation === this._generation && this._options) this.retry().catch(noop);
    }, delay);
  }

  async _overflow() {
    if (this._overflowing || !this._world || !this._options) return;
    this._overflowing = true;
    const options = {...this._options};
    const world = this._world;
    if (world.kind === 'public' && this._slotAttempts < PUBLIC_SLOTS - 1) {
      this._slotAttempts++;
      this._status('connecting', `Room ${world.slot + 1} is full. Trying the next public room…`);
      try {
        await this.connect({...options, code: undefined, slot: (world.slot + 1) % PUBLIC_SLOTS}, {overflow: true});
      } catch (error) { this._emit('error', {code: 'connect-failed', message: error.message}); }
      return;
    }
    const leavingGeneration = this._generation + 1;
    await this.leave({preserveOptions: true});
    if (this._generation !== leavingGeneration) return;
    this._world = world;
    this._options = options;
    this._status('full', world.kind === 'private' ? 'This private room is full (8 riders). Try again when someone leaves.' : 'All four public rooms are full. Try again shortly or create a private room.');
    this._emit('error', {code: 'room-full', message: this._message});
  }

  async retry() {
    if (!this._options) return null;
    return this.connect({...this._options, ...this._profile}, {reconnect: true});
  }

  async leave({preserveOptions = false} = {}) {
    ++this._generation;
    this._clearTimers();
    const room = this._room;
    const actions = this._actions;
    const bye = this._selfId && this._world ? {v: PROTOCOL, world: this._world.key} : null;
    this._room = null;
    this._actions = null;
    for (const [peerId, peer] of this._peers) if (peer.admitted) this._emit('leave', {peerId, profile: peer.profile});
    this._peers.clear();
    this._members = [];
    this._selfId = null;
    this._world = null;
    this._stateBusy = false;
    if (!preserveOptions) { this._options = null; this._score = sanitizeScore(); }
    this._status('idle', 'Solo');
    this._emitRoster();
    // Clear local state before awaiting network cleanup. A new connect() may start
    // immediately; an old leave must never erase that new room on completion.
    if (room) {
      if (bye) actions?.bye.send(bye).catch(noop);
      await room.leave().catch(noop);
    }
  }

  async dispose() {
    await this.leave();
    globalThis.removeEventListener?.('offline', this._offline);
    globalThis.removeEventListener?.('online', this._online);
  }

  createInvite(baseUrl = globalThis.location?.href || 'https://freeforming.online/') {
    if (!this._world) return null;
    const url = new URL(baseUrl);
    url.searchParams.delete('room'); url.searchParams.delete('ffroom');
    url.hash = new URLSearchParams({ffroom: this._world.code, sport: this._profile.sport}).toString();
    return url.href;
  }

  getSnapshot() {
    const players = [];
    if (this._selfId) players.push({id: this._selfId, peerId: this._selfId, self: true, ...this._profile, ...this._score, profile: {...this._profile}, scoreData: {...this._score}, pingMs: 0, lastSeen: this._clock()});
    for (const [id, peer] of this._admittedPeers()) players.push({id, peerId: id, self: false, ...peer.profile, ...peer.score, profile: {...peer.profile}, scoreData: {...peer.score}, pingMs: peer.ping ?? null, lastSeen: peer.lastSeen});
    const leaderboard = [...players].sort((a, b) => b.score - a.score || b.bestCombo - a.bestCombo || a.name.localeCompare(b.name));
    return {phase: this._phase, message: this._message, selfId: this._selfId, hostId: this._members[0]?.id || null, world: this._publicWorld(), code: this._world?.code || null, players, leaderboard, stats: {...this._stats}};
  }
}
