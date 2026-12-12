package netem

import (
	"container/heap"
	"context"
	"math/rand/v2"
	"sync"
	"time"
)

// Config controls synthetic one-way link impairment.
type Config struct {
	DelayMs  int // one-way base latency in ms
	JitterMs int // +/- half-range jitter in ms
	LossPct  int // 0..35 percent drop probability
}

type scheduledPacket struct {
	deliverAt time.Time
	seq       uint64
	payload   []byte
}

type packetHeap []scheduledPacket

func (h packetHeap) Len() int { return len(h) }
func (h packetHeap) Less(i, j int) bool {
	if h[i].deliverAt.Equal(h[j].deliverAt) {
		return h[i].seq < h[j].seq
	}
	return h[i].deliverAt.Before(h[j].deliverAt)
}
func (h packetHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i] }
func (h *packetHeap) Push(x any)   { *h = append(*h, x.(scheduledPacket)) }
func (h *packetHeap) Pop() any     { old := *h; n := len(old); x := old[n-1]; *h = old[:n-1]; return x }

// Pipe is a single-goroutine priority-queue network emulator that injects
// real latency, jitter, and Bernoulli packet loss on binary frames.
type Pipe struct {
	mu      sync.Mutex
	closed  bool
	cfg     Config
	q       packetHeap
	seq     uint64
	maxSize int
	wake    chan struct{}
	out     chan []byte
}

func NewPipe(ctx context.Context, outBuf, maxQueued int) *Pipe {
	p := &Pipe{
		maxSize: maxQueued,
		wake:    make(chan struct{}, 1),
		out:     make(chan []byte, outBuf),
	}
	go p.run(ctx)
	return p
}

func (p *Pipe) Out() <-chan []byte {
	return p.out
}

func (p *Pipe) SetConfig(cfg Config) {
	p.mu.Lock()
	p.cfg = cfg
	p.mu.Unlock()
}

// Enqueue copies payload (so caller buffers may be reused) and schedules delivery.
// Returns false if dropped due to simulated packet loss, pipe closure, or queue saturation.
func (p *Pipe) Enqueue(payload []byte) bool {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return false
	}
	cfg := p.cfg
	if cfg.LossPct > 0 && rand.IntN(100) < cfg.LossPct {
		p.mu.Unlock()
		return false
	}
	if cfg.DelayMs <= 0 && cfg.JitterMs <= 0 && len(p.q) == 0 {
		cp := make([]byte, len(payload))
		copy(cp, payload)
		var sent bool
		select {
		case p.out <- cp:
			sent = true
		default:
			sent = false
		}
		p.mu.Unlock()
		return sent
	}
	if len(p.q) >= p.maxSize {
		p.mu.Unlock()
		return false
	}

	delayMs := cfg.DelayMs
	if cfg.JitterMs > 0 {
		half := cfg.JitterMs / 2
		if half > 0 {
			delayMs += rand.IntN(cfg.JitterMs+1) - half
		}
	}
	if delayMs < 0 {
		delayMs = 0
	}

	cp := make([]byte, len(payload))
	copy(cp, payload)
	p.seq++
	heap.Push(&p.q, scheduledPacket{
		deliverAt: time.Now().Add(time.Duration(delayMs) * time.Millisecond),
		seq:       p.seq,
		payload:   cp,
	})
	p.mu.Unlock()

	select {
	case p.wake <- struct{}{}:
	default:
	}
	return true
}

func (p *Pipe) run(ctx context.Context) {
	defer func() {
		p.mu.Lock()
		p.closed = true
		p.q = nil
		close(p.out)
		p.mu.Unlock()
	}()
	timer := time.NewTimer(time.Hour)
	if !timer.Stop() {
		<-timer.C
	}
	defer timer.Stop()

	for {
		if ctx.Err() != nil {
			return
		}
		p.mu.Lock()
		var wait time.Duration
		hasNext := len(p.q) > 0
		if hasNext {
			now := time.Now()
			for len(p.q) > 0 && !p.q[0].deliverAt.After(now) {
				if ctx.Err() != nil {
					p.mu.Unlock()
					return
				}
				pkt := heap.Pop(&p.q).(scheduledPacket)
				select {
				case p.out <- pkt.payload:
				default:
					// Drop stale frame if downstream consumer is backed up.
				}
			}
			hasNext = len(p.q) > 0
			if hasNext {
				wait = time.Until(p.q[0].deliverAt)
				if wait < 0 {
					wait = 0
				}
			}
		}
		p.mu.Unlock()

		if hasNext {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(wait)
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			case <-p.wake:
			}
		} else {
			select {
			case <-ctx.Done():
				return
			case <-p.wake:
			}
		}
	}
}
