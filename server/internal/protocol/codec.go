package protocol

import (
	"encoding/binary"
	"errors"
	"math"
)

const (
	MsgInput     uint8 = 0x01
	MsgNetConfig uint8 = 0x02
	MsgWelcome   uint8 = 0x10
	MsgSnapshot  uint8 = 0x11

	InputFrameSize     = 14
	NetConfigFrameSize = 9
	WelcomeFrameSize   = 15
	SnapshotHeaderSize = 17
	EntityRecordSize   = 34
	PulseRecordSize    = 14

	EntityFlagBot        uint8 = 1 << 0
	EntityFlagBoosting   uint8 = 1 << 1
	EntityFlagHitFlash   uint8 = 1 << 2
	EntityFlagShielded   uint8 = 1 << 3
	EntityFlagHitConfirm uint8 = 1 << 4

	NetFlagLagComp uint8 = 1 << 0
)

var (
	ErrShortFrame   = errors.New("protocol: frame too short")
	ErrUnknownType  = errors.New("protocol: unknown message type")
	ErrInvalidValue = errors.New("protocol: invalid value")
)

type InputFrame struct {
	Seq          uint32
	Mask         uint8
	AimYaw       float32
	ClientTimeMs uint32
}

type NetConfig struct {
	LatencyMs  uint16 // full RTT latency in ms (split 50/50 inbound/outbound)
	JitterMs   uint16 // full RTT jitter range in ms
	LossPct    uint8  // 0..35% per-direction packet loss
	SnapshotHz uint8  // 10, 20, 30, or 60
	BotCount   uint8  // 0..6
	LagComp    bool
}

type WelcomeFrame struct {
	PlayerID   uint16
	SimHz      uint8
	SnapshotHz uint8
	ArenaHalf  float32
	ServerTick uint32
	RoomPeers  uint16
}

type EntityState struct {
	ID         uint16
	Flags      uint8
	Score      uint8
	HP         uint8
	ColorIdx   uint8
	X          float32
	Z          float32
	VX         float32
	VZ         float32
	Yaw        float32
	BoostCD    float32
	BoostTimer float32
}

type PulseState struct {
	ID      uint16
	OwnerID uint16
	X       float32
	Z       float32
	Yaw     float32
}

type SnapshotFrame struct {
	ServerTick       uint32
	AckSeq           uint32
	EchoClientTimeMs uint32
	ServerStepUs     uint16
	Entities         []EntityState
	Pulses           []PulseState
}

func DecodeInput(buf []byte) (InputFrame, error) {
	if len(buf) < InputFrameSize {
		return InputFrame{}, ErrShortFrame
	}
	if buf[0] != MsgInput {
		return InputFrame{}, ErrUnknownType
	}
	aimYaw := math.Float32frombits(binary.BigEndian.Uint32(buf[6:10]))
	if math.IsNaN(float64(aimYaw)) || math.IsInf(float64(aimYaw), 0) {
		return InputFrame{}, ErrInvalidValue
	}
	return InputFrame{
		Seq:          binary.BigEndian.Uint32(buf[1:5]),
		Mask:         buf[5] & 0x3F,
		AimYaw:       aimYaw,
		ClientTimeMs: binary.BigEndian.Uint32(buf[10:14]),
	}, nil
}

func EncodeInput(dst []byte, in InputFrame) []byte {
	if cap(dst) < InputFrameSize {
		dst = make([]byte, InputFrameSize)
	} else {
		dst = dst[:InputFrameSize]
	}
	dst[0] = MsgInput
	binary.BigEndian.PutUint32(dst[1:5], in.Seq)
	dst[5] = in.Mask & 0x3F
	binary.BigEndian.PutUint32(dst[6:10], math.Float32bits(in.AimYaw))
	binary.BigEndian.PutUint32(dst[10:14], in.ClientTimeMs)
	return dst
}

func EncodeNetConfig(dst []byte, cfg NetConfig) []byte {
	if cap(dst) < NetConfigFrameSize {
		dst = make([]byte, NetConfigFrameSize)
	} else {
		dst = dst[:NetConfigFrameSize]
	}
	dst[0] = MsgNetConfig
	binary.BigEndian.PutUint16(dst[1:3], cfg.LatencyMs)
	binary.BigEndian.PutUint16(dst[3:5], cfg.JitterMs)
	dst[5] = cfg.LossPct
	dst[6] = cfg.SnapshotHz
	dst[7] = cfg.BotCount
	var flags uint8
	if cfg.LagComp {
		flags |= NetFlagLagComp
	}
	dst[8] = flags
	return dst
}

