package arena

import (
	"context"
	"math"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/ieuforu/netdrift/server/internal/netem"
	"github.com/ieuforu/netdrift/server/internal/protocol"
	"github.com/ieuforu/netdrift/server/internal/sim"
)

const (
	maxInputsPerTick = 8
	historySize      = 128
	maxHP            = 3
	respawnTicks     = 45
	hitFlashTicks    = 10
	maxPulses        = 64
	botBaseID        = 1000
)

var spawnCorners = [6][2]float32{
	{0.0, 14.5},
	{0.0, -14.5},
	{-16.5, -16.5},
	{16.5, -16.5},
	{16.5, 16.5},
	{-16.5, 16.5},
}

type craft struct {
	id         uint16
	isBot      bool
	colorIdx   uint8
	score      uint8
	hp         uint8
	state      sim.CraftState
	fireCD     float32
	hitFlash   uint8
	respawn    uint8
	botPhase   float32
	botOrbitR  float32
	botDir     float32
	botFireT   float32
	botBoostT  float32
}

type pulse struct {
	id      uint16
	ownerID uint16
	x       float32
	z       float32
	vx      float32
	vz      float32
	yaw     float32
	ttl     float32
}

type historyPos struct {
	id uint16
	x  float32
	z  float32
}

type historyTick struct {
	tick uint32
	pos  []historyPos
}

type Client struct {
	ID       uint16
	Room     *Room
	InPipe   *netem.Pipe
	OutPipe  *netem.Pipe
	cancel   context.CancelFunc

	mu             sync.Mutex
	pendingInputs  []protocol.InputFrame
	ackSeq         uint32
	lastClientTime uint32
	ticksSinceIn   uint32
	snapshotEvery  uint32
	lagComp        bool
	rttMs          uint16
}

func (c *Client) PushInput(in protocol.InputFrame) {
	c.mu.Lock()
	if len(c.pendingInputs) < 64 {
		c.pendingInputs = append(c.pendingInputs, in)
	}
	c.mu.Unlock()
}

func (c *Client) ApplyNetConfig(cfg protocol.NetConfig) {
	halfDelay := int(cfg.LatencyMs) / 2
	halfJitter := int(cfg.JitterMs) / 2
	pipeCfg := netem.Config{
		DelayMs:  halfDelay,
		JitterMs: halfJitter,
		LossPct:  int(cfg.LossPct),
	}
	c.InPipe.SetConfig(pipeCfg)
	c.OutPipe.SetConfig(pipeCfg)

	every := uint32(sim.SimHz) / uint32(cfg.SnapshotHz)
	if every < 1 {
		every = 1
	}

	c.mu.Lock()
	c.snapshotEvery = every
	c.lagComp = cfg.LagComp
	c.rttMs = cfg.LatencyMs
	c.mu.Unlock()
}

type Room struct {
	name       string
	defaultBot int
	ctx        context.Context
	cancel     context.CancelFunc
	onEmpty    func(name string)

	mu           sync.Mutex
	clients      map[uint16]*Client
	crafts       map[uint16]*craft
	pulses       []pulse
	nextPlayerID uint16
	nextPulseID  uint16
	tick         uint32
	targetBots   int
	emptySince   time.Time
	history      [historySize]historyTick
	snapBuf      []byte
	entBuf       []protocol.EntityState
	pulBuf       []protocol.PulseState
}

func NewRoom(parent context.Context, name string, defaultBots int, onEmpty func(string)) *Room {
	ctx, cancel := context.WithCancel(parent)
	r := &Room{
		name:         name,
		defaultBot:   defaultBots,
		ctx:          ctx,
		cancel:       cancel,
		onEmpty:      onEmpty,
		clients:      make(map[uint16]*Client),
		crafts:       make(map[uint16]*craft),
		nextPlayerID: 1,
		nextPulseID:  1,
		targetBots:   defaultBots,
		snapBuf:      make([]byte, 0, 2048),
		entBuf:       make([]protocol.EntityState, 0, 16),
		pulBuf:       make([]protocol.PulseState, 0, 64),
	}
	r.syncBotsLocked()
	go r.run()
	return r
}

