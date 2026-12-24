//! The integration loop: `process` of public/vinyl/src/engine-core.js, bit for bit. Same names, same order of
//! operations, all in f64. The comments on the physics are there; here are only those on the port.
use crate::{C, FZ, H, OUT_L, OUT_R, RING_L, RING_R, RU, S, Shared, W_IN, W_OUT, ctl, ctl::*, groove, groove::groove_radius, set_ctl};
use core::{arch::wasm32::*, array::from_fn, f64::consts::{FRAC_1_SQRT_2 as IS2, SQRT_2 as SQ2, TAU}, slice};

const DT: usize = 12;
const PH: f64 = 64.0;
const WLEN: usize = groove::WLEN;
const LE: f64 = 0.2286;                 // ARM_LE, R_DISC and R_LOCK of geometry.js
const R_DISC: f64 = 0.1508;
const R_LOCK: f64 = 0.0532;
const KBRAKE: f64 = 0.15;
const IP: f64 = 0.017;
const KD: f64 = 0.4;
const KB: f64 = 10.7;
const TQMAX: f64 = 0.045;
const COFF: f64 = 0.004;
const BEAR_V: f64 = 2e-4;
const BEAR_C: f64 = 3e-4;
const KHAND: f64 = IP * 120.0 * 120.0;
const CHAND: f64 = 2.0 * IP * 120.0;
const Z_UP: f64 = 5e-3;
const Z_DOWN: f64 = -2e-3;
const V_UP: f64 = 0.03;
const V_DOWN: f64 = 0.006;
const WH: f64 = 40.0;
const VE2: f64 = 1e-6;
const Z_TOP: f64 = 0.012;
const CV: f64 = 0.03;
const TINY: f64 = 1e-22;

#[link(wasm_import_module = "env")]
unsafe extern "C" {
    #[cfg(not(feature = "fast-math"))]
    safe fn sin(x: f64) -> f64;
    #[cfg(not(feature = "fast-math"))]
    safe fn cos(x: f64) -> f64;
    #[cfg(not(feature = "fast-math"))]
    safe fn atan2(y: f64, x: f64) -> f64;
    #[cfg(not(feature = "fast-math"))]
    safe fn hypot(x: f64, y: f64) -> f64;
    safe fn exp(x: f64) -> f64;
}
#[cfg(feature = "fast-math")]
use fast_math::{atan2, cos, hypot, sin};

// Math.min and Math.max: NaN if either is, and -0 below +0. That is what the wasm instructions do, unlike f64::min / max.
#[inline(always)]
fn min(a: f64, b: f64) -> f64 { f64x2_extract_lane::<0>(f64x2_min(f64x2_splat(a), f64x2_splat(b))) }
#[inline(always)]
fn max(a: f64, b: f64) -> f64 { f64x2_extract_lane::<0>(f64x2_max(f64x2_splat(a), f64x2_splat(b))) }

/// Math.round: halves go up, and what rounds to zero from below gives -0.
#[inline(always)]
fn round(x: f64) -> f64 { let c = x.ceil(); if c - 0.5 > x { c - 1.0 } else { c } }

/// `x | 0`: modulo 2^32, and 0 for NaN and the infinities.
#[inline(always)]
fn to_int32(x: f64) -> i32 {
    if x.abs() < 2147483648.0 { x as i32 } else if x.is_finite() { (x % 4294967296.0) as i64 as i32 } else { 0 }
}

/// `onePole` of dsp.js.
fn one_pole(f: f64, fs: f64) -> f64 { 1.0 - exp(-TAU * f / fs) }

/// `rng` of dsp.js: the next number from the state `a`.
#[inline(always)]
fn rand(a: &mut u32) -> f64 {
    *a = a.wrapping_add(0x6D2B79F5);
    let mut t = *a;
    t = (t ^ (t >> 15)).wrapping_mul(t | 1);
    t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
    (t ^ (t >> 14)) as f64 / 4294967296.0
}

