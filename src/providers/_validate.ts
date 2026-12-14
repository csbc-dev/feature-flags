import { raiseError } from "../raiseError.js";

/**
 * Longest delay a timer accepts, in ms. Node and browsers keep the delay in
 * a signed 32-bit integer and turn anything above it into 1 ms, so an
 * interval meant as "practically never" would fire continuously.
 */
export const MAX_TIMER_MS = 2_147_483_647;

/** {@link MAX_TIMER_MS} for options given in whole seconds. */
export const MAX_TIMER_SECONDS = 2_147_483;

/**
 * Reject NaN / Infinity / negative values, and values above `max`, for
 * numeric provider options.
 *
 * Shared across {@link FlagsmithProvider}, {@link UnleashProvider},
 * {@link LaunchDarklyProvider} so the rejection message is uniform across
 * providers — only the `provider` label changes.
 */
export function assertFiniteNonNegative(provider: string, name: string, value: number, max: number): void {
  if (!Number.isFinite(value) || value < 0) {
    raiseError(
      `${provider}: \`${name}\` must be a finite non-negative number; got ${String(value)}.`,
    );
  }
  _assertAtMost(provider, name, value, max);
}

/**
 * Strict-positive variant — used where `0` does not mean what it looks
 * like: "no timeout" in some SDK versions, "never fetch, not even once" for
 * Unleash's `refreshInterval`.
 */
export function assertFinitePositive(provider: string, name: string, value: number, max: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    raiseError(
      `${provider}: \`${name}\` must be a finite positive number; got ${String(value)}.`,
    );
  }
  _assertAtMost(provider, name, value, max);
}

function _assertAtMost(provider: string, name: string, value: number, max: number): void {
  if (value > max) {
    raiseError(
      `${provider}: \`${name}\` must be at most ${max}; got ${String(value)}. A longer delay overflows the timer, which would then fire continuously.`,
    );
  }
}
