package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/ieuforu/netdrift/server/internal/arena"
	"github.com/ieuforu/netdrift/server/internal/protocol"
	"github.com/ieuforu/netdrift/server/internal/sim"
)

func wsURL(srv *httptest.Server, path string) string {
	return "ws" + strings.TrimPrefix(srv.URL, "http") + path
}

func TestHTTPHealthzAndOriginCheck(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	hub := arena.NewHub(ctx, 2)
	srv := httptest.NewServer(newHandler(hub))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /healthz status = %d", resp.StatusCode)
	}
	var health healthResponse
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil {
		t.Fatalf("decode /healthz: %v", err)
	}
	if health.Status != "ok" || health.Rooms != 0 || health.Humans != 0 {
		t.Fatalf("unexpected initial healthz: %+v", health)
	}

	// Loopback Vite dev origin must be accepted.
	dialCtx, dialCancel := context.WithTimeout(ctx, 2*time.Second)
	defer dialCancel()
	devConn, _, err := websocket.Dial(dialCtx, wsURL(srv, "/ws?room=dev"), &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{"http://localhost:5173"}},
	})
	if err != nil {
		t.Fatalf("expected localhost dev origin to be accepted: %v", err)
	}
	_ = devConn.Close(websocket.StatusNormalClosure, "")

	// Cross-origin attacker domain must be rejected.
	badConn, _, err := websocket.Dial(dialCtx, wsURL(srv, "/ws?room=dev"), &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{"https://evil.example.com"}},
	})
	if err == nil {
		_ = badConn.CloseNow()
		t.Fatal("expected untrusted cross-origin WebSocket dial to be rejected")
	}
}

func TestWebSocketRoundTripAndOutOfOrderSeqDrop(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	hub := arena.NewHub(ctx, 2)
	srv := httptest.NewServer(newHandler(hub))
	defer srv.Close()

	conn, _, err := websocket.Dial(ctx, wsURL(srv, "/ws?room=alpha"), nil)
	if err != nil {
		t.Fatalf("websocket.Dial: %v", err)
	}
	defer conn.CloseNow()

	typ, welcomeRaw, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read welcome: %v", err)
	}
	if typ != websocket.MessageBinary {
		t.Fatalf("expected binary welcome frame, got %v", typ)
	}
	welcome, err := protocol.DecodeWelcome(welcomeRaw)
	if err != nil {
		t.Fatalf("DecodeWelcome: %v", err)
	}
	if welcome.PlayerID == 0 || welcome.SimHz != sim.SimHz || welcome.ArenaHalf != sim.ArenaHalf {
		t.Fatalf("unexpected welcome: %+v", welcome)
	}

	// Configure 0ms LAN with 1 bot.
	cfgRaw := protocol.EncodeNetConfig(nil, protocol.NetConfig{
		LatencyMs:  0,
		JitterMs:   0,
		LossPct:    0,
		SnapshotHz: 60,
		BotCount:   1,
		LagComp:    true,
	})
	if err := conn.Write(ctx, websocket.MessageBinary, cfgRaw); err != nil {
		t.Fatalf("write netconfig: %v", err)
	}

	// Send Seq=2 first, then out-of-order Seq=1 and duplicate Seq=2.
	in2 := protocol.EncodeInput(nil, protocol.InputFrame{
		Seq:          2,
		Mask:         sim.InputRight,
		AimYaw:       0.75,
		ClientTimeMs: 2222,
	})
	in1Stale := protocol.EncodeInput(nil, protocol.InputFrame{
		Seq:          1,
		Mask:         sim.InputLeft,
		AimYaw:       -0.75,
		ClientTimeMs: 1111,
	})
	in2Dup := protocol.EncodeInput(nil, protocol.InputFrame{
		Seq:          2,
		Mask:         sim.InputLeft,
		AimYaw:       -1.25,
		ClientTimeMs: 9999,
	})
	for _, frame := range [][]byte{in2, in1Stale, in2Dup} {
		if err := conn.Write(ctx, websocket.MessageBinary, frame); err != nil {
			t.Fatalf("write input: %v", err)
		}
	}

	var ackedSnap protocol.SnapshotFrame
	seenAck2 := 0
	for seenAck2 < 3 {
		_, pkt, readErr := conn.Read(ctx)
		if readErr != nil {
			t.Fatalf("read snapshot: %v", readErr)
		}
		snap, decErr := protocol.DecodeSnapshot(pkt)
		if decErr != nil {
			t.Fatalf("DecodeSnapshot: %v", decErr)
		}
		if snap.AckSeq >= 2 {
			ackedSnap = snap
			seenAck2++
			if snap.AckSeq != 2 || snap.EchoClientTimeMs != 2222 {
				t.Fatalf("out-of-order/dup frame polluted ack/echo: ackSeq=%d echo=%d", snap.AckSeq, snap.EchoClientTimeMs)
			}
		}
	}

	foundSelf := false
	for _, ent := range ackedSnap.Entities {
		if ent.ID == welcome.PlayerID {
			foundSelf = true
			if math.Abs(float64(ent.Yaw-0.75)) > 1e-5 {
				t.Fatalf("expected yaw 0.75 from seq=2, got %v", ent.Yaw)
			}
		}
	}
	if !foundSelf {
		t.Fatalf("local player %d missing from snapshot entities", welcome.PlayerID)
	}
}

