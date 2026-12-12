import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// Minimal browser globals required by NetcodeEngine & WasmSim.load
const wasmBytes = await readFile(fileURLToPath(new URL('../public/sim.wasm', import.meta.url)))

class MockWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances = []

  url
  binaryType = 'blob'
  readyState = MockWebSocket.CONNECTING
  sent = []
  listeners = { open: [], message: [], close: [] }

  constructor(url) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  addEventListener(type, fn) {
    this.listeners[type]?.push(fn)
  }

  send(data) {
    const copy = new Uint8Array(data.byteLength)
    copy.set(new Uint8Array(data))
    this.sent.push(copy.buffer)
  }

  close() {
    this.readyState = MockWebSocket.CLOSED
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN
    for (const fn of this.listeners.open) fn({})
  }

  emitMessage(buf) {
    for (const fn of this.listeners.message) fn({ data: buf })
  }

  emitClose() {
    this.readyState = MockWebSocket.CLOSED
    for (const fn of this.listeners.close) fn({})
  }
}

globalThis.WebSocket = MockWebSocket
globalThis.window = {
  location: { protocol: 'http:', host: '127.0.0.1:8080' },
  setTimeout: () => 1,
  clearTimeout: () => {},
}
globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  arrayBuffer: async () => wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength),
})

const { WasmSim } = await import('../src/net/wasm-sim.ts')
const { NetcodeEngine } = await import('../src/net/netcode.ts')
const {
  INPUT_RIGHT,
  MSG_INPUT,
  MSG_SNAPSHOT,
  MSG_WELCOME,
  SNAPSHOT_HEADER_SIZE,
  ENTITY_RECORD_SIZE,
} = await import('../src/net/protocol.ts')

function encodeWelcomePacket(playerId, serverTick = 1, peers = 1) {
  const buf = new ArrayBuffer(15)
  const v = new DataView(buf)
  v.setUint8(0, MSG_WELCOME)
  v.setUint16(1, playerId, false)
  v.setUint8(3, 60)
  v.setUint8(4, 60)
  v.setFloat32(5, 24.0, false)
  v.setUint32(9, serverTick >>> 0, false)
  v.setUint16(13, peers, false)
  return buf
}

function encodeSnapshotPacket({ serverTick, ackSeq, echoClientTimeMs = 0, stepUs = 5, entities = [] }) {
  const buf = new ArrayBuffer(SNAPSHOT_HEADER_SIZE + entities.length * ENTITY_RECORD_SIZE)
  const v = new DataView(buf)
  v.setUint8(0, MSG_SNAPSHOT)
  v.setUint32(1, serverTick >>> 0, false)
  v.setUint32(5, ackSeq >>> 0, false)
  v.setUint32(9, echoClientTimeMs >>> 0, false)
  v.setUint16(13, stepUs, false)
  v.setUint8(15, entities.length)
  v.setUint8(16, 0)

  let off = SNAPSHOT_HEADER_SIZE
  for (const e of entities) {
    v.setUint16(off, e.id, false)
    v.setUint8(off + 2, e.flags ?? 0)
    v.setUint8(off + 3, e.score ?? 0)
    v.setUint8(off + 4, e.hp ?? 5)
    v.setUint8(off + 5, e.colorIdx ?? 0)
    v.setFloat32(off + 6, e.x ?? 0, false)
    v.setFloat32(off + 10, e.z ?? 0, false)
    v.setFloat32(off + 14, e.vx ?? 0, false)
    v.setFloat32(off + 18, e.vz ?? 0, false)
    v.setFloat32(off + 22, e.yaw ?? 0, false)
    v.setFloat32(off + 26, e.boostCd ?? 0, false)
    v.setFloat32(off + 30, e.boostTimer ?? 0, false)
    off += ENTITY_RECORD_SIZE
  }
  return buf
}

