package arena

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/ieuforu/netdrift/server/internal/protocol"
	"github.com/ieuforu/netdrift/server/internal/sim"
)

func newManualTestRoom(parent context.Context) *Room {
	ctx, cancel := context.WithCancel(parent)
	return &Room{
		name:         "manual",
		defaultBot:   0,
		emptyTTL:     time.Hour,
		ctx:          ctx,
		cancel:       cancel,
		clients:      make(map[uint16]*Client),
		crafts:       make(map[uint16]*craft),
		nextPlayerID: 1,
		nextPulseID:  1,
		emptySince:   time.Now(),
		snapBuf:      make([]byte, 0, 2048),
		entBuf:       make([]protocol.EntityState, 0, 16),
		pulBuf:       make([]protocol.PulseState, 0, 64),
	}
}

func TestRoomTickAndNetemSnapshots(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	hub := NewHub(ctx, 2)
	room, err := hub.GetOrCreate("test-room")
	if err != nil {
		t.Fatalf("GetOrCreate error: %v", err)
	}

	client, welcome, err := room.Join(ctx)
	if err != nil {
		t.Fatalf("Join error: %v", err)
	}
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

func TestOutOfOrderAndDuplicateInputsDropped(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	room := newManualTestRoom(ctx)
	defer room.Close()

	client, _, err := room.Join(ctx)
	if err != nil {
		t.Fatalf("Join error: %v", err)
	}
	defer room.Leave(client.ID)

	// Record starting state and compute exact 1-step expected physics output.
	wantState := room.crafts[client.ID].state
	sim.StepCraft(&wantState, sim.InputRight, 0.25)

	// Queue seq=10, then duplicate seq=10, then out-of-order seq=9 in the same tick.
	client.PushInput(protocol.InputFrame{Seq: 10, Mask: sim.InputRight, AimYaw: 0.25, ClientTimeMs: 2500})
	client.PushInput(protocol.InputFrame{Seq: 10, Mask: sim.InputRight, AimYaw: 0.9, ClientTimeMs: 1111})
	client.PushInput(protocol.InputFrame{Seq: 9, Mask: sim.InputLeft, AimYaw: -0.9, ClientTimeMs: 1200})

	room.step()

	gotState := room.crafts[client.ID].state
	if gotState != wantState {
		t.Fatalf("physics stepped duplicate/out-of-order input: got %+v want %+v", gotState, wantState)
	}

	pkt := <-client.OutPipe.Out()
	snap, err := protocol.DecodeSnapshot(pkt)
	if err != nil {
		t.Fatalf("DecodeSnapshot: %v", err)
	}
	if snap.AckSeq != 10 || snap.EchoClientTimeMs != 2500 {
		t.Fatalf("expected ackSeq=10 echo=2500, got ackSeq=%d echo=%d", snap.AckSeq, snap.EchoClientTimeMs)
	}

	// Subsequent stale input arriving on a later tick must also be ignored before physics or lastClientTime.
	client.PushInput(protocol.InputFrame{Seq: 8, Mask: sim.InputLeft, AimYaw: -1.5, ClientTimeMs: 800})
	room.step()

	if room.crafts[client.ID].state != wantState {
		t.Fatalf("stale input on later tick altered craft state: got %+v want %+v", room.crafts[client.ID].state, wantState)
	}
	snap2, err := protocol.DecodeSnapshot(<-client.OutPipe.Out())
	if err != nil {
		t.Fatalf("DecodeSnapshot: %v", err)
	}
	if snap2.AckSeq != 10 || snap2.EchoClientTimeMs != 2500 {
		t.Fatalf("stale input altered ack/echo: ackSeq=%d echo=%d", snap2.AckSeq, snap2.EchoClientTimeMs)
	}

	// Verify uint32 wraparound handling.
	client.mu.Lock()
	client.ackSeq = 0xFFFFFFFF
	client.hasSeq = true
	client.mu.Unlock()

	client.PushInput(protocol.InputFrame{Seq: 0xFFFFFFFE, Mask: sim.InputLeft, AimYaw: 0, ClientTimeMs: 3000})
	client.PushInput(protocol.InputFrame{Seq: 0, Mask: sim.InputRight, AimYaw: 0.5, ClientTimeMs: 4000})
	room.step()

	snap3, err := protocol.DecodeSnapshot(<-client.OutPipe.Out())
	if err != nil {
		t.Fatalf("DecodeSnapshot: %v", err)
	}
	if snap3.AckSeq != 0 || snap3.EchoClientTimeMs != 4000 {
		t.Fatalf("wraparound seq=0 should be accepted and 0xFFFFFFFE dropped: ackSeq=%d echo=%d", snap3.AckSeq, snap3.EchoClientTimeMs)
	}
}

func TestTickCreditPreventsEightXSpeedhack(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	room := newManualTestRoom(ctx)
	defer room.Close()

	honest, _, err := room.Join(ctx)
	if err != nil {
		t.Fatalf("honest Join: %v", err)
	}
	spammer, _, err := room.Join(ctx)
	if err != nil {
		t.Fatalf("spammer Join: %v", err)
	}

	honestStartX := room.crafts[honest.ID].state.X
	spammerStartX := room.crafts[spammer.ID].state.X

	var honestSeq, spamSeq uint32
	for tick := 0; tick < 30; tick++ {
		honestSeq++
		honest.PushInput(protocol.InputFrame{
			Seq:          honestSeq,
			Mask:         sim.InputRight | sim.InputBoost,
			AimYaw:       0,
			ClientTimeMs: honestSeq * 16,
		})

		// Spammer floods 8 frames every server tick (480Hz speedhack attempt).
		for j := 0; j < 8; j++ {
			spamSeq++
			spammer.PushInput(protocol.InputFrame{
				Seq:          spamSeq,
				Mask:         sim.InputRight | sim.InputBoost,
				AimYaw:       0,
				ClientTimeMs: spamSeq * 2,
			})
		}
		room.step()
		// Drain snapshots so OutPipe never fills.
		<-honest.OutPipe.Out()
		<-spammer.OutPipe.Out()
	}

	spammer.mu.Lock()
	gotSpamAck := spammer.ackSeq
	spammer.mu.Unlock()
	if gotSpamAck != 30 {
		t.Fatalf("expected 60Hz tick-credit cap to process exactly 30 inputs in 30 ticks, got ackSeq=%d", gotSpamAck)
	}

	honestDX := room.crafts[honest.ID].state.X - honestStartX
	spammerDX := room.crafts[spammer.ID].state.X - spammerStartX
	if honestDX != spammerDX {
		t.Fatalf("speedhacker displacement %v differed from honest 60Hz displacement %v", spammerDX, honestDX)
	}
}

func TestJitterBurstCreditAllowanceCappedAtFour(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	room := newManualTestRoom(ctx)
	defer room.Close()

	client, _, err := room.Join(ctx)
	if err != nil {
		t.Fatalf("Join: %v", err)
	}

	// Accumulate credits across 6 idle ticks (must cap at maxStepCredits = 4).
	for i := 0; i < 6; i++ {
		room.step()
		<-client.OutPipe.Out()
	}

	// Deliver a burst of 6 inputs at once; tick 7 must step 4 and leave 2 for ticks 8 and 9.
	for seq := uint32(1); seq <= 6; seq++ {
		client.PushInput(protocol.InputFrame{Seq: seq, Mask: sim.InputRight, ClientTimeMs: seq * 16})
	}
	room.step()
	snap, _ := protocol.DecodeSnapshot(<-client.OutPipe.Out())
	if snap.AckSeq != 4 {
		t.Fatalf("expected burst cap of 4 frames on single tick, got ackSeq=%d", snap.AckSeq)
	}

	room.step()
	snap, _ = protocol.DecodeSnapshot(<-client.OutPipe.Out())
	if snap.AckSeq != 5 {
		t.Fatalf("expected 5th queued frame on next tick, got ackSeq=%d", snap.AckSeq)
	}

	room.step()
	snap, _ = protocol.DecodeSnapshot(<-client.OutPipe.Out())
	if snap.AckSeq != 6 {
		t.Fatalf("expected 6th queued frame on following tick, got ackSeq=%d", snap.AckSeq)
	}
}

func TestRoomCapsPlayerIDWraparoundAndDeadRoomRace(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 1. Verify maxRooms = 128 in Hub.
	hub := NewHub(ctx, 0)
	for i := 0; i < maxRooms; i++ {
		if _, err := hub.GetOrCreate(fmt.Sprintf("room-%03d", i)); err != nil {
			t.Fatalf("room %d unexpected error: %v", i, err)
		}
	}
	if _, err := hub.GetOrCreate("room-overflow"); !errors.Is(err, ErrTooManyRooms) {
		t.Fatalf("expected ErrTooManyRooms above %d rooms, got %v", maxRooms, err)
	}

	// 2. Verify maxHumansPerRoom = 18 and collision-free PlayerID wraparound.
	room, err := hub.GetOrCreate("room-000")
	if err != nil {
		t.Fatalf("GetOrCreate room-000: %v", err)
	}

	joined := make([]*Client, 0, maxHumansPerRoom)
	for i := 0; i < maxHumansPerRoom; i++ {
		c, _, joinErr := room.Join(ctx)
		if joinErr != nil {
			t.Fatalf("human %d join failed: %v", i, joinErr)
		}
		joined = append(joined, c)
	}
	if _, _, err := room.Join(ctx); !errors.Is(err, ErrRoomFull) {
		t.Fatalf("expected ErrRoomFull at %d humans, got %v", maxHumansPerRoom, err)
	}

	// Free two slots while keeping Player 1 connected, then force wraparound past botBaseID-1.
	room.Leave(joined[maxHumansPerRoom-1].ID)
	room.Leave(joined[maxHumansPerRoom-2].ID)
	joined = joined[:maxHumansPerRoom-2]

	room.mu.Lock()
	room.nextPlayerID = botBaseID - 1 // 999
	room.mu.Unlock()

	c999, _, err := room.Join(ctx)
	if err != nil || c999.ID != botBaseID-1 {
		t.Fatalf("expected ID %d before wraparound, got id=%d err=%v", botBaseID-1, c999.ID, err)
	}
	defer room.Leave(c999.ID)

	cWrapped, _, err := room.Join(ctx)
	if err != nil {
		t.Fatalf("wrapped join failed: %v", err)
	}
	defer room.Leave(cWrapped.ID)
	if cWrapped.ID == 0 || cWrapped.ID >= botBaseID {
		t.Fatalf("wrapped ID out of valid human range: %d", cWrapped.ID)
	}
	for _, existing := range joined {
		if cWrapped.ID == existing.ID {
			t.Fatalf("wrapped ID %d collided with active player!", cWrapped.ID)
		}
	}
	for _, existing := range joined {
		room.Leave(existing.ID)
	}

	// 3. Verify unjoined room auto-closes via initialized emptySince and dead-room race is safe.
	raceHub := NewHub(ctx, 1)
	raceHub.SetEmptyTTL(15 * time.Millisecond)

	unjoined, err := raceHub.GetOrCreate("unjoined-room")
	if err != nil {
		t.Fatalf("GetOrCreate unjoined-room: %v", err)
	}
	deadline := time.Now().Add(500 * time.Millisecond)
	for !unjoined.IsClosed() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !unjoined.IsClosed() {
		t.Fatal("unjoined room never closed; emptySince was not initialized in NewRoom")
	}
	if _, _, err := unjoined.Join(ctx); !errors.Is(err, ErrRoomClosed) {
		t.Fatalf("expected ErrRoomClosed joining expired room, got %v", err)
	}

	// Hammer Hub.Join concurrently while emptyTTL (5ms) repeatedly expires rooms.
	raceHub.SetEmptyTTL(5 * time.Millisecond)
	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for iter := 0; iter < 15; iter++ {
				c, _, joinErr := raceHub.Join(ctx, "race-arena")
				if joinErr != nil {
					errCh <- joinErr
					return
				}
				select {
				case <-c.OutPipe.Out():
				case <-time.After(300 * time.Millisecond):
					roomRef := c.Room
					roomRef.Leave(c.ID)
					errCh <- fmt.Errorf("client %d joined dead room (no snapshot produced)", c.ID)
					return
				}
				c.Room.Leave(c.ID)
				time.Sleep(3 * time.Millisecond)
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for e := range errCh {
		t.Fatalf("dead-room race failure: %v", e)
	}
}
