//! `entropy.rs`: the seed checks, what reaches the host, the kernel request encoding, that no seed
//! byte is logged, and `ReseedEntropy` behind the real mTLS listener. The ioctl itself needs
//! `CAP_SYS_ADMIN` in a guest and is not run here (see the last test).

use std::cell::RefCell;
use std::io::Write;
use std::sync::{Arc, Once};

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::ReseedEntropyRequest;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};

use crate::api::DesktopService;
use crate::clock::WakeHandle;
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::entropy::{pool_info, reseed, EntropyError, RNDADDENTROPY, RNDRESEEDCRNG, SEED_LEN};
use crate::host::{FakeHost, Host, SystemHost};
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::token::Ledger;

const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";

/// A seed whose bytes are all different, so no run of them can occur by chance in a log line (3 is coprime to 256).
fn seed() -> Vec<u8> {
    (0..SEED_LEN)
        .map(|i| u8::try_from((i * 3 + 101) % 256).unwrap())
        .collect()
}

#[test]
fn a_seed_of_the_right_length_reaches_the_host_whole() {
    let host = FakeHost::new();
    let added = reseed(&host, &seed()).unwrap();
    assert_eq!(added.bytes, SEED_LEN);
    assert!(added.crng_reseeded);
    assert_eq!(host.seeds(), [seed()]);
}

#[test]
fn a_seed_of_any_other_length_is_refused_and_never_reaches_the_host() {
    let host = FakeHost::new();
    for len in [0, 1, SEED_LEN - 1, SEED_LEN + 1, 4_096] {
        let err = reseed(&host, &vec![7; len]).unwrap_err();
        assert!(matches!(err, EntropyError::Length(n) if n == len), "{len}");
    }
    assert_eq!(host.seeds(), Vec::<Vec<u8>>::new());
}

#[test]
fn an_all_zero_seed_is_refused_but_one_non_zero_byte_is_enough() {
    let host = FakeHost::new();
    let err = reseed(&host, &[0; SEED_LEN]).unwrap_err();
    assert!(matches!(err, EntropyError::Degenerate));
    assert_eq!(host.seeds(), Vec::<Vec<u8>>::new());

    let mut one = [0_u8; SEED_LEN];
    one[SEED_LEN - 1] = 1;
    reseed(&host, &one).unwrap();
    assert_eq!(host.seeds(), [one.to_vec()]);
}

#[test]
fn a_host_that_cannot_add_entropy_is_an_error() {
    let host = FakeHost::new();
    host.refuse_entropy(true);
    let err = reseed(&host, &seed()).unwrap_err();
    assert!(matches!(err, EntropyError::Host(_)));
    assert_eq!(host.seeds(), Vec::<Vec<u8>>::new());
}

#[test]
fn a_host_without_the_capability_says_so_instead_of_pretending() {
    struct Plain;
    #[async_trait::async_trait]
    impl Host for Plain {
        async fn run(
            &self,
            _: &crate::host::Cmd,
        ) -> Result<crate::host::Output, crate::host::HostError> {
            unreachable!()
        }
        async fn run_limited(
            &self,
            _: &crate::host::Cmd,
            _: &crate::host::Limits,
        ) -> Result<crate::host::Limited, crate::host::HostError> {
            unreachable!()
        }
        fn exists(&self, _: &str) -> bool {
            false
        }
    }
    assert!(matches!(
        reseed(&Plain, &seed()).unwrap_err(),
        EntropyError::Host(_)
    ));
}

/// The numbers `linux/random.h` defines on x86-64 and arm64: `RNDADDENTROPY` is
/// `_IOW('R', 0x03, int[2])` and `RNDRESEEDCRNG` is `_IO('R', 0x07)`.
#[test]
fn the_ioctl_numbers_are_the_kernels() {
    assert_eq!(RNDADDENTROPY, 0x4008_5203);
    assert_eq!(RNDRESEEDCRNG, 0x5207);
}