func (r *Room) Join(parent context.Context) (*Client, protocol.WelcomeFrame) {
	cctx, cancel := context.WithCancel(parent)
	r.mu.Lock()
	defer r.mu.Unlock()

	id := r.nextPlayerID
	r.nextPlayerID++
	if r.nextPlayerID >= botBaseID {
		r.nextPlayerID = 1
	}

	spawn := spawnCorners[int(id-1)%len(spawnCorners)]
	colorIdx := uint8((id - 1) % 6)
	yaw := float32(math.Pi)
	if id%2 == 0 {
		yaw = 0
	}
	r.crafts[id] = &craft{
		id:       id,
		isBot:    false,
		colorIdx: colorIdx,
		hp:       maxHP,
		state: sim.CraftState{
			X:   spawn[0],
			Z:   spawn[1],
			Yaw: yaw,
		},
	}

	client := &Client{
		ID:            id,
		Room:          r,
		InPipe:        netem.NewPipe(cctx, 128, 256),
		OutPipe:       netem.NewPipe(cctx, 128, 256),
		cancel:        cancel,
		snapshotEvery: 1,
		lagComp:       true,
	}
	r.clients[id] = client
	r.emptySince = time.Time{}

	welcome := protocol.WelcomeFrame{
		PlayerID:   id,
		SimHz:      sim.SimHz,
		SnapshotHz: sim.SimHz,
		ArenaHalf:  sim.ArenaHalf,
		ServerTick: r.tick,
		RoomPeers:  uint16(len(r.clients)),
	}
	return client, welcome
}

func (r *Room) Leave(clientID uint16) {
	r.mu.Lock()
	if c, ok := r.clients[clientID]; ok {
		c.cancel()
		delete(r.clients, clientID)
	}
	delete(r.crafts, clientID)
	if len(r.clients) == 0 {
		r.emptySince = time.Now()
	}
	r.mu.Unlock()
}

func (r *Room) SetBotCount(n int) {
	if n < 0 {
		n = 0
	}
	if n > 6 {
		n = 6
	}
	r.mu.Lock()
	r.targetBots = n
	r.syncBotsLocked()
	r.mu.Unlock()
}

func (r *Room) HumanCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.clients)
}

func (r *Room) Close() {
	r.cancel()
}

func (r *Room) syncBotsLocked() {
	for i := 0; i < 6; i++ {
		id := uint16(botBaseID + i)
		_, exists := r.crafts[id]
		if i < r.targetBots && !exists {
			angle := float32(i) * (2 * math.Pi / 6.0)
			radius := float32(13.5 + float32(i%2)*4.0)
			dir := float32(1.0)
			if i%2 == 1 {
				dir = -1.0
			}
			r.crafts[id] = &craft{
				id:        id,
				isBot:     true,
				colorIdx:  uint8((i + 1) % 6),
				hp:        maxHP,
				botPhase:  angle,
				botOrbitR: radius,
				botDir:    dir,
				botFireT:  0.8 + rand.Float32()*1.2,
				botBoostT: 2.0 + rand.Float32()*2.5,
				state: sim.CraftState{
					X:   float32(math.Cos(float64(angle))) * radius,
					Z:   float32(math.Sin(float64(angle))) * radius,
					Yaw: angle + math.Pi/2,
				},
			}
		} else if i >= r.targetBots && exists {
			delete(r.crafts, id)
		}
	}
}

func (r *Room) run() {
	ticker := time.NewTicker(time.Second / sim.SimHz)
	defer ticker.Stop()

	for {
		select {
		case <-r.ctx.Done():
			return
		case <-ticker.C:
			if r.step() {
				return
			}
		}
	}
}

