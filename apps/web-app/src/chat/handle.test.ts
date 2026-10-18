import { formatHandle } from './handle';

describe('formatHandle', () => {
  it.each(['@@coordinator', '@coordinator', 'coordinator'])('renders %s as @coordinator', (h) => {
    expect(formatHandle(h)).toBe('@coordinator');
  });
});
