<!-- generated:start edge:computer-runtime→artifact-store -->
# Interaction: Agent VMs → Files & Artifacts

- **Participants:** `computer-runtime` → `artifact-store`
- **Transport:** `HTTP(S) S3 presigned /shared URLs via vsock 4243 host relay (daemon -> object store; FIRECRACKER_OBJECT_STORE_ADDR, else SHARED_FILES_S3_ENDPOINT host:port; neither = no relay; TLS end to end for https URLs; bypasses Egress Proxy)`
<!-- generated:end edge:computer-runtime→artifact-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
