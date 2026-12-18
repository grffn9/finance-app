// Browser storage can throw (private windows, blocked site data), so every access is guarded.

export const KEYS = {
  /** Left behind by the old API-key screen; removed on startup. */
  legacyApiKey: 'financeApp.apiKey',
  userId: 'financeApp.userId',
  plaidLink: 'financeApp.plaidLink',
  tab: 'financeApp.tab',
  serverUrl: 'financeApp.serverUrl',
  /** Old unpaired token; removed on startup so it cannot be sent to a different server. */
  sessionToken: 'financeApp.sessionToken',
  /** Server URL and bearer token, or a null token for a same-origin cookie session. */
  activeConnection: 'financeApp.activeConnection',
  /** Paired remote sessions from earlier versions, migrated on startup. */
  legacyRemoteSession: 'financeApp.remoteSession',
  /**
   * Set by logging out; while present, startup shows the login form without asking any server who
   * is signed in. Only a successful login removes it.
   */
  signedOut: 'financeApp.signedOut',
} as const;

function safe(area: () => Storage) {
  return {
    get(key: string): string | null {
      try {
        return area().getItem(key);
      } catch {
        return null;
      }
    },
    set(key: string, value: string) {
      try {
        area().setItem(key, value);
      } catch {
        // Not persisted; the app still works for this visit.
      }
    },
    remove(key: string) {
      try {
        area().removeItem(key);
      } catch {
        // Ignore.
      }
    },
  };
}

export const local = safe(() => window.localStorage);
export const session = safe(() => window.sessionStorage);
