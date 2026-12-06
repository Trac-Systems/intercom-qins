//! The vault search filter (vault-core search.js gatePasses) as WebAssembly with 128-bit SIMD: four locktimes per
//! pass of SHA-256. The host writes a job into PARAMS and calls run(start, count); hits land in HITS.
//! Layout of PARAMS (u32): per digest job (z1 at 0, z0 at 64): mid[8] pre[8] words[32] skip nb wi sh (52 words);
//! 128: floor[8] (big-endian words) 136: bound[8] 144: ntargets, 152: targets (8 big-endian words each).
#![no_std]
use core::arch::wasm32::*;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }

const MAX_T: usize = 256;
#[no_mangle]
pub static mut PARAMS: [u32; 152 + 8 * MAX_T] = [0; 152 + 8 * MAX_T];
pub const MAX_HITS: usize = 4096;
#[no_mangle]
pub static mut HITS: [u32; MAX_HITS] = [0; MAX_HITS];

const K: [u32; 64] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
const IV: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const NW: [u32; 8] = [0xffffffff, 0xffffffff, 0xffffffff, 0xfffffffe, 0xbaaedce6, 0xaf48a03b, 0xbfd25e8c, 0xd0364141];

#[inline(always)] fn rotr(x: v128, n: u32) -> v128 { v128_or(u32x4_shr(x, n), i32x4_shl(x, 32 - n)) }
#[inline(always)] fn add(a: v128, b: v128) -> v128 { i32x4_add(a, b) }
#[inline(always)] fn sp(x: u32) -> v128 { u32x4_splat(x) }

#[inline(always)]
fn block(w: &mut [v128; 64], st: &[v128; 8], from: usize, base: &[v128; 8], out: &mut [v128; 8]) {
  for i in 16..64 {
    let w15 = w[i - 15]; let w2 = w[i - 2];
    let s0 = v128_xor(v128_xor(rotr(w15, 7), rotr(w15, 18)), u32x4_shr(w15, 3));
    let s1 = v128_xor(v128_xor(rotr(w2, 17), rotr(w2, 19)), u32x4_shr(w2, 10));
    w[i] = add(add(w[i - 16], s0), add(w[i - 7], s1));
  }
  let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h) = (st[0], st[1], st[2], st[3], st[4], st[5], st[6], st[7]);
  for i in from..64 {
    let s1 = v128_xor(v128_xor(rotr(e, 6), rotr(e, 11)), rotr(e, 25));
    let ch = v128_xor(v128_and(e, f), v128_andnot(g, e));
    let t1 = add(add(add(h, s1), add(ch, sp(K[i]))), w[i]);
    let s0 = v128_xor(v128_xor(rotr(a, 2), rotr(a, 13)), rotr(a, 22));
    let maj = v128_xor(v128_xor(v128_and(a, b), v128_and(a, c)), v128_and(b, c));
    let t2 = add(s0, maj);
    h = g; g = f; f = e; e = add(d, t1); d = c; c = b; b = a; a = add(t1, t2);
  }
  out[0] = add(base[0], a); out[1] = add(base[1], b); out[2] = add(base[2], c); out[3] = add(base[3], d);
  out[4] = add(base[4], e); out[5] = add(base[5], f); out[6] = add(base[6], g); out[7] = add(base[7], h);
}

struct Job { mid: [v128; 8], pre: [v128; 8], words: [u32; 32], skip: usize, nb: u32, wi: usize, sh: u32 }

unsafe fn job(at: usize) -> Job {
  let p = &*core::ptr::addr_of!(PARAMS);
  let mut mid = [sp(0); 8]; let mut pre = [sp(0); 8]; let mut words = [0u32; 32];
  for i in 0..8 { mid[i] = sp(p[at + i]); pre[i] = sp(p[at + 8 + i]); }
  for i in 0..32 { words[i] = p[at + 16 + i]; }
  Job { mid, pre, words, skip: p[at + 48] as usize, nb: p[at + 49], wi: p[at + 50] as usize, sh: p[at + 51] }
}

#[inline(always)]
fn digest(j: &Job, x: v128, w: &mut [v128; 64], out: &mut [[u32; 8]; 4]) {
  for i in 0..16 { w[i] = sp(j.words[i]); }
  let mut carry = sp(0);
  w[j.wi] = v128_or(w[j.wi], u32x4_shr(x, j.sh));
  if j.sh != 0 {
    let lo = i32x4_shl(x, 32 - j.sh);
    if j.wi + 1 < 16 { w[j.wi + 1] = v128_or(w[j.wi + 1], lo); } else { carry = lo; }
  }
  let mut s = [sp(0); 8];
  block(w, &j.pre, j.skip, &j.mid, &mut s);
  if j.nb == 2 {
    for i in 0..16 { w[i] = sp(j.words[16 + i]); }
    w[0] = v128_or(w[0], carry);
    let st = s;
    block(w, &st, 0, &st, &mut s);
  }
  for i in 0..8 { w[i] = s[i]; }
  w[8] = sp(0x80000000); for i in 9..15 { w[i] = sp(0); } w[15] = sp(256);
  let iv = [sp(IV[0]), sp(IV[1]), sp(IV[2]), sp(IV[3]), sp(IV[4]), sp(IV[5]), sp(IV[6]), sp(IV[7])];
  let mut z = [sp(0); 8];
  block(w, &iv, 0, &iv, &mut z);
  for i in 0..8 {
    out[0][i] = u32x4_extract_lane::<0>(z[i]); out[1][i] = u32x4_extract_lane::<1>(z[i]);
    out[2][i] = u32x4_extract_lane::<2>(z[i]); out[3][i] = u32x4_extract_lane::<3>(z[i]);
  }
}

