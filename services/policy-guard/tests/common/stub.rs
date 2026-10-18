//! A minimal in-process unary gRPC stub server (the generated bindings are client-only).
#![allow(dead_code)]

use std::convert::Infallible;
use std::marker::PhantomData;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio_stream::wrappers::TcpListenerStream;
use tonic::codec::ProstCodec;
use tonic::codegen::{http, Body, BoxFuture, StdError};
use tonic::server::{Grpc, NamedService, UnaryService};
use tonic::transport::{Server, ServerTlsConfig};
use tonic::Status;

/// Answers one request message.
pub type Handler<Req, Resp> = Arc<dyn Fn(Req) -> Result<Resp, Status> + Send + Sync>;

/// Service answering every method with `handler`.
pub struct Stub<N, Req, Resp> {
    handler: Handler<Req, Resp>,
    delay: Duration,
    name: PhantomData<fn() -> N>,
}

/// Gives the stub its gRPC service name (the request path prefix).
pub trait Name: 'static {
    /// Fully qualified service name.
    const NAME: &'static str;
}

/// `temporal.api.workflowservice.v1.WorkflowService`.
pub struct Temporal;
impl Name for Temporal {
    const NAME: &'static str = "temporal.api.workflowservice.v1.WorkflowService";
}

/// `guard.v1.IntentJudge`.
pub struct Judge;
impl Name for Judge {
    const NAME: &'static str = "guard.v1.IntentJudge";
}

/// `platform.v1.UserDirectory`.
pub struct Directory;
impl Name for Directory {
    const NAME: &'static str = "platform.v1.UserDirectory";
}

impl<N, Req, Resp> Clone for Stub<N, Req, Resp> {
    fn clone(&self) -> Self {
        Self {
            handler: self.handler.clone(),
            delay: self.delay,
            name: PhantomData,
        }
    }
}

impl<N: Name, Req, Resp> NamedService for Stub<N, Req, Resp> {
    const NAME: &'static str = N::NAME;
}

struct Unary<Req, Resp>(Handler<Req, Resp>, Duration);

impl<Req: Send + 'static, Resp: Send + 'static> UnaryService<Req> for Unary<Req, Resp> {
    type Response = Resp;
    type Future = BoxFuture<tonic::Response<Resp>, Status>;

    fn call(&mut self, request: tonic::Request<Req>) -> Self::Future {
        let (handler, delay) = (self.0.clone(), self.1);
        Box::pin(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            handler(request.into_inner()).map(tonic::Response::new)
        })
    }
}

impl<B, N: Name, Req, Resp> tower::Service<http::Request<B>> for Stub<N, Req, Resp>
where
    B: Body + Send + 'static,
    B::Error: Into<StdError> + Send + 'static,
    Req: prost::Message + Default + Send + 'static,
    Resp: prost::Message + Default + Send + 'static,
{
    type Response = http::Response<tonic::body::BoxBody>;
    type Error = Infallible;
    type Future = BoxFuture<Self::Response, Self::Error>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, req: http::Request<B>) -> Self::Future {
        let (handler, delay) = (self.handler.clone(), self.delay);
        Box::pin(async move {
            let mut grpc = Grpc::new(ProstCodec::<Resp, Req>::default());
            Ok(grpc.unary(Unary(handler, delay), req).await)
        })
    }
}

/// Serves `handler` on a free local port; returns the port.
pub async fn serve<N: Name, Req, Resp>(
    handler: impl Fn(Req) -> Result<Resp, Status> + Send + Sync + 'static,
    tls: Option<ServerTlsConfig>,
) -> u16
where
    Req: prost::Message + Default + Send + 'static,
    Resp: prost::Message + Default + Send + 'static,
{
    serve_delayed::<N, Req, Resp>(handler, tls, Duration::ZERO).await
}

/// Like [`serve`], but waits `delay` before answering every request.
pub async fn serve_delayed<N: Name, Req, Resp>(
    handler: impl Fn(Req) -> Result<Resp, Status> + Send + Sync + 'static,
    tls: Option<ServerTlsConfig>,
    delay: Duration,
) -> u16
where
    Req: prost::Message + Default + Send + 'static,
    Resp: prost::Message + Default + Send + 'static,
{
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut builder = Server::builder();
    if let Some(tls) = tls {
        builder = builder.tls_config(tls).unwrap();
    }
    let svc = Stub::<N, Req, Resp> {
        handler: Arc::new(handler),
        delay,
        name: PhantomData,
    };
    tokio::spawn(
        builder
            .add_service(svc)
            .serve_with_incoming(TcpListenerStream::new(listener)),
    );
    port
}
