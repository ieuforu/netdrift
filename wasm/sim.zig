pub const ARENA_HALF: f32 = 24.0;
pub const CRAFT_RADIUS: f32 = 0.85;
pub const PILLAR_RADIUS: f32 = 2.2;
pub const DT: f32 = 1.0 / 60.0;

const ACCEL: f32 = 42.0;
const BOOST_IMPULSE: f32 = 22.0;
const BOOST_COOLDOWN: f32 = 1.6;
const BOOST_DURATION: f32 = 0.22;
const BASE_DRAG: f32 = 3.8;
const BOOST_DRAG: f32 = 1.5;
const MAX_SPEED: f32 = 15.0;
const MAX_BOOST_SPEED: f32 = 26.0;
const WALL_BOUNCE: f32 = 0.45;
const PILLAR_BOUNCE: f32 = 1.35;

const INPUT_UP: u32 = 1 << 0;
const INPUT_DOWN: u32 = 1 << 1;
const INPUT_LEFT: u32 = 1 << 2;
const INPUT_RIGHT: u32 = 1 << 3;
const INPUT_BOOST: u32 = 1 << 4;

const PILLARS = [4][2]f32{
    .{ -9.5, -9.5 },
    .{ 9.5, -9.5 },
    .{ -9.5, 9.5 },
    .{ 9.5, 9.5 },
};

// Flat f32 layout shared zero-copy with JS Float32Array:
// [0] x, [1] z, [2] vx, [3] vz, [4] yaw, [5] boostCd, [6] boostTimer
var state: [7]f32 = .{ 0, 0, 0, 0, 0, 0, 0 };

// Scratch buffers for single-call Server Reconciliation replay (up to 256 pending ticks = 4.2s)
var replay_masks: [256]u8 = @splat(0);
var replay_yaws: [256]f32 = @splat(0);

export fn getStatePtr() [*]f32 {
    return &state;
}

export fn getReplayMasksPtr() [*]u8 {
    return &replay_masks;
}

export fn getReplayYawsPtr() [*]f32 {
    return &replay_yaws;
}

export fn getArenaHalf() f32 {
    return ARENA_HALF;
}

export fn getCraftRadius() f32 {
    return CRAFT_RADIUS;
}

export fn getPillarRadius() f32 {
    return PILLAR_RADIUS;
}

export fn resetCraft(x: f32, z: f32, vx: f32, vz: f32, yaw: f32, boost_cd: f32, boost_timer: f32) void {
    state[0] = x;
    state[1] = z;
    state[2] = vx;
    state[3] = vz;
    state[4] = yaw;
    state[5] = boost_cd;
    state[6] = boost_timer;
}

fn stepInternal(mask: u32, aim_yaw: f32) void {
    var x = state[0];
    var z = state[1];
    var vx = state[2];
    var vz = state[3];
    var boost_cd = state[5];
    var boost_timer = state[6];

    var ix: f32 = 0.0;
    var iz: f32 = 0.0;
    if ((mask & INPUT_LEFT) != 0) ix -= 1.0;
    if ((mask & INPUT_RIGHT) != 0) ix += 1.0;
    if ((mask & INPUT_UP) != 0) iz -= 1.0;
    if ((mask & INPUT_DOWN) != 0) iz += 1.0;

    const input_len_sq = ix * ix + iz * iz;
    if (input_len_sq > 0.0) {
        const inv = 1.0 / @sqrt(input_len_sq);
        ix *= inv;
        iz *= inv;
    }

    boost_cd = @max(0.0, boost_cd - DT);
    boost_timer = @max(0.0, boost_timer - DT);

    if ((mask & INPUT_BOOST) != 0 and boost_cd <= 0.0) {
        var bx = ix;
        var bz = iz;
        if (input_len_sq == 0.0) {
            bx = @sin(aim_yaw);
            bz = @cos(aim_yaw);
        }
        vx += bx * BOOST_IMPULSE;
        vz += bz * BOOST_IMPULSE;
        boost_cd = BOOST_COOLDOWN;
        boost_timer = BOOST_DURATION;
    }

    vx += ix * ACCEL * DT;
    vz += iz * ACCEL * DT;

    const drag: f32 = if (boost_timer > 0.0) BOOST_DRAG else BASE_DRAG;
    const damp: f32 = 1.0 - drag * DT;
    vx *= damp;
    vz *= damp;

    const max_spd: f32 = if (boost_timer > 0.0) MAX_BOOST_SPEED else MAX_SPEED;
    const spd_sq = vx * vx + vz * vz;
    if (spd_sq > max_spd * max_spd) {
        const scale = max_spd / @sqrt(spd_sq);
        vx *= scale;
        vz *= scale;
    }

    x += vx * DT;
    z += vz * DT;

    const limit = ARENA_HALF - CRAFT_RADIUS;
    if (x < -limit) {
        x = -limit;
        if (vx < 0.0) vx = -vx * WALL_BOUNCE;
    } else if (x > limit) {
        x = limit;
        if (vx > 0.0) vx = -vx * WALL_BOUNCE;
    }

    if (z < -limit) {
        z = -limit;
        if (vz < 0.0) vz = -vz * WALL_BOUNCE;
    } else if (z > limit) {
        z = limit;
        if (vz > 0.0) vz = -vz * WALL_BOUNCE;
    }

    const min_dist = CRAFT_RADIUS + PILLAR_RADIUS;
    const min_dist_sq = min_dist * min_dist;
    for (PILLARS) |p| {
        const dx = x - p[0];
        const dz = z - p[1];
        const d_sq = dx * dx + dz * dz;
        if (d_sq < min_dist_sq) {
            var nx: f32 = 1.0;
            var nz: f32 = 0.0;
            if (d_sq > 1e-8) {
                const inv_d = 1.0 / @sqrt(d_sq);
                nx = dx * inv_d;
                nz = dz * inv_d;
            }
            x = p[0] + nx * min_dist;
            z = p[1] + nz * min_dist;
            const vn = vx * nx + vz * nz;
            if (vn < 0.0) {
                vx -= PILLAR_BOUNCE * vn * nx;
                vz -= PILLAR_BOUNCE * vn * nz;
            }
        }
    }

    state[0] = x;
    state[1] = z;
    state[2] = vx;
    state[3] = vz;
    state[4] = aim_yaw;
    state[5] = boost_cd;
    state[6] = boost_timer;
}

export fn stepCraft(mask: u32, aim_yaw: f32) void {
    stepInternal(mask, aim_yaw);
}

export fn replayBatch(count: u32) void {
    const n = @min(count, 256);
    var i: u32 = 0;
    while (i < n) : (i += 1) {
        stepInternal(@as(u32, replay_masks[i]), replay_yaws[i]);
    }
}
