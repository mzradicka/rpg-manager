/**
 * Class-based React error boundary with the Option A frosted-glass fallback
 * (spec Section 4.6, task #17 resilience).
 *
 * The boundary keeps a crashed subtree from taking down the whole SPA: the
 * glass card offers a manual retry, full details for bug reports and a hard
 * reload escape hatch. Parents can tie recovery to data switches (scene or
 * campaign changes) via `resetKey` — flipping it automatically clears the
 * caught error so the children remount fresh without unmounting the boundary.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, LifeBuoy, RefreshCw } from 'lucide-react';

export interface ErrorBoundaryFallbackInfo {
  /** The error caught by the boundary. */
  error: Error;
  /** Clears the caught error so the children render again. */
  reset: () => void;
}

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** Replaces the glass card when provided (node or render function). */
  fallback?: ReactNode | ((info: ErrorBoundaryFallbackInfo) => ReactNode);
  /** Fallback heading. Defaults to `'Something went wrong'`. */
  title?: string;
  /** Invoked with the caught error plus React's component stack info. */
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
  /**
   * Changing this value (scene id, campaign id, ...) auto-resets the
   * boundary so the new subtree renders even after an error.
   */
  resetKey?: string | number;
}

interface ErrorBoundaryState {
  error: Error | null;
  showDetails: boolean;
}

/** Monotonic counter so coexisting fallbacks never share a details id. */
let nextDetailsId = 0;

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  private readonly detailsId = `error-boundary-details-${(nextDetailsId += 1)}`;

  state: ErrorBoundaryState = { error: null, showDetails: false };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    this.props.onError?.(error, errorInfo);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    // Auto-reset when the parent switches what is being rendered.
    if (
      this.state.error != null &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.reset();
    }
  }

  reset = (): void => {
    this.setState({ error: null, showDetails: false });
  };

  toggleDetails = (): void => {
    this.setState((prev) => ({ showDetails: !prev.showDetails }));
  };

  reload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    const { children, fallback, title } = this.props;
    const { error, showDetails } = this.state;
    if (error == null) return children;

    if (fallback !== undefined) {
      return typeof fallback === 'function'
        ? fallback({ error, reset: this.reset })
        : fallback;
    }

    const stack = error.stack?.trim();
    const details = stack ? `${error.message}\n\n${stack}` : error.message;

    return (
      <div
        role="alert"
        className="glass-surface-strong mx-auto flex w-full max-w-md flex-col gap-3 rounded-2xl p-5"
      >
        <div className="flex items-start gap-3">
          <AlertTriangle
            size={18}
            className="mt-0.5 shrink-0 text-danger"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <h2 className="text-base font-semibold tracking-tight">
              {title ?? 'Something went wrong'}
            </h2>
            <p className="mt-1 text-[12px] text-ink-dim">
              This view crashed and was contained. Try again, or reload the
              page if the error keeps coming back.
            </p>
          </div>
        </div>

        <button
          type="button"
          className="tactical-btn tactical-btn-ghost min-h-0 self-start px-2 py-1 text-[11px]"
          aria-expanded={showDetails}
          aria-controls={this.detailsId}
          onClick={this.toggleDetails}
        >
          {showDetails ? 'Hide error details' : 'Show error details'}
        </button>

        {showDetails ? (
          <pre
            id={this.detailsId}
            className="max-h-40 overflow-auto rounded-xl border border-line bg-surface p-2 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-words text-ink-dim"
          >
            {details}
          </pre>
        ) : null}

        <div className="flex flex-wrap gap-1.5">
          <button type="button" className="tactical-btn" onClick={this.reset}>
            <RefreshCw size={12} aria-hidden="true" />
            Try Again
          </button>
          <button type="button" className="tactical-btn" onClick={this.reload}>
            <LifeBuoy size={12} aria-hidden="true" />
            Reload Page
          </button>
        </div>
      </div>
    );
  }
}
