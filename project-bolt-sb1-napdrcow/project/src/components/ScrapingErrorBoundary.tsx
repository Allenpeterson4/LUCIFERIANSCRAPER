import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertCircle } from "lucide-react";

interface ScrapingErrorBoundaryProps {
  children: ReactNode;
}

interface ScrapingErrorBoundaryState {
  hasError: boolean;
}

export class ScrapingErrorBoundary extends Component<ScrapingErrorBoundaryProps, ScrapingErrorBoundaryState> {
  state: ScrapingErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ScrapingErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Scraping view failed to render:", error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <section role="alert" className="mx-auto my-10 max-w-2xl rounded-2xl border border-red-200 bg-white p-8 text-center">
          <AlertCircle size={32} className="mx-auto mb-3 text-red-600" />
          <h2 className="text-lg font-semibold text-neutral-900">This scraping view could not be displayed</h2>
          <p className="mt-2 text-sm text-neutral-600">Your saved jobs and extraction history are still available. Reload the view to continue.</p>
          <button
            onClick={() => this.setState({ hasError: false })}
            className="mt-5 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700"
          >
            Reload view
          </button>
        </section>
      );
    }
    return this.props.children;
  }
}
