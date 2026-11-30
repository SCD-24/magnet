import { parseInput } from './parse';

const command = (name: string, text = '', raw = text) => ({
  kind: 'command',
  name,
  args: { text, raw },
});

describe('parseInput', () => {
  it.each(['hello', '', 'see /help', ' /help', '@dev hi'])('posts %j as it is', (text) => {
    expect(parseInput(text)).toEqual({ kind: 'message', text });
  });

  it.each([
    ['//help', '/help'],
    ['//', '/'],
    ['///x y', '//x y'],
  ])('escapes %j to the literal message %j', (input, text) => {
    expect(parseInput(input)).toEqual({ kind: 'message', text });
  });

  it('reads the name in lower case and trims the arguments, keeping inner newlines', () => {
    expect(parseInput('/Memory  add one\ntwo  ')).toEqual(command('memory', 'add one\ntwo'));
    expect(parseInput('/help\n')).toEqual(command('help'));
  });

  it.each([
    ['/', ''],
    ['/usr/bin', 'usr/bin'],
  ])('treats %j as a command named %j', (input, name) => {
    expect(parseInput(input)).toEqual(command(name));
  });

  it('splits off a leading @handle and keeps the raw arguments', () => {
    expect(parseInput('/model @dev-2  gpt x')).toEqual({
      kind: 'command',
      name: 'model',
      args: { handle: 'dev-2', text: 'gpt x', raw: '@dev-2  gpt x' },
    });
    expect(parseInput('/stop @dev')).toEqual({
      kind: 'command',
      name: 'stop',
      args: { handle: 'dev', text: '', raw: '@dev' },
    });
  });

  it.each(['ask @dev', '@dev, hi', '@', 'a@b.com'])('takes no handle from %j', (rest) => {
    expect(parseInput(`/btw ${rest}`)).toEqual(command('btw', rest));
  });
});
