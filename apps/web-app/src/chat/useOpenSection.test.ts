import { renderHook } from '@testing-library/react';
import { useOpenSection, type OpenRequest } from './useOpenSection';

function setup(first?: OpenRequest) {
  const show = jest.fn();
  const hook = renderHook(({ request }) => useOpenSection(request, { show }), {
    initialProps: { request: first },
  });
  return { show, hook };
}

describe('useOpenSection', () => {
  it('ignores the request that was there at mount', () => {
    const { show } = setup({ nonce: 1, section: 'computer' });
    expect(show).not.toHaveBeenCalled();
  });

  it('opens the panel on the named section for a new request', () => {
    const { show, hook } = setup();
    hook.rerender({ request: { nonce: 1, section: 'computer' } });
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(null, 'computer');
  });

  it('does nothing for a request without a section, and does not repeat a request', () => {
    const { show, hook } = setup();
    hook.rerender({ request: { nonce: 1 } });
    expect(show).not.toHaveBeenCalled();
    hook.rerender({ request: { nonce: 2, section: 'computer' } });
    hook.rerender({ request: { nonce: 2, section: 'computer' } });
    expect(show).toHaveBeenCalledTimes(1);
  });
});
