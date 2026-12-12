# freeform. multiplayer continuation

This branch continues the interrupted freeform. 2 work from the exact recovered
v0.21.0 Alpine Union source, rather than the older live bike-only build.

## Development checkpoint

The room transport, compact pose codec, animated remote riders, lobby integration,
and focused tests are implemented. This checkpoint is not a published release.
The static build packaging and final connection/integration verification are in
progress. The original `main` deployment remains unchanged until validation and
the release commit are complete.

The recovered base SHA-256 is
`ad07e3baa9a80d74a7a1de6ea06c7efeb504df80a88c9032979710bde19dd974`.

## Preserved requirements

- Keep GitHub Pages and freeforming.online; no paid or mandatory backend.
- Real Trystero 0.27.0 and WebRTC, up to eight riders per room.
- Public destination lobbies, private codes, invite links, names and nametags.
- Bike parks plus all seven winter destinations, with mixed ski/snowboard rooms.
- Preserve local simulation, inventory, currency, progression, equipment and solo play.
- Send compact 20 Hz snapshots, reconstruct poses locally, interpolate remote riders.
- Synchronize equipment, clothing, carving, jumps, spins, flips, grabs, rails,
  crashes and respawns without sending every bone.
- Session leaderboards, connection quality, join/leave notices, reconnect and solo return.
- Match version, map and authored seed; remote players have no physical collision.
- Bound and validate messages. Peer scores never authorize saved currency or records.

## Module boundaries

- `src/multiplayer/protocol.js`: room codes, map/version contract and message validation.
- `src/multiplayer/transport.js`: Trystero rooms, presence, admission, snapshots and retry.
- `src/multiplayer/remote-riders.js`: existing model replicas, compact pose codec and rendering.
- `src/multiplayer/bridge.js`: lobby controls and local-game lifecycle integration.
- `scripts/build.py`: reproducible integration into the recovered game.

## Verified so far

The nine focused protocol/transport tests pass. Actual Chromium/SwiftShader tests
render the recovered game and animated bike, ski and snowboard replicas, including
crashes, origin changes and resource cleanup. Public Nostr signaling exchanged
signed events through four relays. Final browser connection verification is still
being investigated because the test environment exposes no ordinary network
interfaces to Chromium. Software rendering results are not a desktop GPU FPS claim.