/// `gapTo`: the gap, and the contact normal (gNx, gNz).
#[inline(always)]
fn gap_to(x: f64, hc: f64, d: f64, w: f64, r: f64) -> (f64, f64, f64) {
    let dist = (x + hc + w) * IS2 - d;
    if hc - dist * IS2 <= 0.0 { return (dist - r, IS2, IS2); }
    let xe = SQ2 * d - w;
    if x <= xe { return (hc - r, 0.0, 1.0); }
    let dx = x - xe;
    let l = (dx * dx + hc * hc).sqrt();
    (l - r, dx / l, hc / l)
}

/// `warpHeight` of press.js.
fn warp_height(warp: &[[f64; 3]], r: f64, phi: f64) -> f64 {
    let mut z = 0.0;
    let t = max(0.0, (r - R_LOCK) / (R_DISC - R_LOCK));
    for &[k, amp, ph] in warp { z += amp * t * t * cos(k * phi + ph); }
    z
}

/// `N` consecutive slots of the control block.
fn ctls<const N: usize>(slot: usize) -> [f64; N] { from_fn(|i| ctl(slot + i)) }

/// The first `n` values of a shared array (all of them, if it has fewer).
/// SAFETY: nothing else may use the array for as long as the slice is used.
unsafe fn slice<'a, T: Copy, const N: usize>(a: &Shared<T, N>, n: usize) -> &'a mut [T] {
    unsafe { slice::from_raw_parts_mut(a.ptr(), n.min(N)) }
}

/// Writes past the end are ignored, as in a typed array.
#[inline(always)]
fn put(a: &mut [f32], i: i32, v: f64) { if let Some(x) = a.get_mut(i as usize) { *x = v as f32; } }

