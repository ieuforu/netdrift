package protocol

import (
	"encoding/binary"
	"errors"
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

func TestDecodeInputRejectsNonFiniteAimYawAndMasksUpperBits(t *testing.T) {
	badFloats := []uint32{
		0x7fc00000, // quiet NaN
		0x7f800001, // signaling NaN
		0x7f800000, // +Inf
		0xff800000, // -Inf
	}
	for _, bits := range badFloats {
		raw := EncodeInput(nil, InputFrame{Seq: 1, Mask: 0x01, AimYaw: 0, ClientTimeMs: 100})
		binary.BigEndian.PutUint32(raw[6:10], bits)
		if _, err := DecodeInput(raw); !errors.Is(err, ErrInvalidValue) {
			t.Fatalf("bits=%#x: expected ErrInvalidValue, got %v", bits, err)
		}
	}

	raw := EncodeInput(nil, InputFrame{Seq: 9, Mask: 0x05, AimYaw: 1.25, ClientTimeMs: 500})
	raw[5] = 0xFF // set unused bits 6 and 7 on the wire
	out, err := DecodeInput(raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if out.Mask != 0x3F {
		t.Fatalf("expected mask 0x3F, got %#x", out.Mask)
	}

	if _, err := DecodeInput(raw[:InputFrameSize-1]); !errors.Is(err, ErrShortFrame) {
		t.Fatalf("expected ErrShortFrame, got %v", err)
	}
	raw[0] = 0x99
	if _, err := DecodeInput(raw); !errors.Is(err, ErrUnknownType) {
		t.Fatalf("expected ErrUnknownType, got %v", err)
	}
}

func TestEncodeSnapshotAndWelcomeRoundTrip(t *testing.T) {
	w := WelcomeFrame{
		PlayerID:   7,
		SimHz:      60,
		SnapshotHz: 60,
		ArenaHalf:  24.0,
		ServerTick: 1234,
		RoomPeers:  3,
	}
	decW, err := DecodeWelcome(EncodeWelcome(w))
	if err != nil || decW != w {
		t.Fatalf("welcome round-trip mismatch: got %+v (err=%v) want %+v", decW, err, w)
	}

	cfg := NetConfig{
		LatencyMs:  140,
		JitterMs:   50,
		LossPct:    15,
		SnapshotHz: 20,
		BotCount:   4,
		LagComp:    true,
	}
	decCfg, err := DecodeNetConfig(EncodeNetConfig(nil, cfg))
	if err != nil || decCfg != cfg {
		t.Fatalf("netconfig round-trip mismatch: got %+v (err=%v) want %+v", decCfg, err, cfg)
	}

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
	decSnap, err := DecodeSnapshot(raw)
	if err != nil {
		t.Fatalf("DecodeSnapshot error: %v", err)
	}
	if decSnap.ServerTick != snap.ServerTick || decSnap.AckSeq != snap.AckSeq ||
		decSnap.EchoClientTimeMs != snap.EchoClientTimeMs || len(decSnap.Entities) != 2 || len(decSnap.Pulses) != 1 {
		t.Fatalf("decoded snapshot mismatch: %+v", decSnap)
	}
}
