import type { Api } from './api';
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
interface LinkSession {
  linkToken: string;
  /** Set when re-authenticating an existing connection (update mode). */
  connectionId: string | null;
  userId: string;
}

const linkSession = {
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
const clearOAuthReturn = () => window.history.replaceState(null, '', window.location.pathname);

function openPlaidLink(options: {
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

interface LinkCallbacks {
  /** The new bank is saved, or the existing one is re-authenticated. */
  onLinked: () => Promise<void>;
  /** Anything that went wrong, including an error Plaid Link closed with. Closing it without one is not reported. */
  onError: (err: unknown) => void;
}

/** Opens Plaid Link for a session. However Link ends, the session and any bank return it came from are forgotten. */
function launchLink(api: Api, s: LinkSession, { onLinked, onError }: LinkCallbacks, receivedRedirectUri?: string) {
  const forget = () => {
    linkSession.clear();
    if (receivedRedirectUri) clearOAuthReturn();
  };
  const finish = async (publicToken: string) => {
    if (s.connectionId) await api.completeReauth(s.connectionId, s.userId);
    else await api.exchangePublicToken(s.userId, publicToken);
    await onLinked();
  };
  openPlaidLink({
    token: s.linkToken,
    receivedRedirectUri,
    onSuccess: (publicToken) => {
      forget();
      finish(publicToken).catch(onError);
    },
    onExit: (message) => {
      forget();
      if (message) onError(new Error(message));
    },
  });
}

/** Links a new bank for a member, or re-authenticates the bank `connectionId` names. */
export async function startLink(api: Api, userId: string, connectionId: string | null, callbacks: LinkCallbacks) {
  try {
    const { linkToken } = await api.createLinkToken(userId, connectionId ?? undefined);
    const s: LinkSession = { linkToken, connectionId, userId };
    linkSession.save(s); // needed if an OAuth bank redirects the whole page away and back
    if (isOAuthReturn()) clearOAuthReturn(); // an earlier return doesn't belong to this new link
    launchLink(api, s, callbacks);
  } catch (err) {
    callbacks.onError(err);
  }
}

/**
 * Back from an OAuth bank (see isOAuthReturn): resumes the link this member started. False when its
 * session is gone or is someone else's, and the return is dropped.
 */
export function resumeLink(api: Api, userId: string, callbacks: LinkCallbacks): boolean {
  const saved = linkSession.load();
  if (saved?.userId !== userId) {
    clearOAuthReturn();
    return false;
  }
  try {
    launchLink(api, saved, callbacks, window.location.href);
  } catch (err) {
    // Plaid's script is missing. The session and URL stay, so reloading the page tries again.
    callbacks.onError(err);
  }
  return true;
}