/// `struct rand_pool_info { int entropy_count; int buf_size; __u32 buf[]; }`: bits credited,
/// bytes, then the seed.
#[test]
fn the_pool_info_credits_every_bit_and_carries_the_seed_after_two_header_words() {
    let seed = seed();
    let words = pool_info(&seed);
    assert_eq!(words[0], 512, "entropy_count is in bits");
    assert_eq!(words[1], 64, "buf_size is in bytes");
    assert_eq!(words.len(), 2 + SEED_LEN / 4);
    let body: Vec<u8> = words[2..].iter().flat_map(|w| w.to_ne_bytes()).collect();
    assert_eq!(body, seed);
}

#[test]
fn a_seed_that_is_not_a_whole_number_of_words_is_padded_with_zeros() {
    let words = pool_info(&[1, 2, 3, 4, 5]);
    assert_eq!((words[0], words[1]), (40, 5));
    let body: Vec<u8> = words[2..].iter().flat_map(|w| w.to_ne_bytes()).collect();
    assert_eq!(body, [1, 2, 3, 4, 5, 0, 0, 0]);
}

thread_local! {
    /// What `tracing` printed on this thread, at every level. The test body, the server task it
    /// spawns and the handler all run on the one thread of a `#[tokio::test]` runtime, so a test
    /// reads exactly its own lines, whatever the other tests are logging on their threads.
    static LOGGED: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Writes into this thread's [`LOGGED`].
struct Lines;

impl Write for Lines {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        LOGGED.with(|logged| logged.borrow_mut().extend_from_slice(buf));
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Lines {
    /// Installs the capturing subscriber for every thread of the process, once. A subscriber set
    /// for one thread only (`set_default`) races with the other tests: a call site first reached
    /// on a thread that has none is cached as disabled, and the warning and error lines of this
    /// test went missing. A global one is seen by every call site from the start.
    fn install() {
        static INSTALLED: Once = Once::new();
        INSTALLED.call_once(|| {
            let subscriber = tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_writer(|| Lines)
                .with_ansi(false)
                .finish();
            tracing::subscriber::set_global_default(subscriber)
                .expect("no other test installs a global tracing subscriber");
        });
    }

    /// Forgets what this thread logged so far.
    fn clear() {
        LOGGED.with(|logged| logged.borrow_mut().clear());
    }

    fn text() -> String {
        LOGGED.with(|logged| String::from_utf8_lossy(&logged.borrow()).into_owned())
    }
}

/// The spellings a seed could take in a log line: hex, a debug list of bytes, base64's source
/// alphabet is not tried (the daemon never encodes the seed), and a run of its raw bytes.
fn spellings(seed: &[u8]) -> Vec<String> {
    let head = &seed[..8];
    vec![
        hex::encode(seed),
        hex::encode(head),
        format!("{seed:?}"),
        format!("{head:?}"),
        head.iter()
            .map(u8::to_string)
            .collect::<Vec<_>>()
            .join(", "),
        String::from_utf8_lossy(&seed[..16]).into_owned(),
    ]
}

fn assert_no_seed_in(text: &str, seed: &[u8], what: &str) {
    for needle in spellings(seed) {
        assert!(
            !text.contains(&needle),
            "{what}: logged {needle:?} in {text}"
        );
    }
}

async fn serve(ca: &TestCa, host: Arc<FakeHost>) -> u16 {
    let manager = Arc::new(DesktopManager::new(
        Arc::new(FakeHost::new()),
        DesktopConfig::default(),
    ));
    let keys = Arc::new(TrustedKeys::new(None));
    let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()))
        .with_clock(host, WakeHandle::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/vm-daemon").server_tls())
        .unwrap()
        .add_service(service.into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    port
}

fn client(ca: &TestCa, port: u16, uri: &str) -> DesktopClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    DesktopClient::new(channel)
}

fn ask(seed: Vec<u8>) -> ReseedEntropyRequest {
    ReseedEntropyRequest { seed }
}

#[tokio::test]
async fn only_the_runtime_reseeds_the_guest_and_a_wrong_caller_adds_nothing() {
    let (ca, host) = (TestCa::new(), Arc::new(FakeHost::new()));
    let port = serve(&ca, host.clone()).await;

    for other in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/policy-guard",
    ] {
        let refused = client(&ca, port, other)
            .reseed_entropy(ask(seed()))
            .await
            .unwrap_err();
        assert_eq!(refused.code(), tonic::Code::PermissionDenied, "{other}");
        assert_eq!(refused.message(), "caller_not_allowed");
    }
    assert_eq!(host.seeds(), Vec::<Vec<u8>>::new());

    let answer = client(&ca, port, RUNTIME)
        .reseed_entropy(ask(seed()))
        .await
        .unwrap()
        .into_inner();
    assert_eq!((answer.bytes_added, answer.crng_reseeded), (64, true));
    assert_eq!(host.seeds(), [seed()]);
}