func (r *Room) step() bool {
	start := time.Now()

	r.mu.Lock()
	defer r.mu.Unlock()

	if len(r.clients) == 0 && !r.emptySince.IsZero() && time.Since(r.emptySince) > 15*time.Second {
		r.cancel()
		if r.onEmpty != nil {
			go r.onEmpty(r.name)
		}
		return true
	}

	r.tick++

	// 1. Step human players based on queued inputs (1:1 per seq so client prediction matches server).
	for id, client := range r.clients {
		cr, ok := r.crafts[id]
		if !ok {
			continue
		}
		if cr.hitFlash > 0 {
			cr.hitFlash--
		}
		if cr.respawn > 0 {
			cr.respawn--
			if cr.respawn == 0 {
				r.respawnCraftLocked(cr)
			}
			continue
		}

		client.mu.Lock()
		n := len(client.pendingInputs)
		if n > maxInputsPerTick {
			n = maxInputsPerTick
		}
		var batch [maxInputsPerTick]protocol.InputFrame
		copy(batch[:n], client.pendingInputs[:n])
		if n > 0 {
			client.pendingInputs = client.pendingInputs[n:]
			client.ticksSinceIn = 0
		} else {
			client.ticksSinceIn++
		}
		lagComp := client.lagComp
		rttMs := client.rttMs
		ticksIdle := client.ticksSinceIn
		client.mu.Unlock()

		if n > 0 {
			for i := 0; i < n; i++ {
				in := batch[i]
				if cr.fireCD > 0 {
					cr.fireCD -= sim.DT
					if cr.fireCD < 0 {
						cr.fireCD = 0
					}
				}
				sim.StepCraft(&cr.state, in.Mask, in.AimYaw)
				if (in.Mask&sim.InputFire) != 0 && cr.fireCD <= 0 {
					r.spawnPulseLocked(cr, lagComp, rttMs)
					cr.fireCD = sim.FireCooldown
				}
				client.mu.Lock()
				if in.Seq > client.ackSeq {
					client.ackSeq = in.Seq
				}
				client.lastClientTime = in.ClientTimeMs
				client.mu.Unlock()
			}
		} else if ticksIdle > 3 {
			// Coast smoothly when packets are lost or client is silent.
			if cr.fireCD > 0 {
				cr.fireCD -= sim.DT
				if cr.fireCD < 0 {
					cr.fireCD = 0
				}
			}
			sim.StepCraft(&cr.state, 0, cr.state.Yaw)
		}
	}

	// 2. Step AI bots using the exact same sim.StepCraft kernel.
	for _, cr := range r.crafts {
		if !cr.isBot {
			continue
		}
		if cr.hitFlash > 0 {
			cr.hitFlash--
		}
		if cr.respawn > 0 {
			cr.respawn--
			if cr.respawn == 0 {
				r.respawnCraftLocked(cr)
			}
			continue
		}
		if cr.fireCD > 0 {
			cr.fireCD -= sim.DT
			if cr.fireCD < 0 {
				cr.fireCD = 0
			}
		}
		mask, aimYaw := r.computeBotInputLocked(cr)
		sim.StepCraft(&cr.state, mask, aimYaw)
		if (mask&sim.InputFire) != 0 && cr.fireCD <= 0 {
			r.spawnPulseLocked(cr, false, 0)
			cr.fireCD = sim.FireCooldown * 2.2
		}
	}

	// 3. Craft-to-craft bump resolution so ships can physically collide.
	r.resolveCraftCollisionsLocked()

	// 4. Advance plasma pulses & check hits.
	r.stepPulsesLocked()

	// 5. Record authoritative positions into snapshot ring buffer for lag compensation.
	slot := &r.history[r.tick%historySize]
	slot.tick = r.tick
	slot.pos = slot.pos[:0]
	for _, cr := range r.crafts {
		if cr.respawn == 0 {
			slot.pos = append(slot.pos, historyPos{id: cr.id, x: cr.state.X, z: cr.state.Z})
		}
	}

	// 6. Build shared entity & pulse lists, then broadcast personalized binary snapshots.
	r.entBuf = r.entBuf[:0]
	for _, cr := range r.crafts {
		if cr.respawn > 0 {
			continue
		}
		var flags uint8
		if cr.isBot {
			flags |= protocol.EntityFlagBot
		}
		if cr.state.BoostTimer > 0 {
			flags |= protocol.EntityFlagBoosting
		}
		if cr.hitFlash > 0 {
			flags |= protocol.EntityFlagHitFlash
		}
		r.entBuf = append(r.entBuf, protocol.EntityState{
			ID:         cr.id,
			Flags:      flags,
			Score:      cr.score,
			HP:         cr.hp,
			ColorIdx:   cr.colorIdx,
			X:          cr.state.X,
			Z:          cr.state.Z,
			VX:         cr.state.VX,
			VZ:         cr.state.VZ,
			Yaw:        cr.state.Yaw,
			BoostCD:    cr.state.BoostCD,
			BoostTimer: cr.state.BoostTimer,
		})
	}

	r.pulBuf = r.pulBuf[:0]
	for _, p := range r.pulses {
		r.pulBuf = append(r.pulBuf, protocol.PulseState{
			ID:      p.id,
			OwnerID: p.ownerID,
			X:       p.x,
			Z:       p.z,
			Yaw:     p.yaw,
		})
	}

	elapsedUs := uint16(min(time.Since(start).Microseconds(), 65535))
	for _, client := range r.clients {
		client.mu.Lock()
		every := client.snapshotEvery
		ackSeq := client.ackSeq
		echoT := client.lastClientTime
		client.mu.Unlock()

		if every > 1 && r.tick%every != 0 {
			continue
		}
		r.snapBuf = protocol.EncodeSnapshot(r.snapBuf[:0], protocol.SnapshotFrame{
			ServerTick:       r.tick,
			AckSeq:           ackSeq,
			EchoClientTimeMs: echoT,
			ServerStepUs:     elapsedUs,
			Entities:         r.entBuf,
			Pulses:           r.pulBuf,
		})
		client.OutPipe.Enqueue(r.snapBuf)
	}

	return false
}

