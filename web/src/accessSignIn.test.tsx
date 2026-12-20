import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { browser } from './server';
import { ALEX, fakeServer, reply } from './test/fakeServer';

// What the server writes into the page with SIGN_IN_WITH_ACCESS=true.
beforeEach(() => {
  const mark = document.createElement('meta');
  mark.name = 'finance-app-server';
  mark.content = 'cloudflare-access';
  document.head.append(mark);
  return () => mark.remove();
});

describe('a website where Cloudflare Access signs people in', () => {
  it.each([['desktop', 1280], ['phone', 390]])('opens straight away on a %s, even after logging out of the old login form', async (_size, width) => {
    vi.stubGlobal('innerWidth', width);
    localStorage.setItem('financeApp.signedOut', '1');
    localStorage.setItem('financeApp.tab', 'members');
    fakeServer({}, { signedInAs: ALEX });
    render(<App />);
    await screen.findByRole('button', { name: 'Log out' });
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    // Nobody adds people here, not even an admin.
    expect(screen.queryByRole('button', { name: 'Members' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Members' })).not.toBeInTheDocument();
    expect(screen.queryByText('Household members')).not.toBeInTheDocument();
  });

  it('starts a new person with their own setup', async () => {
    fakeServer({}, { signedInAs: ALEX, setupCompleted: false });
    render(<App />);
    expect(await screen.findByRole('heading', { name: /set ?up|welcome/i })).toBeInTheDocument();
  });

  it('logs out through Cloudflare', async () => {
    const open = vi.spyOn(browser, 'open').mockImplementation(() => {});
    const server = fakeServer({}, { signedInAs: ALEX });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Log out' }));
    expect(open).toHaveBeenCalledWith('/cdn-cgi/access/logout');
    expect(server.requests.some((r) => r.path === '/api/auth/logout')).toBe(false);
  });

  it('offers to reload, and no login form, when signing in fails', async () => {
    const reload = vi.spyOn(browser, 'reload').mockImplementation(() => {});
    fakeServer({ 'GET /api/auth/me': () => reply(500, { error: 'Internal error' }) }, { signedInAs: ALEX });
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalled();
  });
});
