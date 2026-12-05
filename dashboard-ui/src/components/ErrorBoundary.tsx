import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface ErrorBoundaryProps {
  resetKey?: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'An unexpected rendering error occurred.',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[Perf-Delta ErrorBoundary]', error, info?.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: '' });
    }
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="rounded-lg border border-[#EF4444]/40 bg-[#111827] p-6 text-xs text-[#F9FAFB] space-y-3">
          <div className="flex items-center gap-2 text-[#FCA5A5]">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[#EF4444]" />
            <span className="font-semibold uppercase tracking-wider">
              View Rendering Error
            </span>
          </div>
          <p className="font-mono text-[11px] text-[#9CA3AF] break-words">
            {this.state.message}
          </p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, message: '' })}
            className="inline-flex items-center gap-1.5 rounded border border-[#06B6D4]/50 bg-[#06B6D4]/15 px-3 py-1.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 transition-colors"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Retry View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