test('uint32 seq/ackSeq wraparound across 0xFFFFFFFF -> 0 prunes pending inputs and updates RTT', async () => {
  MockWebSocket.instances.length = 0
  const sim = await WasmSim.load('/sim.wasm')
  const engine = new NetcodeEngine(sim, 'wrap-room')
  engine.connect()
  const ws = MockWebSocket.instances[0]
  ws.emitOpen()

  engine.handleMessage(encodeWelcomePacket(1, 10), 1000)
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 11,
      ackSeq: 0,
      echoClientTimeMs: 0,
      entities: [{ id: 1, x: 0, z: 0 }],
    }),
    1016,
  )

  // Position nextSeq right before uint32 wraparound.
  engine.nextSeq = 0xffffffff
  engine.update(1 / 60, 2000, INPUT_RIGHT, 0) // sends seq = 0xFFFFFFFF
  engine.update(1 / 60, 2017, INPUT_RIGHT, 0) // wraps to seq = 0
  engine.update(1 / 60, 2034, INPUT_RIGHT, 0) // sends seq = 1
  assert.equal(engine.telemetry.pendingInputs, 3)

  // Server acknowledges seq = 0xFFFFFFFF first.
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 12,
      ackSeq: 0xffffffff,
      echoClientTimeMs: 1960,
      entities: [{ id: 1, x: 0.2, z: 0 }],
    }),
    2040,
  )
  assert.equal(engine.telemetry.pendingInputs, 2)

  // Server acknowledges wrapped seq = 0; only seq = 1 must remain pending and RTT must update.
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 13,
      ackSeq: 0,
      echoClientTimeMs: 2017,
      entities: [{ id: 1, x: 0.4, z: 0 }],
    }),
    2117,
  )
  assert.equal(engine.telemetry.pendingInputs, 1, 'wrapped ackSeq=0 must prune 0xFFFFFFFF and 0')
  assert.ok(engine.telemetry.rttMs > 80, `expected updated RTT after wraparound ackSeq=0, got ${engine.telemetry.rttMs}`)
})

test('respawn within 4.5m of death neither rubberbands from corpse nor drops in-flight inputs, and close resets pre-welcome gate', async () => {
  MockWebSocket.instances.length = 0
  const sim = await WasmSim.load('/sim.wasm')
  const engine = new NetcodeEngine(sim, 'respawn-room')
  engine.connect()
  const ws = MockWebSocket.instances[0]
  ws.emitOpen()

  engine.handleMessage(encodeWelcomePacket(1, 50), 100)
  // Spawn initially at (2.0, 13.0) — within 2.5m (< 4.5m) of spawn corner (0.0, 14.5).
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 51,
      ackSeq: 0,
      entities: [{ id: 1, x: 2.0, z: 13.0 }],
    }),
    116,
  )

  // Craft is destroyed on tick 52 (omitted from snapshot entities).
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 52,
      ackSeq: 0,
      entities: [],
    }),
    132,
  )

  // While client still sees localAlive=false during downlink travel, player holds INPUT_RIGHT (seq 1 and 2).
  // Suppose server discarded seq=1 while dead (ackSeq=1 on respawn tick 97), and will execute seq=2 after respawn.
  engine.update(1 / 60, 800, INPUT_RIGHT, 0) // seq = 1
  engine.update(1 / 60, 817, INPUT_RIGHT, 0) // seq = 2

  // Compute exact 1-step predicted X after spawning at (0.0, 14.5) and replaying in-flight seq=2.
  const refSim = await WasmSim.load('/sim.wasm')
  refSim.reset(0.0, 14.5, 0, 0, 0, 0, 0)
  refSim.step(INPUT_RIGHT, 0)
  const wantX = refSim.state[0]
  const wantZ = refSim.state[1]

  // Respawn snapshot arrives at (0.0, 14.5) with ackSeq=1 (within 2.5m of corpse at (2.0, 13.0)!).
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 97,
      ackSeq: 1,
      echoClientTimeMs: 800,
      entities: [{ id: 1, x: 0.0, z: 14.5 }],
    }),
    880,
  )

  // Render half a tick later (no new sim step) to inspect rendered local pose.
  engine.update(0.004, 884, 0, 0)
  const local = engine.renderCrafts.find((c) => c.isLocal)
  assert.ok(local, 'expected local craft after respawn')
  assert.ok(
    Math.abs(local.x - wantX) < 1e-4 && Math.abs(local.z - wantZ) < 1e-4,
    `respawn rubberbanded toward corpse or missed in-flight seq=2: got (${local.x}, ${local.z}), want (${wantX}, ${wantZ})`,
  )

  // Toggling prediction OFF while moving on server and back ON must not flash back to stale prevX/prevZ.
  engine.toggles.prediction = false
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 98,
      ackSeq: 2,
      echoClientTimeMs: 817,
      entities: [{ id: 1, x: -12.0, z: -8.0 }],
    }),
    920,
  )
  engine.toggles.prediction = true
  engine.update(0.004, 924, 0, 0)
  const afterToggle = engine.renderCrafts.find((c) => c.isLocal)
  assert.ok(afterToggle, 'expected local craft after re-enabling prediction')
  assert.ok(
    Math.abs(afterToggle.x - -12.0) < 1e-4 && Math.abs(afterToggle.z - -8.0) < 1e-4,
    `expected clean pose (-12, -8) on prediction re-enable, got (${afterToggle.x}, ${afterToggle.z})`,
  )

  // Simulate disconnect + reconnect: opening new socket must NOT transmit pre-Welcome InputFrames.
  ws.emitClose()
  engine.connect()
  const ws2 = MockWebSocket.instances[1]
  ws2.emitOpen()
  ws2.sent.length = 0 // clear initial NetConfig frame
  engine.update(1 / 60, 2000, INPUT_RIGHT, 0)
  const preWelcomeInputs = ws2.sent.filter((b) => new DataView(b).getUint8(0) === MSG_INPUT)
  assert.equal(preWelcomeInputs.length, 0, 'must not send InputFrames on reconnected socket before MSG_WELCOME')
})

