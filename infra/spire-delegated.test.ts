// Live-stack proof: spire-agent's Delegated Identity API hands agent-worker an agent SVID by
// selector, and that SVID chains to the dev CA policy-guard trusts. Needs the compose stack up
// (`docker compose up -d --build`); an integration-partition suite: skipped when the stack is
// down, a failure under REQUIRE_INTEGRATION_SERVICES=1 (as `pnpm test:integration` sets it). COMPOSE_PROJECT_NAME and MAGNET_TLS_DIR
// select a non-default stack, as they do for compose.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const project = (process.env['COMPOSE_PROJECT_NAME'] ?? basename(root))
  .toLowerCase()
  .replace(/[^a-z0-9_-]/g, '');
const tlsDir = resolve(root, process.env['MAGNET_TLS_DIR'] ?? 'infra/tls/dev');
const AGENT_NODE_ID = 'spiffe://magnet.local/spire/agent/x509pop/spire-agent';
const ADMIN_DIR = '/run/spire/agent/admin';
/** The app user of node-service.Dockerfile, which agent-worker runs as. */
const APP_UID = '10001';
const GRPCURL_IMAGE = 'fullstorydev/grpcurl:v1.9.1';
/** Upper bound for the agent to sync a new entry and stream its SVID (sync interval is 5 s). */
const FETCH_TIMEOUT_S = 30;
const TEST_TIMEOUT_MS = 60_000;
/** The proto dir must be readable inside the grpcurl container (mkdtemp makes it 0700). */
const MODE_SHARED_DIR = 0o755;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_LENGTH = 26;
/** ULID time part: 48 bits in 10 base-32 characters. */
const ULID_TIME_CHARS = 10;

// The slice of spire-api-sdk v1.11.0 delegatedidentity.proto (and spire/api/types) this test
// calls: same package, service and field numbers, so it is wire-compatible.
const PROTO = `syntax = "proto3";
package spire.api.agent.delegatedidentity.v1;
message SPIFFEID { string trust_domain = 1; string path = 2; }
message Selector { string type = 1; string value = 2; }
message X509SVID { repeated bytes cert_chain = 1; SPIFFEID id = 2; int64 expires_at = 3; string hint = 4; }
message X509SVIDWithKey { X509SVID x509_svid = 1; bytes x509_svid_key = 2; }
message SubscribeToX509SVIDsRequest { repeated Selector selectors = 1; int32 pid = 2; }
message SubscribeToX509SVIDsResponse { repeated X509SVIDWithKey x509_svids = 1; repeated string federates_with = 2; }
service DelegatedIdentity {
  rpc SubscribeToX509SVIDs(SubscribeToX509SVIDsRequest) returns (stream SubscribeToX509SVIDsResponse);
}
`;

interface Selector {
  type: string;
  value: string;
}
interface Svid {
  id: { trustDomain: string; path: string };
  certChain: string[];
}

