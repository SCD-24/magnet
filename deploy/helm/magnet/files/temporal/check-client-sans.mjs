// Pre-upgrade check for the Temporal authorizer (#946, #1025): every Temporal client certificate must carry
// exactly one URI SAN, `spiffe://<trust domain>/<service>`. The Magnet claim mapper
// (infra/temporal-server/authz/mapper.go) reads the caller from that SAN and denies any other certificate
// everything, without a crash-loop, so a rollout check never notices.
//
// Usage: node check-client-sans.mjs <trust-domain> <service>...
// Reads /certs/<service>.crt (override the directory with CERT_DIR). Exit 0: all certificates are fine.
// Exit 1: at least one is not (every problem is printed, no certificate content). Exit 2: usage.
import console from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { X509Certificate } from 'node:crypto';

const ARGS_FROM = 2; // node, script
const USAGE_EXIT = 2;
const dir = process.env.CERT_DIR || '/certs';
const [trustDomain, ...services] = process.argv.slice(ARGS_FROM);
if (!trustDomain || services.length === 0) {
  console.error('usage: check-client-sans.mjs <trust-domain> <service>...');
  process.exit(USAGE_EXIT);
}

/** URI SAN values of a certificate (node renders SANs as `DNS:a, URI:b`; odd values come JSON-quoted). */
function uriSans(cert) {
  const out = [];
  for (const entry of (cert.subjectAltName ?? '').split(', ')) {
    if (!entry.startsWith('URI:')) continue;
    let value = entry.slice('URI:'.length);
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        // keep the raw text: it will not equal the expected id
      }
    }
    out.push(value);
  }
  return out;
}

const problems = [];
for (const service of services) {
  const expected = `spiffe://${trustDomain}/${service}`;
  let cert;
  try {
    cert = new X509Certificate(readFileSync(`${dir}/${service}.crt`));
  } catch (err) {
    problems.push(
      `${service}: tls.crt is missing or not a certificate (${err.code ?? err.message})`,
    );
    continue;
  }
  const uris = uriSans(cert);
  if (uris.length !== 1) {
    problems.push(`${service}: ${uris.length} URI SANs, need exactly one (${expected})`);
  } else if (uris[0] !== expected) {
    problems.push(`${service}: URI SAN is ${uris[0]}, need ${expected}`);
  }
}

if (problems.length > 0) {
  console.error(
    'Temporal client certificate check failed (MAGNET_TEMPORAL_AUTHZ_MODE=enforce would deny these clients):',
  );
  for (const p of problems) console.error(`  - ${p}`);
  console.error(
    'Fix the certificates in Vault (magnet/<service>/tls), or set temporalAuthz.checkClientSans=false.',
  );
  process.exit(1);
}
console.log(
  `Temporal client certificates ok: ${services.join(', ')} (trust domain ${trustDomain})`,
);
