// Browser storage can throw (private windows, blocked site data), so every access is guarded.

export const KEYS = {
  /** Left behind by the old API-key screen; removed on startup. */
  legacyApiKey: 'financeApp.apiKey',
  userId: 'financeApp.userId',
  plaidLink: 'financeApp.plaidLink',
  tab: 'financeApp.tab',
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
