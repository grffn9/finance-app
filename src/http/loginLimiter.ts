/**
 * Limits password guesses on POST /api/auth/login, in memory.
 *
 * A "caller" is the person Cloudflare Access verified. Without Access there is no identity worth trusting
 * (behind Docker or a proxy everyone shares one address), so everyone counts as one caller.
 *
 * - 10 tries per username in 15 minutes: plenty for a forgotten password, under 1,000 guesses a day.
 *   Behind Access each person has their own count, so nobody can lock out somebody else. Without it,
 *   anyone who can reach the server can keep a username from signing in, 15 minutes at a time.
 * - 100 tries in 15 minutes over all usernames, right or wrong. Each one costs a scrypt run, so this
 *   caps the CPU that trying many names can burn.
 *
 * Only signing in is limited. Sessions that already exist and APP_API_KEY keep working.
 */
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const TRIES_PER_USERNAME = 10;
export const TRIES_PER_CALLER = 100;

interface Window {
  tries: number;
  endsAt: number;
}

export class LoginLimiter {
  /** At most TRIES_PER_CALLER + 1 entries per caller: ended windows are dropped and refused tries add nothing. */
  private readonly windows = new Map<string, Window>();

  constructor(private readonly now: () => number = Date.now) {}

  get size(): number {
    return this.windows.size;
  }

  /**
   * Counts a try and returns 0, or returns the seconds to wait when there have been too many. Call it
   * before checking the password, so parallel requests can't all get in ahead of the count, and for
   * unknown usernames too, so the answer doesn't reveal which ones exist.
   */
  tryLogin(caller: string, username: string): number {
    const now = this.now();
    for (const [key, w] of this.windows) if (w.endsAt <= now) this.windows.delete(key);

    const limits = [
      { key: callerKey(caller), max: TRIES_PER_CALLER },
      { key: usernameKey(caller, username), max: TRIES_PER_USERNAME },
    ];
    const waitMs = Math.max(0, ...limits.map(({ key, max }) => {
      const w = this.windows.get(key);
      return w && w.tries >= max ? w.endsAt - now : 0;
    }));
    if (waitMs > 0) return Math.ceil(waitMs / 1000);

    for (const { key } of limits) {
      const w = this.windows.get(key);
      if (w) w.tries++;
      else this.windows.set(key, { tries: 1, endsAt: now + LOGIN_WINDOW_MS });
    }
    return 0;
  }

  /** A correct password clears that username's count. The count over all usernames stays. */
  succeeded(caller: string, username: string): void {
    this.windows.delete(usernameKey(caller, username));
  }
}

const callerKey = (caller: string) => JSON.stringify([caller]);
const usernameKey = (caller: string, username: string) => JSON.stringify([caller, username]);
