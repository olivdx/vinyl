//! Groove blocks: `GrooveReader.compute` of public/vinyl/src/groove.js, bit for bit.
//! JS sums in f64 and rounds only when it stores into a Float32Array. So the sums here run in f64 and in the same
//! order, with SIMD across the 8 phases (never across the taps), and round only when stored.
use crate::{BLK, CAP, FINE, R_TAB, TAG, UP_T, W_IN, W_OUT, WALL0, WALL1, ctl, set_ctl};
use core::{arch::wasm32::*, f64::consts::TAU};

const UP: usize = 8;                    // fine samples per cut sample
const UT: usize = 32;                   // taps per phase
const BS: usize = 1024;                 // cut samples per block
const DB: usize = 2 * BS;               // values per wall of a block
const M_MAX: f64 = 300.0;               // half-width of the tip in fine samples; FINE, CAP and WALL0/1 are sized for it
const TAB_PER_REV: f64 = 64.0;
pub const WLEN: usize = 128;            // offsets per wall in W_IN and W_OUT

#[link(wasm_import_module = "env")]
unsafe extern "C" {
    /// Fills WALL0 / WALL1 with samples [start, start + count) of a wall, 0 outside the record.
    safe fn load_wall(wall: i32, start: i32, count: i32);
}

/// Radius of the groove centreline at unwrapped groove angle theta: `grooveRadius` of geometry.js on R_TAB.
/// NaN without a record.
pub fn groove_radius(theta: f64) -> f64 {
    let n = (ctl(ctl::R_TAB_LEN) as usize).min(131073);
    if n == 0 { return f64::NAN; }
    // SAFETY: only called below with indices < n, or with 0, 1 and 2 when x is NaN; nothing holds a reference into R_TAB.
    let p = |i: usize| unsafe { R_TAB.ptr().add(i).read() };
    let x = theta * (TAB_PER_REV / TAU);
    if x <= 0.0 { return p(0); }
    if x >= (n - 1) as f64 { return p(n - 1); }
    let i = x as usize;
    let f = x - i as f64;
    let (p1, p2) = (p(i), p(i + 1));
    let p0 = if i > 0 { p(i - 1) } else { 2.0 * p1 - p2 };
    let p3 = if i + 2 < n { p(i + 2) } else { 2.0 * p2 - p1 };
    p1 + 0.5 * f * (p2 - p0 + f * (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3 + f * (3.0 * (p1 - p2) + p3 - p0)))
}

/// Unwrapped groove angle whose centreline radius is r: `thetaForRadius` of geometry.js on R_TAB. NaN without a record.
pub fn theta_for_radius(r: f64) -> f64 {
    let n = (ctl(ctl::R_TAB_LEN) as usize).min(131073);
    if n == 0 { return f64::NAN; }
    // SAFETY: only called below with 0 <= i < n; nothing holds a reference into R_TAB.
    let p = |i: usize| unsafe { R_TAB.ptr().add(i).read() };
    let (mut lo, mut hi) = (0, n - 1);
    if r >= p(0) { return 0.0; }
    if r <= p(hi) { return hi as f64 * TAU / TAB_PER_REV; }
    while hi - lo > 1 { let m = (lo + hi) >> 1; if p(m) > r { lo = m; } else { hi = m; } }
    let d = p(lo) - p(hi);
    (lo as f64 + if d > 0.0 { (p(lo) - r) / d } else { 0.0 }) * TAU / TAB_PER_REV
}

/// Copy dilated wall offsets [j0, j0 + WLEN) into W_IN and W_OUT, 0 outside the record: `GrooveReader.fill`.
/// Counts the blocks it computes in the control block.
pub fn fill(j0: i32) {
    let n_d = 2 * ctl(ctl::N) as i64;
    let (mut j, mut o) = (j0 as i64, 0);
    while o < WLEN {
        // SAFETY: o < WLEN, s < 32, base + cnt <= DB and o + cnt <= WLEN. Nothing holds a reference into the arrays.
        unsafe {
            if j < 0 || j >= n_d { *W_IN.ptr().add(o) = 0.0; *W_OUT.ptr().add(o) = 0.0; j += 1; o += 1; continue; }
            let b = (j / DB as i64) as i32;
            let s = (b & 31) as usize;
            let tag = TAG.ptr().add(s);
            if *tag != b { groove_compute(b); *tag = b; set_ctl(ctl::COMPUTED, ctl(ctl::COMPUTED) + 1.0); }
            let base = (j % DB as i64) as usize;
            let cnt = (WLEN - o).min(DB - base);
            let from = BLK.ptr().add(s * 2 * DB + base);
            from.copy_to_nonoverlapping(W_IN.ptr().add(o), cnt);
            from.add(DB).copy_to_nonoverlapping(W_OUT.ptr().add(o), cnt);
            j += cnt as i64; o += cnt;
        }
    }
}