func DecodeNetConfig(buf []byte) (NetConfig, error) {
	if len(buf) < NetConfigFrameSize {
		return NetConfig{}, ErrShortFrame
	}
	if buf[0] != MsgNetConfig {
		return NetConfig{}, ErrUnknownType
	}
	latency := binary.BigEndian.Uint16(buf[1:3])
	if latency > 500 {
		latency = 500
	}
	jitter := binary.BigEndian.Uint16(buf[3:5])
	if jitter > 150 {
		jitter = 150
	}
	loss := buf[5]
	if loss > 35 {
		loss = 35
	}
	hz := buf[6]
	switch hz {
	case 10, 20, 30, 60:
	default:
		hz = 60
	}
	bots := buf[7]
	if bots > 6 {
		bots = 6
	}
	return NetConfig{
		LatencyMs:  latency,
		JitterMs:   jitter,
		LossPct:    loss,
		SnapshotHz: hz,
		BotCount:   bots,
		LagComp:    (buf[8] & NetFlagLagComp) != 0,
	}, nil
}

func EncodeWelcome(w WelcomeFrame) []byte {
	buf := make([]byte, WelcomeFrameSize)
	buf[0] = MsgWelcome
	binary.BigEndian.PutUint16(buf[1:3], w.PlayerID)
	buf[3] = w.SimHz
	buf[4] = w.SnapshotHz
	binary.BigEndian.PutUint32(buf[5:9], math.Float32bits(w.ArenaHalf))
	binary.BigEndian.PutUint32(buf[9:13], w.ServerTick)
	binary.BigEndian.PutUint16(buf[13:15], w.RoomPeers)
	return buf
}

func DecodeWelcome(buf []byte) (WelcomeFrame, error) {
	if len(buf) < WelcomeFrameSize {
		return WelcomeFrame{}, ErrShortFrame
	}
	if buf[0] != MsgWelcome {
		return WelcomeFrame{}, ErrUnknownType
	}
	return WelcomeFrame{
		PlayerID:   binary.BigEndian.Uint16(buf[1:3]),
		SimHz:      buf[3],
		SnapshotHz: buf[4],
		ArenaHalf:  math.Float32frombits(binary.BigEndian.Uint32(buf[5:9])),
		ServerTick: binary.BigEndian.Uint32(buf[9:13]),
		RoomPeers:  binary.BigEndian.Uint16(buf[13:15]),
	}, nil
}

func quantizeYaw(yaw float32) uint16 {
	norm := math.Mod(float64(yaw), 2*math.Pi)
	if norm < 0 {
		norm += 2 * math.Pi
	}
	q := uint32(math.Round(norm / (2 * math.Pi) * 65535.0))
	if q > 65535 {
		q = 65535
	}
	return uint16(q)
}

