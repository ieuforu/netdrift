import type { NetcodeEngine, RenderCraft } from '../net/netcode'
import type { NetConfig } from '../net/protocol'

interface Preset {
  latencyMs: number
  jitterMs: number
  lossPct: number
  snapshotHz: 10 | 20 | 30 | 60
}

const PRESETS: Record<string, Preset> = {
  lan: { latencyMs: 0, jitterMs: 0, lossPct: 0, snapshotHz: 60 },
  fiber: { latencyMs: 45, jitterMs: 10, lossPct: 0, snapshotHz: 30 },
  ocean: { latencyMs: 160, jitterMs: 25, lossPct: 2, snapshotHz: 20 },
  wifi: { latencyMs: 140, jitterMs: 50, lossPct: 15, snapshotHz: 20 },
}

const SPARK_LEN = 72

export class NetcodeHud {
  private readonly engine: NetcodeEngine
  private readonly connPill = document.getElementById('conn-pill')!
  private readonly connText = document.getElementById('conn-text')!
  private readonly scoreEl = document.getElementById('hud-score')!
  private readonly hpPips = [...document.querySelectorAll('#hud-hp i')]
  private readonly peersEl = document.getElementById('hud-peers')!
  private readonly wasmBadge = document.getElementById('wasm-badge')!
  private readonly respawnBanner = document.getElementById('respawn-banner')!
  private readonly damageVignette = document.getElementById('damage-vignette')!
  private lastLocalHp = 5
  private vignetteTimer = 0

  private readonly sliderLatency = document.getElementById('slider-latency') as HTMLInputElement
  private readonly sliderJitter = document.getElementById('slider-jitter') as HTMLInputElement
  private readonly sliderLoss = document.getElementById('slider-loss') as HTMLInputElement
  private readonly sliderBots = document.getElementById('slider-bots') as HTMLInputElement

  private readonly valLatency = document.getElementById('val-latency') as HTMLOutputElement
  private readonly valJitter = document.getElementById('val-jitter') as HTMLOutputElement
  private readonly valLoss = document.getElementById('val-loss') as HTMLOutputElement
  private readonly valBots = document.getElementById('val-bots') as HTMLOutputElement

  private readonly tickBtns = [...document.querySelectorAll<HTMLButtonElement>('.tick-btn')]
  private readonly presetBtns = [...document.querySelectorAll<HTMLButtonElement>('.preset-btn')]

  private readonly togPrediction = document.getElementById('tog-prediction') as HTMLInputElement
  private readonly togReconcile = document.getElementById('tog-reconcile') as HTMLInputElement
  private readonly togInterp = document.getElementById('tog-interp') as HTMLInputElement
  private readonly togLagComp = document.getElementById('tog-lagcomp') as HTMLInputElement
  private readonly togGhost = document.getElementById('tog-ghost') as HTMLInputElement
  private readonly togPixel = document.getElementById('tog-pixel') as HTMLInputElement
  private readonly onPixelToggle?: (enabled: boolean) => void

  private readonly tFps = document.getElementById('t-fps')!
  private readonly tRtt = document.getElementById('t-rtt')!
  private readonly tDrift = document.getElementById('t-drift')!
  private readonly tDraws = document.getElementById('t-draws')!
  private readonly tServerUs = document.getElementById('t-server-us')!
  private readonly tReplay = document.getElementById('t-replay')!
  private readonly tPkt = document.getElementById('t-pkt')!
  private readonly tBw = document.getElementById('t-bw')!

  private readonly sparkCanvas = document.getElementById('sparkline') as HTMLCanvasElement
  private readonly sparkCtx = this.sparkCanvas.getContext('2d')!
  private readonly driftHistory = new Float32Array(SPARK_LEN)
  private readonly rttHistory = new Float32Array(SPARK_LEN)
  private historyCursor = 0

  private lastHudUpdate = 0

  constructor(engine: NetcodeEngine, onPixelToggle?: (enabled: boolean) => void) {
    this.engine = engine
    this.onPixelToggle = onPixelToggle

    // Room invite link + accessible copy-button (Invoker Commands + fallback)
    const roomLinkEl = document.getElementById('room-link')!
    const roomLabelEl = document.getElementById('room-label')!
    const inviteUrl = new URL(window.location.href)
    inviteUrl.searchParams.set('room', engine.room)
    roomLinkEl.textContent = inviteUrl.toString()
    roomLabelEl.textContent = `ROOM: ${engine.room}`
    this.wasmBadge.textContent = `WASM ${(engine.sim.binaryBytes / 1024).toFixed(1)} KB`

    this.setupCopyButton()
    this.setupCollapseButton()
    this.setupControls()
  }

