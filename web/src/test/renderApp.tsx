import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../App';
import { fakeServer, type Routes } from './fakeServer';

/** Signs in, pins "today" to Nov 5 2026, renders the app and waits for the dashboard data. */
export async function renderApp(routes: Routes = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 5, 12, 0));
  localStorage.setItem('financeApp.apiKey', 'good-key');
  const server = fakeServer(routes);
  render(<App />);
  await screen.findByRole('region', { name: /summary/i });
  return server;
}