test('entity interpolation clamps to oldest snapshot pair instead of jumping forward when renderTime precedes buffer', async () => {
  MockWebSocket.instances.length = 0
  const sim = await WasmSim.load('/sim.wasm')
  const engine = new NetcodeEngine(sim, 'interp-room')
  engine.config.snapshotHz = 10 // interpDelayMs = 165ms

  engine.handleMessage(encodeWelcomePacket(1, 1), 1000)
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 10,
      ackSeq: 0,
      entities: [{ id: 1000, flags: 1, x: -4.0, z: 0 }],
    }),
    1000,
  )
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 12,
      ackSeq: 0,
      entities: [{ id: 1000, flags: 1, x: -2.0, z: 0 }],
    }),
    1033,
  )
  engine.handleMessage(
    encodeSnapshotPacket({
      serverTick: 14,
      ackSeq: 0,
      entities: [{ id: 1000, flags: 1, x: 0.0, z: 0 }],
    }),
    1066,
  )

  // At now=1100ms, renderTime = 1100 - 165 = 935ms < snapshots[0].receivedAt (1000ms).
  // Remote bot must hold at snapshots[0].x (-4.0), NOT jump forward to snapshots[1].x (-2.0) and snap backward later.
  engine.update(0.004, 1100, 0, 0)
  const botEarly = engine.renderCrafts.find((c) => c.id === 1000)
  assert.ok(botEarly, 'expected remote bot in renderCrafts')
  assert.equal(botEarly.x, -4.0, `expected bot to clamp at oldest snapshot x=-4.0, got x=${botEarly.x}`)

  // When renderTime reaches midpoint of [1000, 1033] (now = 1016.5 + 165 = 1181.5), bot advances smoothly to -3.0.
  engine.update(0.004, 1181.5, 0, 0)
  const botMid = engine.renderCrafts.find((c) => c.id === 1000)
  assert.ok(botMid && Math.abs(botMid.x - -3.0) < 1e-4, `expected midpoint x=-3.0, got x=${botMid?.x}`)
})
