// Package authz is the Temporal frontend authorization of Magnet (#946): a claim mapper that reads the
// caller identity from the SPIFFE URI SAN of the verified mTLS client certificate, and an authorizer that
// holds a per-identity API allow-list (deny by default, with an audit mode for the first rollout).
package authz

import (
	"go.temporal.io/server/common/api"
)

// Names of the Magnet services that are Temporal clients. They are the last path segment of the SPIFFE id
// `spiffe://<trust domain>/<name>` (README, inter-service mTLS).
const (
	AgentRuntime  = "agent-runtime"
	AgentWorker   = "agent-worker"
	TaskScheduler = "task-scheduler"
	PolicyGuard   = "policy-guard"
)

// Grant is what one identity may call in the Magnet namespace. Exactly one of the two forms is used:
// Methods is an allow-list of workflow-service method names; with no Methods, the identity is a worker
// and may call every namespace-scoped method up to MaxAccess (the default authorizer's "Writer" role,
// so never the namespace administration APIs).
type Grant struct {
	Methods   map[string]struct{}
	MaxAccess api.Access
}

// Policy maps a client service name to its Grant. A name that is not in the map gets no claims at all.
type Policy map[string]Grant

func methods(names ...string) map[string]struct{} {
	out := make(map[string]struct{}, len(names))
	for _, n := range names {
		out[n] = struct{}{}
	}
	return out
}

// DefaultPolicy is the table of the #946 design decision. Workflow and activity workers need the whole
// poll/respond/heartbeat set, so they get write access to the namespace; the two services that only start
// or signal workflows get an allow-list of exactly that call (plus DescribeNamespace for the SDK client).
func DefaultPolicy() Policy {
	return Policy{
		AgentRuntime:  {MaxAccess: api.AccessWrite},
		AgentWorker:   {MaxAccess: api.AccessWrite},
		TaskScheduler: {Methods: methods("StartWorkflowExecution", "DescribeNamespace")},
		PolicyGuard:   {Methods: methods("SignalWorkflowExecution")},
	}
}

// allows reports whether the grant covers one workflow-service method in the Magnet namespace.
func (g Grant) allows(method string, meta api.MethodMetadata) bool {
	if len(g.Methods) > 0 {
		_, ok := g.Methods[method]
		return ok
	}
	return meta.Scope == api.ScopeNamespace && meta.Access != api.AccessUnknown && meta.Access <= g.MaxAccess
}
