#!/usr/bin/env node
// Mint a dev agent SVID (SAN URI spiffe://magnet.local/agent/<ulid>) signed by the dev CA.
// Usage: node scripts/dev-agent-svid.mjs <agentUlid> --ca-cert ca.crt --ca-key ca.key --out "$GUARD_TLS_DIR"
/* global process, console */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Exit status for a usage error. */
const USAGE_EXIT_CODE = 2;
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'ca-cert': { type: 'string' },
    'ca-key': { type: 'string' },
    out: { type: 'string', default: process.env.GUARD_TLS_DIR },
    days: { type: 'string', default: '7' },
  },
});
const agent = positionals[0];
if (!agent || !ULID.test(agent) || !values['ca-cert'] || !values['ca-key'] || !values.out) {
  console.error('usage: dev-agent-svid.mjs <agentUlid> --ca-cert F --ca-key F --out DIR');
  process.exit(USAGE_EXIT_CODE);
}
mkdirSync(values.out, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), 'svid-'));
try {
  const csr = join(tmp, 'a.csr');
  const ext = join(tmp, 'ext.cnf');
  const key = join(values.out, `${agent}.key`);
  writeFileSync(
    ext,
    `subjectAltName=URI:spiffe://magnet.local/agent/${agent}\nextendedKeyUsage=clientAuth\n`,
  );
  execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', key]);
  execFileSync('openssl', ['req', '-new', '-key', key, '-subj', `/CN=${agent}`, '-out', csr]);
  execFileSync('openssl', [
    'x509',
    '-req',
    '-in',
    csr,
    '-CA',
    values['ca-cert'],
    '-CAkey',
    values['ca-key'],
    '-CAcreateserial',
    '-days',
    values.days,
    '-extfile',
    ext,
    '-out',
    join(values.out, `${agent}.crt`),
  ]);
  console.log(`wrote ${agent}.crt and ${agent}.key to ${values.out}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
