export const MSG_INPUT = 0x01
export const MSG_NET_CONFIG = 0x02
export const MSG_WELCOME = 0x10
export const MSG_SNAPSHOT = 0x11

export const INPUT_UP = 1 << 0
export const INPUT_DOWN = 1 << 1
export const INPUT_LEFT = 1 << 2
export const INPUT_RIGHT = 1 << 3
export const INPUT_BOOST = 1 << 4
export const INPUT_FIRE = 1 << 5

export const ENTITY_FLAG_BOT = 1 << 0
export const ENTITY_FLAG_BOOSTING = 1 << 1
export const ENTITY_FLAG_HIT_FLASH = 1 << 2
export const ENTITY_FLAG_SHIELDED = 1 << 3
export const ENTITY_FLAG_HIT_CONFIRM = 1 << 4

export const NET_FLAG_LAG_COMP = 1 << 0

export const INPUT_FRAME_SIZE = 14
export const NET_CONFIG_FRAME_SIZE = 9
export const SNAPSHOT_HEADER_SIZE = 17
export const ENTITY_RECORD_SIZE = 34
export const PULSE_RECORD_SIZE = 14

export interface NetConfig {
  latencyMs: number
  jitterMs: number
  lossPct: number
  snapshotHz: 10 | 20 | 30 | 60
  botCount: number
  lagComp: boolean
}

export interface WelcomeFrame {
  playerId: number
  simHz: number
  snapshotHz: number
  arenaHalf: number
  serverTick: number
  roomPeers: number
}

export interface EntityState {
  id: number
  flags: number
  score: number
  hp: number
  colorIdx: number
  x: number
  z: number
  vx: number
  vz: number
  yaw: number
  boostCd: number
  boostTimer: number
}

export interface PulseState {
  id: number
  ownerId: number
  x: number
  z: number
  yaw: number
}

export interface SnapshotFrame {
  receivedAt: number
  serverTick: number
  ackSeq: number
  echoClientTimeMs: number
  serverStepUs: number
  byteLength: number
  entities: EntityState[]
  pulses: PulseState[]
}

// Reusable zero-allocation outbound scratch buffers
const inputBuf = new ArrayBuffer(INPUT_FRAME_SIZE)
const inputView = new DataView(inputBuf)
const configBuf = new ArrayBuffer(NET_CONFIG_FRAME_SIZE)
const configView = new DataView(configBuf)

export function encodeInput(seq: number, mask: number, aimYaw: number, clientTimeMs: number): ArrayBuffer {
  inputView.setUint8(0, MSG_INPUT)
  inputView.setUint32(1, seq >>> 0, false)
  inputView.setUint8(5, mask & 0xff)
  inputView.setFloat32(6, aimYaw, false)
  inputView.setUint32(10, clientTimeMs >>> 0, false)
  return inputBuf
}

export function encodeNetConfig(cfg: NetConfig): ArrayBuffer {
  configView.setUint8(0, MSG_NET_CONFIG)
  configView.setUint16(1, Math.max(0, Math.min(500, Math.round(cfg.latencyMs))), false)
  configView.setUint16(3, Math.max(0, Math.min(150, Math.round(cfg.jitterMs))), false)
  configView.setUint8(5, Math.max(0, Math.min(35, Math.round(cfg.lossPct))))
  configView.setUint8(6, cfg.snapshotHz)
  configView.setUint8(7, Math.max(0, Math.min(6, Math.round(cfg.botCount))))
  configView.setUint8(8, cfg.lagComp ? NET_FLAG_LAG_COMP : 0)
  return configBuf
}

export function decodeWelcome(buf: ArrayBuffer): WelcomeFrame {
  const view = new DataView(buf)
  return {
    playerId: view.getUint16(1, false),
    simHz: view.getUint8(3),
    snapshotHz: view.getUint8(4),
    arenaHalf: view.getFloat32(5, false),
    serverTick: view.getUint32(9, false),
    roomPeers: view.getUint16(13, false),
  }
}

const TWO_PI = Math.PI * 2

export function decodeSnapshot(buf: ArrayBuffer, receivedAt: number): SnapshotFrame {
  const view = new DataView(buf)
  const serverTick = view.getUint32(1, false)
  const ackSeq = view.getUint32(5, false)
  const echoClientTimeMs = view.getUint32(9, false)
  const serverStepUs = view.getUint16(13, false)
  const nEnt = view.getUint8(15)
  const nPul = view.getUint8(16)

  const entities: EntityState[] = new Array(nEnt)
  let off = SNAPSHOT_HEADER_SIZE
  for (let i = 0; i < nEnt; i++) {
    entities[i] = {
      id: view.getUint16(off, false),
      flags: view.getUint8(off + 2),
      score: view.getUint8(off + 3),
      hp: view.getUint8(off + 4),
      colorIdx: view.getUint8(off + 5),
      x: view.getFloat32(off + 6, false),
      z: view.getFloat32(off + 10, false),
      vx: view.getFloat32(off + 14, false),
      vz: view.getFloat32(off + 18, false),
      yaw: view.getFloat32(off + 22, false),
      boostCd: view.getFloat32(off + 26, false),
      boostTimer: view.getFloat32(off + 30, false),
    }
    off += ENTITY_RECORD_SIZE
  }

  const pulses: PulseState[] = new Array(nPul)
  for (let i = 0; i < nPul; i++) {
    pulses[i] = {
      id: view.getUint16(off, false),
      ownerId: view.getUint16(off + 2, false),
      x: view.getFloat32(off + 4, false),
      z: view.getFloat32(off + 8, false),
      yaw: (view.getUint16(off + 12, false) / 65535) * TWO_PI,
    }
    off += PULSE_RECORD_SIZE
  }

  return {
    receivedAt,
    serverTick,
    ackSeq,
    echoClientTimeMs,
    serverStepUs,
    byteLength: buf.byteLength,
    entities,
    pulses,
  }
}
