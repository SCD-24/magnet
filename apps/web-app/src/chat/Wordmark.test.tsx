import { render } from '@testing-library/react';
import { MagnetMark, Wordmark } from './Wordmark';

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

  it('renders the standalone mark as a decorative graphic without the name', () => {
    render(<MagnetMark />);
    const mark = document.querySelector('.brand-mark');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark?.querySelector('text')).toBeNull();
    expect(mark?.querySelector('path')).toHaveAttribute('stroke', '#6d5dfc');
  });
});
