package arena

import (
	"context"
	"testing"
	"time"

	"github.com/ieuforu/netdrift/server/internal/protocol"
	"github.com/ieuforu/netdrift/server/internal/sim"
)

func TestRoomTickAndNetemSnapshots(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	hub := NewHub(ctx, 2)
	room := hub.GetOrCreate("test-room")

	client, welcome := room.Join(ctx)
	defer room.Leave(client.ID)

	if welcome.PlayerID == 0 || welcome.SimHz != sim.SimHz {
		t.Fatalf("unexpected welcome: %+v", welcome)
	}

	client.ApplyNetConfig(protocol.NetConfig{
		LatencyMs:  20,
		JitterMs:   4,
		LossPct:    0,
		SnapshotHz: 60,
		BotCount:   2,
		LagComp:    true,
	})

	client.PushInput(protocol.InputFrame{
		Seq:          1,
		Mask:         sim.InputRight | sim.InputBoost,
		AimYaw:       0.5,
		ClientTimeMs: 1000,
	})

	select {
	case pkt := <-client.OutPipe.Out():
		if len(pkt) < protocol.SnapshotHeaderSize || pkt[0] != protocol.MsgSnapshot {
			t.Fatalf("unexpected snapshot packet len=%d type=%x", len(pkt), pkt[0])
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for authoritative snapshot")
	}

	stats := hub.Stats()
	if stats.Rooms != 1 || stats.Humans != 1 {
		t.Fatalf("unexpected hub stats: %+v", stats)
	}
}
