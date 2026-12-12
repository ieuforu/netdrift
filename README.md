# netdrift

[![CI](https://github.com/ieuforu/netdrift/actions/workflows/ci.yml/badge.svg)](https://github.com/ieuforu/netdrift/actions/workflows/ci.yml)

> **3D Multiplayer Netcode Playground** — inject real latency, jitter, and packet loss live, and watch Client-Side Prediction, Server Reconciliation, Entity Interpolation, and Lag Compensation work in real time.

**[Live Arena → https://netdrift.selena.ink](https://netdrift.selena.ink)**

![netdrift preview](web/public/og.png)

## Why I Built This

Most explanations of multiplayer game netcode stop at static diagrams. **netdrift** puts a real 60Hz authoritative server, a bidirectional in-memory network emulator, a freestanding Zig WebAssembly physics kernel, and a 120fps Three.js arena into a single binary so you can *feel* every technique by toggling it mid-flight:

- Click **Bad WiFi (140ms RTT · 50ms jitter · 15% loss · 20Hz)** and drift with `WASD` + `Shift`.
- Watch the **amber wireframe Server Truth Ghost** trail behind your **electric cyan predicted craft**, linked by a live pink drift vector.
- Uncheck **Client Prediction** and immediately feel raw 140ms round-trip input lag.
- Drop **Snapshot Rate** to `10Hz` and toggle **Entity Interpolation** on/off to see remote ships snap vs. glide.
- Copy the room invite link (`?room=...`) and open a second tab (or send it to a friend) to duel live.

## Architecture & Measured Budgets

```text
Browser (120fps WebGL2, ~10-14 Draw Calls)
  ├── Three.js InstancedMesh Arena + Procedural GLSL Grid
  ├── Zig 0.17 Freestanding WASM (wasm/sim.zig) ── 8.4 KB raw / 5.4 KB gzip
  │     • Zero runtime, zero glue JS, zero per-frame allocations
  │     • 31.8 ns / physics step (100k steps in 3.18 ms)
  │     • Single-call batch reconciliation replay (replayBatch)
  └── DataView Binary Codec ── 14 B uplink InputFrame / ~153 B downlink Snapshot
                │
                ▼  Binary WebSocket (/ws?room=...)
Single-Binary Go Server (7.0 MB, 1 external dep: coder/websocket)
  ├── Bidirectional Min-Heap Network Emulator (internal/netem)
  │     • Synthetic RTT delay, jitter, and Bernoulli packet drops on both directions
  ├── 60Hz Fixed-Timestep Authoritative Room Loop (internal/arena)
  │     • 2-7 µs per server tick · ~320 KB idle heap
  │     • 128-tick Snapshot Ring Buffer for server-side Lag Compensation
  ├── Bit-Matched f32 Go Physics (internal/sim)
  │     • 0.000001 m (1 ULP) delta vs. Zig WASM after 300 ticks + boosts + bounces
  └── go:embed static web bundle + /healthz telemetry endpoint
```

## Wire Protocol (Big-Endian Binary)

| Direction | Message | Type | Fixed / Variable Size | Payload |
| --- | --- | --- | --- | --- |
| C → S | `InputFrame` | `0x01` | **14 bytes** | `seq(u32)` · `mask(u8)` · `aimYaw(f32)` · `clientTimeMs(u32)` |
| C → S | `NetConfig` | `0x02` | **9 bytes** | `latencyMs(u16)` · `jitterMs(u16)` · `lossPct(u8)` · `snapshotHz(u8)` · `bots(u8)` · `flags(u8)` |
| S → C | `Welcome` | `0x10` | **15 bytes** | `playerId(u16)` · `simHz(u8)` · `snapshotHz(u8)` · `arenaHalf(f32)` · `serverTick(u32)` · `peers(u16)` |
| S → C | `Snapshot` | `0x11` | **17 + 34N + 14P bytes** | `serverTick(u32)` · `ackSeq(u32)` · `echoClientMs(u32)` · `stepUs(u16)` · entities · plasma bolts |

## Run Locally

Requires **Go 1.24+**, **Zig 0.14+** (for rebuilding `sim.wasm`), and **Node 22+ / pnpm**.

```bash
# Build Zig WASM + Vite Three.js bundle + embedded Go single binary, then launch on :8080
make run

# Run Go -race concurrency & deterministic physics tests
make test
```

CLI flags:

```bash
./netdrift --addr :8080 --bots 3
./netdrift --version
```

## License

MIT
