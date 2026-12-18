import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../App';
import { fakeServer, type Routes } from './fakeServer';

/** Starts signed in (the fake server has a session), pins "today" to Nov 5 2026, renders the app and waits for the dashboard data. */
export async function renderApp(routes: Routes = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 5, 12, 0));
  const server = fakeServer(routes);
  render(<App />);
  await screen.findByRole('region', { name: /summary/i });
  return server;
}