#[tokio::test]
async fn a_bad_seed_is_invalid_argument_and_a_failing_guest_is_internal() {
    let (ca, host) = (TestCa::new(), Arc::new(FakeHost::new()));
    let port = serve(&ca, host.clone()).await;
    let mut runtime = client(&ca, port, RUNTIME);

    for (bad, message) in [
        (vec![], "seed_length_invalid"),
        (vec![9; SEED_LEN - 1], "seed_length_invalid"),
        (vec![9; SEED_LEN + 1], "seed_length_invalid"),
        (vec![0; SEED_LEN], "seed_degenerate"),
    ] {
        let err = runtime.reseed_entropy(ask(bad)).await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument, "{message}");
        assert_eq!(err.message(), message);
    }
    assert_eq!(host.seeds(), Vec::<Vec<u8>>::new());

    host.refuse_entropy(true);
    let err = runtime.reseed_entropy(ask(seed())).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal);
    assert_eq!(err.message(), "entropy_not_added");
    assert_no_seed_in(err.message(), &seed(), "status");
}

/// Success, every refusal and a failing guest are all logged, and none of those lines holds the
/// seed in any spelling (a wrong-length seed included: its own bytes are not logged either).
#[tokio::test]
async fn no_seed_byte_is_ever_logged() {
    let (ca, host) = (TestCa::new(), Arc::new(FakeHost::new()));
    let port = serve(&ca, host.clone()).await;
    Lines::install();
    Lines::clear();

    let mut runtime = client(&ca, port, RUNTIME);
    runtime.reseed_entropy(ask(seed())).await.unwrap();
    let long: Vec<u8> = seed().into_iter().chain(seed()).collect();
    runtime.reseed_entropy(ask(long.clone())).await.unwrap_err();
    host.refuse_entropy(true);
    runtime.reseed_entropy(ask(seed())).await.unwrap_err();
    client(&ca, port, "spiffe://magnet.local/platform-api")
        .reseed_entropy(ask(seed()))
        .await
        .unwrap_err();

    let text = Lines::text();
    assert!(text.contains("guest entropy reseeded"), "{text}");
    assert!(text.contains("guest entropy not reseeded"), "{text}");
    assert_no_seed_in(&text, &seed(), "log");
    assert_no_seed_in(&text, &long, "log");
}

/// The kernel call itself. It needs `CAP_SYS_ADMIN`, so as an unprivileged user it must fail with
/// a message naming the call and nothing of the seed. As root it is skipped: it would credit a
/// known seed to the machine running the tests. A real guest is the only place it is proven.
#[test]
fn the_system_host_without_privilege_fails_cleanly() {
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    if unsafe { libc::geteuid() } == 0 {
        eprintln!("skipped: running as root would credit the test seed to this machine's pool");
        return;
    }
    let seed = seed();
    let err = SystemHost.add_entropy(&seed).unwrap_err();
    assert!(err.0.contains("RNDADDENTROPY"), "{}", err.0);
    assert_no_seed_in(&err.0, &seed, "error");
}
