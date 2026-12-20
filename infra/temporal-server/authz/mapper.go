package authz

import (
	"net/url"
	"sync"
	"time"

	"go.temporal.io/server/common/authorization"
	"go.temporal.io/server/common/log"
	"go.temporal.io/server/common/log/tag"
)

const AuthTypeMTLS = "mtls"

const unmappedLogEvery = time.Minute

type SpiffeMapper struct {
	ids    map[string]string
	logger log.Logger
	now    func() time.Time

	mu         sync.Mutex
	lastLogged map[string]time.Time
}

var _ authorization.ClaimMapper = (*SpiffeMapper)(nil)

func NewSpiffeMapper(trustDomain string, policy Policy, logger log.Logger) *SpiffeMapper {
	ids := make(map[string]string, len(policy))
	for name := range policy {
		ids["spiffe://"+trustDomain+"/"+name] = name
	}
	return &SpiffeMapper{ids: ids, logger: logger, now: time.Now, lastLogged: map[string]time.Time{}}
}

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
