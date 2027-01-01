/**
 * How long ago something was, for what the app does again only after minutes or hours. Neither of the two clocks will do
 * alone: somebody, or the system, may set the computer's meanwhile, and one set back would stretch the wait by as much;
 * `performance.now()` goes on whatever happens to that one, but stands still while a computer sleeps (on Linux). So the
 * one that says more counts: such a wait may end early, never late. A wait of seconds uses `performance.now()` itself.
 */
export type Moment = { readonly own: number; readonly clock: number };

/** Longer ago than any wait. */
export const NEVER: Moment = { own: Number.NEGATIVE_INFINITY, clock: Number.NEGATIVE_INFINITY };

export const thisMoment = (): Moment => ({ own: performance.now(), clock: Date.now() });

export const msSince = (moment: Moment): number => Math.max(performance.now() - moment.own, Date.now() - moment.clock);
