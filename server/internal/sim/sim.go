package sim

import "math"

const (
	ArenaHalf     float32 = 24.0
	CraftRadius   float32 = 0.85
	PillarRadius  float32 = 2.2
	DT            float32 = 1.0 / 60.0
	SimHz                 = 60

	accel         float32 = 42.0
	boostImpulse  float32 = 22.0
	boostCooldown float32 = 1.6
	boostDuration float32 = 0.22
	baseDrag      float32 = 3.8
	boostDrag     float32 = 1.5
	maxSpeed      float32 = 15.0
	maxBoostSpeed float32 = 26.0
	wallBounce    float32 = 0.45
	pillarBounce  float32 = 1.35

	PulseSpeed   float32 = 38.0
	PulseRadius  float32 = 0.38
	PulseTTL     float32 = 0.95
	FireCooldown float32 = 0.24
)

const (
	InputUp    uint8 = 1 << 0
	InputDown  uint8 = 1 << 1
	InputLeft  uint8 = 1 << 2
	InputRight uint8 = 1 << 3
	InputBoost uint8 = 1 << 4
	InputFire  uint8 = 1 << 5
)

var Pillars = [4][2]float32{
	{-9.5, -9.5},
	{9.5, -9.5},
	{-9.5, 9.5},
	{9.5, 9.5},
}

// CraftState mirrors wasm/sim.zig's flat 7-float state layout identically.
type CraftState struct {
	X          float32
	Z          float32
	VX         float32
	VZ         float32
	Yaw        float32
	BoostCD    float32
	BoostTimer float32
}

func sqrt32(v float32) float32 {
	return float32(math.Sqrt(float64(v)))
}

func sin32(v float32) float32 {
	return float32(math.Sin(float64(v)))
}

func cos32(v float32) float32 {
	return float32(math.Cos(float64(v)))
}

// StepCraft advances one 60Hz deterministic tick using IEEE-754 float32 math
// matching wasm/sim.zig stepInternal().
func StepCraft(s *CraftState, mask uint8, aimYaw float32) {
	x := s.X
	z := s.Z
	vx := s.VX
	vz := s.VZ
	boostCD := s.BoostCD
	boostTimer := s.BoostTimer

	var ix, iz float32
	if (mask & InputLeft) != 0 {
		ix -= 1.0
	}
	if (mask & InputRight) != 0 {
		ix += 1.0
	}
	if (mask & InputUp) != 0 {
		iz -= 1.0
	}
	if (mask & InputDown) != 0 {
		iz += 1.0
	}

	inputLenSq := ix*ix + iz*iz
	if inputLenSq > 0.0 {
		inv := float32(1.0) / sqrt32(inputLenSq)
		ix *= inv
		iz *= inv
	}

	boostCD -= DT
	if boostCD < 0.0 {
		boostCD = 0.0
	}
	boostTimer -= DT
	if boostTimer < 0.0 {
		boostTimer = 0.0
	}

	if (mask&InputBoost) != 0 && boostCD <= 0.0 {
		bx := ix
		bz := iz
		if inputLenSq == 0.0 {
			bx = sin32(aimYaw)
			bz = cos32(aimYaw)
		}
		vx += bx * boostImpulse
		vz += bz * boostImpulse
		boostCD = boostCooldown
		boostTimer = boostDuration
	}

	vx += ix * accel * DT
	vz += iz * accel * DT

	drag := baseDrag
	if boostTimer > 0.0 {
		drag = boostDrag
	}
	damp := float32(1.0) - drag*DT
	vx *= damp
	vz *= damp

	maxSpd := maxSpeed
	if boostTimer > 0.0 {
		maxSpd = maxBoostSpeed
	}
	spdSq := vx*vx + vz*vz
	if spdSq > maxSpd*maxSpd {
		scale := maxSpd / sqrt32(spdSq)
		vx *= scale
		vz *= scale
	}

	x += vx * DT
	z += vz * DT

	limit := ArenaHalf - CraftRadius
	if x < -limit {
		x = -limit
		if vx < 0.0 {
			vx = -vx * wallBounce
		}
	} else if x > limit {
		x = limit
		if vx > 0.0 {
			vx = -vx * wallBounce
		}
	}

	if z < -limit {
		z = -limit
		if vz < 0.0 {
			vz = -vz * wallBounce
		}
	} else if z > limit {
		z = limit
		if vz > 0.0 {
			vz = -vz * wallBounce
		}
	}

	minDist := CraftRadius + PillarRadius
	minDistSq := minDist * minDist
	for _, p := range Pillars {
		dx := x - p[0]
		dz := z - p[1]
		dSq := dx*dx + dz*dz
		if dSq < minDistSq {
			nx := float32(1.0)
			nz := float32(0.0)
			if dSq > 1e-8 {
				invD := float32(1.0) / sqrt32(dSq)
				nx = dx * invD
				nz = dz * invD
			}
			x = p[0] + nx*minDist
			z = p[1] + nz*minDist
			vn := vx*nx + vz*nz
			if vn < 0.0 {
				vx -= pillarBounce * vn * nx
				vz -= pillarBounce * vn * nz
			}
		}
	}

	s.X = x
	s.Z = z
	s.VX = vx
	s.VZ = vz
	s.Yaw = aimYaw
	s.BoostCD = boostCD
	s.BoostTimer = boostTimer
}

// HitsPillar reports whether a circle at (x, z) with radius r overlaps any arena pillar.
func HitsPillar(x, z, r float32) bool {
	minDist := r + PillarRadius
	minDistSq := minDist * minDist
	for _, p := range Pillars {
		dx := x - p[0]
		dz := z - p[1]
		if dx*dx+dz*dz < minDistSq {
			return true
		}
	}
	return false
}
