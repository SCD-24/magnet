import { Component, type ReactNode } from 'react';

/** Props of ErrorBoundary. */
export interface ErrorBoundaryProps {
  children: ReactNode;
  /** Optional reload handler (defaults to `window.location.reload()`). */
  onReload?: () => void;
}

interface State {
  failed: boolean;
}

/**
 * Root React error boundary so an unexpected render exception shows a recovery screen instead of
 * unmounting the entire application to a blank page.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  override state: State = { failed: false };

  /** Capture a render error into fallback state. */
  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  private readonly handleReload = (): void => {
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  /** Render children, or a minimal reload fallback after an uncaught render error. */
  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="error-boundary" role="alert">
        <h1>Something went wrong</h1>
        <p>The page ran into an unexpected error. Reload to try again.</p>
        <button type="button" className="button button-primary" onClick={this.handleReload}>
          Reload
        </button>
      </main>
    );
  }
}
