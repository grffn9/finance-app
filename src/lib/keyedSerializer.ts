/**
 * Runs at most one task per key at a time, coalescing bursts.
 *
 * A webhook storm (Plaid often sends several SYNC_UPDATES_AVAILABLE in a row) plus the
 * scheduler can all ask to sync the same connection at once. Instead of racing on the
 * cursor, the first caller runs; anyone arriving mid-run marks the key dirty and shares a
 * single follow-up run, so the final state always reflects the latest request.
 *
 * In-process only. If this ever runs on >1 instance, replace with a DB lease or a queue.
 */
export class KeyedSerializer {
  private readonly running = new Map<string, { current: Promise<void>; next?: Promise<void> }>();

  run(key: string, task: () => Promise<void>): Promise<void> {
    const slot = this.running.get(key);
    if (!slot) {
      const current = this.execute(key, task);
      this.running.set(key, { current });
      return current;
    }
    if (!slot.next) {
      slot.next = slot.current.catch(() => undefined).then(() => {
        slot.current = slot.next!;
        slot.next = undefined;
        return this.execute(key, task);
      });
    }
    return slot.next;
  }

  private async execute(key: string, task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } finally {
      const slot = this.running.get(key);
      if (slot && !slot.next) this.running.delete(key);
    }
  }
}
