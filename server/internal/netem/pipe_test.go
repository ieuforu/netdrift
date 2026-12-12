package netem

import (
	"context"
	"encoding/binary"
	"sync"
	"testing"
	"time"
)

func TestPipeZeroDelayConcurrentCloseSafety(t *testing.T) {
	payload := []byte{0x11, 0x01, 0x02, 0x03}

	for iter := 0; iter < 300; iter++ {
		ctx, cancel := context.WithCancel(context.Background())
		p := NewPipe(ctx, 16, 64)

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range p.Out() {
			}
		}()

		for w := 0; w < 4; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < 64; i++ {
					p.Enqueue(payload)
				}
			}()
		}

		// Cancel mid-flight while 0ms fast-path Enqueue callers send to p.out.
		cancel()
		wg.Wait()

		if p.Enqueue(payload) {
			t.Fatal("expected Enqueue on closed Pipe to return false")
		}
	}
}

func TestPipePreservesFIFOAcrossDelayedToZeroDelayTransition(t *testing.T) {
	for iter := 0; iter < 40; iter++ {
		ctx, cancel := context.WithCancel(context.Background())
		p := NewPipe(ctx, 256, 256)

		p.SetConfig(Config{DelayMs: 4, JitterMs: 0, LossPct: 0})
		const delayedCount = 8
		for seq := uint32(1); seq <= delayedCount; seq++ {
			var buf [4]byte
			binary.BigEndian.PutUint32(buf[:], seq)
			if !p.Enqueue(buf[:]) {
				t.Fatalf("iter %d: failed to enqueue delayed packet %d", iter, seq)
			}
		}

		p.SetConfig(Config{DelayMs: 0, JitterMs: 0, LossPct: 0})
		time.Sleep(4 * time.Millisecond)

		const fastCount = 32
		for seq := uint32(delayedCount + 1); seq <= delayedCount+fastCount; seq++ {
			var buf [4]byte
			binary.BigEndian.PutUint32(buf[:], seq)
			if !p.Enqueue(buf[:]) {
				t.Fatalf("iter %d: failed to enqueue fast packet %d", iter, seq)
			}
		}

		total := delayedCount + fastCount
		var prev uint32
		deadline := time.After(500 * time.Millisecond)
		for got := 0; got < total; got++ {
			select {
			case pkt := <-p.Out():
				seq := binary.BigEndian.Uint32(pkt)
				if seq <= prev {
					cancel()
					t.Fatalf("iter %d: out-of-order delivery across 0ms transition: got seq=%d after prev=%d", iter, seq, prev)
				}
				prev = seq
			case <-deadline:
				cancel()
				t.Fatalf("iter %d: timed out after %d/%d packets", iter, got, total)
			}
		}
		cancel()
	}
}
