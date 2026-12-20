#![allow(clippy::result_large_err)]

use std::fmt;
use std::fs::OpenOptions;
use std::os::fd::AsRawFd;

use guard_proto::vmdaemon::v1::{ReseedEntropyRequest, ReseedEntropyResponse};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use crate::api::check_caller;
use crate::host::{Host, HostError};

pub const SEED_LEN: usize = 64;

const RANDOM_DEVICE: &str = "/dev/random";

pub const RNDADDENTROPY: u32 = ioctl_write(b'R', 0x03, 8);
pub const RNDRESEEDCRNG: u32 = ioctl_none(b'R', 0x07);

const fn ioctl_none(ty: u8, nr: u8) -> u32 {
    ((ty as u32) << 8) | nr as u32
}

const fn ioctl_write(ty: u8, nr: u8, size: u32) -> u32 {
    (1 << 30) | (size << 16) | ioctl_none(ty, nr)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EntropyAdded {
    pub bytes: usize,
    pub crng_reseeded: bool,
}

#[derive(Debug)]
pub enum EntropyError {
    Length(usize),
    Degenerate,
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

pub fn reseed(host: &dyn Host, seed: &[u8]) -> Result<EntropyAdded, EntropyError> {
    let seed: &[u8; SEED_LEN] = seed
        .try_into()
        .map_err(|_| EntropyError::Length(seed.len()))?;
    if seed.iter().all(|b| *b == 0) {
        return Err(EntropyError::Degenerate);
    }
    host.add_entropy(seed).map_err(EntropyError::Host)
}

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

fn wipe(words: &mut [u32]) {
    for w in words {
        // SAFETY: `w` is a valid, aligned, exclusive reference.
        unsafe { std::ptr::write_volatile(w, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

#[allow(clippy::cast_lossless)]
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