  private setupCopyButton(): void {
    const timers = new WeakMap<HTMLElement, number>()
    let lastMsg = ''

    const report = (button: HTMLElement, ok: boolean) => {
      const tip = button.nextElementSibling
      window.clearTimeout(timers.get(button))
      button.removeAttribute('data-copied')
      button.removeAttribute('data-failed')
      let msg = ok ? 'Room link copied' : 'Copy failed'
      if (msg === lastMsg) msg += '\u00A0'
      lastMsg = msg
      if (tip) tip.textContent = ''
      void button.offsetWidth
      button.setAttribute(ok ? 'data-copied' : 'data-failed', '')
      requestAnimationFrame(() => {
        if (tip) tip.textContent = msg
      })
      timers.set(
        button,
        window.setTimeout(() => {
          button.removeAttribute('data-copied')
          button.removeAttribute('data-failed')
          if (tip) tip.textContent = ''
        }, 1800),
      )
    }

    const copy = async (button: HTMLElement, target: HTMLElement) => {
      const text = target.textContent?.trim() ?? ''
      if (!text) return
      try {
        await navigator.clipboard.writeText(text)
        report(button, true)
      } catch {
        report(button, false)
      }
    }

    if ('CommandEvent' in window) {
      document.addEventListener(
        'command',
        (event) => {
          const cmdEvent = event as Event & { command?: string; source?: HTMLElement }
          if (cmdEvent.command === '--copy' && cmdEvent.source && event.target instanceof HTMLElement) {
            void copy(cmdEvent.source, event.target)
          }
        },
        true,
      )
    } else {
      document.addEventListener('click', (event) => {
        if (event.defaultPrevented || !(event.target instanceof Element)) return
        const btn = event.target.closest<HTMLElement>('button[command="--copy"]')
        if (!btn) return
        const targetId = btn.getAttribute('commandfor')
        const target = targetId ? document.getElementById(targetId) : null
        if (target) void copy(btn, target)
      })
    }
  }

  private setupCollapseButton(): void {
    const panel = document.getElementById('lab-panel')!
    const btn = document.getElementById('collapse-btn')!
    btn.addEventListener('click', () => {
      const collapsed = panel.classList.toggle('is-collapsed')
      btn.setAttribute('aria-expanded', String(!collapsed))
      btn.textContent = collapsed ? 'LAB' : 'HIDE'
    })
  }

  private syncSlider(input: HTMLInputElement, output: HTMLOutputElement, unit: string): void {
    input.style.setProperty('--attr-min', input.min || '0')
    input.style.setProperty('--attr-max', input.max || '100')
    input.style.setProperty('--control-value', input.value)
    output.textContent = unit ? `${input.value} ${unit}` : input.value
    input.setAttribute('aria-valuetext', unit ? `${input.value} ${unit}` : input.value)
  }

  private syncAllControls(): void {
    const c = this.engine.config
    this.sliderLatency.value = String(c.latencyMs)
    this.sliderJitter.value = String(c.jitterMs)
    this.sliderLoss.value = String(c.lossPct)
    this.sliderBots.value = String(c.botCount)

    this.syncSlider(this.sliderLatency, this.valLatency, 'ms')
    this.syncSlider(this.sliderJitter, this.valJitter, 'ms')
    this.syncSlider(this.sliderLoss, this.valLoss, '%')
    this.syncSlider(this.sliderBots, this.valBots, '')

    for (const btn of this.tickBtns) {
      btn.classList.toggle('is-active', Number(btn.dataset.hz) === c.snapshotHz)
    }
  }

  private clearActivePresets(): void {
    for (const btn of this.presetBtns) btn.classList.remove('is-active')
  }

  private setupControls(): void {
    this.syncAllControls()

    const pushNet = (patch: Partial<NetConfig>, manual = true) => {
      Object.assign(this.engine.config, patch)
      if (manual) this.clearActivePresets()
      this.syncAllControls()
      this.engine.sendNetConfig()
    }

    this.sliderLatency.addEventListener('input', () =>
      pushNet({ latencyMs: Number(this.sliderLatency.value) }),
    )
    this.sliderJitter.addEventListener('input', () =>
      pushNet({ jitterMs: Number(this.sliderJitter.value) }),
    )
    this.sliderLoss.addEventListener('input', () =>
      pushNet({ lossPct: Number(this.sliderLoss.value) }),
    )
    this.sliderBots.addEventListener('input', () =>
      pushNet({ botCount: Number(this.sliderBots.value) }, false),
    )

    for (const btn of this.tickBtns) {
      btn.addEventListener('click', () => {
        const hz = Number(btn.dataset.hz) as 10 | 20 | 30 | 60
        pushNet({ snapshotHz: hz })
      })
    }

    for (const btn of this.presetBtns) {
      btn.addEventListener('click', () => {
        const key = btn.dataset.preset
        const preset = key ? PRESETS[key] : undefined
        if (!preset) return
        for (const other of this.presetBtns) other.classList.toggle('is-active', other === btn)
        pushNet(preset, false)
      })
    }

    this.togPrediction.addEventListener('change', () => {
      this.engine.toggles.prediction = this.togPrediction.checked
    })
    this.togReconcile.addEventListener('change', () => {
      this.engine.toggles.reconciliation = this.togReconcile.checked
    })
    this.togInterp.addEventListener('change', () => {
      this.engine.toggles.interpolation = this.togInterp.checked
    })
    this.togLagComp.addEventListener('change', () => {
      this.engine.config.lagComp = this.togLagComp.checked
      this.engine.sendNetConfig()
    })
    this.togGhost.addEventListener('change', () => {
      this.engine.toggles.showGhost = this.togGhost.checked
    })
    this.togPixel.addEventListener('change', () => {
      this.onPixelToggle?.(this.togPixel.checked)
    })
  }

