//! The audio engine's WASM side. All of its state lives in the arrays below: public/vinyl/src/wasm-kernel.js
//! makes typed-array views of them, so the JS and the Rust engine work on the same data.
use core::{cell::UnsafeCell, mem::zeroed};

pub mod groove;

/// Bump together with `ABI` in wasm-kernel.js whenever the layout or an export changes.
const ABI: u32 = 2;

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
pub mod ctl {
    pub const N: usize = 0;             // samples per wall, 0 without a record
    pub const SPR: usize = 1;           // samples per revolution
    pub const R_TAB_LEN: usize = 2;
    pub const R_SCAN: usize = 3;        // scanning radius of the tip (m)
}

/// Read one slot of the control block.
pub fn ctl(slot: usize) -> f64 {
    assert!(slot < 128);
    // SAFETY: in bounds, and nothing holds a reference into the array.
    unsafe { CTL.ptr().add(slot).read() }
}

#[unsafe(no_mangle)]
pub extern "C" fn abi() -> u32 { ABI }

/// The pointer table, one `Row` per array.
#[unsafe(no_mangle)]
pub extern "C" fn layout() -> *const Row { LAYOUT.as_ptr() }
