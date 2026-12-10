{{/*
Services that decode Temporal payloads and read TEMPORAL_PAYLOAD_STRICT (#946). policy-guard only encrypts.
*/}}
{{- define "magnet.temporalDecoders" -}}
agent-runtime agent-worker task-scheduler
{{- end -}}

{{/*
"true" when services.<name>.env has a TEMPORAL_PAYLOAD_STRICT entry that counts as an override, "" otherwise. A null entry is
unset: `--set services.<name>.env.TEMPORAL_PAYLOAD_STRICT=null` is how an operator drops a leftover entry, and Helm 4 keeps
the literal null in the values instead of deleting the key (Helm 3 deletes it).
Context: dict "root" $ "name" <service>.
*/}}
{{- define "magnet.temporalStrictPinned" -}}
{{- $svc := default dict (get .root.Values.services .name) -}}
{{- $env := default dict $svc.env -}}
{{- if and (hasKey $env "TEMPORAL_PAYLOAD_STRICT") (not (kindIs "invalid" (get $env "TEMPORAL_PAYLOAD_STRICT"))) -}}true{{- end -}}
{{- end -}}

{{/*
Effective TEMPORAL_PAYLOAD_STRICT of one service: "true" or "" (off). services.<name>.env wins when it has the key
(trimmed and lower-cased like the service does: 'true' and '1' are on, anything else is off); otherwise the three
decoding services follow temporalPayload.strict. Other services only honour an explicit env entry.
Context: dict "root" $ "name" <service>.
*/}}
{{- define "magnet.temporalStrictOn" -}}
{{- $svc := default dict (get .root.Values.services .name) -}}
{{- $env := default dict $svc.env -}}
{{- if include "magnet.temporalStrictPinned" (dict "root" .root "name" .name) -}}
{{- if has (lower (trim (toString (get $env "TEMPORAL_PAYLOAD_STRICT")))) (list "true" "1") -}}true{{- end -}}
{{- else if has .name (splitList " " (include "magnet.temporalDecoders" .root)) -}}
{{- if (default dict .root.Values.temporalPayload).strict -}}true{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Chart-level labels. Context: root ($).
*/}}
{{- define "magnet.labels" -}}
{{ include "magnet.commonLabels" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
Release-prefixed object name: <release>-<suffix>, at most 63 chars (DNS label limit) with no trailing hyphen.
Context: dict "root" $ "suffix" <string>. The budget is 62 - len(suffix) chars of release name plus the
"-" separator plus the suffix = 63. Trailing '-'/'.' of the truncated release part are stripped so the
result stays a valid DNS name. Suffixes longer than 40 chars fail the render.
Caveat: a long release name is truncated, so two releases in one namespace that share the same long
prefix could collide on the same object name; install one release per namespace.
*/}}
{{- define "magnet.releaseScopedName" -}}
{{- if gt (len .suffix) 40 -}}
{{- fail (printf "release-scoped name suffix %q is longer than 40 chars" .suffix) -}}
{{- end -}}
{{- printf "%s-%s" (regexReplaceAll "[-.]+$" (.root.Release.Name | trunc (int (sub 62 (len .suffix)))) "") .suffix -}}
{{- end -}}

{{/*
Name shared by the post-delete cleanup hook objects. Context: root ($).
The release name is cut to 45 chars so that 45 + the 18-char "-uninstall-cleanup" suffix = 63.
*/}}
{{- define "magnet.cleanupName" -}}
{{- include "magnet.releaseScopedName" (dict "root" . "suffix" "uninstall-cleanup") -}}
{{- end -}}

