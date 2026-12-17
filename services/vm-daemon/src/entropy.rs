//! `ReseedEntropy`: mixes a host-supplied seed into the guest's kernel entropy pool. A Firecracker
//! guest restored from a snapshot resumes with the random state the snapshot froze, so every guest
//! restored from one snapshot would draw the same "random" bytes (TLS nonces, session ids, keys)
//! until the kernel reseeds from new input. The Computer Runtime sends 64 bytes from the host's OS
//! CSPRNG after each restore and the daemon adds them with `RNDADDENTROPY` on `/dev/random`, then
//! asks the kernel to reseed its CRNG now (`RNDRESEEDCRNG`).
//!
//! The seed is a secret: the daemon's copy for the ioctl is wiped after the call, and no seed byte
//! is ever logged or put in an error. (The request's own buffer belongs to tonic and is only
//! dropped.)

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::fmt;
use std::fs::OpenOptions;
use std::os::fd::AsRawFd;

use guard_proto::vmdaemon::v1::{ReseedEntropyRequest, ReseedEntropyResponse};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use crate::api::check_caller;
use crate::host::{Host, HostError};

/// The only seed length accepted, in bytes (512 bits).
pub const SEED_LEN: usize = 64;

/// The pool the seed is written to.
const RANDOM_DEVICE: &str = "/dev/random";

/// `_IOW('R', 0x03, int[2])`: add entropy to the pool (`linux/random.h`). Needs `CAP_SYS_ADMIN`.
/// The argument's size is that of `int[2]`, 8 bytes: the pool info's two header words.
pub const RNDADDENTROPY: u32 = ioctl_write(b'R', 0x03, 8);
/// `_IO('R', 0x07)`: reseed the CRNG now (`linux/random.h`, Linux 4.14). Needs `CAP_SYS_ADMIN`.
pub const RNDRESEEDCRNG: u32 = ioctl_none(b'R', 0x07);

/// `_IO(ty, nr)` of the generic ioctl encoding (x86-64 and arm64).
const fn ioctl_none(ty: u8, nr: u8) -> u32 {
    ((ty as u32) << 8) | nr as u32
}

/// `_IOW(ty, nr, size)` of the generic ioctl encoding: direction "write" is 1 in bits 30-31, the
/// size is in bits 16-29.
const fn ioctl_write(ty: u8, nr: u8, size: u32) -> u32 {
    (1 << 30) | (size << 16) | ioctl_none(ty, nr)
}

/// What [`add_entropy`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EntropyAdded {
    /// Bytes of the seed written to the pool.
    pub bytes: usize,
    /// Whether the kernel was also asked to reseed its CRNG, and agreed.
    pub crng_reseeded: bool,
}

/// Why a seed was not applied. None of these carries any seed byte.
#[derive(Debug)]
pub enum EntropyError {
    /// The seed was not [`SEED_LEN`] bytes.
    Length(usize),
    /// Every byte of the seed was zero: a caller bug, not randomness.
    Degenerate,
    /// The guest refused the write.
    Host(HostError),
}