func TestWebSocketRejectsNaNInputWithoutCorruptingRoom(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	hub := arena.NewHub(ctx, 1)
	srv := httptest.NewServer(newHandler(hub))
	defer srv.Close()

	observer, _, err := websocket.Dial(ctx, wsURL(srv, "/ws?room=nan-guard"), nil)
	if err != nil {
		t.Fatalf("dial observer: %v", err)
	}
	defer observer.CloseNow()
	if _, _, err := observer.Read(ctx); err != nil {
		t.Fatalf("observer welcome: %v", err)
	}

	attacker, _, err := websocket.Dial(ctx, wsURL(srv, "/ws?room=nan-guard"), nil)
	if err != nil {
		t.Fatalf("dial attacker: %v", err)
	}
	defer attacker.CloseNow()
	if _, _, err := attacker.Read(ctx); err != nil {
		t.Fatalf("attacker welcome: %v", err)
	}

	badFrame := protocol.EncodeInput(nil, protocol.InputFrame{Seq: 1, Mask: sim.InputRight, AimYaw: 0, ClientTimeMs: 100})
	binary.BigEndian.PutUint32(badFrame[6:10], 0x7fc00001) // NaN
	if err := attacker.Write(ctx, websocket.MessageBinary, badFrame); err != nil {
		t.Fatalf("write NaN frame: %v", err)
	}

	// Drain any already-in-flight snapshot on attacker until close arrives.
	var closeErr error
	for i := 0; i < 16; i++ {
		_, _, err = attacker.Read(ctx)
		if err != nil {
			closeErr = err
			break
		}
	}
	if closeErr == nil {
		t.Fatal("expected server to close WebSocket on NaN input frame")
	}
	if status := websocket.CloseStatus(closeErr); status != websocket.StatusPolicyViolation {
		t.Fatalf("expected StatusPolicyViolation (1008), got status=%v err=%v", status, closeErr)
	}

	// Observer must continue receiving clean finite snapshots.
	for i := 0; i < 3; i++ {
		_, pkt, err := observer.Read(ctx)
		if err != nil {
			t.Fatalf("observer read after attacker kick: %v", err)
		}
		snap, err := protocol.DecodeSnapshot(pkt)
		if err != nil {
			t.Fatalf("observer DecodeSnapshot: %v", err)
		}
		for _, ent := range snap.Entities {
			if math.IsNaN(float64(ent.X)) || math.IsNaN(float64(ent.Z)) || math.IsNaN(float64(ent.Yaw)) {
				t.Fatalf("NaN leaked into entity state: %+v", ent)
			}
		}
	}
}

func TestWebSocketTickCreditCapAgainstSpeedhackSpam(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	hub := arena.NewHub(ctx, 0)
	srv := httptest.NewServer(newHandler(hub))
	defer srv.Close()

	conn, _, err := websocket.Dial(ctx, wsURL(srv, "/ws?room=credit-cap"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()

	_, welcomeRaw, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read welcome: %v", err)
	}
	welcome, err := protocol.DecodeWelcome(welcomeRaw)
	if err != nil {
		t.Fatalf("DecodeWelcome: %v", err)
	}

	// Flood 64 sequential input frames immediately (8 frames/tick * 8 ticks).
	for seq := uint32(1); seq <= 64; seq++ {
		raw := protocol.EncodeInput(nil, protocol.InputFrame{
			Seq:          seq,
			Mask:         sim.InputRight | sim.InputBoost,
			AimYaw:       0,
			ClientTimeMs: seq * 2,
		})
		if err := conn.Write(ctx, websocket.MessageBinary, raw); err != nil {
			t.Fatalf("write spam seq %d: %v", seq, err)
		}
	}

	var lastSnap protocol.SnapshotFrame
	for i := 0; i < 6; i++ {
		_, pkt, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read snapshot %d: %v", i, err)
		}
		snap, err := protocol.DecodeSnapshot(pkt)
		if err != nil {
			t.Fatalf("DecodeSnapshot: %v", err)
		}
		elapsedTicks := snap.ServerTick - welcome.ServerTick
		if snap.AckSeq > elapsedTicks {
			t.Fatalf("speedhack exceeded 60Hz tick-credit bound: ackSeq=%d > elapsedTicks=%d", snap.AckSeq, elapsedTicks)
		}
		lastSnap = snap
	}
	if lastSnap.AckSeq == 0 {
		t.Fatal("expected spammer inputs to advance at 60Hz, got ackSeq=0")
	}
}

func TestWebSocketDeadRoomRaceSafety(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	hub := arena.NewHub(ctx, 0)
	hub.SetEmptyTTL(8 * time.Millisecond)
	srv := httptest.NewServer(newHandler(hub))
	defer srv.Close()

	var wg sync.WaitGroup
	errCh := make(chan error, 8)
	for worker := 0; worker < 6; worker++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for iter := 0; iter < 8; iter++ {
				cctx, ccancel := context.WithTimeout(ctx, time.Second)
				conn, _, err := websocket.Dial(cctx, wsURL(srv, "/ws?room=race-ws"), nil)
				if err != nil {
					ccancel()
					errCh <- err
					return
				}
				_, welcomeRaw, err := conn.Read(cctx)
				if err == nil {
					_, err = protocol.DecodeWelcome(welcomeRaw)
				}
				if err == nil {
					_, snapRaw, readErr := conn.Read(cctx)
					if readErr != nil {
						err = readErr
					} else {
						_, err = protocol.DecodeSnapshot(snapRaw)
					}
				}
				_ = conn.Close(websocket.StatusNormalClosure, "")
				ccancel()
				if err != nil {
					errCh <- err
					return
				}
				time.Sleep(4 * time.Millisecond)
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("WebSocket dead-room race error: %v", err)
	}
}
