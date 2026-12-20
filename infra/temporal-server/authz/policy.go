package authz

import (
	"go.temporal.io/server/common/api"
)

const (
	AgentRuntime  = "agent-runtime"
	AgentWorker   = "agent-worker"
	TaskScheduler = "task-scheduler"
	PolicyGuard   = "policy-guard"
)

type Grant struct {
	Methods   map[string]struct{}
	MaxAccess api.Access
}

type Policy map[string]Grant

func methods(names ...string) map[string]struct{} {
	out := make(map[string]struct{}, len(names))
	for _, n := range names {
		out[n] = struct{}{}
	}
	return out
}

func DefaultPolicy() Policy {
	return Policy{
		AgentRuntime:  {MaxAccess: api.AccessWrite},
		AgentWorker:   {MaxAccess: api.AccessWrite},
		TaskScheduler: {Methods: methods("StartWorkflowExecution", "DescribeNamespace")},
		PolicyGuard:   {Methods: methods("SignalWorkflowExecution")},
	}
}

func (g Grant) allows(method string, meta api.MethodMetadata) bool {
	if len(g.Methods) > 0 {
		_, ok := g.Methods[method]
		return ok
	}
	return meta.Scope == api.ScopeNamespace && meta.Access != api.AccessUnknown && meta.Access <= g.MaxAccess
}