/// Play `n` samples (at most 8192) into OUT_L / OUT_R. In: the shared arrays and the control block. Out: the same.
#[unsafe(no_mangle)]
pub extern "C" fn process(n: u32) {
    let n = n.min(8192) as usize;
    let (fs, fs_f, os, nt) = (ctl(FS), ctl(FS_F), ctl(OS), ctl(NT) as i32);
    let (dt, dt_s) = (1.0 / fs_f, 1.0 / fs);
    // SAFETY: only this function uses these arrays, and JS does not touch them inside the imports.
    let (c, h, ring_l, ring_r, fz, ru, s, out_l, out_r) = unsafe {
        let nt = nt as usize;
        (slice(&C, 780), slice(&H, nt), slice(&RING_L, 2 * nt), slice(&RING_R, 2 * nt), slice(&FZ, 12), slice(&RU, 12), slice(&S, 32), slice(&OUT_L, n), slice(&OUT_R, n))
    };
    let (rec, theta_end, k_d) = (ctl(R_TAB_LEN) > 0.0, ctl(THETA_END), 2.0 * ctl(SPR) / TAU);
    let [ex, ey] = ctls(ECC);
    let warp: [[f64; 3]; 3] = from_fn(|i| ctls(WARP + 3 * i));
    let warp = &warp[..(ctl(WARP_LEN) as usize).min(3)];
    let (w, tip_r) = (ctl(W), ctl(TIP_R));
    let (kc, k1, c0, mu, k_h, mt, m_eff, vtf, c_h) = (ctl(KC), ctl(K1), ctl(C0), ctl(MU), ctl(K_H), ctl(MT), ctl(M_EFF), ctl(VTF), 1.5 * ctl(HC));
    let d_c = mt / (dt * dt) / (1.5 * k_h);
    let d_c = d_c * d_c;                                // JS has ** 2, which gives the same
    let (n_c, k_c) = (k_h * d_c * d_c.sqrt(), 1.5 * k_h * d_c.sqrt());
    let (kmw, ih, kq, cq) = (1.0 - exp(-dt * k1 / ctl(C1)), m_eff * LE * LE, m_eff * 9e4, 2.0 * m_eff * 300.0);
    let (tq_as, caz, saz) = (ctl(ANTISKATE) * LE, cos(ctl(AZIMUTH)), sin(ctl(AZIMUTH)));
    let ([lb0, lb1, lb2, la1, la2], [rb0, rb1, rb2, ra1, ra2], [sb0, sb1, sb2, sa1, sa2]) = (ctls(LCR), ctls(RIAA_F), ctls(RIAA_S));
    let (kv, kr1, kr2, kdr) = (one_pole(1.5, fs), one_pole(30.0, fs), one_pole(6.0, fs), one_pole(1.5, fs));
    let rum_s = ctl(RUMBLE) * 0.1e-6 / (0.289 * (kr1 * 3.0 / 16.0).sqrt());
    let gain = ctl(VOLUME) / ctl(VFS);
    let (hum, pre_noise, flut) = (ctl(HUM), ctl(PRE_NOISE), ctl(FLUTTER));
    let (cb, sb, px, py, alpha_rest, alpha_min) = (ctl(CB), ctl(SB), ctl(PX), ctl(PY), ctl(ALPHA_REST), ctl(ALPHA_MIN));
    let [mut l1, mut l2, mut l3, mut l4, mut r1, mut r2, mut r3, mut r4, mut s1, mut s2, mut s3, mut s4]: [f64; 12] = from_fn(|i| fz[i]);
    let [mut thp, mut wp, mut al, mut ald, mut zb, mut zbd, mut xi, mut xid, mut ze, mut zed, mut mwx, mut mwz, mut gn, mut xg_p, mut hc_p, mut dp_in, mut dp_out,
        mut zs, mut zcue, rp, wj0, mut t, mut drift, mut drag_tq, mut bs, mut vtf_s]: [f64; 26] = from_fn(|i| s[i]);
    let (mut rp, mut wj0) = (to_int32(rp), to_int32(wj0));

    let on = |slot| ctl(slot) != 0.0;
    let motor = on(MOTOR);
    let (brake, hp_on, hp_t, w_set, auto_al) = (!motor && on(BRAKE), on(HP_ON), ctl(HP_T), ctl(W_SET), ctl(AUTO_AL));
    let (mut cue_up, mut e_h_on, mut e_h_al, mut auto, mut kick, mut rng) = (on(CUE_UP), on(H_ON), ctl(H_AL), ctl(AUTO), ctl(KICK), ctl(RAND) as u32);
    let [mut t_in, mut t_out, mut loss, mut cnt, mut peak] = ctls(TEL_N_IN);
    for i in 0..n {
        t += dt_s;
        let (h_on, h_al) = (e_h_on, e_h_al);
        // ---------- platter ----------
        drift += kdr * ((rand(&mut rng) - 0.5) * 0.07 - drift);
        let wref = w_set * (1.0 + flut * (2.5e-4 * sin(TAU * 4.6 * t) + drift));
        let mut tq = -COFF * wp;
        if motor {
            bs += (wref - wp) * dt_s;
            tq = KB * bs + KD * (wref - wp);
            if tq > TQMAX { tq = TQMAX; bs = min(bs, TQMAX / KB); } else if tq < -TQMAX { tq = -TQMAX; bs = max(bs, -TQMAX / KB); }
        } else { bs = 0.0; }
        if brake { tq -= KBRAKE * wp; }
        tq -= BEAR_V * wp + BEAR_C * wp / (wp.abs() + 0.02) + drag_tq;
        if hp_on { tq += KHAND * (hp_t - thp) - CHAND * wp; }
        wp += tq / IP * dt_s; thp += wp * dt_s;

        // ---------- cue lever / hand automation ----------
        zcue += max(-V_DOWN * dt_s, min(V_UP * dt_s, (if cue_up { Z_UP } else { Z_DOWN }) - zcue));
        if auto == 1.0 { if zb > Z_UP - 5e-4 { auto = 2.0; } }
        else if auto == 2.0 {
            e_h_al += max(-0.8 * dt_s, min(0.8 * dt_s, auto_al - e_h_al));
            if (auto_al - al).abs() < 2e-4 && ald.abs() < 2e-3 {
                cue_up = auto_al >= alpha_rest - 0.02;
                if cue_up { auto = 0.0; e_h_on = false; } else { auto = 3.0; }
            }
        } else if auto == 3.0 && zcue < 0.0 { auto = 0.0; e_h_on = false; }

        // ---------- rumble and knocks ----------
        ru[0] += kr1 * (rand(&mut rng) - 0.5 - ru[0]); ru[1] += kr1 * (ru[0] - ru[1]); ru[2] += kr1 * (ru[1] - ru[2]); ru[3] += kr2 * (ru[2] - ru[3]);
        ru[4] += kr1 * (rand(&mut rng) - 0.5 - ru[4]); ru[5] += kr1 * (ru[4] - ru[5]); ru[6] += kr1 * (ru[5] - ru[6]); ru[7] += kr2 * (ru[6] - ru[7]);
        if kick != 0.0 && !kick.is_nan() { ru[9] += 0.012 * kick; kick = 0.0; }
        if ru[9] != 0.0 {
            ru[9] += (-5685.0 * ru[8] - 45.0 * ru[9]) * dt_s; ru[8] += ru[9] * dt_s;
            if ru[8].abs() < 1e-12 && ru[9].abs() < 1e-10 { ru[8] = 0.0; ru[9] = 0.0; }
        }

        // ---------- exact kinematics ----------
        let (ca, sa, cp, sp) = (cos(al), sin(al), cos(thp), sin(thp));
        let (fx, fy) = (ca * cb + sa * sb, sa * cb - ca * sb);
        let (lx, ly) = (-fy, fx);
        let (cx, cy) = (ex * cp + ey * sp, -ex * sp + ey * cp);
        let (qx, qy) = (px + LE * ca - cx + 0.5 * rum_s * (ru[6] - ru[7]) + 0.5 * ru[8], py + LE * sa - cy);
        let r = hypot(qx, qy);
        let (erx, ery) = (qx / r, qy / r);
        let th0 = atan2(qy, qx) + thp;
        let (cdx, cdy) = (wp * cy, -wp * cx);
        let (c_sr, c_sph) = (LE * (-sa * erx + ca * ery), LE * (sa * ery + ca * erx) / r);
        let (ecc_r, ecc_ph) = (-(cdx * erx + cdy * ery), (cdx * ery - cdy * erx) / r);
        let (c_lr, c_lph) = (lx * erx + ly * ery, (-lx * ery + ly * erx) / r);
        let c_lt = -c_lph * r;
        let (c_fr, c_ft) = (fx * erx + fy * ery, fx * ery - fy * erx);
        let ramp = Z_DOWN + (Z_UP - Z_DOWN) * min(1.0, max(0.0, (r - (R_DISC - 5e-4)) / 0.003));
        let sup = if zcue > ramp { zcue } else { ramp };
        vtf_s += kv * (vtf - vtf_s);
        let zs_new = warp_height(warp, r, th0) + rum_s * (ru[2] - ru[3]) + ru[8];
        let dzs = (zs_new - zs) / os;

        // ---------- which groove is under the tip ----------
        let r_t = r + xi * c_lr;
        let (mut flat, mut rg, mut rg1, mut th) = (true, 0.0, 0.0, 0.0);
        if rec {
            if hc_p > tip_r + 30e-6 { gn = round((groove::theta_for_radius(r_t) - th0) / TAU); }
            th = th0 + TAU * gn;
            if th >= theta_end { let k = ((th - theta_end) / TAU).floor() + 1.0; gn -= k; th -= k * TAU; }
            if th >= 0.0 {
                rg = groove_radius(th);
                let xg0 = r_t - rg;
                if xg0 > 20e-6 {
                    if th - TAU >= 0.0 && xg0 > 0.5 * (groove_radius(th - TAU) - rg) { gn -= 1.0; th -= TAU; rg = groove_radius(th); }
                } else if xg0 < -20e-6 && th + TAU < theta_end && -xg0 > 0.5 * (rg - groove_radius(th + TAU)) {
                    gn += 1.0; th += TAU; rg = groove_radius(th);
                }
                rg1 = (groove_radius(th + 0.02) - rg) * 50.0;
                flat = false;
            }
        }
        let vg = r * (wp + c_sph * ald + ecc_ph);
        let (mut th_b, mut r_b, mut n_in, mut n_out, mut dg_sum, mut hc, mut xg) = (th, r, 0.0, 0.0, 0.0, 0.0, 0.0);

        for _ in 0..os as i32 {
            th_b += (wp + c_sph * ald + ecc_ph) * dt; r_b += (c_sr * ald + ecc_r) * dt; zs += dzs;
            let th_t = th_b + xi * c_lph;
            xg = r_b + xi * c_lr - (rg + rg1 * (th_t - th));
            hc = zb + ze - zs;
            let (mut fr, mut fz, mut dg) = (0.0, 0.0, 0.0);
            n_in = 0.0; n_out = 0.0;
            if hc < tip_r + 2e-6 {
                let (mut din, mut dout) = (0.0, 0.0);
                if !flat && xg < 80e-6 && xg > -80e-6 {
                    let pos = th_t * k_d;
                    let j = to_int32(pos.floor());
                    if (j as i64) - 5 < wj0 as i64 || j as i64 + 6 >= wj0 as i64 + WLEN as i64 { wj0 = j.wrapping_sub(32); groove::fill(wj0); }
                    let f = (pos - j as f64) * PH;
                    let ph = to_int32(f);
                    let (g, o) = (f - ph as f64, ph as i64 * DT as i64);
                    let ib = j.wrapping_sub(5).wrapping_sub(wj0) as usize;
                    if (0..=(780 - 2 * DT) as i64).contains(&o) && ib <= WLEN - DT {
                        let (c0, c1) = c[o as usize..o as usize + 2 * DT].split_at(DT);
                        // SAFETY: ib + DT <= WLEN, and nothing holds a reference into the arrays.
                        let (wi, wo) = unsafe { (&*W_IN.ptr().add(ib).cast::<[f32; DT]>(), &*W_OUT.ptr().add(ib).cast::<[f32; DT]>()) };
                        for q in 0..DT {
                            let mut c = c0[q] as f64;
                            c += g * (c1[q] as f64 - c);
                            din += c * wi[q] as f64; dout += c * wo[q] as f64;
                        }
                    } else { din = f64::NAN; dout = f64::NAN; }      // JS reads undefined there
                }
                let (vx, vz) = ((xg - xg_p) * fs_f, (hc - hc_p) * fs_f);
                let (mut d1, mut nx, mut nz) = (tip_r - hc, 0.0, 1.0);
                if !flat { (d1, nx, nz) = gap_to(xg, hc, din, w, tip_r); d1 = -d1; }
                if d1 > 0.0 {
                    let mut nn = if d1 < d_c { k_h * d1 * d1.sqrt() } else { n_c + k_c * (d1 - d_c) };
                    if dp_in > 0.0 { nn *= max(0.0, min(3.0, 1.0 + c_h * (d1 - dp_in) * fs_f)); }
                    let vt = vx * nz - vz * nx;
                    let vm = (vg * vg + vt * vt + VE2).sqrt();
                    let ft = -mu * nn * vt / vm;
                    fr += nn * nx + ft * nz; fz += nn * nz - ft * nx; dg += mu * nn * vg / vm; n_in = nn;
                }
                dp_in = d1;
                if !flat {
                    (d1, nx, nz) = gap_to(-xg, hc, dout, w, tip_r); d1 = -d1;
                    if d1 > 0.0 {
                        let mut nn = if d1 < d_c { k_h * d1 * d1.sqrt() } else { n_c + k_c * (d1 - d_c) };
                        if dp_out > 0.0 { nn *= max(0.0, min(3.0, 1.0 + c_h * (d1 - dp_out) * fs_f)); }
                        let nx = -nx;
                        let vt = vx * nz - vz * nx;
                        let vm = (vg * vg + vt * vt + VE2).sqrt();
                        let ft = -mu * nn * vt / vm;
                        fr += nn * nx + ft * nz; fz += nn * nz - ft * nx; dg += mu * nn * vg / vm; n_out = nn;
                    }
                    dp_out = d1;
                }
            } else { dp_in = -1.0; dp_out = -1.0; }
            xg_p = xg; hc_p = hc; dg_sum += dg;

            // cantilever suspension, tonearm, tip
            let (fsx, fsz) = (kc * xi + k1 * (xi - mwx) + c0 * xid, kc * ze + k1 * (ze - mwz) + c0 * zed);
            let mut fq = 0.0;
            if zb < sup { fq = kq * (sup - zb) - cq * zbd; if fq < 0.0 { fq = 0.0; } }
            let mut ta = LE * (-(fr * c_fr + dg * c_ft) * sb + fsx * cb) - 1e-5 * ald;
            if fq > 0.0 { ta -= ih * 150.0 * ald; } else { ta += tq_as; }
            if h_on { ta += ih * (WH * WH * (h_al - al) - 2.0 * WH * ald); }
            let (aldd, zbdd) = (ta / ih, (fsz - vtf_s + fq - CV * zbd) / m_eff);
            xid += ((fr * c_lr + dg * c_lt - fsx) / mt - LE * aldd * cb) * dt + TINY; xi += xid * dt;
            zed += ((fz - fsz) / mt - zbdd) * dt + TINY; ze += zed * dt;
            ald += aldd * dt + TINY; al += ald * dt; zbd += zbdd * dt + TINY; zb += zbd * dt;
            mwx += (xi - mwx) * kmw; mwz += (ze - mwz) * kmw;

            // generator, coil + cable, RIAA
            let (vxr, vzr) = (xid * caz - zed * saz, xid * saz + zed * caz);
            let (e_l, e_r) = ((vxr + vzr) * IS2 + 1e-30, (vxr - vzr) * IS2 + 1e-30);
            let mut y = lb0 * e_l + l1; l1 = lb1 * e_l - la1 * y + l2; l2 = lb2 * e_l - la2 * y;
            let mut u = rb0 * y + r1; r1 = rb1 * y - ra1 * u + r2; r2 = rb2 * y - ra2 * u;
            put(ring_l, rp, u); put(ring_l, rp.wrapping_add(nt), u);
            y = lb0 * e_r + l3; l3 = lb1 * e_r - la1 * y + l4; l4 = lb2 * e_r - la2 * y;
            u = rb0 * y + r3; r3 = rb1 * y - ra1 * u + r4; r4 = rb2 * y - ra2 * u;
            put(ring_r, rp, u); put(ring_r, rp.wrapping_add(nt), u);
            rp = rp.wrapping_add(1); if rp == nt { rp = 0; }
        }
        if al > alpha_rest { al = alpha_rest; if ald > 0.0 { ald = 0.0; } }
        if al < alpha_min { al = alpha_min; if ald < 0.0 { ald = 0.0; } }
        if zb > Z_TOP { zb = Z_TOP; if zbd > 0.0 { zbd = 0.0; } } else if zb < -4e-3 { zb = -4e-3; if zbd < 0.0 { zbd = 0.0; } }
        drag_tq = dg_sum / os * r;

        // ---------- decimate; preamp input noise and hum ----------
        let (mut a_l, mut a_r) = (0.0, 0.0);
        let span = rp as usize..(rp as usize).wrapping_add(h.len());
        if let (Some(ring_l), Some(ring_r)) = (ring_l.get(span.clone()), ring_r.get(span)) {
            for ((&h, &l), &r) in h.iter().zip(ring_l).zip(ring_r) { a_l += h as f64 * l as f64; a_r += h as f64 * r as f64; }
        } else { a_l = f64::NAN; a_r = f64::NAN; }          // JS reads undefined there
        let hm = if hum != 0.0 && !hum.is_nan() { hum * (3e-5 * sin(TAU * 60.0 * t) + 1.2e-5 * sin(TAU * 180.0 * t + 1.0)) } else { 0.0 };
        let nl = hm + pre_noise * 3.46 * (rand(&mut rng) - 0.5);
        let nr = 0.8 * hm + pre_noise * 3.46 * (rand(&mut rng) - 0.5);
        let yl = sb0 * nl + s1; s1 = sb1 * nl - sa1 * yl + s2; s2 = sb2 * nl - sa2 * yl;
        let yr = sb0 * nr + s3; s3 = sb1 * nr - sa1 * yr + s4; s4 = sb2 * nr - sa2 * yr;
        let (o_l, o_r) = ((a_l + yl) * gain, (a_r + yr) * gain);
        out_l[i] = o_l as f32; out_r[i] = o_r as f32;

        t_in += n_in; t_out += n_out; cnt += 1.0;
        if !flat && hc < tip_r && (n_in == 0.0 || n_out == 0.0) { loss += 1.0; }
        let pk = if o_l.abs() > o_r.abs() { o_l.abs() } else { o_r.abs() };
        if pk > peak { peak = pk; }
        if i == n - 1 {
            for (slot, v) in [(TEL_THETA, th), (TEL_R, r_t), (TEL_ERR, c_lt), (TEL_VG, vg), (TEL_HC, hc), (TEL_XG, if flat { f64::NAN } else { xg })] { set_ctl(slot, v); }
        }
    }

    // not `>=`: NaN has to get in
    let blew = !(xi.abs() < 5e-3) || !(ze.abs() < 5e-3) || !(zb.abs() < 0.05) || al.is_nan() || !(wp.abs() < 60.0);
    if blew {
        for (i, v) in [xi, ze, zb, al, wp, xid, zed].into_iter().enumerate() { set_ctl(BLOWN_WHY + i, v); }
        xi = 0.0; xid = 0.0; ze = 0.0; zed = 0.0; mwx = 0.0; mwz = 0.0; ald = 0.0; zbd = 0.0; zb = Z_UP; zcue = Z_UP; cue_up = true;
        if al.is_nan() { al = alpha_rest; }
        if !(wp.abs() < 60.0) { wp = 0.0; thp = 0.0; bs = 0.0; drag_tq = 0.0; }
        [l1, l2, l3, l4, r1, r2, r3, r4] = [0.0; 8];
        ring_l.fill(0.0); ring_r.fill(0.0); hc_p = 1.0;
    }
    fz.copy_from_slice(&[l1, l2, l3, l4, r1, r2, r3, r4, s1, s2, s3, s4]);
    s[..26].copy_from_slice(&[thp, wp, al, ald, zb, zbd, xi, xid, ze, zed, mwx, mwz, gn, xg_p, hc_p, dp_in, dp_out, zs, zcue, rp as f64, wj0 as f64, t, drift, drag_tq, bs, vtf_s]);
    let flag = |b| if b { 1.0 } else { 0.0 };
    for (slot, v) in [(CUE_UP, flag(cue_up)), (H_ON, flag(e_h_on)), (H_AL, e_h_al), (AUTO, auto), (KICK, kick), (RAND, rng as f64), (BLEW, flag(blew)),
        (TEL_N_IN, t_in), (TEL_N_OUT, t_out), (TEL_LOSS, loss), (TEL_CNT, cnt), (TEL_PEAK, peak)] { set_ctl(slot, v); }
}

/// The same functions without the calls into JS. They may differ from those in the last bits.
#[cfg(feature = "fast-math")]
mod fast_math {
    pub fn sin(x: f64) -> f64 { x.sin() }
    pub fn cos(x: f64) -> f64 { x.cos() }
    pub fn atan2(y: f64, x: f64) -> f64 { y.atan2(x) }
    /// Of metres on the disc, which are nowhere near overflowing.
    pub fn hypot(x: f64, y: f64) -> f64 { (x * x + y * y).sqrt() }
}
