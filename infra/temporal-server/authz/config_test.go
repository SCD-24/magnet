package authz

import "testing"

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestConfigDefaultsToEnforce(t *testing.T) {
	cfg, err := ConfigFromEnv(env(nil))
	if err != nil {
		t.Fatal(err)
	}
	if cfg != (Config{TrustDomain: "magnet.local", Namespace: "default", Mode: ModeEnforce}) {
		t.Errorf("defaults: %+v", cfg)
	}
}

func TestConfigReadsTheEnvironment(t *testing.T) {
	cfg, err := ConfigFromEnv(env(map[string]string{
		EnvTrustDomain: " corp.example ", EnvNamespace: "magnet", EnvMode: "AUDIT",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg != (Config{TrustDomain: "corp.example", Namespace: "magnet", Mode: ModeAudit}) {
		t.Errorf("got %+v", cfg)
	}
}

func TestConfigRejectsATypoInTheMode(t *testing.T) {
	for _, mode := range []string{"enforced", "off", "permissive", "audit,enforce"} {
		if _, err := ConfigFromEnv(env(map[string]string{EnvMode: mode})); err == nil {
			t.Errorf("mode %q must be refused: a typo must not turn enforcement off", mode)
		}
	}
}

func TestConfigRejectsANonBareTrustDomain(t *testing.T) {
	for _, td := range []string{"spiffe://magnet.local", "magnet.local/x", "a b", "magnet.local:8443", "u@magnet.local"} {
		if _, err := ConfigFromEnv(env(map[string]string{EnvTrustDomain: td})); err == nil {
			t.Errorf("trust domain %q must be refused", td)
		}
	}
}
