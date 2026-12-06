import { fireEvent, render, screen } from '@testing-library/react';
import { App } from './App';

const drag = (types: string[]) => ({ dataTransfer: { types, files: [], dropEffect: 'copy' } });

async function renderApp() {
  const auth = {
    load: jest.fn().mockResolvedValue(null),
    getToken: () => null,
    signIn: jest.fn().mockResolvedValue(undefined),
    signOut: jest.fn().mockResolvedValue(undefined),
    completeSignIn: jest.fn(),
    stepUp: jest.fn().mockResolvedValue(undefined),
    onChange: jest.fn(() => () => undefined),
  };
  render(
    <App
      auth={auth}
      api={{} as never}
      stream={(() => () => undefined) as never}
      newId={() => 'N1'}
      signInError="Sign-in failed. Try again."
    />,
  );
  await screen.findByRole('alert');
  return document.querySelector('main.app') as HTMLElement;
}

describe('a file dropped anywhere in the app (#1259)', () => {
  it('is cancelled outside the chat view, so the browser does not open it', async () => {
    const main = await renderApp();
    const over = drag(['Files']);
    expect(fireEvent.dragOver(main, over)).toBe(false);
    expect(over.dataTransfer.dropEffect).toBe('none');
    expect(fireEvent.drop(main, drag(['Files']))).toBe(false);
  });

  it('leaves a text or link drag alone', async () => {
    const main = await renderApp();
    const over = drag(['text/plain']);
    expect(fireEvent.dragOver(main, over)).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe('copy');
    expect(fireEvent.drop(main, drag(['text/uri-list']))).toBe(true);
  });

  it('leaves a file drag that a child already took', async () => {
    const main = await renderApp();
    const child = document.createElement('div');
    child.addEventListener('dragover', (e) => e.preventDefault());
    main.appendChild(child);
    const over = drag(['Files']);
    fireEvent.dragOver(child, over);
    expect(over.dataTransfer.dropEffect).toBe('copy');
  });
});
