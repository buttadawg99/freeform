/* freeform. multiplayer / visual replicas and compact pose protocol.
 * This module is inserted into the existing game's closure. Replicas only own
 * presentation objects; they never enter the local controller or reward ledger.
 * Wire v1: 8-byte header + 64 float32 values = 264 bytes per snapshot.
 * Header: codec u8, sport u8, flags u16, sequence u32 (little endian).
 * No skeleton matrices or individual bone positions are sent over the network.
 */
function ffCreateRemoteRiders(game, hooks = {}) {
  const P = game.renderer, T = P.T;
  const peers = new Map(), BYTES = 264, FLOATS = 64, VERSION = 1;
  const sports = ['bike', 'ski', 'snowboard'];
  const flowKeys = ['lat', 'fore', 'absorb', 'twist', 'counterLean', 'airTuck', 'whip', 'airSteer', 'steer', 'bikeLean', 'landShake', 'yawCorrection', 'pitchCorrection', 'rollCorrection', 'originX', 'originY', 'originZ'];
  const bikeTricks = ['', 'noHander', 'superman', 'tabletopL', 'tabletopR', 'canCanL', 'canCanR', 'nacNacL', 'nacNacR'];
  const phases = ['none', 'reach', 'hold', 'release'];
  const landingStates = ['', 'CLEAN', 'GOOD', 'SKETCHY', 'CRASH'];
  const flags = { air: 1, crash: 2, fakie: 4, grind: 8, transport: 16, finished: 32, goofy: 64, detached: 128 };
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const finite = (n, fallback = 0) => Number.isFinite(n) ? n : fallback;
  const nowMs = () => performance.now();
  let serial = 0, epoch = 0, previousCapture = null, ghost = false, destroyed = false;
  const totals = { received: 0, rejected: 0, outOfOrder: 0, teleports: 0, bytes: 0, updateMs: 0 };
  const layer = document.createElement('div');
  layer.className = 'ff-mp-nametags';
  layer.setAttribute('aria-hidden', 'true');
  Object.assign(layer.style, { position: 'fixed', inset: '0', zIndex: '22', pointerEvents: 'none', overflow: 'hidden' });
  document.body.appendChild(layer);
  const point = new T.Vector3(), q = new T.Quaternion(), qa = new T.Quaternion(), qb = new T.Quaternion();
  const baseQ = new T.Quaternion(), tiltQ = new T.Quaternion(), spinQ = new T.Quaternion(), rollQ = new T.Quaternion();
  const euler = new T.Euler(), axisX = new T.Vector3(1, 0, 0), axisY = new T.Vector3(0, 1, 0), axisZ = new T.Vector3(0, 0, 1);
  const pivot = new T.Vector3(), anchor = new T.Vector3(), offset = new T.Vector3();
  const materialDefaults = new WeakMap();

  function safeString(value, limit = 64) {
    return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f<>]/g, '').slice(0, limit) : '';
  }
  function appearance(profile = {}) {
    const sport = sports.includes(profile.sport) ? profile.sport : 'bike';
    const outfit = typeof ID === 'function' ? ID(profile.outfit || {}) : {};
    const loadout = {};
    if (sport !== 'bike' && typeof FF_SNOW_GEAR !== 'undefined') {
      for (const [category, entries] of Object.entries(FF_SNOW_GEAR[sport] || {})) {
        if (!Array.isArray(entries)) continue;
        const id = safeString(profile.loadout?.[category]);
        loadout[category] = (entries.find(item => item.id === id) || entries[0])?.id;
      }
    }
    return { name: safeString(profile.name, 24) || 'RIDER', sport, outfit, loadout,
      stance: profile.stance === 'goofy' ? 'goofy' : 'regular' };
  }
  function captureProfile() {
    const sport = sports.includes(game.sports?.sport) ? game.sports.sport : 'bike';
    return appearance({ sport, loadout: game.sports?.loadouts?.[sport], outfit: game.wardrobe?.outfit,
      stance: game.sports?.stance });
  }
  function worldOrigin() {
    try {
      const origin = hooks.origin?.() || game.modes?.diagnostics?.().origin || {};
      return Array.isArray(origin) ? origin.map(v => finite(v)) : [finite(origin.x), finite(origin.y), finite(origin.z)];
    } catch { return [0, 0, 0]; }
  }
  function rootTransform(g, sport, pose) {
    if (sport === 'bike') {
      if (g.crashFrame) return { position: g.crashFrame.anchor.map((v, i) => v - (i === 1 ? .86 : 0)),
        quaternion: g.crashFrame.bikeQ, origin: g.crashFrame.bikeOrigin };
      return { position: [g.x, g.y, g.z], quaternion: AC(g.visualYaw, g.visualPitch, g.visualRoll), origin: g.visualOrigin };
    }
    const position = [g.x, g.y - (pose.ragdoll ? 0 : .035), g.z];
    if (pose.ragdoll) q.identity();
    else if (pose.grind?.active) {
      q.setFromEuler(euler.set(g.pitch ?? pose.slopePitch ?? 0, g.yaw || 0, 0, 'YXZ'));
      q.multiply(spinQ.setFromAxisAngle(axisY, (g.fakie ? Math.PI : 0) + (pose.spin || 0)));
    } else if (pose.air) {
      const facing = g.fakie ? -1 : 1, yaw = (g.yaw || 0) + (g.fakie ? Math.PI : 0);
      baseQ.setFromEuler(euler.set((pose.aerialSlope ?? g.pitch ?? 0) * facing, yaw, 0, 'YXZ'));
      q.copy(baseQ).multiply(tiltQ.setFromAxisAngle(axisX, pose.pitch || 0))
        .multiply(rollQ.setFromAxisAngle(axisZ, pose.roll || 0)).multiply(spinQ.setFromAxisAngle(axisY, pose.spin || 0));
      pivot.set(0, .84, 0); anchor.copy(pivot).applyQuaternion(baseQ); offset.copy(pivot).applyQuaternion(q);
      position[0] += anchor.x - offset.x; position[1] += anchor.y - offset.y; position[2] += anchor.z - offset.z;
    } else q.setFromEuler(euler.set((g.pitch ?? pose.slopePitch ?? 0) * (g.fakie ? -1 : 1) + (pose.pitch || 0),
      (g.yaw || 0) + (g.fakie ? Math.PI : 0) + (pose.spin || 0),
      (pose.roll || 0) - (g.air ? 0 : (pose.lean || 0)) * (g.fakie ? -1 : 1) * .18, 'YXZ'));
    return { position, quaternion: q.toArray(), origin: position };
  }

  function capture() {
    if (destroyed) return null;
    const g = game.bike, sport = sports.includes(game.sports?.sport) ? game.sports.sport : 'bike';
    if (!g || ![g.x, g.y, g.z].every(Number.isFinite)) return null;
    const pose = sport === 'bike' ? {} : (game.sports?.pose || {}), transform = rootTransform(g, sport, pose), stamp = nowMs();
    const origin = worldOrigin(), absolute = [g.x + origin[0], g.y + origin[1], g.z + origin[2]];
    if (previousCapture) {
      const elapsed = (stamp - previousCapture.stamp) / 1000;
      const moved = Math.hypot(absolute[0] - previousCapture.x, absolute[1] - previousCapture.y, absolute[2] - previousCapture.z);
      if (finite(g.time) < previousCapture.gameTime - .5 || moved > 25 + Math.max(previousCapture.speed, finite(g.speed)) * Math.max(0, elapsed) * 2) epoch = (epoch + 1) % 65536;
    }
    previousCapture = { x: absolute[0], y: absolute[1], z: absolute[2], stamp, gameTime: finite(g.time), speed: finite(g.speed) };
    const a = new Float32Array(FLOATS), crash = !!(g.crashFrame || pose.ragdoll || g.crash > 0);
    let bits = (g.air ? flags.air : 0) | (crash ? flags.crash : 0) | (g.fakie ? flags.fakie : 0)
      | (pose.grind?.active ? flags.grind : 0) | (pose.transport ? flags.transport : 0)
      | (g.finished ? flags.finished : 0) | (game.sports?.stance === 'goofy' ? flags.goofy : 0)
      | (pose.ragdoll?.detachSkis ? flags.detached : 0);
    const velocity = g.crashFrame?.pelvisVelocity || [g.vx, g.vy, g.vz];
    a[0] = stamp / 1000; a.set(transform.position.map((v, i) => v + origin[i]), 1); a.set(velocity.map(v => finite(v)), 4);
    a.set(transform.quaternion, 7); a[11] = finite(g.speed); a[12] = finite(g.yaw); a[13] = finite(g.pitch); a[14] = finite(g.lean);
    a[15] = finite(g.time); a[16] = finite(g.airTime); a[17] = finite(g.charge); a[18] = finite(g.landingImpact);
    a[19] = clamp(Math.floor(finite(g.score)), 0, 1e9); a[20] = epoch; a[21] = finite(g.crashFrame?.age ?? pose.ragdoll?.age);
    a[22] = finite(pose.ragdoll?.impact ?? Math.hypot(...(g.crashVelocity || [g.vx || 0, g.vz || 0])));
    if (sport === 'bike') {
      a[23] = finite(g.visualSteer); a[24] = finite(g.frontCompression, .095); a[25] = finite(g.rearCompression, .095);
      a[26] = finite(g.crankAngle); a[27] = finite(g.pedalRate); a[28] = finite(g.frontSpin); a[29] = finite(g.rearSpin);
      a[30] = finite(g.bodyLoad); a[31] = finite(g.weightShift); a[32] = finite(g.compression);
      a[33] = Math.max(0, bikeTricks.indexOf(g.tricks?.pose || '')); a[34] = finite(g.tricks?.blend);
      a[35] = finite(g.tricks?.spin); a[36] = finite(g.tricks?.flip); a[37] = finite(g.tricks?.roll);
      for (let i = 0; i < 3; i++) a[38 + i] = finite(g.tricks?.omega?.[i]);
      for (let i = 0; i < flowKeys.length; i++) a[41 + i] = finite(g.flow?.[flowKeys[i]]);
      for (let i = 0; i < 3; i++) a[58 + i] = finite(transform.origin[i] - transform.position[i]);
      a[61] = finite(g.visualYaw); a[62] = finite(g.visualPitch); a[63] = finite(g.visualRoll);
    } else {
      const fields = ['crouch', 'pitch', 'spin', 'roll', 'aerialSlope', 'grabBlend', 'rotationTuck', 'rotationPitch', 'rotationRoll', 'rotationOpen',
        'landingBend', 'landingSoon', 'push', 'tuck', 'brake', 'steer', 'acceleration', 'skatingPhase', 'press', 'butter', 'terrainAbsorb', 'pop', 'edge', 'snowDepth'];
      for (let i = 0; i < fields.length; i++) a[23 + i] = finite(pose[fields[i]]);
      const list = FF_SNOW_TRICKS[sport] || [];
      a[47] = list.findIndex(trick => trick.id === (pose.trickId || pose.grab)); a[48] = finite(pose.trickBlend ?? pose.grabBlend);
      a[49] = Math.max(0, phases.indexOf(pose.trickPhase)); a[50] = finite(pose.spinDirection); a[51] = pose.switchTakeoff ? 1 : 0;
      a[52] = finite(pose.grind?.balance); a[53] = finite(pose.grind?.press); a[54] = finite(pose.grind?.age); a[55] = finite(pose.grind?.sideways);
      a[56] = pose.wallRide ? 1 : 0; a[57] = Math.max(0, landingStates.indexOf(pose.landingState));
      a[58] = finite(game.sports?.progress); a[59] = pose.butterChain ? 1 : 0;
    }
    const bytes = new Uint8Array(BYTES), view = new DataView(bytes.buffer);
    view.setUint8(0, VERSION); view.setUint8(1, sports.indexOf(sport)); view.setUint16(2, bits, true); view.setUint32(4, serial++ >>> 0, true);
    for (let i = 0; i < FLOATS; i++) view.setFloat32(8 + i * 4, finite(a[i]), true);
    return bytes;
  }

  function decode(bytes) {
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== BYTES) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint8(0) !== VERSION || view.getUint8(1) > 2 || view.getUint16(2, true) > 255) return null;
    const values = new Float32Array(FLOATS);
    for (let i = 0; i < FLOATS; i++) { values[i] = view.getFloat32(8 + i * 4, true); if (!Number.isFinite(values[i])) return null; }
    if (Math.abs(values[1]) > 1e6 || Math.abs(values[2]) > 1e5 || Math.abs(values[3]) > 1e6 ||
      Math.hypot(values[4], values[5], values[6]) > 220 || values[11] < 0 || values[11] > 220 || values[0] < 0 || values[0] > 1e9 ||
      values[19] < 0 || values[19] > 1e9 || values[20] < 0 || values[20] > 65535 || values[21] < 0 || values[21] > 1e5) return null;
    const length = Math.hypot(values[7], values[8], values[9], values[10]);
    if (length < .5 || length > 1.5) return null;
    for (let i = 7; i <= 10; i++) values[i] /= length;
    for (let i = 23; i < FLOATS; i++) if (Math.abs(values[i]) > 1e7) return null;
    return { values, flags: view.getUint16(2, true), sequence: view.getUint32(4, true), sport: sports[view.getUint8(1)] };
  }
  function upsert(id, supplied) {
    if (typeof id === 'object') { supplied = id; id = supplied.peerId || supplied.id; }
    if (destroyed || typeof id !== 'string' || !id || id.length > 160 || (!peers.has(id) && peers.size >= 7)) return null;
    const profile = appearance(supplied);
    let peer = peers.get(id);
    if (!peer) {
      const tag = document.createElement('div'); tag.className = 'ff-mp-nametag';
      Object.assign(tag.style, { position: 'absolute', left: '0', top: '0', color: '#fff', font: '700 12px "FF Inter",Arial,sans-serif',
        padding: '5px 9px', borderRadius: '5px', background: 'rgba(10,18,24,.75)', textShadow: '0 1px 3px #000',
        whiteSpace: 'nowrap', display: 'none', willChange: 'transform' }); layer.appendChild(tag);
      peer = { id, profile, tag, samples: [], sequence: null, clockOffset: null, lastArrival: -Infinity, lastUpdate: -Infinity,
        visual: null, dirty: true, appearanceKey: '', limiterAt: nowMs(), limiterCount: 0, crashRig: null, lastState: null };
      peers.set(id, peer);
    }
    const nextKey = JSON.stringify([profile.sport, profile.loadout, profile.outfit, profile.stance]);
    if (peer.profile.sport !== profile.sport) { peer.samples.length = 0; peer.crashRig = null; peer.lastState = null; }
    if (nextKey !== peer.appearanceKey) { peer.dirty = true; peer.appearanceKey = nextKey; }
    peer.profile = profile; peer.tag.textContent = profile.name; peer.tag.dataset.sport = profile.sport;
    return peer;
  }
  function push(id, bytes, receivedAt = nowMs()) {
    const peer = peers.get(id), sample = decode(bytes);
    if (!peer || !sample || sample.sport !== peer.profile.sport) { totals.rejected++; return false; }
    receivedAt = Number.isFinite(receivedAt) ? receivedAt : nowMs();
    if (receivedAt - peer.limiterAt > 1000) { peer.limiterAt = receivedAt; peer.limiterCount = 0; }
    if (++peer.limiterCount > 50) { totals.rejected++; return false; }
    if (peer.sequence !== null) {
      const difference = (sample.sequence - peer.sequence) >>> 0;
      if (!difference || difference >= 0x80000000) { totals.outOfOrder++; return false; }
    }
    const last = peer.samples[peer.samples.length - 1], a = sample.values;
    const offsetMs = receivedAt - a[0] * 1000;
    if (peer.clockOffset === null || !last || a[20] !== last.values[20]) peer.clockOffset = offsetMs;
    else peer.clockOffset = Math.min(offsetMs, peer.clockOffset + Math.max(0, receivedAt - peer.lastArrival) * .001);
    sample.localTime = a[0] * 1000 + peer.clockOffset;
    if (last) {
      const moved = Math.hypot(a[1] - last.values[1], a[2] - last.values[2], a[3] - last.values[3]);
      const elapsed = Math.max(.001, (sample.localTime - last.localTime) / 1000);
      if (a[20] !== last.values[20] || moved > 14 + Math.max(a[11], last.values[11]) * elapsed * 2 || sample.localTime < last.localTime - 500) {
        peer.samples.length = 0; peer.crashRig = null; peer.lastState = null; totals.teleports++;
      }
    }
    peer.sequence = sample.sequence; peer.lastArrival = receivedAt; peer.samples.push(sample);
    if (peer.samples.length > 32) peer.samples.shift();
    totals.received++; totals.bytes += BYTES;
    return true;
  }
  function sampleAt(peer, target) {
    const samples = peer.samples;
    if (!samples.length) return null;
    while (samples.length > 2 && samples[1].localTime <= target) samples.shift();
    const a = samples[0], b = samples[1];
    if (!b || target >= samples[samples.length - 1].localTime) {
      const latest = samples[samples.length - 1], copy = { ...latest, values: new Float32Array(latest.values) };
      const ahead = clamp((target - latest.localTime) / 1000, 0, .12);
      if (!(latest.flags & (flags.crash | flags.transport | flags.finished))) {
        for (let i = 0; i < 3; i++) copy.values[1 + i] += copy.values[4 + i] * ahead;
        copy.values[15] += ahead;
      }
      return copy;
    }
    const fraction = clamp((target - a.localTime) / Math.max(1, b.localTime - a.localTime), 0, 1);
    const chosen = fraction < .5 ? a : b, copy = { ...chosen, values: new Float32Array(chosen.values) };
    const discrete = a.sport === 'bike' ? [19, 20, 33] : [19, 20, 47, 49, 50, 51, 56, 57, 59];
    for (let i = 0; i < FLOATS; i++) if (!discrete.includes(i)) copy.values[i] = a.values[i] + (b.values[i] - a.values[i]) * fraction;
    qa.fromArray(a.values, 7); qb.fromArray(b.values, 7); qa.slerp(qb, fraction).toArray(copy.values, 7);
    return copy;
  }

  function opacity(root, amount) {
    root.traverse(object => {
      if (!object.isMesh) return;
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        if (!material) continue;
        if (!materialDefaults.has(material)) materialDefaults.set(material, { opacity: material.opacity, transparent: material.transparent, depthWrite: material.depthWrite });
        const original = materialDefaults.get(material), wasTransparent = material.transparent;
        material.opacity = original.opacity * amount; material.transparent = amount < 1 || original.transparent;
        material.depthWrite = amount < 1 ? false : original.depthWrite;
        if (wasTransparent !== material.transparent) material.needsUpdate = true;
      }
    });
  }
  function sharedBikeReplica() {
    // The local factory has already decoded the detailed bike. Share its
    // immutable geometry/texture assets and give each remote its own materials,
    // colors and articulated groups; disposing a remote never frees the local
    // rider's assets. Re-decoding the large bicycle for each join causes a hitch.
    const source = P.bikeMesh, owned = source.userData, objects = new Map(), materials = new Map();
    const dynamic = new Set(owned.ff97Frame?.meshes || []), uniforms = {};
    for (const [key, value] of Object.entries(owned.partUniforms || {})) {
      uniforms[key] = { value: value.value?.isColor ? value.value.clone() : value.value };
    }
    const cloneMaterial = material => {
      if (Array.isArray(material)) return material.map(cloneMaterial);
      if (materials.has(material)) return materials.get(material);
      const clone = material.clone(), compile = material.onBeforeCompile;
      clone.onBeforeCompile = shader => {
        compile.call(material, shader);
        for (const [name, uniform] of Object.entries(uniforms)) shader.uniforms[name] = uniform;
      };
      clone.customProgramCacheKey = material.customProgramCacheKey.bind(material);
      materials.set(material, clone); return clone;
    };
    const cloneObject = object => {
      const clone = object.isMesh ? new T.Mesh(object.geometry, cloneMaterial(object.material)) : new T.Group();
      objects.set(object, clone); clone.name = object.name; clone.position.copy(object.position); clone.quaternion.copy(object.quaternion);
      clone.scale.copy(object.scale); clone.matrix.copy(object.matrix); clone.matrixAutoUpdate = object.matrixAutoUpdate;
      clone.frustumCulled = object.frustumCulled; clone.castShadow = false; clone.receiveShadow = object.receiveShadow;
      // ff97ApplyBuild sets the correct visibility for the remote's frame.
      clone.visible = true;
      for (const child of object.children) if (!dynamic.has(child)) clone.add(cloneObject(child));
      return clone;
    };
    const root = cloneObject(source), clonedMaterials = {};
    for (const [key, material] of Object.entries(owned.materials)) clonedMaterials[key] = cloneMaterial(material);
    Object.assign(root.userData, {
      parts: Object.fromEntries(Object.entries(owned.parts).map(([key, object]) => [key, objects.get(object)])),
      ff97Three: T, partUniforms: uniforms, paint: uniforms.ffBikePaint, paintOn: { value: owned.paintOn.value },
      gripPaint: uniforms.ffGripPaint, ink: uniforms.ffBikeInk, finish: uniforms.ffBikeFinish,
      materials: clonedMaterials, frameMaterials: owned.frameMaterials.map(cloneMaterial), micro: owned.micro, environment: owned.environment,
      lodMeshes: owned.lodMeshes.map(entry => ({ mesh: objects.get(entry.mesh), levels: entry.levels.slice() })),
      lodLevel: owned.lodLevel, lodTotals: owned.lodTotals, frameVariant: null, ready: Promise.resolve(root)
    });
    let disposed = false;
    root.userData.dispose = () => {
      if (disposed) return; disposed = true;
      for (const geometry of root.userData.ff97Frame?.geometries || []) geometry.dispose();
      for (const material of materials.values()) material.dispose();
      root.clear();
    };
    root.position.set(0, 0, 0); root.quaternion.identity(); root.scale.set(1, 1, 1);
    return root;
  }
  function createVisual(peer) {
    const profile = peer.profile;
    if (peer.visual && peer.visual.sport !== profile.sport) { destroyVisual(peer); }
    if (!peer.visual) {
      const root = new T.Group(); root.name = 'FREEFORM / REMOTE ' + profile.name;
      root.userData.multiplayerVisualOnly = true; P.scene.add(root);
      if (profile.sport === 'bike') {
        const morph = new WF(HG(null, profile.outfit)); morph.setOutfit(profile.outfit);
        const geometry = P.geometry(morph.data, true); fV(T, geometry);
        const materials = qF(T, material => P.patchMaterial(material, false));
        const body = new T.Mesh(geometry, materials); body.frustumCulled = false; body.castShadow = false; body.receiveShadow = true;
        iV(body, materials, profile.outfit);
        const bike = sharedBikeReplica();
        bike.userData.ready?.catch?.(() => {});
        ff97ApplyBuild(bike, profile.outfit); root.add(body, bike);
        peer.visual = { root, sport: 'bike', body, bike, morph, materials, geometry, buffer: geometry.attributes.position.data };
      } else {
        const athlete = ffCreateSnowAthlete(T, { sport: profile.sport, loadout: profile.loadout, patchMaterial: P.patchMaterial.bind(P), anisotropy: 2 });
        root.add(athlete.root); peer.visual = { root, sport: profile.sport, athlete };
      }
      peer.visual.root.traverse(object => { if (object.isMesh) object.castShadow = false; });
    }
    if (profile.sport === 'bike') {
      peer.visual.morph.setOutfit(profile.outfit); iV(peer.visual.body, peer.visual.materials, profile.outfit); ff97ApplyBuild(peer.visual.bike, profile.outfit);
    } else peer.visual.athlete.setLoadout(profile.loadout);
    opacity(peer.visual.root, ghost ? .42 : 1); peer.dirty = false; peer.lastUpdate = -Infinity;
  }
  function destroyVisual(peer) {
    const visual = peer.visual;
    if (!visual) return;
    visual.root.removeFromParent();
    if (visual.sport === 'bike') { visual.bike.userData.dispose?.(); visual.geometry.dispose(); visual.materials.dispose?.(); }
    else visual.athlete.dispose();
    visual.root.clear(); peer.visual = null; peer.crashRig = null;
  }
  function bikeState(sample) {
    const a = sample.values, flow = {};
    for (let i = 0; i < flowKeys.length; i++) flow[flowKeys[i]] = clamp(a[41 + i], -5, 5);
    return { x: a[1], y: a[2], z: a[3], vx: a[4], vy: a[5], vz: a[6], speed: a[11], yaw: a[12], pitch: a[13], lean: a[14],
      time: a[15], animTime: a[15], airTime: a[16], charge: clamp(a[17], 0, 1), landingImpact: a[18],
      air: !!(sample.flags & flags.air), fakie: !!(sample.flags & flags.fakie), crash: sample.flags & flags.crash ? 1 : 0,
      visualSteer: clamp(a[23], -.6, .6), frontCompression: clamp(a[24], 0, .235), rearCompression: clamp(a[25], 0, .235),
      crankAngle: a[26], pedalRate: clamp(a[27], -30, 30), frontSpin: a[28], rearSpin: a[29], wheelRotation: a[28],
      bodyLoad: clamp(a[30], -1, 1), weightShift: clamp(a[31], -1, 1), compression: clamp(a[32], -1, 1),
      tricks: { pose: bikeTricks[Math.round(a[33])] || null, blend: clamp(a[34], 0, 1), spin: a[35], flip: a[36], roll: a[37], omega: [a[38], a[39], a[40]].map(v => clamp(v, -20, 20)) },
      flow, visualOrigin: [a[1] + clamp(a[58], -500, 500), a[2] + clamp(a[59], -500, 500), a[3] + clamp(a[60], -500, 500)], visualYaw: a[61], visualPitch: a[62], visualRoll: a[63] };
  }
  function renderBike(peer, sample, elapsed, animate) {
    const visual = peer.visual, state = bikeState(sample), a = sample.values;
    if (sample.flags & flags.crash) {
      if (!peer.crashRig) {
        const start = peer.lastState || { ...state, air: false, crash: 0, vx: Math.sin(state.yaw) * a[22], vz: Math.cos(state.yaw) * a[22] };
        peer.crashRig = new MG(start, 'REMOTE CRASH');
      }
      if (animate) peer.crashRig.step(Math.min(.05, Math.max(1 / 120, elapsed)));
      const frame = peer.crashRig.frame, wanted = [a[1], a[2] + .86, a[3]], delta = wanted.map((v, i) => v - frame.anchor[i]);
      // Sender anchors the crash; the articulated body is reconstructed locally.
      const aligned = { ...frame, anchor: wanted, bodies: frame.bodies.map(body => ({ p: body.p.map((v, i) => v + delta[i]), q: body.q })),
        bikeOrigin: state.visualOrigin, bikeQ: Array.from(a.slice(7, 11)) };
      state.crashFrame = aligned;
      visual.body.position.fromArray(aligned.anchor); visual.body.quaternion.identity();
      visual.bike.position.fromArray(aligned.bikeOrigin); visual.bike.quaternion.fromArray(aligned.bikeQ);
      if (animate) QG(visual.bike, aligned.mechanism);
    } else {
      peer.crashRig = null; visual.body.position.fromArray(state.visualOrigin); visual.bike.position.copy(visual.body.position);
      visual.body.quaternion.fromArray(a, 7); visual.bike.quaternion.copy(visual.body.quaternion);
      if (animate) QG(visual.bike, state);
      peer.lastState = state;
    }
    if (animate && visual.morph.update(state)) visual.buffer.needsUpdate = true;
  }
  function snowPose(sample) {
    const a = sample.values, sport = sample.sport, list = FF_SNOW_TRICKS[sport] || [], trick = list[Math.round(a[47])];
    return { sport, time: a[15], speed: a[11], yaw: a[12], slopePitch: a[13], lean: clamp(a[14], -2, 2), airTime: a[16],
      charge: clamp(a[17], 0, 1), landingImpact: clamp(a[18], 0, 100),
      air: !!(sample.flags & flags.air), fakie: !!(sample.flags & flags.fakie), crash: !!(sample.flags & flags.crash), victory: !!(sample.flags & flags.finished),
      stance: sample.flags & flags.goofy ? 'goofy' : 'regular', crouch: clamp(a[23], 0, 1), pitch: a[24], spin: a[25], roll: a[26], aerialSlope: a[27],
      grabBlend: clamp(a[28], 0, 1), rotationTuck: clamp(a[29], 0, 1), rotationPitch: clamp(a[30], -1, 1), rotationRoll: clamp(a[31], -1, 1), rotationOpen: clamp(a[32], 0, 1),
      landingBend: clamp(a[33], 0, 1), landingSoon: clamp(a[34], 0, 1), push: clamp(a[35], 0, 1), tuck: clamp(a[36], 0, 1), brake: clamp(a[37], 0, 1),
      steer: clamp(a[38], -1, 1), acceleration: clamp(a[39], -100, 100), skatingPhase: a[40], press: clamp(a[41], -1, 1), butter: clamp(a[42], -1, 1),
      terrainAbsorb: clamp(a[43], -1, 1), pop: clamp(a[44], 0, 1), takeoff: clamp(a[44], 0, 1), edge: clamp(a[45], -1, 1), snowDepth: clamp(a[46], 0, 1),
      trickId: trick?.id || null, grab: trick?.id || null, trickBlend: clamp(a[48], 0, 1), trickPhase: phases[Math.round(a[49])] || 'none',
      spinDirection: Math.sign(a[50]), switchTakeoff: !!a[51], wallRide: !!a[56], landingState: landingStates[Math.round(a[57])] || '', butterChain: !!a[59],
      grind: sample.flags & flags.grind ? { active: true, balance: clamp(a[52], -1, 1), press: clamp(a[53], -1, 1), age: a[54], sideways: a[55], vibration: Math.sin(a[15] * 71) * .002 } : null,
      quality: Math.min(P.preset, 1), ragdoll: null };
  }
  function createSnowCrash(peer, sample) {
    const athlete = peer.visual.athlete, a = sample.values, origin = [a[1], a[2], a[3]], captured = athlete.getPoseSnapshot();
    const nodes = {}, links = [];
    for (const [name, coordinates] of Object.entries(captured)) {
      point.fromArray(coordinates).applyQuaternion(athlete.root.quaternion).add(athlete.root.position);
      const p = point.toArray(), side = name.endsWith('L') ? -1 : name.endsWith('R') ? 1 : 0;
      nodes[name] = { p, previous: p.map((v, i) => v - (a[4 + i] * .7 + (i === 1 ? 1.5 : side * .45)) / 60) };
    }
    const link = (left, right, minimum = 1, maximum = 1) => {
      const A = nodes[left], B = nodes[right]; if (!A || !B) return;
      const length = Math.hypot(...A.p.map((v, i) => v - B.p[i]));
      links.push({ left, right, min: length * minimum, max: length * maximum });
    };
    link('pelvis', 'chest'); link('chest', 'head'); link('shoulderL', 'shoulderR'); link('hipL', 'hipR'); link('pelvis', 'head', .8, 1.1);
    for (const side of ['L', 'R']) {
      link('chest', 'shoulder' + side); link('pelvis', 'hip' + side); link('pelvis', 'shoulder' + side);
      link('shoulder' + side, 'elbow' + side); link('elbow' + side, 'hand' + side); link('hip' + side, 'knee' + side);
      link('knee' + side, 'ankle' + side); link('ankle' + side, 'foot' + side);
      link('shoulder' + side, 'hand' + side, .4, 1.16); link('hip' + side, 'ankle' + side, .45, 1.1);
    }
    if (sample.sport === 'snowboard') { link('footL', 'footR'); link('ankleL', 'ankleR'); link('footL', 'ankleR'); link('footR', 'ankleL'); }
    return { nodes, links, origin, lastOrigin: origin, age: 0, dt: 1 / 60, skis: ['L', 'R'].map((side, i) => ({
      position: (nodes['foot' + side]?.p || origin).slice(), velocity: [a[4] + (i ? 2 : -2), 2 + i, a[6]], rotation: [0, a[12], 0] })) };
  }
  function snowCrashPose(peer, sample, elapsed, animate) {
    const a = sample.values;
    if (!peer.crashRig) peer.crashRig = createSnowCrash(peer, sample);
    const rag = peer.crashRig, wanted = [a[1], a[2], a[3]], pelvis = rag.nodes.pelvis;
    if (pelvis) {
      const delta = wanted.map((v, i) => v + (i === 1 ? .86 : 0) - pelvis.p[i]);
      for (const node of Object.values(rag.nodes)) for (let i = 0; i < 3; i++) { node.p[i] += delta[i]; node.previous[i] += delta[i]; }
    }
    const ground = p => {
      try { return finite(game.modes.terrain?.surfaceAt?.(p[0], p[2], p[1])?.height ?? game.modes.terrain?.height?.(p[0], p[2]), wanted[1]); }
      catch { return wanted[1]; }
    };
    const dt = clamp(elapsed, 1 / 120, .05);
    if (animate) {
      const ratio = dt / rag.dt; rag.dt = dt; rag.age += dt;
      for (const node of Object.values(rag.nodes)) {
        const old = node.p.slice();
        for (let i = 0; i < 3; i++) node.p[i] += (node.p[i] - node.previous[i]) * ratio * Math.exp(-dt * (i === 1 ? .12 : .5)) - (i === 1 ? 9.81 * dt * dt : 0);
        node.previous = old;
      }
      for (let pass = 0; pass < 4; pass++) {
        for (const link of rag.links) {
          const A = rag.nodes[link.left].p, B = rag.nodes[link.right].p, delta = B.map((v, i) => v - A[i]), distance = Math.hypot(...delta) || 1e-6;
          const correction = (distance - clamp(distance, link.min, link.max)) / distance * .5;
          for (let i = 0; i < 3; i++) { A[i] += delta[i] * correction; B[i] -= delta[i] * correction; }
        }
        for (const [name, node] of Object.entries(rag.nodes)) {
          const floor = ground(node.p) + (name === 'head' ? .15 : name === 'pelvis' || name === 'chest' ? .18 : .065);
          if (node.p[1] < floor) { node.p[1] = floor; node.previous[1] = Math.min(node.previous[1], floor); node.previous[0] += (node.p[0] - node.previous[0]) * .07; node.previous[2] += (node.p[2] - node.previous[2]) * .07; }
        }
      }
      for (let i = 0; i < rag.skis.length; i++) {
        const ski = rag.skis[i]; ski.velocity[1] -= 9.81 * dt;
        for (let axis = 0; axis < 3; axis++) { ski.position[axis] += ski.velocity[axis] * dt; ski.rotation[axis] += [2.5 + i, i ? 1.8 : -1.8, 1.2][axis] * dt; }
        const floor = ground(ski.position) + .05;
        if (ski.position[1] < floor) { ski.position[1] = floor; ski.velocity[1] = Math.abs(ski.velocity[1]) * .15; ski.velocity[0] *= .94; ski.velocity[2] *= .94; }
      }
    }
    const joints = {}; for (const [name, node] of Object.entries(rag.nodes)) joints[name] = node.p.map((v, i) => v - wanted[i]);
    return { joints, detachSkis: !!(sample.flags & flags.detached), age: a[21], impact: a[22], skis: rag.skis.map(ski => ({
      position: ski.position.map((v, i) => v - wanted[i]), quaternion: q.setFromEuler(euler.set(...ski.rotation, 'XYZ')).toArray() })) };
  }
  function renderSnow(peer, sample, elapsed, animate) {
    const rig = peer.visual.athlete, a = sample.values, pose = snowPose(sample);
    if (pose.crash) pose.ragdoll = snowCrashPose(peer, sample, elapsed, animate); else peer.crashRig = null;
    rig.root.position.fromArray(a, 1); rig.root.quaternion.fromArray(a, 7);
    if (pose.crash) rig.root.quaternion.identity();
    if (animate) rig.update(pose, elapsed, false);
  }
  function update(dt = 1 / 60, stamp = nowMs()) {
    if (destroyed) return;
    const start = nowMs(), camera = P.camera, rect = P.canvas.getBoundingClientRect(), origin = worldOrigin();
    camera.updateMatrixWorld(); let created = false;
    for (const peer of peers.values()) {
      const sample = sampleAt(peer, stamp - 100);
      if (!sample) continue;
      const a = sample.values, stale = stamp - peer.lastArrival > 3000;
      // Snapshots use world coordinates so origin rebasing is private to each
      // device. Sampling returns a fresh array; buffered data stays absolute.
      for (let i = 0; i < 3; i++) a[1 + i] -= origin[i];
      point.set(a[1], a[2], a[3]); const distance = camera.position.distanceTo(point);
      if (!stale && distance < 500 && (peer.dirty || !peer.visual) && !created) { createVisual(peer); created = true; }
      const visible = !!peer.visual && !stale && distance < 500 && !(sample.flags & flags.transport);
      if (peer.visual) peer.visual.root.visible = visible;
      peer.tag.style.display = 'none';
      if (!visible) continue;
      const hz = distance > 160 ? 6 : distance > 75 ? 12 : P.preset === 0 ? 20 : 30;
      const elapsed = Math.min(.05, Math.max(0, (stamp - peer.lastUpdate) / 1000)), animate = stamp - peer.lastUpdate >= 1000 / hz;
      if (peer.visual.sport === 'bike') { renderBike(peer, sample, elapsed, animate); if (animate) so(peer.visual.bike, distance > 75 ? 0 : Math.min(P.preset, 1)); }
      else renderSnow(peer, sample, elapsed, animate);
      if (animate) peer.lastUpdate = stamp;
      if (distance < 180) {
        point.set(a[1], a[2] + (sample.flags & flags.crash ? 1.25 : 2.25), a[3]).project(camera);
        if (point.z > -1 && point.z < 1 && Math.abs(point.x) < 1.1 && Math.abs(point.y) < 1.1) {
          const x = rect.left + (point.x + 1) * rect.width * .5, y = rect.top + (1 - point.y) * rect.height * .5;
          peer.tag.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0) translate(-50%,-100%)';
          peer.tag.style.opacity = String(clamp((180 - distance) / 45, .25, 1)); peer.tag.style.display = 'block';
        }
      }
    }
    totals.updateMs = nowMs() - start;
  }
  function remove(id) { const peer = peers.get(id); if (!peer) return; destroyVisual(peer); peer.tag.remove(); peers.delete(id); }
  function clear() { for (const id of [...peers.keys()]) remove(id); previousCapture = null; }
  function setGhost(value) { ghost = !!value; for (const peer of peers.values()) if (peer.visual) opacity(peer.visual.root, ghost ? .42 : 1); }
  function stats() { return { ...totals, peers: peers.size, visible: [...peers.values()].filter(peer => peer.visual?.root.visible).length, bytesPerSnapshot: BYTES, interpolationMs: 100, extrapolationLimitMs: 120,
    riders: [...peers.values()].map(peer => {
      const latest = peer.samples[peer.samples.length - 1]?.values;
      return { id: peer.id, name: peer.profile.name, sport: peer.profile.sport, score: Math.floor(latest?.[19] || 0), speed: latest?.[11] || 0,
        samples: peer.samples.length, staleMs: Math.max(0, nowMs() - peer.lastArrival), visible: !!peer.visual?.root.visible };
    }) }; }
  return { capture, captureProfile, upsert, setPeer: upsert, push, receive: push, remove, clear, update, setGhost, stats,
    dispose() { if (destroyed) return; clear(); destroyed = true; layer.remove(); },
    protocol: Object.freeze({ version: VERSION, bytes: BYTES, floatCount: FLOATS }) };
}
