package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/ieuforu/netdrift/server/internal/arena"
	"github.com/ieuforu/netdrift/server/internal/protocol"
	"github.com/ieuforu/netdrift/server/internal/web"
)

var version = "0.1.0"

const (
	wsReadLimitBytes = 64
	wsWriteTimeout   = 5 * time.Second
)

var wsOriginPatterns = []string{
	"localhost:*",
	"127.0.0.1:*",
	"[::1]:*",
	"localhost",
	"127.0.0.1",
	"[::1]",
}

type healthResponse struct {
	Status string `json:"status"`
	arena.Stats
}

func newHandler(hub *arena.Hub) http.Handler {
	mux := http.NewServeMux()
	staticHandler := web.Handler()

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusOK)
			return
		}
		resp := healthResponse{
			Status: "ok",
			Stats:  hub.Stats(),
		}
		_ = json.NewEncoder(w).Encode(resp)
	})

	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		handleWS(hub, w, r)
	})

	mux.Handle("/", staticHandler)
	return mux
}

func handleWS(hub *arena.Hub, w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: wsOriginPatterns,
	})
	if err != nil {
		return
	}
	defer func() {
		_ = conn.CloseNow()
	}()
	conn.SetReadLimit(wsReadLimitBytes)

	connCtx, connCancel := context.WithCancel(r.Context())
	defer connCancel()

	roomName := r.URL.Query().Get("room")
	client, welcome, err := hub.Join(connCtx, roomName)
	if err != nil {
		_ = conn.Close(websocket.StatusTryAgainLater, "room unavailable")
		return
	}

	wctx, wcancel := context.WithTimeout(connCtx, wsWriteTimeout)
	err = conn.Write(wctx, websocket.MessageBinary, protocol.EncodeWelcome(welcome))
	wcancel()
	if err != nil {
		client.Room.Leave(client.ID)
		return
	}

	var wg sync.WaitGroup
	wg.Add(2)

	// Inbound network-emulated pipe -> authoritative client input queue.
	go func() {
		defer wg.Done()
		for pkt := range client.InPipe.Out() {
			in, decErr := protocol.DecodeInput(pkt)
			if decErr == nil {
				client.PushInput(in)
			}
		}
	}()

	// Authoritative snapshot outbound network-emulated pipe -> WebSocket binary frames.
	go func() {
		defer wg.Done()
		defer connCancel()
		for pkt := range client.OutPipe.Out() {
			pctx, pcancel := context.WithTimeout(connCtx, wsWriteTimeout)
			writeErr := conn.Write(pctx, websocket.MessageBinary, pkt)
			pcancel()
			if writeErr != nil {
				return
			}
		}
	}()

	var closeCode websocket.StatusCode
	var closeReason string

readLoop:
	for {
		typ, data, readErr := conn.Read(connCtx)
		if readErr != nil {
			break
		}
		if typ != websocket.MessageBinary || len(data) == 0 {
			closeCode = websocket.StatusUnsupportedData
			closeReason = "binary frames required"
			break
		}

		switch data[0] {
		case protocol.MsgInput:
			if len(data) != protocol.InputFrameSize {
				closeCode = websocket.StatusPolicyViolation
				closeReason = "invalid input size"
				break readLoop
			}
			if _, decErr := protocol.DecodeInput(data); decErr != nil {
				closeCode = websocket.StatusPolicyViolation
				closeReason = "invalid input frame"
				break readLoop
			}
			client.InPipe.Enqueue(data)

		case protocol.MsgNetConfig:
			if len(data) != protocol.NetConfigFrameSize {
				closeCode = websocket.StatusPolicyViolation
				closeReason = "invalid netconfig size"
				break readLoop
			}
			cfg, decErr := protocol.DecodeNetConfig(data)
			if decErr != nil {
				closeCode = websocket.StatusPolicyViolation
				closeReason = "invalid netconfig"
				break readLoop
			}
			client.ApplyNetConfig(cfg)
			client.Room.SetBotCount(int(cfg.BotCount))

		default:
			closeCode = websocket.StatusPolicyViolation
			closeReason = "unknown message type"
			break readLoop
		}
	}

	connCancel()
	client.Room.Leave(client.ID)
	wg.Wait()

	if closeCode != 0 {
		_ = conn.Close(closeCode, closeReason)
	}
}

func main() {
	addr := flag.String("addr", ":8080", "HTTP listen address")
	bots := flag.Int("bots", 3, "default AI bots per room (0..6)")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("netdrift %s\n", version)
		return
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	hub := arena.NewHub(ctx, *bots)
	srv := &http.Server{
		Addr:              *addr,
		Handler:           newHandler(hub),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		BaseContext: func(net.Listener) context.Context {
			return ctx
		},
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("netdrift %s listening on %s (default bots=%d)", version, *addr, *bots)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		if err != nil {
			log.Fatalf("server error: %v", err)
		}
	case <-ctx.Done():
		stop()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			log.Printf("graceful shutdown error: %v", err)
		}
	}
}
