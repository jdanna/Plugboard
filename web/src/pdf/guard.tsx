/** Guards for one PDF export run (PdfMaker.tsx): its data stays as first loaded, its render errors end the run instead of
 *  the page, and it reports its end once. */
import { Component, useState, type ReactNode } from "react";

/** Catches a render error in an export: reports it once through `onError`, then draws nothing. Without it, an error in
 *  the off-screen sheet would unmount the whole app. */
export class ExportBoundary extends Component<{ onError: (error: unknown) => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    this.props.onError(error);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** The first defined value, kept for the component's life. A page layout holds row indexes into a board's table, so a
 *  refetch during the capture must not change the table under it. */
export function useFirst<T>(value: T | undefined): T | undefined {
  const [first, setFirst] = useState<T | undefined>(value);
  if (first === undefined && value !== undefined) {
    setFirst(value);
    return value;
  }
  return first;
}
