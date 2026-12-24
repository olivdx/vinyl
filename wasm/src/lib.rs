//! The audio engine's WASM side. All of its state lives in the arrays below: public/vinyl/src/wasm-kernel.js
//! makes typed-array views of them, so the JS and the Rust engine work on the same data.
use core::{cell::UnsafeCell, mem::zeroed};

pub mod groove;
pub mod physics;

/// Bump together with `ABI` in wasm-kernel.js whenever the layout or an export changes.
const ABI: u32 = 3;

/// A fixed array shared with JS. 16-byte alignment suits both f64 views and SIMD loads.
#[repr(C, align(16))]
pub struct Shared<T, const N: usize>(UnsafeCell<[T; N]>);
// SAFETY: an instance runs on one thread, and JS touches the arrays only between calls into it or inside an import.
unsafe impl<T, const N: usize> Sync for Shared<T, N> {}
impl<T: Copy, const N: usize> Shared<T, N> {
    // SAFETY: only used with f64, f32 and i32, for which all-zero bytes are valid.
    const fn new() -> Self { Self(UnsafeCell::new(unsafe { zeroed() })) }
    pub const fn ptr(&self) -> *mut T { self.0.get().cast() }
}

/// One entry of the pointer table: where an array starts and its size in bytes.
#[repr(C)]
pub struct Row(*const u8, u32);
// SAFETY: the table is never written.
unsafe impl Sync for Row {}

macro_rules! layout {
    ($($name:ident: $t:ty, $n:expr;)*) => {
        $(pub static $name: Shared<$t, { $n }> = Shared::new();)*
        static LAYOUT: [Row; [$(stringify!($name)),*].len()] = [$(Row($name.ptr().cast(), ($n * size_of::<$t>()) as u32)),*];
    };
}
// Same order and sizes as LAYOUT in wasm-kernel.js.
layout! {
    S: f64, 32; FZ: f64, 12; RU: f64, 12;                       // hot state, biquad states, rumble
    C: f32, 780; H: f32, 256;                                   // wall interpolation bank, decimation filter
    RING_L: f32, 512; RING_R: f32, 512;
    W_IN: f32, 128; W_OUT: f32, 128;
    TAG: i32, 32; BLK: f32, 32 * 4096;                          // groove block cache
    UP: f32, 288; UP_T: f64, 256; FINE: f32, 8832; CAP: f32, 601;   // UP_T: UP by tap instead of by phase, widened
    WALL0: f32, 1136; WALL1: f32, 1136;                         // filled by the load_wall import
    R_TAB: f64, 131073;                                         // 2048 turns of groove
    CTL: f64, 128;                                              // control block
    OUT_L: f32, 8192; OUT_R: f32, 8192;
}

/// Slots of the control block. Same names and numbers as CTL in wasm-kernel.js.
/// Where a number is skipped, the slot before it is the first of several.
pub mod ctl {
    pub const N: usize = 0;             // samples per wall, 0 without a record
    pub const SPR: usize = 1;           // samples per revolution
    pub const R_TAB_LEN: usize = 2;
    pub const R_SCAN: usize = 3;        // scanning radius of the tip (m)
    // the arm and the disc, from geometry.js: written once, by createKernel
    pub const CB: usize = 4; pub const SB: usize = 5; pub const PX: usize = 6; pub const PY: usize = 7;
    pub const ALPHA_REST: usize = 8; pub const ALPHA_MIN: usize = 9;
    // rates and filters, [b0, b1, b2, a1, a2] each
    pub const FS: usize = 10; pub const FS_F: usize = 11; pub const OS: usize = 12; pub const NT: usize = 13;
    pub const LCR: usize = 14; pub const RIAA_F: usize = 19; pub const RIAA_S: usize = 24;
    // parameters `p` of the engine
    pub const KC: usize = 29; pub const K1: usize = 30; pub const C0: usize = 31; pub const C1: usize = 32;
    pub const MU: usize = 33; pub const HC: usize = 34; pub const K_H: usize = 35; pub const MT: usize = 36;
    pub const M_EFF: usize = 37; pub const VTF: usize = 38; pub const ANTISKATE: usize = 39; pub const TIP_R: usize = 40;
    pub const AZIMUTH: usize = 41; pub const VOLUME: usize = 42; pub const HUM: usize = 43; pub const RUMBLE: usize = 44;
    pub const FLUTTER: usize = 45; pub const PRE_NOISE: usize = 46;
    // record; warp is 3 times [k, amp, ph]
    pub const THETA_END: usize = 47; pub const W: usize = 48; pub const VFS: usize = 49; pub const ECC: usize = 50;
    pub const WARP_LEN: usize = 52; pub const WARP: usize = 53;
    // controls
    pub const MOTOR: usize = 62; pub const BRAKE: usize = 63; pub const HP_ON: usize = 64; pub const HP_T: usize = 65;
    pub const W_SET: usize = 66; pub const AUTO_AL: usize = 67;
    // in and out
    pub const CUE_UP: usize = 68; pub const H_ON: usize = 69; pub const H_AL: usize = 70; pub const AUTO: usize = 71;
    pub const KICK: usize = 72; pub const RAND: usize = 73; pub const COMPUTED: usize = 74; pub const TEL_N_IN: usize = 75;
    pub const TEL_N_OUT: usize = 76; pub const TEL_LOSS: usize = 77; pub const TEL_CNT: usize = 78;
    pub const TEL_PEAK: usize = 79; pub const TEL_THETA: usize = 80; pub const TEL_R: usize = 81;
    pub const TEL_ERR: usize = 82; pub const TEL_VG: usize = 83; pub const TEL_HC: usize = 84; pub const TEL_XG: usize = 85;
    // out: whether the blow-up guard fired, and if so on what
    pub const BLEW: usize = 86; pub const BLOWN_WHY: usize = 87;
}

/// Read one slot of the control block.
pub fn ctl(slot: usize) -> f64 {
    assert!(slot < 128);
    // SAFETY: in bounds, and nothing holds a reference into the array.
    unsafe { CTL.ptr().add(slot).read() }
}

/// Write one slot of the control block.
pub fn set_ctl(slot: usize, v: f64) {
    assert!(slot < 128);
    // SAFETY: as above.
    unsafe { CTL.ptr().add(slot).write(v) }
}

#[unsafe(no_mangle)]
pub extern "C" fn abi() -> u32 { ABI }

/// The pointer table, one `Row` per array.
#[unsafe(no_mangle)]
pub extern "C" fn layout() -> *const Row { LAYOUT.as_ptr() }
