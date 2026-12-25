import type { ReactNode } from 'react';

/** The logo and product name. The name is the page's h1. */
export function Brand({ children }: { children?: ReactNode }) {
  return (
    <div className="brand">
      <svg className="brand-mark" viewBox="0 0 32 32" width="30" height="30" aria-hidden="true">
        <rect width="32" height="32" rx="8" />
        <path d="M7 23V15.5M13 23V9M19 23v-9.5M25 23v-5" />
      </svg>
      <h1>Household finances</h1>
      {children}
    </div>
  );
}

/** The top of every page: what it is, one line on what it shows, and its main actions. */
export function PageHeader({ title, id, description, children }: { title: string; id?: string; description: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-header">
      <div>
        <h2 id={id}>{title}</h2>
        <p>{description}</p>
      </div>
      {children && <div className="page-actions">{children}</div>}
    </header>
  );
}

/** Full-screen wait while the session and profile load. */
export function LoadingScreen() {
  return (
    <div className="gate">
      <div className="loading-screen" role="status">
        <span className="spinner" aria-hidden="true" />
        <p className="muted">Loading…</p>
      </div>
    </div>
  );
}

/** Placeholder blocks in the shape of the content on its way, so the page doesn't jump when it arrives. */
export function PageSkeleton() {
  return (
    <div role="status">
      <span className="sr-only">Loading…</span>
      <div className="skeleton" style={{ height: 118 }} />
      <div className="skeleton" style={{ height: 28, width: 160, marginTop: 40 }} />
      <div className="skeleton" style={{ height: 320, marginTop: 16 }} />
    </div>
  );
}
