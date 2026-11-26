package authz

import (
	"context"
	"strings"

	commonpb "go.temporal.io/api/common/v1"
	"go.temporal.io/server/common/api"
	"go.temporal.io/server/common/authorization"
	"go.temporal.io/server/common/log"
	"go.temporal.io/server/common/log/tag"
)

// Authorizer is the per-identity API allow-list. Claims come from SpiffeMapper: a nil Claims, or a Subject
// that is not in the policy, is denied. Health checks and GetSystemInfo are open to everyone, as in the
// default authorizer. Only the configured namespace is reachable and no cluster-scope API is, whatever the
// identity: namespace administration goes through the internal frontend, whose callers (Temporal's own services,
// claims AuthType "temporal" / Subject "internal") are allowed everything.
type Authorizer struct {
	policy      Policy
	trustDomain string
	namespace   string
	mode        Mode
	logger      log.Logger
}

var _ authorization.Authorizer = (*Authorizer)(nil)

// NewAuthorizer builds the authorizer for cfg and policy.
func NewAuthorizer(cfg Config, policy Policy, logger log.Logger) *Authorizer {
	return &Authorizer{policy: policy, trustDomain: cfg.TrustDomain, namespace: cfg.Namespace, mode: cfg.Mode, logger: logger}
}

var (
	allow = authorization.Result{Decision: authorization.DecisionAllow}
	deny  = authorization.Result{Decision: authorization.DecisionDeny}
)

// Authorize implements authorization.Authorizer. In audit mode a call the policy denies is logged as
// "would-deny" with the API, namespace and identity, and then allowed.
func (a *Authorizer) Authorize(_ context.Context, claims *authorization.Claims, target *authorization.CallTarget) (authorization.Result, error) {
	if authorization.IsHealthCheckAPI(target.APIName) {
		return allow, nil
	}
	if a.permitted(claims, target) {
		return a.allowed(claims), nil
	}
	if a.mode == ModeAudit {
		a.logger.Warn("Temporal call would be denied by the authorizer.",
			tag.NewStringTag("api", target.APIName),
			tag.NewStringTag("namespace", target.Namespace),
			tag.NewStringTag("spiffe-id", subject(claims)))
		return a.allowed(claims), nil
	}
	return deny, nil
}

func (a *Authorizer) allowed(claims *authorization.Claims) authorization.Result {
	if claims == nil {
		return allow
	}
	return authorization.Result{
		Decision:  authorization.DecisionAllow,
		Principal: &commonpb.Principal{Type: claims.AuthType, Name: claims.Subject},
	}
}

func (a *Authorizer) permitted(claims *authorization.Claims, target *authorization.CallTarget) bool {
	if isInternal(claims) {
		return true
	}
	if claims == nil || target.Namespace != a.namespace {
		return false
	}
	grant, ok := a.policy[a.serviceName(claims.Subject)]
	if !ok {
		return false
	}
	return grant.allows(api.MethodName(target.APIName), onlyWorkflowService(target.APIName))
}

// isInternal is the principal Temporal's own claim mapper gives its internal-frontend callers (system
// worker, namespace replication). SpiffeMapper never produces it: on the public frontend every claim is
// AuthTypeMTLS, so a client cannot present itself as internal.
func isInternal(claims *authorization.Claims) bool {
	return claims != nil && claims.AuthType == authorization.InternalPrincipalType && claims.Subject == authorization.InternalPrincipalName
}

// onlyWorkflowService returns the metadata of a WorkflowService method and the zero value (scope unknown,
// so never allowed to a worker grant) for the operator, admin and Nexus services.
func onlyWorkflowService(fullName string) api.MethodMetadata {
	if !strings.HasPrefix(fullName, api.WorkflowServicePrefix) {
		return api.MethodMetadata{}
	}
	return api.GetMethodMetadata(fullName)
}

// serviceName is the policy key of a SPIFFE id of this trust domain, or "" for any other id.
func (a *Authorizer) serviceName(subject string) string {
	prefix := "spiffe://" + a.trustDomain + "/"
	name, found := strings.CutPrefix(subject, prefix)
	if !found {
		return ""
	}
	return name
}

func subject(claims *authorization.Claims) string {
	if claims == nil {
		return ""
	}
	return claims.Subject
}
