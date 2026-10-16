import { render, screen } from '@testing-library/react';
import { Skeleton, SkeletonRows } from './Skeleton';

describe('Skeleton', () => {
  it('is aria-hidden and merges the class name', () => {
    const { container } = render(<Skeleton className="x" />);
    const block = container.firstElementChild;
    expect(block).toHaveAttribute('aria-hidden', 'true');
    expect(block).toHaveClass('skeleton', 'x');
  });
});

describe('SkeletonRows', () => {
  it('announces the label once in a busy status region', () => {
    render(<SkeletonRows count={3} label="Loading messages…" />);
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-busy', 'true');
    expect(region).toHaveTextContent('Loading messages…');
    expect(screen.getAllByText('Loading messages…')).toHaveLength(1);
  });

  it('renders count decorative rows', () => {
    const { container } = render(<SkeletonRows count={4} label="Loading" className="y" />);
    const rows = container.querySelectorAll('.skeleton-row');
    expect(rows).toHaveLength(4);
    rows.forEach((row) => expect(row).toHaveAttribute('aria-hidden', 'true'));
    expect(screen.getByRole('status')).toHaveClass('skeleton-rows', 'y');
  });
});
