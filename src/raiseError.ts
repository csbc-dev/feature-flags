/**
 * Errors whose `message` this package wrote itself, with nothing in it that
 * came from an SDK, a custom provider or the host. Only these messages are
 * published to the browser as they are; see `_toErrorInfo` in
 * `core/FlagsCore.ts`.
 */
const _ownErrors = new WeakSet<Error>();

/**
 * What the browser is told about a failure this package did not word itself.
 */
export const PROVIDER_FAILURE_MESSAGE =
  "[@csbc-dev/feature-flags] the feature-flag provider failed. The server has the details.";

/**
 * Mark `err` as one of ours. Never mark an error whose message repeats
 * something caught (an SDK message carries upstream URLs, file paths and
 * worse): keep that on `cause`, which stays on the server.
 */
export function markOwnError<E extends Error>(err: E): E {
  _ownErrors.add(err);
  return err;
}

/** Whether `err` was marked by {@link markOwnError}. */
export function isOwnError(err: Error): boolean {
  return _ownErrors.has(err);
}

/**
 * Throw an `Error` with this package's prefix. `message` is public text: a
 * provider failure raised here reaches the browser word for word, so put a
 * caught error in `cause` instead of quoting it.
 */
export function raiseError(message: string, cause?: unknown): never {
  const err = markOwnError(new Error(`[@csbc-dev/feature-flags] ${message}`));
  // Defined by hand: the `cause` option of the constructor is newer than the
  // language level this package compiles against.
  if (cause !== undefined) {
    Object.defineProperty(err, "cause", { value: cause, configurable: true, writable: true });
  }
  throw err;
}
