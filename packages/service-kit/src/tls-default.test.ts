import { readFileSync } from 'node:fs';
import { duplexPair } from 'node:stream';
import { connect, TLSSocket } from 'node:tls';
import type { ConnectionOptions, TLSSocketOptions } from 'node:tls';
import { describe, expect, it } from 'vitest';

/**
 * Pins what Node's own TLS offers when no service code sets any TLS option (N1 in
 * docs/security/pqc-status.md): the hybrid key exchange X25519MLKEM768 first, with a classical
 * fallback. Handshakes run in memory over a stream pair, so no socket is bound.
 *
 * If this fails after a Node or dependency change, Node services have stopped offering the hybrid
 * group. Do not edit the expectation: decide whether to set an explicit group list instead.
 *
 * `getEphemeralKeyInfo()` only names a TLS group (instead of returning `{}`) from Node 24.19.0, but
 * the hybrid group is offered and negotiated from 24.5.0 (OpenSSL 3.5). The cases that do not need
 * the name prove the same thing from the ClientHello and from a client restricted to the group.
 */

const HYBRID_GROUP = 'X25519MLKEM768';
const HYBRID_GROUP_ID = 0x11ec; // IANA TLS supported group X25519MLKEM768
const X25519_GROUP_ID = 0x001d;
const CLASSICAL_GROUP = 'X25519';
const SERVER_NAME = 'localhost'; // a SAN of __fixtures__/test-server.crt
const NAME_REPORTED_FROM = [24, 19, 0] as const;

const fx = (name: string): Buffer =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));

function reportsGroupName(): boolean {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  return (
    major > NAME_REPORTED_FROM[0] ||
    (major === NAME_REPORTED_FROM[0] && minor >= NAME_REPORTED_FROM[1])
  );
}

interface Negotiated {
  protocol: string | null;
  group: string | undefined;
  /** First bytes the client wrote: its ClientHello record. */
  clientHello: Buffer;
}

/** Handshake client and server in memory; options are merged over the bare defaults. */
async function handshake(
  server: Partial<TLSSocketOptions>,
  client: Partial<ConnectionOptions>,
): Promise<Negotiated> {
  const [clientSide, serverSide] = duplexPair();
  let clientHello: Buffer | undefined;
  const write = clientSide.write.bind(clientSide) as (chunk: Buffer, ...rest: unknown[]) => boolean;
  (clientSide as { write: unknown }).write = (chunk: Buffer, ...rest: unknown[]): boolean => {
    clientHello ??= Buffer.from(chunk);
    return write(chunk, ...rest);
  };
  const serverTls = new TLSSocket(serverSide, {
    isServer: true,
    cert: fx('test-server.crt'),
    key: fx('test-server.key'),
    ...server,
  });
  const clientTls = connect({
    socket: clientSide,
    ca: fx('test-ca.crt'),
    servername: SERVER_NAME,
    ...client,
  });
  try {
    await Promise.all([waitFor(serverTls, 'secure'), waitFor(clientTls, 'secureConnect')]);
    // Only a client socket reports the key exchange; the server returns null.
    const info = clientTls.getEphemeralKeyInfo() as { name?: string } | null;
    return {
      protocol: clientTls.getProtocol(),
      group: info?.name,
      clientHello: clientHello ?? Buffer.alloc(0),
    };
  } finally {
    clientTls.destroy();
    serverTls.destroy();
  }
}

function waitFor(socket: TLSSocket, event: 'secure' | 'secureConnect'): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once(event, () => {
      resolve();
    });
    socket.once('error', reject);
  });
}

/** The group ids in the `supported_groups` and `key_share` extensions of a ClientHello record. */
function offeredGroups(record: Buffer): { supported: number[]; keyShares: number[] } {
  const SUPPORTED_GROUPS = 10;
  const KEY_SHARE = 51;
  // record header 5, handshake header 4, version 2, random 32, then the variable-length fields
  let pos = 5 + 4 + 2 + 32;
  pos += 1 + record.readUInt8(pos); // session id
  pos += 2 + record.readUInt16BE(pos); // cipher suites
  pos += 1 + record.readUInt8(pos); // compression methods
  const end = pos + 2 + record.readUInt16BE(pos);
  pos += 2;
  const out = { supported: [] as number[], keyShares: [] as number[] };
  while (pos < end) {
    const type = record.readUInt16BE(pos);
    const body = record.subarray(pos + 4, pos + 4 + record.readUInt16BE(pos + 2));
    if (type === SUPPORTED_GROUPS) {
      for (let i = 2; i < body.length; i += 2) out.supported.push(body.readUInt16BE(i));
    } else if (type === KEY_SHARE) {
      for (let i = 2; i < body.length; i += 4 + body.readUInt16BE(i + 2)) {
        out.keyShares.push(body.readUInt16BE(i));
      }
    }
    pos += 4 + body.length;
  }
  return out;
}

describe('Node TLS default key exchange (PQC-4)', () => {
  it('names the hybrid group on a TLS 1.3 handshake when neither side sets a TLS option', async (ctx) => {
    if (!reportsGroupName()) ctx.skip(); // Node < 24.19.0 returns {}; the next cases cover it
    const result = await handshake({}, {});
    expect(result.protocol).toBe('TLSv1.3');
    expect(result.group).toBe(HYBRID_GROUP);
  });

  it('offers the hybrid group first, with a hybrid and an X25519 key share, by default', async () => {
    const { supported, keyShares } = offeredGroups((await handshake({}, {})).clientHello);
    expect(supported[0]).toBe(HYBRID_GROUP_ID);
    expect(supported).toContain(X25519_GROUP_ID);
    expect(keyShares).toEqual([HYBRID_GROUP_ID, X25519_GROUP_ID]);
  });

  it('negotiates the hybrid group: a client allowed only that group completes by default', async () => {
    const result = await handshake({}, { ecdhCurve: HYBRID_GROUP });
    expect(result.protocol).toBe('TLSv1.3');
  });

  it('still completes, with a classical group, against a peer that only has X25519', async () => {
    const result = await handshake({ ecdhCurve: CLASSICAL_GROUP }, {});
    expect(result.protocol).toBe('TLSv1.3');
    expect(result.group).toBe(CLASSICAL_GROUP);
  });

  it('fails, rather than downgrading, when a hybrid-only client meets an X25519-only server', async () => {
    await expect(
      handshake({ ecdhCurve: CLASSICAL_GROUP }, { ecdhCurve: HYBRID_GROUP }),
    ).rejects.toThrow();
  });
});
