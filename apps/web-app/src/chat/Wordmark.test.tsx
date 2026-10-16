import { render } from '@testing-library/react';
import { Wordmark } from './Wordmark';

describe('Wordmark', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('uses currentColor for the name in dark theme and keeps the mark accents', () => {
    document.documentElement.setAttribute('data-theme', 'dark');
    render(<Wordmark />);
    expect(document.querySelector('.brand-wordmark text')).toHaveAttribute('fill', 'currentColor');
    expect(document.querySelector('.brand-wordmark path')).toHaveAttribute('stroke', '#6d5dfc');
    expect(document.querySelector('.brand-wordmark rect')).toHaveAttribute('fill', '#14123a');
  });
});