/// Compute block `b` into its slot of BLK, for any `b`. TAG is the caller's.
#[unsafe(no_mangle)]
pub extern "C" fn groove_compute(b: i32) {
    let (spr, rs) = (ctl(ctl::SPR), ctl(ctl::R_SCAN));
    let r = groove_radius((b as f64 * BS as f64 + (BS / 2) as f64) * TAU / spr);
    let h = TAU * r / spr / UP as f64;                  // metres of groove per fine sample
    let tip = (rs / h).ceil().clamp(0.0, M_MAX) as usize;   // M in groove.js; 0 when NaN
    // SAFETY: tip <= 300, so CAP needs 2 * 300 + 1 values, m <= 40, FINE needs (BS + 80) * UP values and a wall
    // BS + 80 + UT - 1. That is at most what each array holds. The slot is 0..31. All pointers are from this module's
    // own arrays, which nothing holds a reference into, so load_wall may write to them.
    unsafe {
        for i in 0..=2 * tip {
            let k = i as f64 - tip as f64;
            *CAP.ptr().add(i) = ((rs * rs - k * h * k * h).max(0.0).sqrt() - rs) as f32;
        }
        let m = tip.div_ceil(UP) + 2;
        let cnt = BS + 2 * m;
        // saturated, the block is as far outside the record as without
        let start = b.saturating_mul(BS as i32).saturating_sub((m + UT / 2 - 1) as i32);
        let out = BLK.ptr().add((b & 31) as usize * 2 * DB);
        for (wall, src) in [WALL0.ptr(), WALL1.ptr()].into_iter().enumerate() {
            load_wall(wall as i32, start, (cnt + UT - 1) as i32);
            for q in 0..cnt { upsample(src.add(q), FINE.ptr().add(q * UP)); }
            for j in 0..DB { *out.add(wall * DB + j) = roll(FINE.ptr().add(m * UP + j * (UP / 2) - tip), tip) as f32; }
        }
    }
}

/// Band-limited 8x reconstruction: the 8 phases from the 32 samples at `src`.
/// SAFETY: 32 values readable at `src`, 8 writable at `fine`.
#[inline(always)]
unsafe fn upsample(src: *const f32, fine: *mut f32) {
    unsafe {
        let mut a = [f64x2_splat(0.0); UP / 2];
        for t in 0..UT {
            let x = f64x2_splat(*src.add(t) as f64);
            let c = UP_T.ptr().add(t * UP).cast::<v128>();
            for (i, a) in a.iter_mut().enumerate() { *a = f64x2_add(*a, f64x2_mul(v128_load(c.add(i)), x)); }
        }
        for i in 0..2 {
            let (lo, hi) = (f32x4_demote_f64x2_zero(a[2 * i]), f32x4_demote_f64x2_zero(a[2 * i + 1]));
            v128_store(fine.add(4 * i).cast(), i64x2_shuffle::<0, 2>(lo, hi));
        }
    }
}

/// Highest point of (wall + tip circle) over the 2 * tip + 1 values at `fine`, refined sub-sample.
/// SAFETY: 2 * tip + 1 values readable at `fine` and at CAP.
#[inline(always)]
unsafe fn roll(fine: *const f32, tip: usize) -> f64 {
    unsafe {
        let cap = CAP.ptr().cast_const();
        let len = 2 * tip + 1;
        let one = |i: usize| *fine.add(i) as f64 + *cap.add(i) as f64;
        let two = |i: usize| f64x2_add(
            f64x2_promote_low_f32x4(v128_load64_zero(fine.add(i).cast())),
            f64x2_promote_low_f32x4(v128_load64_zero(cap.add(i).cast())),
        );
        // The highest value first, then the first place that has it. pmax(a, b) is `a < b ? b : a`, as in JS.
        let mut top = [f64x2_splat(-1.0); 4];
        let mut i = 0;
        while i + 8 <= len {
            for (j, t) in top.iter_mut().enumerate() { *t = f64x2_pmax(*t, two(i + 2 * j)); }
            i += 8;
        }
        while i + 2 <= len { top[0] = f64x2_pmax(top[0], two(i)); i += 2; }
        let top = f64x2_pmax(f64x2_pmax(top[0], top[1]), f64x2_pmax(top[2], top[3]));
        let (a, b, c) = (f64x2_extract_lane::<0>(top), f64x2_extract_lane::<1>(top), one(len - 1));   // len is odd
        let mut best = if b > a { b } else { a };
        if c > best { best = c; }

        let mut at = tip;                               // offset 0, if nothing is above -1
        if best > -1.0 {
            let top = f64x2_splat(best);
            at = 0;
            while at + 1 < len {
                let hit = i64x2_bitmask(f64x2_eq(two(at), top));
                if hit != 0 { at += hit.trailing_zeros() as usize; break; }
                at += 2;
            }
            best = one(at);
        }
        if at > 0 && at < len - 1 {
            let (y0, y2) = (one(at - 1), one(at + 1));
            let den = y0 - 2.0 * best + y2;
            if den < 0.0 { best -= 0.125 * (y2 - y0) * (y2 - y0) / den; }
        }
        best
    }
}
