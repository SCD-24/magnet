import { fireEvent, render } from '@testing-library/react';
import { strayFileDrop } from './strayFileDrop';

const drag = (types: string[]) => ({ dataTransfer: { types, files: [], dropEffect: 'copy' } });

function renderScope() {
  const { container } = render(
    <div data-testid="scope" {...strayFileDrop}>
      <div
        data-testid="taker"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => event.preventDefault()}
      />
      <div data-testid="other" />
    </div>,
  );
  return {
    taker: container.querySelector('[data-testid=taker]') as HTMLElement,
    other: container.querySelector('[data-testid=other]') as HTMLElement,
  };
}

describe('strayFileDrop', () => {
  it('cancels a file drag nobody took and sets the not-allowed cursor', () => {
    const { other } = renderScope();
    const over = drag(['Files']);
    expect(fireEvent.dragOver(other, over)).toBe(false);
    expect(over.dataTransfer.dropEffect).toBe('none');
    expect(fireEvent.drop(other, drag(['Files']))).toBe(false);
  });

  it('leaves a drag that a composer took with its own cursor', () => {
    const { taker } = renderScope();
    const over = drag(['Files']);
    fireEvent.dragOver(taker, over);
    expect(over.dataTransfer.dropEffect).toBe('copy');
  });

  it('does not touch a drag without files', () => {
    const { other } = renderScope();
    expect(fireEvent.dragOver(other, drag(['text/plain']))).toBe(true);
    expect(fireEvent.drop(other, drag(['text/plain']))).toBe(true);
  });
});
