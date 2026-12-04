import './style.css'
import { NetcodeEngine } from './net/netcode'
import { INPUT_BOOST, INPUT_DOWN, INPUT_FIRE, INPUT_LEFT, INPUT_RIGHT, INPUT_UP } from './net/protocol'
import { WasmSim } from './net/wasm-sim'
import { ArenaScene } from './render/arena-scene'
import { NetcodeHud } from './ui/hud'

function getRoomFromUrl(): string {
  const params = new URLSearchParams(window.location.search)
  const raw = (params.get('room') ?? 'lobby').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24)
  return raw || 'lobby'
}

async function boot() {
  const canvas = document.getElementById('arena-canvas') as HTMLCanvasElement
  const sim = await WasmSim.load('/sim.wasm')
  const room = getRoomFromUrl()
  const engine = new NetcodeEngine(sim, room)
  const scene = new ArenaScene(canvas, sim.arenaHalf, sim.pillarRadius)
  const hud = new NetcodeHud(engine, (pixel) => {
    scene.pixelMode = pixel
  })

  const keys = new Set<string>()
  let mouseFire = false

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
    keys.add(e.code)
    if (e.code === 'Space') e.preventDefault()
  })
  window.addEventListener('keyup', (e) => {
    keys.delete(e.code)
  })
  window.addEventListener('blur', () => {
    keys.clear()
    mouseFire = false
  })

  canvas.addEventListener('pointermove', (e) => {
    scene.setPointer(e.clientX, e.clientY)
  })
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button === 0) {
      scene.setPointer(e.clientX, e.clientY)
      mouseFire = true
    }
  })
  window.addEventListener('pointerup', (e) => {
    if (e.button === 0) mouseFire = false
  })
  window.addEventListener('resize', () => {
    scene.resize(window.innerWidth, window.innerHeight)
  })

  engine.connect()

  let lastFrame = performance.now()
  let fpsEma = 60

  const sampleMask = (): number => {
    let m = 0
    if (keys.has('KeyW') || keys.has('ArrowUp')) m |= INPUT_UP
    if (keys.has('KeyS') || keys.has('ArrowDown')) m |= INPUT_DOWN
    if (keys.has('KeyA') || keys.has('ArrowLeft')) m |= INPUT_LEFT
    if (keys.has('KeyD') || keys.has('ArrowRight')) m |= INPUT_RIGHT
    if (keys.has('ShiftLeft') || keys.has('ShiftRight')) m |= INPUT_BOOST
    if (mouseFire || keys.has('Space')) m |= INPUT_FIRE
    return m
  }

  const loop = (now: number) => {
    const dt = Math.max(0.0005, Math.min(0.1, (now - lastFrame) / 1000))
    lastFrame = now
    fpsEma = fpsEma * 0.9 + (1 / dt) * 0.1

    const localOriginX = engine.sim.state[0]
    const localOriginZ = engine.sim.state[1]
    const aimYaw = scene.computeAimYaw(localOriginX, localOriginZ)

    engine.update(dt, now, sampleMask(), aimYaw)
    scene.render(dt, now / 1000, engine.renderCrafts, engine.renderPulses, engine.ghost)

    const localCraft = engine.renderCrafts.find((c) => c.isLocal) ?? null
    hud.update(now, fpsEma, scene.drawCalls, localCraft)

    requestAnimationFrame(loop)
  }

  requestAnimationFrame(loop)
}

void boot()
