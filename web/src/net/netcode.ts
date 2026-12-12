import {
  decodeSnapshot,
  decodeWelcome,
  encodeInput,
  encodeNetConfig,
  INPUT_FRAME_SIZE,
  MSG_SNAPSHOT,
  MSG_WELCOME,
  SNAPSHOT_HEADER_SIZE,
  type EntityState,
  type NetConfig,
  type PulseState,
  type SnapshotFrame,
} from './protocol'
import { WasmSim } from './wasm-sim'

export interface NetcodeToggles {
  prediction: boolean
  reconciliation: boolean
  interpolation: boolean
  showGhost: boolean
}

export interface RenderCraft {
  id: number
  isLocal: boolean
  isBot: boolean
  colorIdx: number
  score: number
  hp: number
  flags: number
  x: number
  z: number
  vx: number
  vz: number
  yaw: number
  boostCd: number
  boostTimer: number
}

export interface GhostState {
  active: boolean
  x: number
  z: number
  yaw: number
  driftMeters: number
}

export interface Telemetry {
  connected: boolean
  room: string
  playerId: number
  peerCount: number
  rttMs: number
  serverStepUs: number
  wasmBytes: number
  wasmReplayUs: number
  replayedTicks: number
  pendingInputs: number
  driftMeters: number
  rxBps: number
  txBps: number
  lastPacketBytes: number
  snapshotHzActual: number
  serverTick: number
}

interface PendingInput {
  seq: number
  mask: number
  aimYaw: number
}

const SIM_DT = 1 / 60
const MAX_SNAPSHOTS = 36

function lerpAngle(a: number, b: number, t: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI
  if (diff < -Math.PI) diff += Math.PI * 2
  return a + diff * t
}

function isTickOlderOrEqual(tick: number, ref: number): boolean {
  return tick === ref || ((tick - ref) | 0) < 0
}

export class NetcodeEngine {
  readonly sim: WasmSim
  readonly room: string
  config: NetConfig = {
    latencyMs: 0,
    jitterMs: 0,
    lossPct: 0,
    snapshotHz: 60,
    botCount: 3,
    lagComp: true,
  }
  toggles: NetcodeToggles = {
    prediction: true,
    reconciliation: true,
    interpolation: true,
    showGhost: true,
  }

  readonly telemetry: Telemetry
  readonly ghost: GhostState = { active: false, x: 0, z: 0, yaw: 0, driftMeters: 0 }

  private ws: WebSocket | null = null
  private reconnectTimer = 0
  private destroyed = false
  private playerId = 0
  private hasAck = false
  private hasRttAck = false
  private lastRttAckSeq = 0
  private lastServerTick = 0
  private hasSnapshot = false
  private nextSeq = 1
  private simAccumulator = 0
  private pending: PendingInput[] = []
  private snapshots: SnapshotFrame[] = []

  // Local state interpolation between 60Hz sim ticks
  private prevX = 0
  private prevZ = 0
  private prevYaw = 0
  private initializedLocal = false
  private smoothErrX = 0
  private smoothErrZ = 0
  private localScore = 0
  private localHp = 3
  private localColorIdx = 0
  private localFlags = 0
  private localAlive = false

  // Raw latest server state for local player (used when prediction is OFF & for Ghost)
  private serverLocal: EntityState | null = null

  // Bandwidth & tick rate rolling counters
  private rxBytesWindow = 0
  private txBytesWindow = 0
  private snapCountWindow = 0
  private lastStatsTime = performance.now()

  // Reusable render output arrays
  readonly renderCrafts: RenderCraft[] = []
  renderPulses: PulseState[] = []

  constructor(sim: WasmSim, room: string) {
    this.sim = sim
    this.room = room
    this.telemetry = {
      connected: false,
      room,
      playerId: 0,
      peerCount: 0,
      rttMs: 0,
      serverStepUs: 0,
      wasmBytes: sim.binaryBytes,
      wasmReplayUs: 0,
      replayedTicks: 0,
      pendingInputs: 0,
      driftMeters: 0,
      rxBps: 0,
      txBps: 0,
      lastPacketBytes: 0,
      snapshotHzActual: 0,
      serverTick: 0,
    }
  }