const docker = (args: string[]): string => {
  const out = spawnSync('docker', args, { encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`docker ${args.join(' ')}: ${out.stderr}`);
  return out.stdout.trim();
};

/** Running container id of a compose service of this project, or '' when there is none. */
const containerOf = (service: string): string => {
  const labels = [`com.docker.compose.project=${project}`, `com.docker.compose.service=${service}`];
  const filters = labels.flatMap((l) => ['--filter', `label=${l}`]);
  const out = spawnSync('docker', ['ps', '-q', ...filters], { encoding: 'utf8' });
  return out.status === 0 ? (out.stdout.trim().split('\n')[0] ?? '') : '';
};

const server = containerOf('spire-server');
const agent = containerOf('spire-agent');

/** A fresh ULID (48-bit time, 80 random bits), the agent id format policy-guard expects. */
const ulid = (): string => {
  let time = Date.now();
  let head = '';
  for (let i = 0; i < ULID_TIME_CHARS; i++, time = Math.floor(time / CROCKFORD.length)) {
    head = CROCKFORD[time % CROCKFORD.length] + head;
  }
  const tail = [...randomBytes(ULID_LENGTH - head.length)].map(
    (b) => CROCKFORD[b % CROCKFORD.length],
  );
  return head + tail.join('');
};

const spireServer = (args: string[]): string =>
  docker(['exec', server, '/opt/spire/bin/spire-server', ...args]);

/** Name of the volume holding spire-agent's admin (Delegated Identity API) socket. */
const adminVolume = (): string =>
  docker([
    'inspect',
    agent,
    '--format',
    `{{range .Mounts}}{{if eq .Destination "${ADMIN_DIR}"}}{{.Name}}{{end}}{{end}}`,
  ]);

/**
 * grpcurl, run in a container labelled as agent-worker so the docker attestor makes it the
 * delegate. As the app user: the admin socket is group 10001, mode 0770 (spire-socket-init).
 */
const grpcurlArgs = (protoDir: string, selector: Selector): string[] => [
  'run',
  '--rm',
  '--user',
  `${APP_UID}:${APP_UID}`,
  '--security-opt',
  'label=disable',
  '--label',
  'com.docker.compose.service=agent-worker',
  '-v',
  `${protoDir}:/proto:ro`,
  '-v',
  `${adminVolume()}:/admin`,
  GRPCURL_IMAGE,
  '-plaintext',
  '-unix',
  '-import-path',
  '/proto',
  '-proto',
  'delegated.proto',
  '-max-time',
  String(FETCH_TIMEOUT_S),
  '-d',
  JSON.stringify({ selectors: [selector] }),
  '/admin/admin.sock',
  'spire.api.agent.delegatedidentity.v1.DelegatedIdentity/SubscribeToX509SVIDs',
];

/** The first SVID in grpcurl's stream of pretty-printed JSON messages, if one arrived yet. */
const firstSvid = (stdout: string): Svid | undefined => {
  for (const chunk of stdout.split(/\n(?=\{)/)) {
    try {
      const svids = (JSON.parse(chunk) as { x509Svids?: { x509Svid: Svid }[] }).x509Svids;
      if (svids?.length) return svids[0]?.x509Svid;
    } catch {
      // incomplete message: wait for more output
    }
  }
  return undefined;
};

/** Subscribe by selector and resolve with the first SVID the agent streams. */
const fetchSvid = (protoDir: string, selector: Selector): Promise<Svid> =>
  new Promise((done, fail) => {
    const child = spawn('docker', grpcurlArgs(protoDir, selector));
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
      const svid = firstSvid(stdout);
      if (!svid) return;
      done(svid);
      child.kill();
    });
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', () => fail(new Error(`no SVID streamed: ${stderr || stdout}`)));
  });

const certs = (svid: Svid): X509Certificate[] =>
  svid.certChain.map((der) => new X509Certificate(Buffer.from(der, 'base64')));

const stackRequired = process.env['REQUIRE_INTEGRATION_SERVICES'] === '1';

describe.skipIf((!server || !agent) && !stackRequired)(
  'SPIRE Delegated Identity API (live compose stack)',
  () => {
    const agentId = ulid();
    let entryId = '';
    let protoDir = '';

    beforeAll(() => {
      if (!server || !agent)
        throw new Error(`no running spire-server and spire-agent for ${project}`);
      protoDir = mkdtempSync(join(tmpdir(), 'magnet-spire-proto-'));
      chmodSync(protoDir, MODE_SHARED_DIR);
      writeFileSync(join(protoDir, 'delegated.proto'), PROTO);
      const out = spireServer([
        'entry',
        'create',
        '-parentID',
        AGENT_NODE_ID,
        '-spiffeID',
        `spiffe://magnet.local/agent/${agentId}`,
        '-selector',
        `magnet:agent:${agentId}`,
      ]);
      entryId = /Entry ID\s*:\s*(\S+)/.exec(out)?.[1] ?? '';
    });

    afterAll(() => {
      if (entryId) spireServer(['entry', 'delete', '-entryID', entryId]);
      if (protoDir) rmSync(protoDir, { recursive: true, force: true });
    });

    it(
      'streams the agent SVID by selector, chained to the dev CA',
      async () => {
        const svid = await fetchSvid(protoDir, { type: 'magnet', value: `agent:${agentId}` });
        expect(svid.id).toEqual({ trustDomain: 'magnet.local', path: `/agent/${agentId}` });
        const chain = certs(svid);
        expect(chain[0]?.subjectAltName).toBe(`URI:spiffe://magnet.local/agent/${agentId}`);
        const ca = new X509Certificate(readFileSync(join(tlsDir, 'ca.crt')));
        for (const [i, cert] of chain.entries()) {
          const issuer = chain[i + 1] ?? ca;
          expect(cert.checkIssued(issuer) && cert.verify(issuer.publicKey), `link ${i}`).toBe(true);
        }
      },
      TEST_TIMEOUT_MS,
    );
  },
);
