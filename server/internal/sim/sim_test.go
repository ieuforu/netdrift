package sim

import (
	"math"
	"testing"
)

func TestStepCraftWallAndPillarBounds(t *testing.T) {
	s := CraftState{X: 0, Z: 0}
	for i := 0; i < 600; i++ {
		StepCraft(&s, InputRight|InputUp, 0.75)
	}
	limit := ArenaHalf - CraftRadius
	if s.X > limit+1e-4 || s.Z < -limit-1e-4 {
		t.Fatalf("craft escaped arena bounds: (%v, %v), limit=%v", s.X, s.Z, limit)
	}
	// Drive directly into pillar (-9.5, -9.5) and verify push-out.
	p := CraftState{X: -9.5, Z: -14.0}
	for i := 0; i < 200; i++ {
		StepCraft(&p, InputDown|InputBoost, 0)
	}
	dx := p.X - (-9.5)
	dz := p.Z - (-9.5)
	dist := float32(math.Sqrt(float64(dx*dx + dz*dz)))
	minDist := CraftRadius + PillarRadius
	if dist < minDist-1e-3 {
		t.Fatalf("craft penetrated pillar: dist=%v < minDist=%v", dist, minDist)
	}
}

func TestStepCraftDeterministicVector(t *testing.T) {
	// Identical input sequence run against wasm/sim.zig in parity verification.
	s := CraftState{}
	for i := 0; i < 300; i++ {
		var mask uint8 = InputRight | InputUp
		if i%3 == 0 {
			mask = InputUp | InputLeft
		}
		if i == 10 || i == 120 {
			mask |= InputBoost
		}
		StepCraft(&s, mask, float32(i)*0.02)
	}
	if math.IsNaN(float64(s.X)) || math.IsNaN(float64(s.Z)) {
		t.Fatalf("NaN state produced: %+v", s)
	}
	t.Logf("300-tick Go state: X=%.6f Z=%.6f VX=%.6f VZ=%.6f BoostCD=%.6f BoostTimer=%.6f",
		s.X, s.Z, s.VX, s.VZ, s.BoostCD, s.BoostTimer)
}