  connect(): void {
    if (this.destroyed) return
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/ws?room=${encodeURIComponent(this.room)}`
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return
      this.telemetry.connected = true
      this.sendNetConfig()
    })

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws || !(event.data instanceof ArrayBuffer)) return
      this.handleMessage(event.data, performance.now())
    })

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return
      this.telemetry.connected = false
      this.ws = null
      this.playerId = 0
      this.hasAck = false
      this.hasRttAck = false
      this.localAlive = false
      this.initializedLocal = false
      this.serverLocal = null
      this.ghost.active = false
      this.pending.length = 0
      this.telemetry.pendingInputs = 0
      if (!this.destroyed) {
        this.reconnectTimer = window.setTimeout(() => this.connect(), 1000)
      }
    })
  }

  destroy(): void {
    this.destroyed = true
    window.clearTimeout(this.reconnectTimer)
    this.ws?.close()
    this.ws = null
  }

  sendNetConfig(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const payload = encodeNetConfig(this.config)
    this.ws.send(payload)
    this.txBytesWindow += payload.byteLength
  }

  private handleMessage(buf: ArrayBuffer, now: number): void {
    if (buf.byteLength === 0) return
    const view = new DataView(buf)
    const type = view.getUint8(0)
    this.rxBytesWindow += buf.byteLength

    if (type === MSG_WELCOME) {
      const welcome = decodeWelcome(buf)
      this.playerId = welcome.playerId
      this.hasAck = false
      this.hasRttAck = false
      this.lastRttAckSeq = 0
      this.lastServerTick = 0
      this.hasSnapshot = false
      this.nextSeq = 1
      this.localAlive = false
      this.serverLocal = null
      this.ghost.active = false
      this.telemetry.playerId = welcome.playerId
      this.telemetry.peerCount = welcome.roomPeers
      this.pending.length = 0
      this.telemetry.pendingInputs = 0
      this.snapshots.length = 0
      this.initializedLocal = false
      return
    }

    if (type === MSG_SNAPSHOT) {
      if (buf.byteLength < SNAPSHOT_HEADER_SIZE) return
      const serverTick = view.getUint32(1, false)
      if (this.hasSnapshot && isTickOlderOrEqual(serverTick, this.lastServerTick)) {
        return
      }
      const snap = decodeSnapshot(buf, now)
      this.hasSnapshot = true
      this.lastServerTick = snap.serverTick
      this.snapCountWindow++
      this.telemetry.lastPacketBytes = snap.byteLength
      this.telemetry.serverStepUs = snap.serverStepUs
      this.telemetry.serverTick = snap.serverTick

      if (!this.hasAck && (snap.ackSeq !== 0 || snap.echoClientTimeMs !== 0)) {
        this.hasAck = true
      }

      if (
        this.hasAck &&
        snap.echoClientTimeMs > 0 &&
        (!this.hasRttAck || !isTickOlderOrEqual(snap.ackSeq, this.lastRttAckSeq))
      ) {
        this.hasRttAck = true
        this.lastRttAckSeq = snap.ackSeq
        const sampleRtt = Math.max(0, ((Math.round(now) >>> 0) - snap.echoClientTimeMs) | 0)
        if (sampleRtt < 2000) {
          this.telemetry.rttMs =
            this.telemetry.rttMs === 0 ? sampleRtt : this.telemetry.rttMs * 0.75 + sampleRtt * 0.25
        }
      }

      this.snapshots.push(snap)
      if (this.snapshots.length > MAX_SNAPSHOTS) {
        this.snapshots.shift()
      }

      let humans = 0
      let localEnt: EntityState | null = null
      for (const e of snap.entities) {
        if ((e.flags & 1) === 0) humans++
        if (e.id === this.playerId) localEnt = e
      }
      this.telemetry.peerCount = Math.max(1, humans)

      this.prunePending(snap.ackSeq)

      if (localEnt) {
        this.localAlive = true
        this.localScore = localEnt.score
        this.localHp = localEnt.hp
        this.localColorIdx = localEnt.colorIdx
        this.localFlags = localEnt.flags
        this.serverLocal = localEnt
        this.reconcileLocal(localEnt)
      } else {
        this.localAlive = false
        this.initializedLocal = false
        this.serverLocal = null
        this.ghost.active = false
        this.smoothErrX = 0
        this.smoothErrZ = 0
      }
    }
  }

  private prunePending(ackSeq: number): void {
    if (this.hasAck) {
      let drop = 0
      while (drop < this.pending.length && isTickOlderOrEqual(this.pending[drop].seq, ackSeq)) {
        drop++
      }
      if (drop > 0) {
        this.pending.splice(0, drop)
      }
    }
    this.telemetry.pendingInputs = this.pending.length
  }

  private replayPending(): number {
    const count = Math.min(this.pending.length, 256)
    for (let i = 0; i < count; i++) {
      this.sim.replayMasks[i] = this.pending[i].mask
      this.sim.replayYaws[i] = this.pending[i].aimYaw
    }
    if (count > 0) {
      this.sim.replay(count)
      this.telemetry.wasmReplayUs = this.sim.lastBatchUs
    }
    return count
  }

  private reconcileLocal(serverEnt: EntityState): void {
    if (!this.initializedLocal) {
      this.sim.reset(
        serverEnt.x,
        serverEnt.z,
        serverEnt.vx,
        serverEnt.vz,
        serverEnt.yaw,
        serverEnt.boostCd,
        serverEnt.boostTimer,
      )
      this.telemetry.replayedTicks = this.toggles.prediction ? this.replayPending() : 0
      this.prevX = this.sim.state[0]
      this.prevZ = this.sim.state[1]
      this.prevYaw = this.sim.state[4]
      this.smoothErrX = 0
      this.smoothErrZ = 0
      this.initializedLocal = true
      return
    }

    if (!this.toggles.prediction) {
      this.sim.reset(
        serverEnt.x,
        serverEnt.z,
        serverEnt.vx,
        serverEnt.vz,
        serverEnt.yaw,
        serverEnt.boostCd,
        serverEnt.boostTimer,
      )
      this.prevX = serverEnt.x
      this.prevZ = serverEnt.z
      this.prevYaw = serverEnt.yaw
      this.smoothErrX = 0
      this.smoothErrZ = 0
      this.telemetry.replayedTicks = 0
      return
    }

    if (!this.toggles.reconciliation) {
      this.telemetry.replayedTicks = 0
      return
    }

    // Save current predicted pose before rewinding
    const beforeX = this.sim.state[0]
    const beforeZ = this.sim.state[1]

    // Rewind WASM kernel to authoritative server truth
    this.sim.reset(
      serverEnt.x,
      serverEnt.z,
      serverEnt.vx,
      serverEnt.vz,
      serverEnt.yaw,
      serverEnt.boostCd,
      serverEnt.boostTimer,
    )

    // Replay all unacknowledged inputs in ONE Zig WASM batch call!
    this.telemetry.replayedTicks = this.replayPending()

    const afterX = this.sim.state[0]
    const afterZ = this.sim.state[1]
    const errX = beforeX - afterX
    const errZ = beforeZ - afterZ
    const errDist = Math.hypot(errX, errZ)

    if (errDist > 4.5) {
      // Teleport / respawn: snap cleanly without visual rubberband
      this.smoothErrX = 0
      this.smoothErrZ = 0
      this.prevX = afterX
      this.prevZ = afterZ
    } else if (errDist > 0.005) {
      this.smoothErrX += errX
      this.smoothErrZ += errZ
    }
  }

  /**
   * Advances local 60Hz fixed-timestep input + WASM prediction and builds
   * interpolated render state for the Three.js scene at arbitrary display FPS.
   */
  update(frameDt: number, now: number, inputMask: number, aimYaw: number): void {
    const clampedDt = Math.min(frameDt, 0.1)
    this.simAccumulator += clampedDt

    // Decay visual reconciliation smoothing smoothly
    const decay = Math.exp(-16 * clampedDt)
    this.smoothErrX *= decay
    this.smoothErrZ *= decay
    if (Math.abs(this.smoothErrX) < 0.001) this.smoothErrX = 0
    if (Math.abs(this.smoothErrZ) < 0.001) this.smoothErrZ = 0

    let steps = 0
    while (this.simAccumulator >= SIM_DT && steps < 4) {
      this.simAccumulator -= SIM_DT
      steps++

      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.playerId > 0) {
        const seq = this.nextSeq
        this.nextSeq = (this.nextSeq + 1) >>> 0
        const clientTimeMs = Math.round(now) >>> 0
        const frame = encodeInput(seq, inputMask, aimYaw, clientTimeMs)
        this.ws.send(frame)
        this.txBytesWindow += INPUT_FRAME_SIZE

        this.pending.push({ seq, mask: inputMask, aimYaw })
        if (this.pending.length > 240) {
          this.pending.shift()
        }

        if (this.toggles.prediction && this.initializedLocal && this.localAlive) {
          this.prevX = this.sim.state[0]
          this.prevZ = this.sim.state[1]
          this.prevYaw = this.sim.state[4]
          this.sim.step(inputMask, aimYaw)
        }
      }
    }
    this.telemetry.pendingInputs = this.pending.length

    // Update rolling 500ms telemetry rates
    const statsElapsed = now - this.lastStatsTime
    if (statsElapsed >= 500) {
      const sec = statsElapsed / 1000
      this.telemetry.rxBps = Math.round(this.rxBytesWindow / sec)
      this.telemetry.txBps = Math.round(this.txBytesWindow / sec)
      this.telemetry.snapshotHzActual = Math.round(this.snapCountWindow / sec)
      this.rxBytesWindow = 0
      this.txBytesWindow = 0
      this.snapCountWindow = 0
      this.lastStatsTime = now
    }

    this.buildRenderState(now, aimYaw)
  }

  private buildRenderState(now: number, aimYaw: number): void {
    this.renderCrafts.length = 0
    this.renderPulses = []

    const latest = this.snapshots.length > 0 ? this.snapshots[this.snapshots.length - 1] : null
    if (!latest) {
      this.ghost.active = false
      return
    }

    // 1. Local player craft (predicted via Zig WASM or raw server snapshot)
    const alpha = Math.max(0, Math.min(1, this.simAccumulator / SIM_DT))
    let localRenderX = 0
    let localRenderZ = 0

    if (this.localAlive && this.initializedLocal) {
      if (this.toggles.prediction) {
        localRenderX = this.prevX + (this.sim.state[0] - this.prevX) * alpha + this.smoothErrX
        localRenderZ = this.prevZ + (this.sim.state[1] - this.prevZ) * alpha + this.smoothErrZ
        this.renderCrafts.push({
          id: this.playerId,
          isLocal: true,
          isBot: false,
          colorIdx: this.localColorIdx,
          score: this.localScore,
          hp: this.localHp,
          flags: this.localFlags | (this.sim.state[6] > 0 ? 2 : 0),
          x: localRenderX,
          z: localRenderZ,
          vx: this.sim.state[2],
          vz: this.sim.state[3],
          yaw: lerpAngle(this.prevYaw, aimYaw, 0.5),
          boostCd: this.sim.state[5],
          boostTimer: this.sim.state[6],
        })
      } else if (this.serverLocal) {
        localRenderX = this.serverLocal.x
        localRenderZ = this.serverLocal.z
        this.renderCrafts.push({
          id: this.playerId,
          isLocal: true,
          isBot: false,
          colorIdx: this.serverLocal.colorIdx,
          score: this.serverLocal.score,
          hp: this.serverLocal.hp,
          flags: this.serverLocal.flags,
          x: this.serverLocal.x,
          z: this.serverLocal.z,
          vx: this.serverLocal.vx,
          vz: this.serverLocal.vz,
          yaw: this.serverLocal.yaw,
          boostCd: this.serverLocal.boostCd,
          boostTimer: this.serverLocal.boostTimer,
        })
      }

      // Compute Server Ghost & visible Drift Error
      if (this.serverLocal) {
        const drift = Math.hypot(localRenderX - this.serverLocal.x, localRenderZ - this.serverLocal.z)
        this.ghost.active = this.toggles.showGhost
        this.ghost.x = this.serverLocal.x
        this.ghost.z = this.serverLocal.z
        this.ghost.yaw = this.serverLocal.yaw
        this.ghost.driftMeters = drift
        this.telemetry.driftMeters = drift
      }
    } else {
      this.ghost.active = false
      this.telemetry.driftMeters = 0
    }

    // 2. Remote entities (peers & bots): Entity Interpolation vs raw latest snapshot
    const interpDelayMs = Math.max((1000 / this.config.snapshotHz) * 1.65, 34)
    const renderTime = now - interpDelayMs

    let older: SnapshotFrame | null = null
    let newer: SnapshotFrame | null = null
    if (this.toggles.interpolation && this.snapshots.length >= 2) {
      for (let i = this.snapshots.length - 1; i >= 1; i--) {
        if (this.snapshots[i - 1].receivedAt <= renderTime && this.snapshots[i].receivedAt >= renderTime) {
          older = this.snapshots[i - 1]
          newer = this.snapshots[i]
          break
        }
      }
      if (!older || !newer) {
        if (renderTime < this.snapshots[0].receivedAt) {
          older = this.snapshots[0]
          newer = this.snapshots[1]
        } else {
          older = this.snapshots[this.snapshots.length - 2]
          newer = this.snapshots[this.snapshots.length - 1]
        }
      }
    }

    if (older && newer) {
      const span = Math.max(1, newer.receivedAt - older.receivedAt)
      const t = Math.max(0, Math.min(1.25, (renderTime - older.receivedAt) / span))
      const oldMap = new Map<number, EntityState>()
      for (const e of older.entities) oldMap.set(e.id, e)

      for (const ne of newer.entities) {
        if (ne.id === this.playerId) continue
        const oe = oldMap.get(ne.id)
        if (oe && Math.hypot(ne.x - oe.x, ne.z - oe.z) < 8) {
          this.renderCrafts.push({
            id: ne.id,
            isLocal: false,
            isBot: (ne.flags & 1) !== 0,
            colorIdx: ne.colorIdx,
            score: ne.score,
            hp: ne.hp,
            flags: ne.flags,
            x: oe.x + (ne.x - oe.x) * t,
            z: oe.z + (ne.z - oe.z) * t,
            vx: ne.vx,
            vz: ne.vz,
            yaw: lerpAngle(oe.yaw, ne.yaw, Math.min(1, t)),
            boostCd: ne.boostCd,
            boostTimer: ne.boostTimer,
          })
        } else {
          this.renderCrafts.push({
            id: ne.id,
            isLocal: false,
            isBot: (ne.flags & 1) !== 0,
            colorIdx: ne.colorIdx,
            score: ne.score,
            hp: ne.hp,
            flags: ne.flags,
            x: ne.x,
            z: ne.z,
            vx: ne.vx,
            vz: ne.vz,
            yaw: ne.yaw,
            boostCd: ne.boostCd,
            boostTimer: ne.boostTimer,
          })
        }
      }

      // Interpolate plasma pulses cleanly as well
      const oldPulses = new Map<number, PulseState>()
      for (const p of older.pulses) oldPulses.set(p.id, p)
      this.renderPulses = newer.pulses.map((np) => {
        const op = oldPulses.get(np.id)
        if (!op) return np
        return {
          id: np.id,
          ownerId: np.ownerId,
          x: op.x + (np.x - op.x) * t,
          z: op.z + (np.z - op.z) * t,
          yaw: np.yaw,
        }
      })
    } else {
      for (const e of latest.entities) {
        if (e.id === this.playerId) continue
        this.renderCrafts.push({
          id: e.id,
          isLocal: false,
          isBot: (e.flags & 1) !== 0,
          colorIdx: e.colorIdx,
          score: e.score,
          hp: e.hp,
          flags: e.flags,
          x: e.x,
          z: e.z,
          vx: e.vx,
          vz: e.vz,
          yaw: e.yaw,
          boostCd: e.boostCd,
          boostTimer: e.boostTimer,
        })
      }
      this.renderPulses = latest.pulses
    }
  }
}
