import { KEYS, session } from './storage';

// Minimal typing for the Plaid Link script loaded in index.html
// (https://cdn.plaid.com/link/v2/stable/link-initialize.js).
interface PlaidLinkError {
  error_code?: string;
  error_message?: string;
  display_message?: string | null;
}
interface PlaidLinkHandler {
  open(): void;
}
interface PlaidGlobal {
  create(config: {
    token: string;
    receivedRedirectUri?: string;
    onSuccess: (publicToken: string, metadata: unknown) => void;
    onExit: (err: PlaidLinkError | null, metadata: unknown) => void;
  }): PlaidLinkHandler;
}

/** What we need to finish a Link flow after an OAuth bank sends the browser away and back. */
export interface LinkSession {
  linkToken: string;
  /** Set when re-authenticating an existing connection (update mode). */
  connectionId: string | null;
  userId: string;
}

export const linkSession = {
  save: (s: LinkSession) => session.set(KEYS.plaidLink, JSON.stringify(s)),
  load(): LinkSession | null {
    try {
      const s = JSON.parse(session.get(KEYS.plaidLink) ?? 'null') as LinkSession | null;
      return s && typeof s.linkToken === 'string' && typeof s.userId === 'string' ? s : null;
    } catch {
      return null;
    }
  },
  clear: () => session.remove(KEYS.plaidLink),
};

/** True when the page was opened by a bank's OAuth redirect back into Plaid Link. */
export const isOAuthReturn = () => new URLSearchParams(window.location.search).has('oauth_state_id');

/** Drops the bank's return parameters, so a reload doesn't resume a link that is over. */
export const clearOAuthReturn = () => window.history.replaceState(null, '', window.location.pathname);

export function openPlaidLink(options: {
  token: string;
  receivedRedirectUri?: string;
  onSuccess: (publicToken: string) => void;
  /** Called with a message when Link closed because of an error; null when the user just closed it. */
  onExit: (errorMessage: string | null) => void;
}) {
  const plaid = (globalThis as { Plaid?: PlaidGlobal }).Plaid;
  if (!plaid) throw new Error("Plaid Link didn't load. Check your internet connection and reload the page.");
  plaid
    .create({
      token: options.token,
      receivedRedirectUri: options.receivedRedirectUri,
      onSuccess: (publicToken) => options.onSuccess(publicToken),
      onExit: (err) =>
        options.onExit(err ? (err.display_message ?? err.error_message ?? `Plaid error ${err.error_code ?? ''}`.trim()) : null),
    })
    .open();
}
