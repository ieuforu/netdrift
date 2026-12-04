package arena

import (
	"context"
	"strings"
	"sync"
)

type Stats struct {
	Rooms  int `json:"rooms"`
	Humans int `json:"humans"`
}

type Hub struct {
	ctx         context.Context
	defaultBots int

	mu    sync.Mutex
	rooms map[string]*Room
}

func NewHub(ctx context.Context, defaultBots int) *Hub {
	return &Hub{
		ctx:         ctx,
		defaultBots: defaultBots,
		rooms:       make(map[string]*Room),
	}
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

func (h *Hub) GetOrCreate(rawName string) *Room {
	name := NormalizeRoom(rawName)
	h.mu.Lock()
	defer h.mu.Unlock()
	if room, ok := h.rooms[name]; ok {
		return room
	}
	room := NewRoom(h.ctx, name, h.defaultBots, func(emptyName string) {
		h.mu.Lock()
		if cur, ok := h.rooms[emptyName]; ok && cur.HumanCount() == 0 {
			delete(h.rooms, emptyName)
		}
		h.mu.Unlock()
	})
	h.rooms[name] = room
	return room
}

func (h *Hub) Stats() Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	humans := 0
	for _, r := range h.rooms {
		humans += r.HumanCount()
	}
	return Stats{
		Rooms:  len(h.rooms),
		Humans: humans,
	}
}
