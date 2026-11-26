package authz

import (
	"context"
	"testing"

	"go.temporal.io/server/common/authorization"
	"go.temporal.io/server/common/log"
)

const wf = "/temporal.api.workflowservice.v1.WorkflowService/"

func claimsFor(name string) *authorization.Claims {
	return &authorization.Claims{Subject: "spiffe://magnet.local/" + name, AuthType: AuthTypeMTLS}
}

func newAuthorizer(mode Mode, logger log.Logger) *Authorizer {
	return NewAuthorizer(Config{TrustDomain: "magnet.local", Namespace: "default", Mode: mode}, DefaultPolicy(), logger)
}

func decide(t *testing.T, a *Authorizer, c *authorization.Claims, api, ns string) authorization.Decision {
	t.Helper()
	res, err := a.Authorize(context.Background(), c, &authorization.CallTarget{APIName: api, Namespace: ns})
	if err != nil {
		t.Fatal(err)
	}
	return res.Decision
}

// The calls each client makes in non-test code (#946 design comment, "Client usage").
var clientCalls = map[string][]string{
	AgentRuntime: {
		"PollWorkflowTaskQueue", "RespondWorkflowTaskCompleted", "RespondWorkflowTaskFailed",
		"PollActivityTaskQueue", "RespondActivityTaskCompleted", "RespondActivityTaskFailed",
		"RecordActivityTaskHeartbeat", "StartWorkflowExecution", "SignalWithStartWorkflowExecution",
		"SignalWorkflowExecution", "RequestCancelWorkflowExecution", "DescribeTaskQueue",
		"DescribeNamespace", "ResetStickyTaskQueue", "ShutdownWorker", "GetWorkflowExecutionHistory",
	},
	AgentWorker: {
		"PollActivityTaskQueue", "RespondActivityTaskCompleted", "RespondActivityTaskFailed",
		"RecordActivityTaskHeartbeat", "PollWorkflowTaskQueue", "DescribeNamespace",
	},
	TaskScheduler: {"StartWorkflowExecution", "DescribeNamespace"},
	PolicyGuard:   {"SignalWorkflowExecution"},
}

func TestAuthorizerAllowsWhatTheClientsCall(t *testing.T) {
	a := newAuthorizer(ModeEnforce, log.NewNoopLogger())
	for name, apis := range clientCalls {
		for _, method := range apis {
			if decide(t, a, claimsFor(name), wf+method, "default") != authorization.DecisionAllow {
				t.Errorf("%s must be allowed %s", name, method)
			}
		}
	}
}

func TestAuthorizerDeniesAnythingElse(t *testing.T) {
	a := newAuthorizer(ModeEnforce, log.NewNoopLogger())
	denied := []struct{ who, api, ns string }{
		{TaskScheduler, "TerminateWorkflowExecution", "default"},
		{TaskScheduler, "DeleteWorkflowExecution", "default"},
		{TaskScheduler, "SignalWorkflowExecution", "default"},
		{TaskScheduler, "ListWorkflowExecutions", "default"},
		{TaskScheduler, "UpdateNamespace", "default"},
		{TaskScheduler, "RegisterNamespace", "default"},
		{PolicyGuard, "StartWorkflowExecution", "default"},
		{PolicyGuard, "TerminateWorkflowExecution", "default"},
		{PolicyGuard, "DeleteWorkflowExecution", "default"},
		{PolicyGuard, "ListWorkflowExecutions", "default"},
		{PolicyGuard, "DescribeNamespace", "default"},
		{PolicyGuard, "UpdateNamespace", "default"},
		{PolicyGuard, "RegisterNamespace", "default"},
		{AgentRuntime, "RegisterNamespace", "default"},
		{AgentRuntime, "UpdateNamespace", "default"},
		{AgentWorker, "UpdateNamespace", "default"},
		{AgentWorker, "RegisterNamespace", "default"},
		// cluster-scope and other-service APIs, whatever the identity
		{AgentRuntime, "ListNamespaces", ""},
		{AgentRuntime, "GetClusterInfo", ""},
		{AgentRuntime, "ListClusters", ""},
		// another namespace
		{AgentRuntime, "StartWorkflowExecution", "other"},
		{TaskScheduler, "StartWorkflowExecution", "other"},
		{PolicyGuard, "SignalWorkflowExecution", "other"},
		{AgentRuntime, "StartWorkflowExecution", ""},
		// identities outside the policy
		{"platform-api", "StartWorkflowExecution", "default"},
		{"agent/abc", "StartWorkflowExecution", "default"},
		{"vm/abc", "PollActivityTaskQueue", "default"},
		{"temporal-frontend", "DescribeNamespace", "default"},
		{"", "StartWorkflowExecution", "default"},
	}
	for _, c := range denied {
		if decide(t, a, claimsFor(c.who), wf+c.api, c.ns) != authorization.DecisionDeny {
			t.Errorf("%s must be denied %s in %q", c.who, c.api, c.ns)
		}
	}
}

func TestAuthorizerDeniesOtherServicesAndUnknownMethods(t *testing.T) {
	a := newAuthorizer(ModeEnforce, log.NewNoopLogger())
	for _, full := range []string{
		"/temporal.api.operatorservice.v1.OperatorService/AddSearchAttributes",
		"/temporal.api.operatorservice.v1.OperatorService/DeleteNamespace",
		"/temporal.server.api.adminservice.v1.AdminService/DescribeCluster",
		"/temporal.api.nexusservice.v1.NexusService/DispatchNexusTask",
		wf + "NotARealMethod",
		"not-a-path",
	} {
		if decide(t, a, claimsFor(AgentRuntime), full, "default") != authorization.DecisionDeny {
			t.Errorf("a worker must be denied %s", full)
		}
	}
}