func EncodeSnapshot(dst []byte, s SnapshotFrame) []byte {
	nEnt := len(s.Entities)
	if nEnt > 255 {
		nEnt = 255
	}
	nPul := len(s.Pulses)
	if nPul > 255 {
		nPul = 255
	}
	total := SnapshotHeaderSize + nEnt*EntityRecordSize + nPul*PulseRecordSize
	if cap(dst) < total {
		dst = make([]byte, total)
	} else {
		dst = dst[:total]
	}

	dst[0] = MsgSnapshot
	binary.BigEndian.PutUint32(dst[1:5], s.ServerTick)
	binary.BigEndian.PutUint32(dst[5:9], s.AckSeq)
	binary.BigEndian.PutUint32(dst[9:13], s.EchoClientTimeMs)
	binary.BigEndian.PutUint16(dst[13:15], s.ServerStepUs)
	dst[15] = uint8(nEnt)
	dst[16] = uint8(nPul)

	off := SnapshotHeaderSize
	for i := 0; i < nEnt; i++ {
		e := s.Entities[i]
		binary.BigEndian.PutUint16(dst[off:off+2], e.ID)
		dst[off+2] = e.Flags
		dst[off+3] = e.Score
		dst[off+4] = e.HP
		dst[off+5] = e.ColorIdx
		binary.BigEndian.PutUint32(dst[off+6:off+10], math.Float32bits(e.X))
		binary.BigEndian.PutUint32(dst[off+10:off+14], math.Float32bits(e.Z))
		binary.BigEndian.PutUint32(dst[off+14:off+18], math.Float32bits(e.VX))
		binary.BigEndian.PutUint32(dst[off+18:off+22], math.Float32bits(e.VZ))
		binary.BigEndian.PutUint32(dst[off+22:off+26], math.Float32bits(e.Yaw))
		binary.BigEndian.PutUint32(dst[off+26:off+30], math.Float32bits(e.BoostCD))
		binary.BigEndian.PutUint32(dst[off+30:off+34], math.Float32bits(e.BoostTimer))
		off += EntityRecordSize
	}

	for i := 0; i < nPul; i++ {
		p := s.Pulses[i]
		binary.BigEndian.PutUint16(dst[off:off+2], p.ID)
		binary.BigEndian.PutUint16(dst[off+2:off+4], p.OwnerID)
		binary.BigEndian.PutUint32(dst[off+4:off+8], math.Float32bits(p.X))
		binary.BigEndian.PutUint32(dst[off+8:off+12], math.Float32bits(p.Z))
		binary.BigEndian.PutUint16(dst[off+12:off+14], quantizeYaw(p.Yaw))
		off += PulseRecordSize
	}
	return dst
}

func DecodeSnapshot(buf []byte) (SnapshotFrame, error) {
	if len(buf) < SnapshotHeaderSize {
		return SnapshotFrame{}, ErrShortFrame
	}
	if buf[0] != MsgSnapshot {
		return SnapshotFrame{}, ErrUnknownType
	}
	nEnt := int(buf[15])
	nPul := int(buf[16])
	want := SnapshotHeaderSize + nEnt*EntityRecordSize + nPul*PulseRecordSize
	if len(buf) < want {
		return SnapshotFrame{}, ErrShortFrame
	}
	s := SnapshotFrame{
		ServerTick:       binary.BigEndian.Uint32(buf[1:5]),
		AckSeq:           binary.BigEndian.Uint32(buf[5:9]),
		EchoClientTimeMs: binary.BigEndian.Uint32(buf[9:13]),
		ServerStepUs:     binary.BigEndian.Uint16(buf[13:15]),
		Entities:         make([]EntityState, nEnt),
		Pulses:           make([]PulseState, nPul),
	}
	off := SnapshotHeaderSize
	for i := 0; i < nEnt; i++ {
		s.Entities[i] = EntityState{
			ID:         binary.BigEndian.Uint16(buf[off : off+2]),
			Flags:      buf[off+2],
			Score:      buf[off+3],
			HP:         buf[off+4],
			ColorIdx:   buf[off+5],
			X:          math.Float32frombits(binary.BigEndian.Uint32(buf[off+6 : off+10])),
			Z:          math.Float32frombits(binary.BigEndian.Uint32(buf[off+10 : off+14])),
			VX:         math.Float32frombits(binary.BigEndian.Uint32(buf[off+14 : off+18])),
			VZ:         math.Float32frombits(binary.BigEndian.Uint32(buf[off+18 : off+22])),
			Yaw:        math.Float32frombits(binary.BigEndian.Uint32(buf[off+22 : off+26])),
			BoostCD:    math.Float32frombits(binary.BigEndian.Uint32(buf[off+26 : off+30])),
			BoostTimer: math.Float32frombits(binary.BigEndian.Uint32(buf[off+30 : off+34])),
		}
		off += EntityRecordSize
	}
	for i := 0; i < nPul; i++ {
		s.Pulses[i] = PulseState{
			ID:      binary.BigEndian.Uint16(buf[off : off+2]),
			OwnerID: binary.BigEndian.Uint16(buf[off+2 : off+4]),
			X:       math.Float32frombits(binary.BigEndian.Uint32(buf[off+4 : off+8])),
			Z:       math.Float32frombits(binary.BigEndian.Uint32(buf[off+8 : off+12])),
			Yaw:     float32(float64(binary.BigEndian.Uint16(buf[off+12:off+14])) / 65535.0 * (2 * math.Pi)),
		}
		off += PulseRecordSize
	}
	return s, nil
}