// 256-bit numbers as (hi, lo) u128 from 8 big-endian words.
#[inline(always)] fn big(w: &[u32]) -> (u128, u128) {
  let mut hi = 0u128; let mut lo = 0u128;
  for i in 0..4 { hi = (hi << 32) | w[i] as u128; lo = (lo << 32) | w[4 + i] as u128; }
  (hi, lo)
}
#[inline(always)] fn ge(a: (u128, u128), b: (u128, u128)) -> bool { a.0 > b.0 || (a.0 == b.0 && a.1 >= b.1) }
#[inline(always)] fn sub(a: (u128, u128), b: (u128, u128)) -> (u128, u128) {
  let (lo, br) = a.1.overflowing_sub(b.1); (a.0.wrapping_sub(b.0).wrapping_sub(br as u128), lo)
}
#[inline(always)] fn addc(a: (u128, u128), b: (u128, u128)) -> ((u128, u128), bool) {
  let (lo, c) = a.1.overflowing_add(b.1);
  let (hi1, c1) = a.0.overflowing_add(b.0); let (hi, c2) = hi1.overflowing_add(c as u128);
  ((hi, lo), c1 || c2)
}
#[inline(always)] fn addmod(a: (u128, u128), b: (u128, u128), n: (u128, u128)) -> (u128, u128) {
  let (s, c) = addc(a, b); if c || ge(s, n) { sub(s, n) } else { s }
}

#[no_mangle]
pub unsafe extern "C" fn run(start: u32, count: u32) -> u32 {
  let j1 = job(0); let j0 = job(64);
  let p = &*core::ptr::addr_of!(PARAMS);
  let floor = big(&p[128..136]); let bound = big(&p[136..144]);
  let nt = (p[144] as usize).min(MAX_T);
  let n = big(&NW);
  let hits = &mut *core::ptr::addr_of_mut!(HITS);
  let mut nh = 0usize;
  let mut w = [sp(0); 64];
  let mut d1 = [[0u32; 8]; 4]; let mut d0 = [[0u32; 8]; 4];
  let mut lt = start; let end = start.wrapping_add(count);
  while lt != end {
    let lanes = core::cmp::min(4, end.wrapping_sub(lt)) as usize;
    let x = u32x4(lt.swap_bytes(), lt.wrapping_add(1).swap_bytes(), lt.wrapping_add(2).swap_bytes(), lt.wrapping_add(3).swap_bytes());
    digest(&j1, x, &mut w, &mut d1);
    digest(&j0, x, &mut w, &mut d0);
    for l in 0..lanes {
      let mut z1 = big(&d1[l]); let mut z0 = big(&d0[l]);
      if ge(z1, n) { z1 = sub(z1, n); }
      if ge(z0, n) { z0 = sub(z0, n); }
      let diff = if ge(z0, z1) { sub(z0, z1) } else { sub(n, sub(z1, z0)) };
      let d = addmod(diff, diff, n);
      let want = if d == (0, 0) { (0, 0) } else { sub(n, d) };
      let (mut lo, mut hi) = (0usize, nt);
      while lo < hi { let mid = (lo + hi) >> 1; if !ge(big(&p[152 + 8 * mid..160 + 8 * mid]), want) { lo = mid + 1; } else { hi = mid; } }
      let cands = [lo as isize - 1, lo as isize, 0, nt as isize - 1];
      for &ci in cands.iter() {
        if ci < 0 || ci as usize >= nt { continue; }
        let tv = big(&p[152 + 8 * ci as usize..160 + 8 * ci as usize]);
        let t = addmod(d, tv, n);
        let m = sub(n, t);
        let u = if ge(m, t) { t } else { m };
        if !ge(floor, u) && ge(bound, u) {
          if nh < MAX_HITS { hits[nh] = lt.wrapping_add(l as u32); }
          nh += 1;
          break;
        }
      }
    }
    lt = lt.wrapping_add(lanes as u32);
  }
  nh as u32
}

#[no_mangle] pub extern "C" fn max_hits() -> u32 { MAX_HITS as u32 }
#[no_mangle] pub extern "C" fn max_targets() -> u32 { MAX_T as u32 }
#[no_mangle] pub extern "C" fn params_ptr() -> *const u32 { unsafe { core::ptr::addr_of!(PARAMS) as *const u32 } }
#[no_mangle] pub extern "C" fn hits_ptr() -> *const u32 { unsafe { core::ptr::addr_of!(HITS) as *const u32 } }
