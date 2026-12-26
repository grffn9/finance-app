import type { Logger, SyncOutcome } from '../services/syncService.js';

/** What the scheduler needs from `SyncService`: the same `syncAll` that `npm run sync` runs. */
export interface SyncAllRunner {
  syncAll(): Promise<SyncOutcome[]>;
}

/** The longest delay Node's timers honor (2^31 - 1 ms, about 24.8 days). */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export interface SyncSchedulerOptions {
  /** Minutes between runs (`SYNC_INTERVAL_MINUTES`). 0 disables the scheduler. */
  intervalMinutes: number;
  /** Milliseconds until the first run, if sooner than a full interval (`SyncService.firstSyncDelay`). */
  firstRunMs?: number;
  sync: SyncAllRunner;
  log: Logger;
}

export interface SyncScheduler {
  /** False when the interval is 0 and nothing was scheduled. */
  readonly enabled: boolean;
  /** Runs one sync of every connection now, unless one is already running (then it is skipped). */
  runOnce(): Promise<void>;
  /** Stops future ticks and waits for a run in progress to finish. Safe to call twice. */
  stop(): Promise<void>;
}

/**
 * Syncs every user's connections every `intervalMinutes`, alongside Plaid webhooks.
 *
 * - The first run comes after `firstRunMs`, and the interval counts from there. Without it, a server that restarts
 *   more often than the interval would never sync.
 * - A tick that fires while the previous run is still going is skipped, so runs never overlap.
 *   Webhook-triggered syncs of the same connection are serialized by `SyncService`'s
 *   `KeyedSerializer`, so they never race a scheduled run on the cursor either.
 * - `syncAll` isolates failures per connection; anything that still escapes is logged and the
 *   next tick runs as normal.
 */
export function startSyncScheduler({ intervalMinutes, firstRunMs, sync, log }: SyncSchedulerOptions): SyncScheduler {
  let inFlight: Promise<void> | undefined;
  let stopped = false;

  const runOnce = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inFlight) {
      log.warn({}, 'scheduled sync skipped: the previous run is still going');
      return inFlight;
    }
    const run = (async () => {
      // Yield first so `inFlight` is assigned before the runner can throw synchronously;
      // otherwise the `finally` below would clear it and the assignment would then stick.
      await Promise.resolve();
      try {
        const results = await sync.syncAll();
        const failed = results.filter((r) => !r.ok).length;
        log.info({ connections: results.length, failed }, 'scheduled sync finished');
      } catch (err) {
        log.error({ err: err instanceof Error ? err.message : String(err) }, 'scheduled sync failed');
      } finally {
        inFlight = undefined;
      }
    })();
    inFlight = run;
    return inFlight;
  };

  const enabled = Number.isFinite(intervalMinutes) && intervalMinutes > 0;
  let firstRun: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  if (enabled) {
    // Node fires any timer longer than MAX_TIMER_DELAY_MS after 1 ms, so a long interval
    // (e.g. 30 days) is split into equal shorter periods and the sync runs on every `periods`th.
    const intervalMs = intervalMinutes * 60_000;
    const periods = Math.ceil(intervalMs / MAX_TIMER_DELAY_MS);
    const everyInterval = () => {
      let elapsed = 0;
      timer = setInterval(() => {
        if (++elapsed < periods) return;
        elapsed = 0;
        void runOnce();
      }, intervalMs / periods);
      // Never keep the process alive just for the scheduler.
      timer.unref?.();
    };
    if (firstRunMs !== undefined && firstRunMs < intervalMs) {
      firstRun = setTimeout(() => {
        void runOnce();
        everyInterval();
      }, Math.min(firstRunMs, MAX_TIMER_DELAY_MS));
      firstRun.unref?.();
    } else {
      everyInterval();
    }
    log.info({ intervalMinutes }, 'scheduled sync enabled');
  }

  return {
    enabled,
    runOnce,
    async stop() {
      stopped = true;
      clearTimeout(firstRun);
      if (timer) clearInterval(timer);
      timer = undefined;
      await inFlight;
    },
  };
}
