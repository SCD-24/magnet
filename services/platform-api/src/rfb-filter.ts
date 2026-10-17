/** Raised when the viewer's byte stream is not a well-formed RFB client stream we support. */
export class RfbProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RfbProtocolError';
  }
}

type Phase = 'version' | 'security' | 'auth' | 'init' | 'messages';

/** RFB client message types. */
const MSG_SET_PIXEL_FORMAT = 0;
const MSG_SET_ENCODINGS = 2;
const MSG_UPDATE_REQUEST = 3;
const MSG_KEY = 4;
const MSG_POINTER = 5;
const MSG_CUT_TEXT = 6;
const MSG_FENCE = 248;
const MSG_XVP = 250;
const MSG_SET_DESKTOP_SIZE = 251;
const MSG_QEMU = 255;
const QEMU_EXTENDED_KEY = 0;

const SECURITY_NONE = 1;
const SECURITY_VNC = 2;
const VERSION_BYTES = 12;
const AUTH_BYTES = 16;
const SUPPORTED_VERSIONS = new Set(['RFB 003.007\n', 'RFB 003.008\n']);
const QEMU_KEY_BYTES = 12;
const SET_ENCODING_BYTES = 4;
const SCREEN_BYTES = 16;
/** Offsets of the length fields inside message heads. */
const ENCODING_COUNT_AT = 2;
const CUT_LENGTH_AT = 4;
const FENCE_LENGTH_AT = 8;
const SCREEN_COUNT_AT = 6;

/** Bytes of a message needed to know its total length. */
const HEAD_BYTES: Record<number, number> = {
  [MSG_SET_PIXEL_FORMAT]: 20,
  [MSG_SET_ENCODINGS]: 4,
  [MSG_UPDATE_REQUEST]: 10,
  [MSG_KEY]: 8,
  [MSG_POINTER]: 6,
  [MSG_CUT_TEXT]: 8,
  [MSG_FENCE]: 9,
  [MSG_XVP]: 4,
  [MSG_SET_DESKTOP_SIZE]: 8,
  [MSG_QEMU]: 2,
};

/** Messages that act on the desktop; only the user holding the input lock may send them. */
const INPUT_TYPES = new Set([MSG_KEY, MSG_POINTER, MSG_CUT_TEXT, MSG_XVP, MSG_SET_DESKTOP_SIZE]);

function totalLength(head: Buffer): number {
  switch (head[0]) {
    case MSG_SET_ENCODINGS:
      return SET_ENCODING_BYTES + SET_ENCODING_BYTES * head.readUInt16BE(ENCODING_COUNT_AT);
    case MSG_CUT_TEXT:
      return HEAD_BYTES[MSG_CUT_TEXT] + Math.abs(head.readInt32BE(CUT_LENGTH_AT));
    case MSG_FENCE:
      return HEAD_BYTES[MSG_FENCE] + (head[FENCE_LENGTH_AT] ?? 0);
    case MSG_SET_DESKTOP_SIZE:
      return HEAD_BYTES[MSG_SET_DESKTOP_SIZE] + SCREEN_BYTES * (head[SCREEN_COUNT_AT] ?? 0);
    case MSG_QEMU:
      if (head[1] !== QEMU_EXTENDED_KEY) throw new RfbProtocolError('unsupported QEMU message');
      return QEMU_KEY_BYTES;
    default:
      return head.length;
  }
}

function isInput(head: Buffer): boolean {
  return INPUT_TYPES.has(head[0] ?? -1) || (head[0] === MSG_QEMU && head[1] === QEMU_EXTENDED_KEY);
}

/**
 * Server-side filter for the RFB client-to-server stream. It follows the handshake, then splits
 * the stream into messages and drops every input message (key, pointer, clipboard, resize, xvp,
 * QEMU extended key) unless input is allowed; everything else passes through byte-exact. The
 * stream is parsed, not pattern-matched, so a message cannot be smuggled across chunk borders.
 * Anything unsupported or unknown throws {@link RfbProtocolError} (fail closed).
 */
export class RfbInputFilter {
  private phase: Phase = 'version';
  private head: Buffer = Buffer.alloc(0);
  private remaining = 0;
  private pass = true;

  /**
   * Feed viewer bytes; returns the bytes that may be forwarded to the desktop.
   * @param chunk - bytes from the viewer.
   * @param allowInput - whether the viewer holds the input lock.
   */
  push(chunk: Buffer, allowInput: boolean): Buffer {
    const out: Buffer[] = [];
    let at = 0;
    while (at < chunk.length) {
      at +=
        this.remaining > 0
          ? this.skipOrPass(chunk, at, out)
          : this.gather(chunk, at, out, allowInput);
    }
    return Buffer.concat(out);
  }

  private skipOrPass(chunk: Buffer, at: number, out: Buffer[]): number {
    const take = Math.min(this.remaining, chunk.length - at);
    if (this.pass) out.push(chunk.subarray(at, at + take));
    this.remaining -= take;
    return take;
  }

  private wanted(): number {
    switch (this.phase) {
      case 'version':
        return VERSION_BYTES;
      case 'auth':
        return AUTH_BYTES;
      case 'messages':
        return this.head.length === 0 ? 1 : this.messageHead();
      default:
        return 1;
    }
  }

  private messageHead(): number {
    const need = HEAD_BYTES[this.head[0] ?? -1];
    if (need === undefined) throw new RfbProtocolError('unknown client message');
    return need;
  }

  private gather(chunk: Buffer, at: number, out: Buffer[], allowInput: boolean): number {
    const take = Math.min(this.wanted() - this.head.length, chunk.length - at);
    this.head = Buffer.concat([this.head, chunk.subarray(at, at + take)]);
    if (this.head.length === this.wanted()) {
      this.complete(out, allowInput);
      this.head = Buffer.alloc(0);
    }
    return take;
  }

  private complete(out: Buffer[], allowInput: boolean): void {
    if (this.phase === 'messages') return this.message(out, allowInput);
    out.push(this.head);
    this.phase = this.nextPhase();
  }

  private nextPhase(): Phase {
    switch (this.phase) {
      case 'version':
        return this.checkVersion();
      case 'security':
        return this.chooseSecurity();
      case 'auth':
        return 'init';
      default:
        return 'messages';
    }
  }

  private checkVersion(): Phase {
    if (!SUPPORTED_VERSIONS.has(this.head.toString('latin1'))) {
      throw new RfbProtocolError('unsupported RFB version');
    }
    return 'security';
  }

  private chooseSecurity(): Phase {
    const type = this.head[0];
    if (type === SECURITY_NONE) return 'init';
    if (type === SECURITY_VNC) return 'auth';
    throw new RfbProtocolError('unsupported security type');
  }

  private message(out: Buffer[], allowInput: boolean): void {
    const total = totalLength(this.head);
    this.pass = allowInput || !isInput(this.head);
    if (this.pass) out.push(this.head);
    this.remaining = total - this.head.length;
  }
}
