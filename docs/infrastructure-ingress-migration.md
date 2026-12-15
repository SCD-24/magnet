# Migration note: ingress-nginx to Traefik on an existing cluster (#22, #851)

Applies to a cluster that was created with the Cloud path (`infra/tofu`) before commit `a627b74c` ("replace the retired ingress-nginx with Traefik in the Cloud path", #877). New clusters get Traefik and need nothing from this note.

This note says what the repository shows. Nothing here was run against a cluster, and `tofu validate`/`plan` was not run. **UNKNOWN** items are marked.

## What changed in the repository

| | Before (ingress-nginx) | After (Traefik) | Where |
|---|---|---|---|
| Helm release | `ingress_nginx`, chart 4.15.1, namespace `ingress-nginx` | `traefik`, chart 42.4.3 (Traefik v3.7.20), namespace `traefik` | `infra/tofu/modules/cluster/main.tf`, `variables.tf` |
| Tofu variable | `ingress_nginx_chart_version` | `traefik_chart_version` | `infra/tofu/modules/cluster/variables.tf` |
| IngressClass | `nginx` | `traefik` (not the cluster default: ingresses name it) | `deploy/helm/values.base.yaml`, `values-saas.yaml` (`ingress.className`), `infra/tofu/modules/dns-tls` (`ingress_class`, `ingressClass`) |
| Controller Service | `ingress-nginx/ingress-nginx-controller` | `traefik/traefik` | `infra/tofu/providers/aws/main.tf`, `gcp/main.tf` read it for the address |
| Plain HTTP | redirected to HTTPS by default | redirected only because the module sets `ports.web.http.redirections.entryPoint` (to `websecure`, `https`, permanent); ACME http01 bypasses it (`allowACMEByPass=true`) | `infra/tofu/modules/cluster/main.tf` |
| Path matching | not Traefik's | `providers.kubernetesIngress.strictPrefixMatching=true`; `allowEncodedSlash=false` and `allowEncodedBackSlash=false` on `websecure` | same file; asserted by `infra/helm-ingress-keycloak.test.ts` |
| Keycloak proxy headers | | `keycloak.proxy.mode: xforwarded` (Traefik sends `X-Forwarded-*`) | `deploy/helm/values.base.yaml` |
| Keycloak NetworkPolicy | | default ingress controller namespace `traefik`, pod label `app.kubernetes.io/name: traefik` | `deploy/helm/magnet/README.md` (Keycloak NetworkPolicy section) |

Hetzner: the k3s install passes `--disable traefik` (`infra/tofu/providers/hetzner/main.tf`), so k3s's own bundled Traefik is off and the module's Traefik is the only controller. **UNKNOWN:** whether a Hetzner cluster created before this change also had a LoadBalancer Service in front of ingress-nginx; the Hetzner provider module has no address or DNS record resource, so DNS for it is outside this repository.

## What an existing cluster sees

On `tofu apply` with the new code:

1. The `ingress_nginx` Helm release is removed from state and its resources (the controller, its Service and load balancer) are uninstalled. The `traefik` release is installed in a new namespace `traefik`. Both happen in one apply, so **there is a gap** between the old load balancer going away and Traefik's coming up. **UNKNOWN:** how long, and the order Terraform picks (the two releases have no dependency on each other in the module).
2. Traefik's Service gets a **new load balancer address**. On AWS (`aws_route53_record.ingress`, a CNAME to the Service's load balancer hostname) and GCP (a DNS record to its IP, `ttl` 300 seconds) the same apply reads the new Service and updates the record, so the name follows. Clients with the old answer cached keep it for up to the TTL (300 s in both). **UNKNOWN:** whether an address of an old load balancer is pinned anywhere else (firewall allow-lists, a CDN or an external DNS zone, a Hetzner DNS record).
3. Ingress objects that name `ingressClassName: nginx` are no longer served: nothing watches that class. The Helm chart's ingress takes its class from `ingress.className`, now `traefik` in `values-saas.yaml`, so `helm upgrade` of the Magnet release (after the Tofu apply) re-points it. Any ingress you created outside the chart with class `nginx` must be changed by hand. Annotations in `nginx.ingress.kubernetes.io/*` are ignored by Traefik: the chart's ingress template sets none.
4. The cert-manager issuer's `ingressClass` is now `traefik` (`infra/tofu/modules/dns-tls/charts/cluster-issuer/values.yaml`), so http01 challenges for new and renewed certificates use Traefik. Existing certificates in their Secrets stay valid. **UNKNOWN:** whether a renewal that starts during the gap fails and retries; cert-manager retries on its own, but this was not tested.

## Steps for an operator (suggested from the above, not tested)

1. Lower the DNS TTL of the ingress records ahead of the change if you control them (the Tofu records use 300 s already).
2. Run `tofu plan` and check that it removes `helm_release.ingress_nginx` and adds `helm_release.traefik`, and changes the DNS record. Expect a short outage; pick a quiet time.
3. `tofu apply`.
4. `helm upgrade` the Magnet release so `ingress.className` is `traefik`. Check `kubectl get ingress -A` shows class `traefik` and an address.
5. Check that `http://<host>/` redirects to `https://`, that `https://<host>/auth/realms/magnet/.well-known/openid-configuration` answers, and that `https://<host>/auth/admin/` and `https://<host>/auth/realms/master/` do not reach Keycloak (they fall through to the web app; see the Keycloak section of `deploy/helm/magnet/README.md`).
6. Delete leftovers by hand if any: the `ingress-nginx` namespace, its IngressClass `nginx`, and CRDs or ValidatingWebhookConfigurations left by the old chart. **UNKNOWN:** what the old release left behind; the repository does not say.

Rolling back means re-adding the old release, which no longer exists in the module: restore the module from before `a627b74c`.

## Not covered

- The Firecracker kernel bump and a live install or upgrade on real clusters (the other parts of #22) are not touched.
- Self-hosters with their own ingress controller: the chart still works with any controller that serves the class in `ingress.className`, but the path-matching settings above are then yours to set (`deploy/helm/magnet/README.md`, Keycloak on the public ingress).