impl fmt::Display for EntropyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Length(n) => write!(f, "seed is {n} bytes, not {SEED_LEN}"),
            Self::Degenerate => f.write_str("seed is all zero"),
            Self::Host(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for EntropyError {}

/// Checks `seed` and adds it to `host`'s entropy pool.
///
/// # Errors
/// [`EntropyError::Length`] unless `seed` is exactly [`SEED_LEN`] bytes, [`EntropyError::Degenerate`]
/// when all of them are zero, [`EntropyError::Host`] when the host cannot add it. Nothing reaches
/// the host after a refusal.
pub fn reseed(host: &dyn Host, seed: &[u8]) -> Result<EntropyAdded, EntropyError> {
    let seed: &[u8; SEED_LEN] = seed
        .try_into()
        .map_err(|_| EntropyError::Length(seed.len()))?;
    if seed.iter().all(|b| *b == 0) {
        return Err(EntropyError::Degenerate);
    }
    host.add_entropy(seed).map_err(EntropyError::Host)
}

/// Handles one `ReseedEntropy` call: only the Computer Runtime may reseed the guest.
pub fn reseed_entropy_rpc(
    request: &Request<ReseedEntropyRequest>,
    host: &dyn Host,
) -> Result<Response<ReseedEntropyResponse>, Status> {
    check_caller(&peer_spiffe_id(request)?)?;
    match reseed(host, &request.get_ref().seed) {
        Ok(added) => {
            tracing::info!(
                bytes = added.bytes,
                crng_reseeded = added.crng_reseeded,
                "guest entropy reseeded from the host"
            );
            Ok(Response::new(ReseedEntropyResponse {
                bytes_added: u32::try_from(added.bytes).unwrap_or(u32::MAX),
                crng_reseeded: added.crng_reseeded,
            }))
        }
        Err(e @ (EntropyError::Length(_) | EntropyError::Degenerate)) => {
            tracing::warn!(error = %e, "guest entropy not reseeded: bad seed");
            Err(Status::invalid_argument(match e {
                EntropyError::Length(_) => "seed_length_invalid",
                _ => "seed_degenerate",
            }))
        }
        Err(EntropyError::Host(e)) => {
            tracing::error!(error = %e, "guest entropy not reseeded");
            Err(Status::internal("entropy_not_added"))
        }
    }
}

/// The `struct rand_pool_info` of `RNDADDENTROPY` for `seed`, as the words the kernel reads:
/// `entropy_count` (bits credited: all of the seed), `buf_size` (bytes), then the bytes padded
/// with zeros to a whole word. A `Vec<u32>` so the buffer is aligned for the kernel's struct.
#[must_use]
pub fn pool_info(seed: &[u8]) -> Vec<u32> {
    let bits = u32::try_from(seed.len().saturating_mul(8)).unwrap_or(u32::MAX);
    let size = u32::try_from(seed.len()).unwrap_or(u32::MAX);
    let mut words = vec![bits, size];
    words.extend(seed.chunks(4).map(|c| {
        let mut word = [0_u8; 4];
        word[..c.len()].copy_from_slice(c);
        u32::from_ne_bytes(word)
    }));
    words
}

/// Overwrites `words` with zeros in a way the compiler may not drop.
fn wipe(words: &mut [u32]) {
    for w in words {
        // SAFETY: `w` is a valid, aligned, exclusive reference.
        unsafe { std::ptr::write_volatile(w, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// Adds `seed` to the kernel's entropy pool through `/dev/random`, crediting all of its bits, then
/// asks the kernel to reseed its CRNG. Needs `CAP_SYS_ADMIN` (the daemon runs as root in the
/// guest). A kernel that refuses the reseed request (before 4.14) is not an error: the seed is in
/// the pool and is picked up at the kernel's next reseed.
#[allow(clippy::cast_lossless)] // the ioctl request type is `c_ulong` on glibc and `c_int` on musl, so `as _` is the portable form
pub(crate) fn add_system_entropy(seed: &[u8]) -> Result<EntropyAdded, HostError> {
    let device = OpenOptions::new()
        .write(true)
        .open(RANDOM_DEVICE)
        .map_err(|e| HostError(format!("open {RANDOM_DEVICE}: {e}")))?;
    let mut info = pool_info(seed);
    // SAFETY: `info` is a live, aligned `rand_pool_info` whose `buf_size` bytes follow its two
    // header words (`pool_info` pads the last word), and the kernel only reads it.
    let rc = unsafe { libc::ioctl(device.as_raw_fd(), RNDADDENTROPY as _, info.as_ptr()) };
    let added = if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    };
    wipe(&mut info);
    added.map_err(|e| HostError(format!("RNDADDENTROPY: {e}")))?;
    // SAFETY: RNDRESEEDCRNG takes no argument.
    let crng_reseeded = unsafe { libc::ioctl(device.as_raw_fd(), RNDRESEEDCRNG as _) } == 0;
    if !crng_reseeded {
        let e = std::io::Error::last_os_error();
        tracing::warn!(error = %e, "RNDRESEEDCRNG refused: the seed waits for the next kernel reseed");
    }
    Ok(EntropyAdded {
        bytes: seed.len(),
        crng_reseeded,
    })
}