{{/*
Chart-level labels without the instance label, for objects that also carry
magnet.selectorLabels (which sets it). Context: root ($).
*/}}
{{- define "magnet.commonLabels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: magnet
{{- end -}}

{{/*
Selector labels. Context: dict "root" $ "name" <service>.
*/}}
{{- define "magnet.selectorLabels" -}}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
{{- end -}}

{{/*
Name of the ExternalSecret-created Secret holding a service's secretEnv.
Context: dict "root" $ "name" <service>.
*/}}
{{- define "magnet.envSecretName" -}}
{{- include "magnet.releaseScopedName" (dict "root" .root "suffix" (printf "%s-env" .name)) -}}
{{- end -}}

{{/*
Name of the ExternalSecret-created Secret holding a service's optional secretEnv entries (`optional: true`).
Kept apart from the required one: External Secrets fails a whole ExternalSecret when one Vault property is
missing, and an absent optional entry must not take DATABASE_URL and the others down with it.
Context: dict "root" $ "name" <service>.
*/}}
{{- define "magnet.optionalEnvSecretName" -}}
{{- include "magnet.releaseScopedName" (dict "root" .root "suffix" (printf "%s-env-optional" .name)) -}}
{{- end -}}

{{/*
Image reference. Context: dict "root" $ "image" <image map> "name" <label for errors>.
repository@digest when a digest is set, else repository:tag (tag, global.imageTag, appVersion).
*/}}
{{- define "magnet.image" -}}
{{- $root := .root -}}
{{- $img := .image -}}
{{- $repo := $img.repository -}}
{{- if $root.Values.global.imageRegistry -}}
{{- $repo = printf "%s/%s" (trimSuffix "/" $root.Values.global.imageRegistry) $img.repository -}}
{{- end -}}
{{- if $img.digest -}}
{{- printf "%s@%s" $repo $img.digest -}}
{{- else if $root.Values.global.requireDigest -}}
{{- fail (printf "image digest is required for %s (global.requireDigest=true)" .name) -}}
{{- else -}}
{{- printf "%s:%s" $repo (default (default $root.Chart.AppVersion $root.Values.global.imageTag) $img.tag) -}}
{{- end -}}
{{- end -}}

{{/*
imagePullPolicy line (empty output when unset). Context: dict "root" $ "image" <image map>.
*/}}
{{- define "magnet.pullPolicy" -}}
{{- $policy := default .root.Values.global.imagePullPolicy .image.pullPolicy -}}
{{- if $policy -}}
imagePullPolicy: {{ $policy }}
{{- end -}}
{{- end -}}

{{/*
Env value with in-cluster defaults for Temporal, Keycloak (OIDC_ISSUER: externalUrl, else the public
ingress /auth URL, else the in-cluster URL) and VAULT_ADDR (secrets.vaultAddr). Any env value on the
local web origin (http://localhost:5173, alone or followed by /<path>) is rendered on the public ingress
origin with the same path while the ingress has a host, so browser-facing URLs (WEB_ORIGIN for CORS,
WEB_APP_URL, OAUTH_REDIRECT_URI) match the host-based routing.
Context: dict "root" $ "key" <env name> "value" <configured value>.
The override only applies while the value is still the manifest default.
*/}}
{{- define "magnet.envValue" -}}
{{- $v := toString .value -}}
{{- $temporal := .root.Values.temporal -}}
{{- $keycloak := .root.Values.keycloak -}}
{{- $ingress := .root.Values.ingress -}}
{{- $scheme := ternary "https" "http" (default false $ingress.tls.enabled) -}}
{{- $oidcDefault := and (eq .key "OIDC_ISSUER") (eq $v "http://keycloak:8080/realms/magnet") -}}
{{- $localOrigin := "http://localhost:5173" -}}
{{- $onLocalOrigin := or (eq $v $localOrigin) (hasPrefix (printf "%s/" $localOrigin) $v) -}}
{{- if and (eq .key "TEMPORAL_ADDRESS") (eq $v "temporal:7233") $temporal.externalAddress -}}
{{- $temporal.externalAddress -}}
{{- else if and (eq .key "TEMPORAL_ADDRESS") (eq $v "temporal:7233") $temporal.enabled -}}
temporal-frontend:7233
{{- else if and $oidcDefault $keycloak.externalUrl -}}
{{- printf "%s/realms/magnet" (trimSuffix "/" $keycloak.externalUrl) -}}
{{- else if and $oidcDefault $keycloak.enabled $ingress.enabled $ingress.host -}}
{{- printf "%s://%s/auth/realms/magnet" $scheme $ingress.host -}}
{{- else if and $oidcDefault $keycloak.enabled -}}
http://keycloak-http/auth/realms/magnet
{{- else if and $onLocalOrigin $ingress.enabled $ingress.host -}}
{{- printf "%s://%s%s" $scheme $ingress.host (trimPrefix $localOrigin $v) -}}
{{- else if and (eq .key "VAULT_ADDR") (eq $v "https://vault:8210") .root.Values.secrets.vaultAddr -}}
{{- .root.Values.secrets.vaultAddr -}}
{{- else -}}
{{- $v -}}
{{- end -}}
{{- end -}}

{{/*
Uid a service runs as. Services with secretFiles (rust policy-guard) default to 65532.
Context: service map. Empty output means: keep the image's USER.
*/}}
{{- define "magnet.runAsUser" -}}
{{- if .runAsUser -}}
{{- .runAsUser -}}
{{- else if .secretFiles -}}
65532
{{- end -}}
{{- end -}}

{{/*
Where the Vault CA file (secrets.vaultCaConfigMap, key secrets.vaultCaKey) is mounted in the Vault clients (#819).
*/}}
{{- define "magnet.vaultCaMountPath" -}}
/var/run/magnet/vault-ca/ca.pem
{{- end -}}

{{/*
Where the database CA (database.tls.caSecret, key ca.crt) is mounted (PQC-5e). The operator puts this path in the
sslrootcert parameter of each database_url in Vault; the chart never writes the URL.
*/}}
{{- define "magnet.dbCaDir" -}}
/var/run/magnet/db-ca
{{- end -}}

{{- define "magnet.dbCaMountPath" -}}
{{ include "magnet.dbCaDir" . }}/ca.crt
{{- end -}}

{{/*
"true" when database.tls.caSecret is set. Empty otherwise: nothing below renders anything then (PQC-5e).
Context: the root context ($).
*/}}
{{- define "magnet.dbCaOn" -}}
{{- if (dig "tls" "caSecret" "" (default dict .Values.database)) -}}
true
{{- end -}}
{{- end -}}

{{/*
"true" when the service reads DATABASE_URL from secretEnv and database.tls.caSecret is set: it then gets the database
CA Secret mounted at magnet.dbCaDir (PQC-5e). Context: dict "root" $ "name" <service> "svc" <service map>.
*/}}
{{- define "magnet.dbCaClient" -}}
{{- if and (include "magnet.dbCaOn" .root) (hasKey (default dict .svc.secretEnv) "DATABASE_URL") -}}
true
{{- end -}}
{{- end -}}

{{/* volumeMounts entry for the database CA (PQC-5e). Context: the root context ($). */}}
{{- define "magnet.dbCaVolumeMount" -}}
- name: db-ca
  mountPath: {{ include "magnet.dbCaDir" . }}
  readOnly: true
{{- end -}}

{{/* volumes entry for the database CA: a Secret, only its ca.crt key (PQC-5e). Context: the root context ($). */}}
{{- define "magnet.dbCaVolume" -}}
- name: db-ca
  secret:
    secretName: {{ .Values.database.tls.caSecret | quote }}
    items:
      - key: ca.crt
        path: ca.crt
{{- end -}}

{{/*
"true" when the service is a Vault client (holds VAULT_TOKEN in secretEnv) and secrets.vaultCaConfigMap is set:
it then gets the CA ConfigMap mounted at magnet.vaultCaMountPath (#819). Empty otherwise.
Context: dict "root" $ "name" <service> "svc" <service map>.
*/}}
{{- define "magnet.vaultCaClient" -}}
{{- if and (default dict .root.Values.secrets).vaultCaConfigMap (hasKey (default dict .svc.secretEnv) "VAULT_TOKEN") -}}
true
{{- end -}}
{{- end -}}

{{/*
Name of the env var that points a Vault client at the CA file from secrets.vaultCaConfigMap (#819), or ""
when no CA is configured or the service holds no VAULT_TOKEN (is not a Vault client), or its env already
sets that variable to a non-empty value (an explicit value wins). model-gateway is Node: fetch has no per-call CA, so it gets
NODE_EXTRA_CA_CERTS (trusted for every outbound call of the process); egress-proxy and oauth-broker are
Rust and get VAULT_CACERT (the Vault client then trusts only that file).
Context: dict "root" $ "name" <service> "svc" <service map>.
*/}}
{{- define "magnet.vaultCaEnv" -}}
{{- $env := default dict .svc.env -}}
{{- if include "magnet.vaultCaClient" . -}}
{{- $var := ternary "NODE_EXTRA_CA_CERTS" "VAULT_CACERT" (eq .name "model-gateway") -}}
{{- if eq (toString (default "" (get $env $var))) "" -}}
{{- $var -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Container env list. Context: dict "root" $ "name" <service> "svc" <service map>.
Empty-string env values are not rendered; mTLS and secretFiles env are added when not set explicitly.
optionalCaFile.env is set to its mountPath only while optionalCaFile.configMap is non-empty.
Sets the Vault CA env (magnet.vaultCaEnv) to magnet.vaultCaMountPath while secrets.vaultCaConfigMap is set.
Fails the render when env or secretEnv sets MAGNET_INSECURE_DEV_AUTH: caller auth in Helm is always mTLS.
Fails the render when a service with NODE_ENV=production in the release would run computer tools over a driver or
transport without VM isolation (#860, validate-computer-driver.yaml). computer-runtime always gets VM_DRIVER from
computer.vmDriver.
Fails the render when a service with NODE_ENV=production gets an OIDC_ISSUER, OIDC_DISCOVERY_URL or
OIDC_JWKS_URL that is not https:// (#905), unless its env sets OIDC_ALLOW_INSECURE_HTTP to "1".
*/}}
{{- define "magnet.env" -}}
{{- $root := .root -}}
{{- $name := .name -}}
{{- $svc := .svc -}}
{{- $env := default dict $svc.env -}}
- name: PORT
  value: {{ int $svc.ports.http | quote }}
{{- if hasKey $svc.ports "grpc" }}
- name: GRPC_PORT
  value: {{ int $svc.ports.grpc | quote }}
{{- end }}
{{- if hasKey $svc.ports "proxy" }}
- name: PORT_PROXY
  value: {{ int $svc.ports.proxy | quote }}
{{- end }}
{{- range $key, $value := $env }}
{{- if and (not (kindIs "invalid" $value)) (ne (toString $value) "") (not (and (eq $name "computer-runtime") (eq $key "VM_DRIVER"))) }}
{{- $rendered := include "magnet.envValue" (dict "root" $root "key" $key "value" $value) }}
{{- if and (has $key (list "OIDC_ISSUER" "OIDC_DISCOVERY_URL" "OIDC_JWKS_URL")) (eq (toString (default "" $env.NODE_ENV)) "production") (ne (toString (default "" $env.OIDC_ALLOW_INSECURE_HTTP)) "1") (not (hasPrefix "https://" (lower $rendered))) }}
{{- fail (printf "%s of service %s renders as %q: with NODE_ENV=production OIDC discovery and keys must be fetched over https (#905). Set keycloak.externalUrl to an https URL, or enable the ingress with a host and ingress.tls.enabled=true. To accept plaintext deliberately set services.%s.env.OIDC_ALLOW_INSECURE_HTTP=\"1\"." $key $name $rendered $name) }}
{{- end }}
- name: {{ $key }}
  value: {{ $rendered | quote }}
{{- end }}
{{- end }}
{{- /* #918: a secretEnv value is not known at render time, so it cannot be checked for https. In production refuse the keys outright. */ -}}
{{- range $key, $ref := default dict $svc.secretEnv }}
{{- if and (has $key (list "OIDC_ISSUER" "OIDC_DISCOVERY_URL" "OIDC_JWKS_URL")) (eq (toString (default "" $env.NODE_ENV)) "production") (ne (toString (default "" $env.OIDC_ALLOW_INSECURE_HTTP)) "1") }}
{{- fail (printf "%s of service %s comes from secretEnv, whose value cannot be checked at render time: with NODE_ENV=production OIDC discovery and keys must be fetched over https (#905, #918). Set it under services.%s.env instead (checked here), or accept the unchecked secret deliberately with services.%s.env.OIDC_ALLOW_INSECURE_HTTP=\"1\" (the service still refuses a non-https URL at startup)." $key $name $name $name) }}
{{- end }}
{{- end }}
{{- if or (hasKey $env "MAGNET_INSECURE_DEV_AUTH") (hasKey (default dict $svc.secretEnv) "MAGNET_INSECURE_DEV_AUTH") }}
{{- fail (printf "MAGNET_INSECURE_DEV_AUTH is not allowed in Helm (service %s): inter-service caller auth is mTLS" $name) }}
{{- end }}
{{- /* #946: one chart value (temporalPayload.strict) feeds the three decoding services; an env entry of the service overrides it. */ -}}
{{- if and (has $name (splitList " " (include "magnet.temporalDecoders" $root))) (not (include "magnet.temporalStrictPinned" (dict "root" $root "name" $name))) }}
- name: TEMPORAL_PAYLOAD_STRICT
  value: {{ ternary "true" "false" (eq (include "magnet.temporalStrictOn" (dict "root" $root "name" $name)) "true") | quote }}
{{- end }}
{{- /* The driver is always written, from computer.vmDriver, so it can be read off the manifest (#860); an env VM_DRIVER is only checked against it (validate-computer-driver.yaml). */ -}}
{{- if eq $name "computer-runtime" }}
- name: VM_DRIVER
  value: {{ lower (trim (toString (default "fake" (default dict $root.Values.computer).vmDriver))) | quote }}
{{- end }}
{{- if $svc.mtls }}
{{- range $suffix, $file := dict "TLS_CERT" "tls.crt" "TLS_KEY" "tls.key" "TLS_BUNDLE" "bundle.pem" }}
{{- $key := printf "%s_%s" $svc.mtls.prefix $suffix }}
{{- if not (hasKey $env $key) }}
- name: {{ $key }}
  value: {{ printf "%s/%s" (trimSuffix "/" $svc.mtls.mountPath) $file | quote }}
{{- end }}
{{- end }}
{{- end }}
{{- /* Temporal client mTLS (#906): the service's own <svc>-tls Secret is the client certificate. */ -}}
{{- $tt := default dict $root.Values.temporalTls }}
{{- $temporalAddr := include "magnet.envValue" (dict "root" $root "key" "TEMPORAL_ADDRESS" "value" (toString (default "" $env.TEMPORAL_ADDRESS))) }}
{{- if ne (toString (default "" $env.TEMPORAL_ADDRESS)) "" }}
{{- if $tt.enabled }}
{{- if not $svc.mtls }}
{{- fail (printf "service %s has TEMPORAL_ADDRESS but no mtls block: temporalTls.enabled=true needs its <svc>-tls Secret as the Temporal client certificate (#906)." $name) }}
{{- end }}
{{- range $key := list "TEMPORAL_TLS_CERT" "TEMPORAL_TLS_KEY" "TEMPORAL_TLS_CA" }}
{{- if and (hasKey $env $key) (eq (toString (index $env $key)) "") }}
{{- fail (printf "service %s sets %s to an empty value: that would drop the Temporal client certificate (#906)." $name $key) }}
{{- end }}
{{- end }}
{{- $mount := trimSuffix "/" $svc.mtls.mountPath }}
{{- range $key, $file := dict "TEMPORAL_TLS_CERT" "tls.crt" "TEMPORAL_TLS_KEY" "tls.key" "TEMPORAL_TLS_CA" "bundle.pem" }}
{{- if not (hasKey $env $key) }}
- name: {{ $key }}
  value: {{ printf "%s/%s" $mount $file | quote }}
{{- end }}
{{- end }}
{{- $inClusterName := ternary "" (dig "server" "tls" "frontend" "serverName" "" $root.Values.temporal) (ne (toString (default "" $root.Values.temporal.externalAddress)) "") }}
{{- $serverName := default $inClusterName $tt.serverName }}
{{- if and $serverName (not (hasKey $env "TEMPORAL_TLS_SERVER_NAME")) }}
- name: TEMPORAL_TLS_SERVER_NAME
  value: {{ $serverName | quote }}
{{- end }}
{{- else if and (eq (toString (default "" $env.NODE_ENV)) "production") (not $tt.allowPlaintext) }}
{{- fail (printf "service %s has NODE_ENV=production and TEMPORAL_ADDRESS %q but temporalTls.enabled is false: the Temporal frontend would be reached without TLS or a client certificate (#906). Set temporalTls.enabled=true (and enable temporal.server.tls, see the chart README). To accept plaintext deliberately set temporalTls.allowPlaintext=true." $name $temporalAddr) }}
{{- end }}
{{- end }}
{{- range $svc.secretFiles }}
{{- if and .env (not (hasKey $env .env)) }}
- name: {{ .env }}
  value: {{ .mountPath | quote }}
{{- end }}
{{- end }}
{{- with $svc.optionalCaFile }}
{{- if .configMap }}
- name: {{ .env }}
  value: {{ .mountPath | quote }}
{{- end }}
{{- end }}
{{- $vaultCaEnv := include "magnet.vaultCaEnv" (dict "root" $root "name" $name "svc" $svc) }}
{{- if $vaultCaEnv }}
- name: {{ $vaultCaEnv }}
  value: {{ include "magnet.vaultCaMountPath" . | quote }}
{{- end }}
{{- range $key, $ref := $svc.secretEnv }}
- name: {{ $key }}
  valueFrom:
    secretKeyRef:
      {{- if $ref.optional }}
      name: {{ include "magnet.optionalEnvSecretName" (dict "root" $root "name" $name) }}
      optional: true
      {{- else }}
      name: {{ include "magnet.envSecretName" (dict "root" $root "name" $name) }}
      {{- end }}
      key: {{ $key }}
{{- end }}
{{- end -}}

{{/*
Value of one env var on the in-cluster Temporal frontend ("" when unset). The subchart gives the frontend its own
additionalEnv when set, else server.additionalEnv (the same rule validate-temporal-tls.yaml applies).
Context: dict "root" $ "name" <env name>.
*/}}
{{- define "magnet.temporalFrontendEnv" -}}
{{- $t := .root.Values.temporal -}}
{{- $env := default (default list (dig "server" "additionalEnv" nil $t)) (dig "server" "frontend" "additionalEnv" nil $t) -}}
{{- $out := "" -}}
{{- range $e := $env -}}
{{- if eq (toString (index $e "name")) $.name -}}
{{- $out = toString (default "" (index $e "value")) -}}
{{- end -}}
{{- end -}}
{{- $out -}}
{{- end -}}

{{/*
Hook annotations. Context: dict "weight" <int> "policy" <hook-delete-policy>
["events" <hook events, default pre-install,pre-upgrade>].
*/}}
{{- define "magnet.hookAnnotations" -}}
"helm.sh/hook": {{ default "pre-install,pre-upgrade" .events }}
"helm.sh/hook-weight": {{ .weight | quote }}
"helm.sh/hook-delete-policy": {{ .policy }}
{{- end -}}

{{/*
ExternalSecret apiVersion: v1 when the cluster serves it, else v1beta1. Context: root ($).
*/}}
{{- define "magnet.externalSecretApiVersion" -}}
{{- if .Capabilities.APIVersions.Has "external-secrets.io/v1" -}}
external-secrets.io/v1
{{- else -}}
external-secrets.io/v1beta1
{{- end -}}
{{- end -}}

{{/*
ExternalSecret (see magnet.externalSecretApiVersion). The target Secret is named like the ExternalSecret.
Context: dict "root" $ "name" <name> "data" <list of {secretKey, path, key}> "hook" <bool>.
Hook ExternalSecrets are created first (weight -20) so Secrets exist before the Jobs that use them.
*/}}
{{- define "magnet.externalSecret" -}}
{{- $root := .root -}}
apiVersion: {{ include "magnet.externalSecretApiVersion" $root }}
kind: ExternalSecret
metadata:
  name: {{ .name }}
  labels:
    {{- include "magnet.labels" $root | nindent 4 }}
  {{- if .hook }}
  annotations:
    {{- include "magnet.hookAnnotations" (dict "weight" -20 "policy" "before-hook-creation,hook-succeeded") | nindent 4 }}
  {{- end }}
spec:
  refreshInterval: {{ default "1h" $root.Values.secrets.refreshInterval }}
  secretStoreRef:
    kind: ClusterSecretStore
    name: {{ $root.Values.secrets.clusterSecretStore }}
  target:
    name: {{ .name }}
    creationPolicy: Owner
  data:
  {{- range .data }}
    - secretKey: {{ .secretKey }}
      remoteRef:
        key: {{ .path }}
        property: {{ .key }}
  {{- end }}
{{- end -}}

{{/*
Space-separated *_DB_PASSWORD names required by infra/postgres/init/01-databases.sh.
Each maps to the Vault key lower(<name minus _DB_PASSWORD>) under dbBootstrap.rolesPath.
*/}}
{{- define "magnet.dbPasswordEnvs" -}}
TEMPORAL_DB_PASSWORD KEYCLOAK_DB_PASSWORD MAGNET_DB_PASSWORD EVENT_INGESTION_DB_PASSWORD PLATFORM_API_DB_PASSWORD RUNTIME_DB_PASSWORD AGENT_WORKER_DB_PASSWORD MEMORY_ENGINE_DB_PASSWORD AGENT_REGISTRY_DB_PASSWORD TASK_SCHEDULER_DB_PASSWORD COMPUTER_RUNTIME_DB_PASSWORD TOOL_REGISTRY_DB_PASSWORD POLICY_GUARD_DB_PASSWORD
{{- end -}}

{{/*
Hardened container securityContext (shared by services and Jobs).
*/}}
{{- define "magnet.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop:
    - ALL
{{- end -}}

{{/*
"true" for the computer-runtime service while computer.vmDriver is firecracker (it then needs a KVM node), empty otherwise.
Context: dict "root" $ "name" <service name>.
*/}}
{{- define "magnet.kvmRequired" -}}
{{- if and (eq .name "computer-runtime") (eq (lower (trim (toString (default "fake" (default dict .root.Values.computer).vmDriver)))) "firecracker") -}}
true
{{- end -}}
{{- end -}}