func (r *Room) computeBotInputLocked(bot *craft) (uint8, float32) {
	bot.botPhase += sim.DT * 0.52 * bot.botDir
	targetX := float32(math.Cos(float64(bot.botPhase))) * bot.botOrbitR
	targetZ := float32(math.Sin(float64(bot.botPhase))) * bot.botOrbitR

	dx := targetX - bot.state.X
	dz := targetZ - bot.state.Z

	var mask uint8
	if dx > 1.2 {
		mask |= sim.InputRight
	} else if dx < -1.2 {
		mask |= sim.InputLeft
	}
	if dz > 1.2 {
		mask |= sim.InputDown
	} else if dz < -1.2 {
		mask |= sim.InputUp
	}

	// Pick nearest other active craft as aim target.
	var bestDistSq float32 = 1e9
	var aimX, aimZ float32 = targetX, targetZ
	hasTarget := false
	for _, other := range r.crafts {
		if other.id == bot.id || other.respawn > 0 {
			continue
		}
		ox := other.state.X - bot.state.X
		oz := other.state.Z - bot.state.Z
		dSq := ox*ox + oz*oz
		if dSq < bestDistSq {
			bestDistSq = dSq
			aimX = other.state.X
			aimZ = other.state.Z
			hasTarget = true
		}
	}

	aimYaw := float32(math.Atan2(float64(aimX-bot.state.X), float64(aimZ-bot.state.Z)))

	bot.botBoostT -= sim.DT
	if bot.botBoostT <= 0 {
		mask |= sim.InputBoost
		bot.botBoostT = 2.8 + rand.Float32()*3.2
	}

	bot.botFireT -= sim.DT
	if hasTarget && bestDistSq < 22*22 && bot.botFireT <= 0 {
		mask |= sim.InputFire
		bot.botFireT = 0.75 + rand.Float32()*1.1
	}

	return mask, aimYaw
}

func (r *Room) spawnPulseLocked(owner *craft, lagComp bool, rttMs uint16) {
	if len(r.pulses) >= maxPulses {
		r.pulses = r.pulses[1:]
	}
	dirX := float32(math.Sin(float64(owner.state.Yaw)))
	dirZ := float32(math.Cos(float64(owner.state.Yaw)))
	startX := owner.state.X + dirX*(sim.CraftRadius+0.45)
	startZ := owner.state.Z + dirZ*(sim.CraftRadius+0.45)

	// Optional lag-compensated fast hit test against historical target positions.
	if lagComp && rttMs >= 30 {
		rewindTicks := uint32(rttMs/2) / 16
		if rewindTicks > 20 {
			rewindTicks = 20
		}
		if r.tick > rewindTicks {
			targetTick := r.tick - rewindTicks
			slot := &r.history[targetTick%historySize]
			if slot.tick == targetTick {
				rayDist := sim.PulseSpeed * (float32(rewindTicks) * sim.DT)
				for _, hp := range slot.pos {
					if hp.id == owner.id {
						continue
					}
					if rayHitsCircle(startX, startZ, dirX, dirZ, rayDist, hp.x, hp.z, sim.CraftRadius+sim.PulseRadius) {
						if victim, ok := r.crafts[hp.id]; ok && victim.respawn == 0 {
							r.damageCraftLocked(owner, victim, dirX, dirZ)
							return
						}
					}
				}
			}
		}
	}

	id := r.nextPulseID
	r.nextPulseID++
	r.pulses = append(r.pulses, pulse{
		id:      id,
		ownerID: owner.id,
		x:       startX,
		z:       startZ,
		vx:      dirX * sim.PulseSpeed,
		vz:      dirZ * sim.PulseSpeed,
		yaw:     owner.state.Yaw,
		ttl:     sim.PulseTTL,
	})
}

