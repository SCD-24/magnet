import { describe, expect, it } from 'vitest';
import { RfbInputFilter, RfbProtocolError } from './rfb-filter.js';

const VERSION = Buffer.from('RFB 003.008\n');
const key = (): Buffer => Buffer.from([4, 1, 0, 0, 0, 0, 0, 65]);
const update = (): Buffer => Buffer.from([3, 0, 0, 0, 0, 0, 0, 10, 0, 10]);
const handshake = (): Buffer => Buffer.concat([VERSION, Buffer.from([1]), Buffer.from([0])]);

describe('RfbInputFilter', () => {
  it('does not let a message cross chunk borders to dodge the filter', () => {
    const f = new RfbInputFilter();
    const all = Buffer.concat([handshake(), key(), update()]);
    const out: Buffer[] = [];
    for (const byte of all) out.push(f.push(Buffer.from([byte]), false));
    expect(Buffer.concat(out)).toEqual(Buffer.concat([handshake(), update()]));
  });

  it('drops clipboard, resize and QEMU extended key messages without input', () => {
    const f = new RfbInputFilter();
    const cut = Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 3]), Buffer.from('abc')]);
    const qemu = Buffer.from([255, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 30]);
    const resize = Buffer.from([251, 0, 0, 64, 0, 64, 0, 0]);
    const out = f.push(Buffer.concat([handshake(), cut, qemu, resize, update()]), false);
    expect(out).toEqual(Buffer.concat([handshake(), update()]));
  });

  it('fails closed on unknown messages and unsupported versions', () => {
    expect(() => new RfbInputFilter().push(Buffer.from('RFB 003.003\n'), false)).toThrow(
      RfbProtocolError,
    );
    const f = new RfbInputFilter();
    f.push(handshake(), false);
    expect(() => f.push(Buffer.from([99]), false)).toThrow(RfbProtocolError);
  });
});
