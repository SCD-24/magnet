package authz

import (
	"crypto/tls"
	"crypto/x509"
	"net/url"
	"testing"
	"time"

	"go.temporal.io/server/common/authorization"
	"go.temporal.io/server/common/log"
	"google.golang.org/grpc/credentials"
)

func uri(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// infoWith builds the AuthInfo the interceptor hands over for a verified client leaf with these URI SANs.
func infoWith(t *testing.T, uris ...string) *authorization.AuthInfo {
	t.Helper()
	leaf := &x509.Certificate{}
	for _, raw := range uris {
		leaf.URIs = append(leaf.URIs, uri(t, raw))
	}
	ca := &x509.Certificate{}
	return &authorization.AuthInfo{TLSConnection: &credentials.TLSInfo{
		State: tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{leaf, ca}}},
	}}
}

func TestSpiffeMapperMapsTheFourClients(t *testing.T) {
	m := NewSpiffeMapper("magnet.local", DefaultPolicy(), log.NewNoopLogger())
	for _, name := range []string{AgentRuntime, AgentWorker, TaskScheduler, PolicyGuard} {
		id := "spiffe://magnet.local/" + name
		claims, err := m.GetClaims(infoWith(t, id))
		if err != nil || claims == nil {
			t.Fatalf("%s: claims=%v err=%v", name, claims, err)
		}
		if claims.Subject != id || claims.AuthType != AuthTypeMTLS {
			t.Errorf("%s: got subject %q auth type %q", name, claims.Subject, claims.AuthType)
		}
		if claims.System != 0 || len(claims.Namespaces) != 0 {
			t.Errorf("%s: the mapper must not hand out roles, got %+v", name, claims)
		}
	}
}

func TestSpiffeMapperGivesNoClaimsToEveryoneElse(t *testing.T) {
	cases := map[string][]string{
		"agent svid":            {"spiffe://magnet.local/agent/abc"},
		"vm svid":               {"spiffe://magnet.local/vm/abc"},
		"another service":       {"spiffe://magnet.local/platform-api"},
		"the frontend itself":   {"spiffe://magnet.local/temporal-frontend"},
		"foreign trust domain":  {"spiffe://evil.example/policy-guard"},
		"two URI SANs":          {"spiffe://magnet.local/policy-guard", "spiffe://magnet.local/agent-runtime"},
		"no URI SAN":            {},
		"https URI":             {"https://magnet.local/policy-guard"},
		"port in the authority": {"spiffe://magnet.local:8443/policy-guard"},
		"query":                 {"spiffe://magnet.local/policy-guard?x=1"},
		"fragment":              {"spiffe://magnet.local/policy-guard#x"},
		"userinfo":              {"spiffe://user@magnet.local/policy-guard"},
		"trailing slash":        {"spiffe://magnet.local/policy-guard/"},
		"longer path":           {"spiffe://magnet.local/policy-guard/x"},
		"upper case name":       {"spiffe://magnet.local/Policy-Guard"},
	}
	m := NewSpiffeMapper("magnet.local", DefaultPolicy(), log.NewNoopLogger())
	for name, uris := range cases {
		claims, err := m.GetClaims(infoWith(t, uris...))
		if err != nil || claims != nil {
			t.Errorf("%s: want nil claims and no error, got %+v, %v", name, claims, err)
		}
	}
}

func TestSpiffeMapperIgnoresAnUnverifiedOrMissingCertificate(t *testing.T) {
	m := NewSpiffeMapper("magnet.local", DefaultPolicy(), log.NewNoopLogger())
	leaf := &x509.Certificate{URIs: []*url.URL{uri(t, "spiffe://magnet.local/policy-guard")}}
	peerOnly := &authorization.AuthInfo{TLSConnection: &credentials.TLSInfo{
		State: tls.ConnectionState{PeerCertificates: []*x509.Certificate{leaf}},
	}}
	for name, info := range map[string]*authorization.AuthInfo{
		"nil info":         nil,
		"no TLS":           {},
		"no verified path": peerOnly,
		"empty chain":      {TLSConnection: &credentials.TLSInfo{State: tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{}}}}},
	} {
		if claims, err := m.GetClaims(info); err != nil || claims != nil {
			t.Errorf("%s: want nil claims, got %+v, %v", name, claims, err)
		}
	}
}

func TestSpiffeMapperTrustDomainIsConfigurable(t *testing.T) {
	m := NewSpiffeMapper("corp.example", DefaultPolicy(), log.NewNoopLogger())
	if c, _ := m.GetClaims(infoWith(t, "spiffe://corp.example/policy-guard")); c == nil {
		t.Error("the configured trust domain must map")
	}
	if c, _ := m.GetClaims(infoWith(t, "spiffe://magnet.local/policy-guard")); c != nil {
		t.Error("the default trust domain must not map when another one is configured")
	}
}

func TestSpiffeMapperThrottlesTheUnmappedLog(t *testing.T) {
	logger := &warnCounter{Logger: log.NewNoopLogger()}
	m := NewSpiffeMapper("magnet.local", DefaultPolicy(), logger)
	now := time.Unix(1000, 0)
	m.now = func() time.Time { return now }
	info := infoWith(t, "spiffe://magnet.local/platform-api")
	for i := 0; i < 50; i++ {
		_, _ = m.GetClaims(info)
	}
	if logger.warns != 1 {
		t.Fatalf("a polling client must log once per interval, got %d", logger.warns)
	}
	now = now.Add(unmappedLogEvery)
	_, _ = m.GetClaims(info)
	if logger.warns != 2 {
		t.Fatalf("want a second log after the interval, got %d", logger.warns)
	}
}
