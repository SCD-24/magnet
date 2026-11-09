import { egressTarget } from './runScope';

describe('egressTarget', () => {
  it.each([
    ['egress:git.example.com', { host: 'git.example.com', port: null }],
    ['egress:git.example.com:22', { host: 'git.example.com', port: 22 }],
    ['egress:[::1]:22', { host: '[::1]', port: 22 }],
    ['egress:[::1]', { host: '[::1]', port: null }],
    ['egress:::1', { host: '::1', port: null }],
  ])('parses %s', (destination, expected) => {
    expect(egressTarget(destination)).toEqual(expected);
  });

  it('is null for a destination that is not an egress key', () => {
    expect(egressTarget('https://api.example.com/v1')).toBeNull();
  });
});
