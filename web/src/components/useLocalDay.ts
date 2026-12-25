import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { localIsoDay } from '../../../src/domain/spending';

/**
 * Tracks the local calendar day. The day is recomputed at local midnight, once a minute (a
 * visible tab can sleep without a resume event) and on every resume. `refresh` runs after a resume
 * that left the day unchanged (a changed day reloads through the returned `day`): `returned` is
 * true when the page became visible or the window gained focus, and false for other wake-ups, such
 * as coming back online. Also returns `record`, for a caller that finds the new day first; it is
 * true when the day changed.
 */
export function useLocalDay(refresh: (returned: boolean) => void) {
  const [day, setDay] = useState(localIsoDay);
  const latestDay = useRef(day);
  const refreshOnResume = useEffectEvent(refresh);

  const record = useCallback((next: string) => {
    if (next === latestDay.current) return false;
    latestDay.current = next;
    setDay(next);
    return true;
  }, []);

  useEffect(() => {
    let midnight: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const now = new Date();
      const changed = record(localIsoDay(now));
      const next = new Date(now);
      next.setHours(24, 0, 0, 0);
      // Recalculate the deadline after a clock change or a resume within the same day.
      clearTimeout(midnight);
      midnight = setTimeout(check, next.getTime() - now.getTime());
      return changed;
    };
    check();
    const interval = setInterval(check, 60_000); // visible tabs can sleep without a resume event
    const resume = (returned: boolean) => {
      // The day effect already reloads if this check changed it.
      if (!check()) refreshOnResume(returned);
    };
    const wake = () => resume(false);
    const listeners: Array<[EventTarget, string, () => void]> = [
      [document, 'visibilitychange', () => document.visibilityState === 'visible' && resume(true)],
      [window, 'focus', () => resume(true)],
      [document, 'resume', wake],
      [window, 'pageshow', wake],
      [window, 'online', wake],
    ];
    for (const [target, type, fn] of listeners) target.addEventListener(type, fn);
    return () => {
      clearTimeout(midnight);
      clearInterval(interval);
      for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
    };
  }, [record]);

  return [day, record] as const;
}
