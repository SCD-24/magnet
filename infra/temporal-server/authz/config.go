package authz

import (
	"fmt"
	"strings"
)

type Mode string

const (
	ModeEnforce Mode = "enforce"
	ModeAudit   Mode = "audit"
)

type Config struct {
	TrustDomain string
	Namespace   string
	Mode        Mode
}

const (
	EnvTrustDomain = "MAGNET_TEMPORAL_TRUST_DOMAIN"
	EnvNamespace   = "MAGNET_TEMPORAL_NAMESPACE"
	EnvMode        = "MAGNET_TEMPORAL_AUTHZ_MODE"

	defaultTrustDomain = "magnet.local"
	defaultNamespace   = "default"
)

func ConfigFromEnv(getenv func(string) string) (Config, error) {
	cfg := Config{
		TrustDomain: valueOr(getenv(EnvTrustDomain), defaultTrustDomain),
		Namespace:   valueOr(getenv(EnvNamespace), defaultNamespace),
		Mode:        Mode(strings.ToLower(valueOr(getenv(EnvMode), string(ModeEnforce)))),
	}
	if cfg.Mode != ModeEnforce && cfg.Mode != ModeAudit {
		return Config{}, fmt.Errorf("%s must be %q or %q, got %q", EnvMode, ModeEnforce, ModeAudit, cfg.Mode)
	}
	if strings.ContainsAny(cfg.TrustDomain, "/:@?# ") {
		return Config{}, fmt.Errorf("%s must be a bare trust domain, got %q", EnvTrustDomain, cfg.TrustDomain)
	}
	return cfg, nil
}

func valueOr(v, fallback string) string {
	if v = strings.TrimSpace(v); v != "" {
		return v
	}
	return fallback
}
