import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type Api, UnauthorizedError } from '../../api';
import type { HouseholdPlanResponse, PaydayItem } from '../../types';

export const errorText = (err: unknown) => (err instanceof Error ? err.message : 'Something went wrong. Please try again.');

export interface PlanController {
  response: HouseholdPlanResponse | null;
  /** Why the newest load failed; the last good plan stays on screen. */
  loadError: string | null;
  /** Whether this person was active in a plan when the app opened; null until that is known (false if it can't be). */
  openedActive: boolean | null;
  refresh: () => Promise<void>;
  /** Runs one change and shows the plan that follows from it. Rejects, with nothing changed on screen, when it fails. */
  change: (action: () => Promise<HouseholdPlanResponse | null>) => Promise<void>;
  /** Ticks or unticks a payday item at once, and puts it back with a message if the save fails. */
  tick: (periodStart: string, item: PaydayItem, done: boolean) => void;
  tickError: string | null;
}

interface Tick {
  id: number;
  done: boolean;
}

/**
 * The household plan, kept current: loaded on mount, after every change, on focus and when the page becomes visible.
 * Changes run one at a time and hold reads back until they finish, so an older answer never replaces a newer one.
 */
export function usePlan(api: Api, onUnauthorized: () => void): PlanController {
  const [response, setResponse] = useState<HouseholdPlanResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openedActive, setOpenedActive] = useState<boolean | null>(null);
  const [ticks, setTicks] = useState<ReadonlyMap<string, Tick>>(new Map());
  const [tickError, setTickError] = useState<string | null>(null);

  /** Bumped by every read, change and unmount, so only the newest read is applied. */
  const latest = useRef(0);
  const pending = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const tickId = useRef(0);
  const mounted = useRef(true);

  const apply = useCallback((next: HouseholdPlanResponse) => {
    setResponse(next);
    setLoadError(null);
    setTicks(new Map());
    setOpenedActive((before) => before ?? next.membership === 'active');
  }, []);

  const refresh = useCallback(async () => {
    // The last change to finish brings the plan up to date itself.
    if (pending.current > 0) return;
    const ticket = ++latest.current;
    try {
      const next = await api.getHouseholdPlan();
      if (ticket === latest.current) apply(next);
    } catch (err) {
      if (ticket !== latest.current) return;
      if (err instanceof UnauthorizedError) return onUnauthorized();
      setLoadError(errorText(err));
      setOpenedActive((before) => before ?? false);
    }
  }, [api, apply, onUnauthorized]);

  const change = useCallback(
    (action: () => Promise<HouseholdPlanResponse | null>): Promise<void> => {
      pending.current++;
      latest.current++;
      const run = queue.current.then(async () => {
        let next: HouseholdPlanResponse | null = null;
        try {
          next = await action();
        } catch (err) {
          if (mounted.current && err instanceof UnauthorizedError) onUnauthorized();
          throw err;
        } finally {
          pending.current--;
          if (mounted.current && pending.current === 0) {
            if (next) apply(next);
            else await refresh();
          }
        }
      });
      queue.current = run.catch(() => undefined);
      return run;
    },
    [apply, onUnauthorized, refresh],
  );

  const tick = useCallback(
    (periodStart: string, item: PaydayItem, done: boolean) => {
      const id = ++tickId.current;
      setTickError(null);
      setTicks((prev) => new Map(prev).set(item.key, { id, done }));
      change(() => api.setPaydayCheck(periodStart, item.key, done)).catch((err: unknown) => {
        if (!mounted.current || err instanceof UnauthorizedError) return;
        setTicks((prev) => {
          if (prev.get(item.key)?.id !== id) return prev;
          const next = new Map(prev);
          next.delete(item.key);
          return next;
        });
        setTickError(`${item.label} wasn't saved, so it is back as it was. ${errorText(err)}`);
      });
    },
    [api, change],
  );

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const onFocus = () => void refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mounted.current = false;
      latest.current++;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  /** The plan with ticks that are still being saved. */
  const shown = useMemo<HouseholdPlanResponse | null>(() => {
    if (!response?.plan || ticks.size === 0) return response;
    const payday = response.plan.payday.map((item) => {
      const t = ticks.get(item.key);
      return t && t.done !== item.done ? { ...item, done: t.done, doneBy: null } : item;
    });
    return { ...response, plan: { ...response.plan, payday } };
  }, [response, ticks]);

  return { response: shown, loadError, openedActive, refresh, change, tick, tickError };
}
