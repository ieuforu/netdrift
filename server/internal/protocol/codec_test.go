package protocol

import (
	"math"
	"testing"
)

func TestInputRoundTrip(t *testing.T) {
	in := InputFrame{
		Seq:          4242,
		Mask:         0x35,
		AimYaw:       -1.23456,
		ClientTimeMs: 987654,
	}
	raw := EncodeInput(nil, in)
	if len(raw) != InputFrameSize {
		t.Fatalf("unexpected input frame size: %d", len(raw))
	}
	out, err := DecodeInput(raw)
	if err != nil {
		t.Fatalf("decode error: %v", err)
	}
	if out.Seq != in.Seq || out.Mask != in.Mask || out.ClientTimeMs != in.ClientTimeMs ||
		math.Abs(float64(out.AimYaw-in.AimYaw)) > 1e-6 {
		t.Fatalf("round trip mismatch: got %+v want %+v", out, in)
	}
}

func TestEncodeSnapshotSize(t *testing.T) {
	snap := SnapshotFrame{
		ServerTick:       100,
		AckSeq:           55,
		EchoClientTimeMs: 12345,
		ServerStepUs:     18,
		Entities: []EntityState{
			{ID: 1, Flags: EntityFlagBoosting, Score: 2, HP: 3, ColorIdx: 0, X: 3.5, Z: -4.2, VX: 5, VZ: -1, Yaw: 0.8},
			{ID: 1000, Flags: EntityFlagBot, Score: 1, HP: 2, ColorIdx: 1, X: -8, Z: 6},
		},
		Pulses: []PulseState{
			{ID: 7, OwnerID: 1, X: 4, Z: -4, Yaw: 0.8},
		},
	}
	raw := EncodeSnapshot(nil, snap)
	wantLen := SnapshotHeaderSize + 2*EntityRecordSize + 1*PulseRecordSize
	if len(raw) != wantLen {
		t.Fatalf("snapshot byte len = %d, want %d", len(raw), wantLen)
	}
}
