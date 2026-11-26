package authz

import (
	"net/url"
	"sync"
	"time"

	"go.temporal.io/server/common/authorization"
	"go.temporal.io/server/common/log"
	"go.temporal.io/server/common/log/tag"
)

// AuthTypeMTLS marks claims that came from a verified mTLS client certificate.
const AuthTypeMTLS = "mtls"

// unmappedLogEvery is how often one unmapped identity is logged; polling workers call many times a second.
const unmappedLogEvery = time.Minute

// SpiffeMapper is the ClaimMapper. The identity is the single SPIFFE URI SAN of the client leaf that
// chained to the frontend's client CA (authorization.PeerCert returns VerifiedChains[0][0], so an
// unverified certificate is never seen here). The subject CN is not used: operator-issued certificates
// make no promise about it. Only the names of the policy become claims; every other identity, a foreign
// trust domain, two URI SANs or none get nil claims, which the authorizer denies.
type SpiffeMapper struct {
	ids    map[string]string // full SPIFFE id -> service name
	logger log.Logger
	now    func() time.Time

	mu         sync.Mutex
	lastLogged map[string]time.Time
}

var _ authorization.ClaimMapper = (*SpiffeMapper)(nil)

// NewSpiffeMapper builds the mapper for the services of policy in trustDomain.
func NewSpiffeMapper(trustDomain string, policy Policy, logger log.Logger) *SpiffeMapper {
	ids := make(map[string]string, len(policy))
	for name := range policy {
		ids["spiffe://"+trustDomain+"/"+name] = name
	}
	return &SpiffeMapper{ids: ids, logger: logger, now: time.Now, lastLogged: map[string]time.Time{}}
}

// GetClaims implements authorization.ClaimMapper. It never returns an error: a certificate that does not
// map is not a server fault, it just has no permissions.
func (m *SpiffeMapper) GetClaims(info *authorization.AuthInfo) (*authorization.Claims, error) {
	if info == nil {
		return nil, nil
	}
	cert := authorization.PeerCert(info.TLSConnection)
	if cert == nil {
		return nil, nil
	}
	if len(cert.URIs) != 1 {
		m.logUnmapped("", len(cert.URIs))
		return nil, nil
	}
	id := canonical(cert.URIs[0])
	if _, ok := m.ids[id]; !ok {
		m.logUnmapped(id, 1)
		return nil, nil
	}
	return &authorization.Claims{Subject: id, AuthType: AuthTypeMTLS}, nil
}

// canonical returns the URI only when it has the exact shape of a SPIFFE id (no userinfo, port, query or
// fragment), so a lookalike such as `spiffe://magnet.local:1/x` or `.../x?y` cannot match a policy entry.
func canonical(u *url.URL) string {
	if u == nil || u.Scheme != "spiffe" || u.User != nil || u.Port() != "" || u.RawQuery != "" ||
		u.Fragment != "" || u.Opaque != "" || u.ForceQuery {
		return ""
	}
	return "spiffe://" + u.Host + u.EscapedPath()
}

func (m *SpiffeMapper) logUnmapped(id string, uriCount int) {
	m.mu.Lock()
	last, seen := m.lastLogged[id]
	due := !seen || m.now().Sub(last) >= unmappedLogEvery
	if due {
		m.lastLogged[id] = m.now()
	}
	m.mu.Unlock()
	if due {
		m.logger.Warn("Temporal client certificate maps to no identity.",
			tag.NewStringTag("spiffe-id", id), tag.NewInt("uri-san-count", uriCount))
	}
}