  update(now: number, fps: number, drawCalls: number, localCraft: RenderCraft | null): void {
    if (now - this.lastHudUpdate < 100) return
    this.lastHudUpdate = now

    const t = this.engine.telemetry
    if (t.connected) {
      this.connPill.dataset.state = 'live'
      this.connText.textContent = `LIVE ${t.snapshotHzActual || this.engine.config.snapshotHz}Hz`
    } else {
      this.connPill.dataset.state = 'connecting'
      this.connText.textContent = 'RECONNECTING'
    }

    this.peersEl.textContent = String(t.peerCount)
    if (localCraft) {
      this.scoreEl.textContent = String(localCraft.score)
      this.hpPips.forEach((pip, idx) => pip.classList.toggle('is-on', idx < localCraft.hp))
      this.respawnBanner.classList.remove('is-visible')
      if (localCraft.hp < this.lastLocalHp) {
        this.damageVignette.classList.add('is-hit')
        window.clearTimeout(this.vignetteTimer)
        this.vignetteTimer = window.setTimeout(() => {
          this.damageVignette.classList.remove('is-hit')
        }, 180)
      }
      this.lastLocalHp = localCraft.hp
    } else if (t.connected && t.serverTick > 0) {
      this.hpPips.forEach((pip) => pip.classList.remove('is-on'))
      this.respawnBanner.classList.add('is-visible')
      this.lastLocalHp = 0
    } else {
      this.respawnBanner.classList.remove('is-visible')
    }

    this.tFps.textContent = String(Math.round(fps))
    this.tRtt.textContent = `${Math.round(t.rttMs)} ms`
    this.tDrift.textContent = `${t.driftMeters.toFixed(2)} m`
    this.tDrift.style.color = t.driftMeters > 1.0 ? '#ff3b8d' : t.driftMeters > 0.2 ? '#ffaa00' : '#00ff9d'
    this.tDraws.textContent = String(drawCalls)
    this.tServerUs.textContent = `${t.serverStepUs} µs`
    this.tReplay.textContent = `${t.replayedTicks}t / ${t.wasmReplayUs.toFixed(1)}µs`
    this.tPkt.textContent = `${t.lastPacketBytes} B`
    this.tBw.textContent = `${((t.rxBps + t.txBps) / 1024).toFixed(1)} KB/s`

    this.driftHistory[this.historyCursor] = t.driftMeters
    this.rttHistory[this.historyCursor] = t.rttMs
    this.historyCursor = (this.historyCursor + 1) % SPARK_LEN
    this.drawSparkline()
  }

  private drawSparkline(): void {
    const ctx = this.sparkCtx
    const w = this.sparkCanvas.width
    const h = this.sparkCanvas.height
    ctx.clearRect(0, 0, w, h)

    // Subtle baseline grid
    ctx.strokeStyle = 'rgba(0, 240, 255, 0.12)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, h - 1)
    ctx.lineTo(w, h - 1)
    ctx.moveTo(0, Math.round(h / 2))
    ctx.lineTo(w, Math.round(h / 2))
    ctx.stroke()

    const plot = (data: Float32Array, maxVal: number, stroke: string) => {
      ctx.strokeStyle = stroke
      ctx.lineWidth = 1.6
      ctx.beginPath()
      for (let i = 0; i < SPARK_LEN; i++) {
        const idx = (this.historyCursor + i) % SPARK_LEN
        const x = (i / (SPARK_LEN - 1)) * w
        const norm = Math.min(1, data[idx] / maxVal)
        const y = h - 3 - norm * (h - 6)
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()
    }

    plot(this.rttHistory, 350, '#00f0ff')
    plot(this.driftHistory, 6.0, '#ff3b8d')
  }
}
