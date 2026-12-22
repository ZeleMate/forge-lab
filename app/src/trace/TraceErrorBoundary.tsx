// Keeps a trace that can't be drawn from taking the chat down with it: React removes
// the whole page when a render throws and nothing above it catches the error.

import { Component, type ReactNode } from "react";

type State = { error: Error | null };

// Catching a render error is one of the few things React still needs a class for;
// function components have no hook for it.
export class TraceErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null };

  // React calls this with the error, and renders again with the state it returns.
  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" className="space-y-2 text-xs">
        <p className="text-rose-700 dark:text-rose-400">Can't draw this trace: {error.message}</p>
        <button type="button" className="underline" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </div>
    );
  }
}
