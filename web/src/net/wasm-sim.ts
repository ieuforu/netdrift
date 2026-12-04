interface SimExports {
  memory: WebAssembly.Memory
  getStatePtr(): number
  getReplayMasksPtr(): number
  getReplayYawsPtr(): number
  getArenaHalf(): number
  getCraftRadius(): number
  getPillarRadius(): number
  resetCraft(
    x: number,
    z: number,
    vx: number,
    vz: number,
    yaw: number,
    boostCd: number,
    boostTimer: number,
  ): void
  stepCraft(mask: number, aimYaw: number): void
  replayBatch(count: number): void
}

export class WasmSim {
  readonly state: Float32Array
  readonly replayMasks: Uint8Array
  readonly replayYaws: Float32Array
  readonly arenaHalf: number
  readonly craftRadius: number
  readonly pillarRadius: number
  readonly binaryBytes: number
  lastBatchUs = 0

  private readonly exports: SimExports

  private constructor(exports: SimExports, binaryBytes: number) {
    this.exports = exports
    this.binaryBytes = binaryBytes
    this.state = new Float32Array(exports.memory.buffer, exports.getStatePtr(), 7)
    this.replayMasks = new Uint8Array(exports.memory.buffer, exports.getReplayMasksPtr(), 256)
    this.replayYaws = new Float32Array(exports.memory.buffer, exports.getReplayYawsPtr(), 256)
    this.arenaHalf = exports.getArenaHalf()
    this.craftRadius = exports.getCraftRadius()
    this.pillarRadius = exports.getPillarRadius()
  }

  static async load(url = '/sim.wasm'): Promise<WasmSim> {
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`Failed to fetch ${url}: ${response.status}`)
    }
    const bytes = await response.arrayBuffer()
    const { instance } = await WebAssembly.instantiate(bytes)
    return new WasmSim(instance.exports as unknown as SimExports, bytes.byteLength)
  }

  reset(
    x: number,
    z: number,
    vx: number,
    vz: number,
    yaw: number,
    boostCd: number,
    boostTimer: number,
  ): void {
    this.exports.resetCraft(x, z, vx, vz, yaw, boostCd, boostTimer)
  }

  step(mask: number, aimYaw: number): void {
    this.exports.stepCraft(mask, aimYaw)
  }

  replay(count: number): void {
    const t0 = performance.now()
    this.exports.replayBatch(count)
    this.lastBatchUs = (performance.now() - t0) * 1000
  }
}
