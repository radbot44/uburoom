// @ts-check
/* One timer for the page's periodic work. Each job states its period, a multiple of the tick; due jobs run
 * in the order they subscribed. A failing job is reported like any uncaught error and never stops the others. */

export const TICK_MS = 250;

/**
 * @param {{set?: (run: () => void, ms: number) => any, clear?: (timer: any) => void, now?: () => number}} [timers]
 */
export function createScheduler({ set = setInterval, clear = clearInterval, now = () => performance.now() } = {}) {
  /** @type {Set<{period: number, due: number, run: () => void}>} */
  const jobs = new Set();
  let timer;
  function tick() {
    // A background tab may get only one wakeup per second. Run each due job
    // once and skip missed periods, even after a long freeze. Allow 1 ms for
    // timer rounding so a slightly early tick doesn't cost another 250 ms.
    const at = now() + 1;
    for (const job of [...jobs]) {
      if (!jobs.has(job) || at < job.due) continue;
      job.due += (1 + Math.floor((at - job.due) / job.period)) * job.period;
      try {
        job.run();
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }
  /**
   * Runs `run` every `ms` milliseconds (rounded to whole ticks), first after one period, like setInterval.
   * @param {number} ms
   * @param {() => void} run
   * @returns {() => void} stops the job
   */
  function every(ms, run) {
    const period = Math.max(1, Math.round(ms / TICK_MS)) * TICK_MS;
    const job = { period, due: now() + period, run };
    jobs.add(job);
    timer ??= set(tick, TICK_MS);
    return () => {
      jobs.delete(job);
      if (!jobs.size && timer !== undefined) {
        clear(timer);
        timer = undefined;
      }
    };
  }
  return { every, tick };
}
