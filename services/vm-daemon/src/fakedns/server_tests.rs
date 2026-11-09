//! Tests of the UDP and TCP servers of the stub on loopback.

use std::net::SocketAddr;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::task::JoinHandle;

use crate::fakedns::{serve, FakeDns, NOERROR};
use crate::fakedns_tests::{decode, query, A, AAAA, MX};

/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);

/// A running server on loopback; dropping it stops it.
struct Server {
    udp: SocketAddr,
    tcp: SocketAddr,
    map: FakeDns,
    task: JoinHandle<()>,
}

impl Server {
    async fn start() -> Self {
        let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (u, t) = (udp.local_addr().unwrap(), tcp.local_addr().unwrap());
        let map = FakeDns::default();
        let task = tokio::spawn(serve(map.clone(), udp, tcp));
        Self {
            udp: u,
            tcp: t,
            map,
            task,
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn recv(sock: &UdpSocket) -> Vec<u8> {
    let mut buf = [0u8; 1024];
    let n = tokio::time::timeout(WAIT, sock.recv(&mut buf))
        .await
        .expect("no udp reply")
        .unwrap();
    buf[..n].to_vec()
}

#[tokio::test]
async fn udp_answers_and_skips_garbage_and_oversized_datagrams() {
    let server = Server::start().await;
    let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    client.connect(server.udp).await.unwrap();
    client.send(&[1, 2, 3]).await.unwrap();
    let mut big = query(5, "big.example", A);
    big.resize(513, 0);
    client.send(&big).await.unwrap();
    let q = query(6, "Web.Example", A);
    client.send(&q).await.unwrap();
    let r = decode(&recv(&client).await, &q);
    assert_eq!(
        (r.id, r.rcode),
        (6, NOERROR),
        "garbage and the oversized query got no reply"
    );
    let ip = r.a.unwrap().1;
    assert_eq!(server.map.name_of(ip).as_deref(), Some("web.example"));
    let q = query(8, "web.example", AAAA);
    client.send(&q).await.unwrap();
    let r = decode(&recv(&client).await, &q);
    assert_eq!((r.id, r.rcode, r.ancount), (8, NOERROR, 0));
}

fn framed(q: &[u8]) -> Vec<u8> {
    [&u16::try_from(q.len()).unwrap().to_be_bytes()[..], q].concat()
}

async fn read_framed(sock: &mut TcpStream) -> Vec<u8> {
    let read = async {
        let len = sock.read_u16().await.unwrap();
        let mut buf = vec![0u8; usize::from(len)];
        sock.read_exact(&mut buf).await.unwrap();
        buf
    };
    tokio::time::timeout(WAIT, read)
        .await
        .expect("no tcp reply")
}

/// Reads `sock` to its end: the server must close it without sending anything.
async fn read_eof(sock: &mut TcpStream) {
    let mut buf = [0u8; 1];
    let n = tokio::time::timeout(WAIT, sock.read(&mut buf))
        .await
        .expect("the server kept the connection open")
        .unwrap_or(0);
    assert_eq!(n, 0, "the server sent data instead of closing");
}

#[tokio::test]
async fn tcp_answers_several_framed_queries_on_one_connection() {
    let server = Server::start().await;
    let mut sock = TcpStream::connect(server.tcp).await.unwrap();
    let (q1, q2) = (query(1, "a.example", A), query(2, "a.example", MX));
    sock.write_all(&[framed(&q1), framed(&q2)].concat())
        .await
        .unwrap();
    let r1 = decode(&read_framed(&mut sock).await, &q1);
    let r2 = decode(&read_framed(&mut sock).await, &q2);
    assert_eq!((r1.id, r1.rcode, r1.ancount), (1, NOERROR, 1));
    assert_eq!((r2.id, r2.rcode, r2.ancount), (2, NOERROR, 0));
}

#[tokio::test]
async fn tcp_bad_frame_lengths_close_the_connection() {
    let server = Server::start().await;
    for len in [0u16, 1025] {
        let mut sock = TcpStream::connect(server.tcp).await.unwrap();
        let frame = [&len.to_be_bytes()[..], &[0u8; 64]].concat();
        sock.write_all(&frame).await.unwrap();
        read_eof(&mut sock).await;
    }
}
