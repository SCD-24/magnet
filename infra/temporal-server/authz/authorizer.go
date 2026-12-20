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

type Authorizer struct {
	policy      Policy
	trustDomain string
	namespace   string
	mode        Mode
	logger      log.Logger
}

var _ authorization.Authorizer = (*Authorizer)(nil)

func NewAuthorizer(cfg Config, policy Policy, logger log.Logger) *Authorizer {
	return &Authorizer{policy: policy, trustDomain: cfg.TrustDomain, namespace: cfg.Namespace, mode: cfg.Mode, logger: logger}
}

var (
	allow = authorization.Result{Decision: authorization.DecisionAllow}
	deny  = authorization.Result{Decision: authorization.DecisionDeny}
)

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

func isInternal(claims *authorization.Claims) bool {
	return claims != nil && claims.AuthType == authorization.InternalPrincipalType && claims.Subject == authorization.InternalPrincipalName
}

func onlyWorkflowService(fullName string) api.MethodMetadata {
	if !strings.HasPrefix(fullName, api.WorkflowServicePrefix) {
		return api.MethodMetadata{}
	}
	return api.GetMethodMetadata(fullName)
}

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
