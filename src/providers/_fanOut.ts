import type { FlagMap, FlagSubscriptionHealth } from "../types.js";
import { stableStringify } from "./_identityKey.js";

/**
 * One entry per `subscribe()` call. Wrapping each subscription in a fresh
 * object keeps duplicate `onChange` references as independent logical
 * subscriptions — `subscribe(id, fn); subscribe(id, fn)` yields two distinct
 * unsubscribes that disable one subscription each.
 */
export interface SubscriberEntry {
  onChange: (next: FlagMap) => void;
  onHealth: FlagSubscriptionHealth | undefined;
  /**
   * Serialized form of the last map THIS subscriber is known to hold: the
   * `initial` it subscribed with, then whatever was delivered to it. Kept
   * per subscriber, not per bucket: two sessions of the same user can hold
   * different maps (one just called `reload()`, or one connected while a
   * flag was briefly flipped), and a shared baseline would read "no change"
   * for both and leave one of them on the old map until the flag changes
   * again.
   */
  last: string;
}

/** Matches no serialized map, so the first delivery always fires. */
const NO_BASELINE = "";

export function createSubscriber(
  onChange: (next: FlagMap) => void,
  initial: FlagMap | undefined,
  onHealth: FlagSubscriptionHealth | undefined,
): SubscriberEntry {
  return { onChange, onHealth, last: initial === undefined ? NO_BASELINE : stableStringify(initial) };
}

/**
 * Hand `next` to every subscriber that does not already hold it.
 *
 * The set is copied before the loop: a handler may unsubscribe
 * synchronously, and every subscriber present at this tick should still see
 * it. Each handler is isolated — a throw from one must not cost the others
 * the update.
 */
export function deliver(provider: string, subscribers: Iterable<SubscriberEntry>, next: FlagMap): void {
  const serialized = stableStringify(next);
  for (const entry of Array.from(subscribers)) {
    if (entry.last === serialized) continue;
    entry.last = serialized;
    try {
      entry.onChange(next);
    } catch (err) {
      console.warn(
        `[@csbc-dev/feature-flags] ${provider}: a subscriber's onChange threw during fan-out and was isolated.`,
        err,
      );
    }
  }
}

/**
 * Tell every subscriber that background updates stopped working (`failure`)
 * or work again (`null`). Isolated like {@link deliver}.
 */
export function reportHealth(
  provider: string,
  subscribers: Iterable<SubscriberEntry>,
  failure: unknown,
): void {
  for (const entry of Array.from(subscribers)) {
    try {
      entry.onHealth?.(failure);
    } catch (err) {
      console.warn(
        `[@csbc-dev/feature-flags] ${provider}: a subscriber's onHealth threw and was isolated.`,
        err,
      );
    }
  }
}