func TestAuthorizerNilClaimsAndForeignDomain(t *testing.T) {
	a := newAuthorizer(ModeEnforce, log.NewNoopLogger())
	if decide(t, a, nil, wf+"StartWorkflowExecution", "default") != authorization.DecisionDeny {
		t.Error("nil claims must be denied")
	}
	foreign := &authorization.Claims{Subject: "spiffe://evil.example/policy-guard"}
	if decide(t, a, foreign, wf+"SignalWorkflowExecution", "default") != authorization.DecisionDeny {
		t.Error("a subject from another trust domain must be denied")
	}
}

func TestAuthorizerHealthChecksAreOpen(t *testing.T) {
	a := newAuthorizer(ModeEnforce, log.NewNoopLogger())
	for _, full := range []string{wf + "GetSystemInfo", "/grpc.health.v1.Health/Check"} {
		if decide(t, a, nil, full, "") != authorization.DecisionAllow {
			t.Errorf("%s must be open to everyone", full)
		}
	}
}

func TestAuthorizerAllowedResultNamesThePrincipal(t *testing.T) {
	a := newAuthorizer(ModeEnforce, log.NewNoopLogger())
	res, _ := a.Authorize(context.Background(), claimsFor(PolicyGuard),
		&authorization.CallTarget{APIName: wf + "SignalWorkflowExecution", Namespace: "default"})
	if res.Principal == nil || res.Principal.Name != "spiffe://magnet.local/policy-guard" || res.Principal.Type != AuthTypeMTLS {
		t.Errorf("principal: %+v", res.Principal)
	}
}

func TestAuditModeLogsAndAllowsWhatEnforceDenies(t *testing.T) {
	logger := &warnCounter{Logger: log.NewNoopLogger()}
	a := newAuthorizer(ModeAudit, logger)
	got := decide(t, a, claimsFor(PolicyGuard), wf+"TerminateWorkflowExecution", "default")
	if got != authorization.DecisionAllow {
		t.Fatal("audit mode must let the call through")
	}
	if logger.warns != 1 {
		t.Fatalf("want one would-deny log, got %d", logger.warns)
	}
	want := map[string]any{
		"api": wf + "TerminateWorkflowExecution", "namespace": "default", "spiffe-id": "spiffe://magnet.local/policy-guard",
	}
	for k, v := range want {
		if logger.last[k] != v {
			t.Errorf("log field %s = %v, want %v", k, logger.last[k], v)
		}
	}
}

func TestAuditModeLogsACallWithNoClaims(t *testing.T) {
	logger := &warnCounter{Logger: log.NewNoopLogger()}
	a := newAuthorizer(ModeAudit, logger)
	if decide(t, a, nil, wf+"StartWorkflowExecution", "default") != authorization.DecisionAllow || logger.warns != 1 {
		t.Fatalf("audit mode must log and allow a caller without claims (warns=%d)", logger.warns)
	}
}

func TestAuditModeStaysQuietForPermittedCalls(t *testing.T) {
	logger := &warnCounter{Logger: log.NewNoopLogger()}
	a := newAuthorizer(ModeAudit, logger)
	for name, apis := range clientCalls {
		for _, method := range apis {
			decide(t, a, claimsFor(name), wf+method, "default")
		}
	}
	decide(t, a, nil, wf+"GetSystemInfo", "")
	if logger.warns != 0 {
		t.Fatalf("a permitted call must not log would-deny, got %d", logger.warns)
	}
}

func TestAuthorizerAllowsTemporalInternalCallers(t *testing.T) {
	a := newAuthorizer(ModeEnforce, log.NewNoopLogger())
	internal := &authorization.Claims{Subject: authorization.InternalPrincipalName, AuthType: authorization.InternalPrincipalType, System: authorization.RoleAdmin}
	for _, c := range []struct{ api, ns string }{
		{wf + "StartWorkflowExecution", "temporal-system"},
		{wf + "DescribeNamespace", "default"},
		{"/temporal.api.operatorservice.v1.OperatorService/AddSearchAttributes", ""},
		{"/temporal.server.api.adminservice.v1.AdminService/DescribeCluster", ""},
	} {
		if decide(t, a, internal, c.api, c.ns) != authorization.DecisionAllow {
			t.Errorf("Temporal's internal principal must be allowed %s in %q", c.api, c.ns)
		}
	}
}

// A public-frontend client can only ever carry AuthTypeMTLS claims, so naming itself "internal" gains nothing.
func TestAuthorizerInternalIsNotSpoofableThroughOtherAuthTypes(t *testing.T) {
	a := newAuthorizer(ModeEnforce, log.NewNoopLogger())
	for _, c := range []*authorization.Claims{
		{Subject: authorization.InternalPrincipalName, AuthType: AuthTypeMTLS},
		{Subject: "spiffe://magnet.local/policy-guard", AuthType: authorization.InternalPrincipalType},
		{Subject: authorization.InternalPrincipalName, AuthType: ""},
	} {
		if decide(t, a, c, "/temporal.server.api.adminservice.v1.AdminService/DescribeCluster", "") != authorization.DecisionDeny {
			t.Errorf("claims %+v must be denied", c)
		}
	}
}
