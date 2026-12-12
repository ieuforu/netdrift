package arena

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/ieuforu/netdrift/server/internal/protocol"
)

const maxRooms = 128

var (
	ErrRoomClosed   = errors.New("arena: room closed")
	ErrRoomFull     = errors.New("arena: room full")
	ErrTooManyRooms = errors.New("arena: too many rooms")
)

type Stats struct {
	Rooms  int `json:"rooms"`
	Humans int `json:"humans"`
}

type Hub struct {
	ctx         context.Context
	defaultBots int

	mu       sync.Mutex
	emptyTTL time.Duration
	rooms    map[string]*Room
}

func NewHub(ctx context.Context, defaultBots int) *Hub {
	if defaultBots < 0 {
		defaultBots = 0
	}
	if defaultBots > maxBots {
		defaultBots = maxBots
	}
	return &Hub{
		ctx:         ctx,
		defaultBots: defaultBots,
		emptyTTL:    defaultEmptyTTL,
		rooms:       make(map[string]*Room),
	}
}

func (h *Hub) SetEmptyTTL(d time.Duration) {
	if d <= 0 {
		d = defaultEmptyTTL
	}
	h.mu.Lock()
	h.emptyTTL = d
	h.mu.Unlock()
}

func NormalizeRoom(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
			if b.Len() >= 24 {
				break
			}
		}
	}
	if b.Len() == 0 {
		return "lobby"
	}
	return b.String()
}

func (h *Hub) GetOrCreate(rawName string) (*Room, error) {
	if err := h.ctx.Err(); err != nil {
		return nil, err
	}
	name := NormalizeRoom(rawName)
	h.mu.Lock()
	defer h.mu.Unlock()

	if err := h.ctx.Err(); err != nil {
		return nil, err
	}

	if room, ok := h.rooms[name]; ok {
		if !room.IsClosed() {
			return room, nil
		}
		delete(h.rooms, name)
	}

	if len(h.rooms) >= maxRooms {
		for k, r := range h.rooms {
			if r.IsClosed() {
				delete(h.rooms, k)
			}
		}
		if len(h.rooms) >= maxRooms {
			return nil, ErrTooManyRooms
		}
	}

	room := newRoomWithTTL(h.ctx, name, h.defaultBots, h.emptyTTL, func(dead *Room) {
		h.mu.Lock()
		if cur, ok := h.rooms[dead.name]; ok && cur == dead {
			delete(h.rooms, dead.name)
		}
		h.mu.Unlock()
	})
	h.rooms[name] = room
	return room, nil
}

func (h *Hub) Join(parent context.Context, rawName string) (*Client, protocol.WelcomeFrame, error) {
	for {
		if err := parent.Err(); err != nil {
			return nil, protocol.WelcomeFrame{}, err
		}
		if err := h.ctx.Err(); err != nil {
			return nil, protocol.WelcomeFrame{}, err
		}
		room, err := h.GetOrCreate(rawName)
		if err != nil {
			return nil, protocol.WelcomeFrame{}, err
		}
		client, welcome, err := room.Join(parent)
		if errors.Is(err, ErrRoomClosed) {
			continue
		}
		return client, welcome, err
	}
}

func (h *Hub) Stats() Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	rooms := 0
	humans := 0
	for _, r := range h.rooms {
		if r.IsClosed() {
			continue
		}
		rooms++
		humans += r.HumanCount()
	}
	return Stats{
		Rooms:  rooms,
		Humans: humans,
	}
}