func rayHitsCircle(ox, oz, dx, dz, maxDist, cx, cz, radius float32) bool {
	fx := cx - ox
	fz := cz - oz
	proj := fx*dx + fz*dz
	if proj < 0 || proj > maxDist {
		return false
	}
	perpSq := (fx*fx + fz*fz) - proj*proj
	return perpSq <= radius*radius
}

func (r *Room) stepPulsesLocked() {
	hitDist := sim.CraftRadius + sim.PulseRadius
	hitDistSq := hitDist * hitDist
	alive := r.pulses[:0]

	for _, p := range r.pulses {
		p.ttl -= sim.DT
		if p.ttl <= 0 {
			continue
		}
		p.x += p.vx * sim.DT
		p.z += p.vz * sim.DT

		if p.x < -sim.ArenaHalf || p.x > sim.ArenaHalf || p.z < -sim.ArenaHalf || p.z > sim.ArenaHalf {
			continue
		}
		if sim.HitsPillar(p.x, p.z, sim.PulseRadius) {
			continue
		}

		hit := false
		for _, victim := range r.crafts {
			if victim.id == p.ownerID || victim.respawn > 0 {
				continue
			}
			dx := victim.state.X - p.x
			dz := victim.state.Z - p.z
			if dx*dx+dz*dz <= hitDistSq {
				owner := r.crafts[p.ownerID]
				r.damageCraftLocked(owner, victim, p.vx/sim.PulseSpeed, p.vz/sim.PulseSpeed)
				hit = true
				break
			}
		}
		if !hit {
			alive = append(alive, p)
		}
	}
	r.pulses = alive
}

func (r *Room) damageCraftLocked(attacker, victim *craft, dirX, dirZ float32) {
	victim.hitFlash = hitFlashTicks
	victim.state.VX += dirX * 9.5
	victim.state.VZ += dirZ * 9.5
	if victim.hp > 1 {
		victim.hp--
		return
	}
	victim.hp = 0
	victim.respawn = respawnTicks
	if attacker != nil {
		attacker.score++
	}
}

func (r *Room) respawnCraftLocked(cr *craft) {
	corner := spawnCorners[rand.IntN(len(spawnCorners))]
	cr.hp = maxHP
	cr.hitFlash = 0
	cr.state = sim.CraftState{
		X: corner[0] + (rand.Float32()-0.5)*2.0,
		Z: corner[1] + (rand.Float32()-0.5)*2.0,
	}
}

func (r *Room) resolveCraftCollisionsLocked() {
	list := make([]*craft, 0, len(r.crafts))
	for _, cr := range r.crafts {
		if cr.respawn == 0 {
			list = append(list, cr)
		}
	}
	minDist := sim.CraftRadius * 2.0
	minDistSq := minDist * minDist
	for i := 0; i < len(list); i++ {
		for j := i + 1; j < len(list); j++ {
			a, b := list[i], list[j]
			dx := b.state.X - a.state.X
			dz := b.state.Z - a.state.Z
			dSq := dx*dx + dz*dz
			if dSq >= minDistSq || dSq < 1e-8 {
				continue
			}
			d := float32(math.Sqrt(float64(dSq)))
			nx, nz := dx/d, dz/d
			overlap := (minDist - d) * 0.5
			a.state.X -= nx * overlap
			a.state.Z -= nz * overlap
			b.state.X += nx * overlap
			b.state.Z += nz * overlap

			rvx := b.state.VX - a.state.VX
			rvz := b.state.VZ - a.state.VZ
			vn := rvx*nx + rvz*nz
			if vn < 0 {
				imp := -0.75 * vn
				a.state.VX -= imp * nx
				a.state.VZ -= imp * nz
				b.state.VX += imp * nx
				b.state.VZ += imp * nz
			}
		}
	}
}
