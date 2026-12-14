import { isOwnError, markOwnError, PROVIDER_FAILURE_MESSAGE, raiseError } from "../raiseError.js";
import { deepCloneAndFreeze } from "../freeze.js";
import { identityKey } from "../providers/_identityKey.js";
import { EMPTY_FLAGS, FLAGS_WC_BINDABLE } from "../wcBindable.js";
import type {
  FlagIdentity,
  FlagMap,
  FlagProvider,
  FlagsCoreOptions,
  FlagsErrorInfo,
  FlagUnsubscribe,
  IWcBindable,
  UserContextLike,
} from "../types.js";

/**
 * Delay before the first retry of a failed identify, and the ceiling the
 * doubling stops at. Each delay is drawn from the upper half of its window,
 * so the sessions an outage failed together do not come back together.
 */
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;

/**
 * Default `maxFlagsBytes`: the 1 MiB `@wc-bindable/remote`'s client
 * transport accepts per frame, less room for the rest of the `sync` message
 * the map travels in.
 */
const DEFAULT_MAX_FLAGS_BYTES = 1_048_576 - 4_096;

/**
 * Server-side feature flag Core.
 *
 * Runs in any JavaScript runtime (Node, Deno, Bun, Cloudflare Workers).
 * Talks to the underlying flag service through a pluggable
 * {@link FlagProvider}. Exposes a minimal bindable surface whose only
 * observable property is the full flag map — individual flags are
 * addressed through dotted-path access (`values.flags.<key>`).
 *
 * Lifecycle:
 *
 * 1. Construction captures the provider and optional `userContext`.
 * 2. If `userContext` is present, the Core identifies with it in the next
 *    microtask — after the code that constructed it has attached its
 *    listeners or started an identify of its own. Nothing else starts it:
 *    `<feature-flags>` only observes, and the auth layer does not know
 *    this method exists.
 * 3. `identify()` / `reload()` publish a new `flags` snapshot on
 *    completion. Provider-push updates flow through `subscribe` and
 *    publish the same way.
 * 4. An identify that fails is retried with a growing delay until it
 *    succeeds, another identify replaces it, or the Core is disposed.
 * 5. `dispose()` ends the subscription and the retries. The provider is
 *    not the Core's to dispose; it usually serves other connections.
 *
 * Every state write dispatches an event, and a listener may call back into
 * the Core (or dispose it) before the write returns. Each step of an
 * identify / reload therefore checks that its generation is still the
 * current one before it writes again.
 */
export class FlagsCore extends EventTarget {
  // Shared with `<feature-flags>` (the Shell) — see `wcBindable.ts`.
  // The Core and Shell are two ends of one protocol; defining the
  // descriptor in one place prevents silent drift.
  static wcBindable: IWcBindable = FLAGS_WC_BINDABLE;

  private _target: EventTarget;
  private _provider: FlagProvider;
  private _userContext: UserContextLike | null;

  private _flags: FlagMap = EMPTY_FLAGS;
  private _identified = false;
  private _loading = false;
  private _error: FlagsErrorInfo | null = null;
  // The exception behind `_error`, before `_toErrorInfo` reduced it for
  // the wire: the provider's own `Error` (class, `stack`, `cause`, extra
  // fields), or the `Error` `_toError` built for a non-`Error` throw.
  // In-process only — see `originalError`. Written only by `_setError`,
  // so it is `null` exactly when `_error` is.
  private _errorSource: Error | null = null;

  private _allowIdentify: boolean | undefined;
  private _maxFlagsBytes: number;

  private _currentIdentity: FlagIdentity | null = null;
  private _unsubscribeProvider: FlagUnsubscribe | null = null;
  // Whether the provider accepted a subscription for the current identity.
  // Not the same as `_unsubscribeProvider !== null`: a custom provider may
  // subscribe and hand back nothing usable.
  private _subscribed = false;
  private _disposed = false;

  // Monotonic counter bumped on every identity transition or dispose.
  // Guards async results from superseded identify() / reload() calls
  // against overwriting state owned by a newer identity.
  private _generation = 0;

  // The identify in flight for `_currentIdentity`. ensureIdentified() and a
  // reload() that finds nothing committed yet join it instead of racing a
  // second provider call against it.
  private _pendingIdentify: Promise<void> | null = null;

  private _retryTimer: ReturnType<typeof setTimeout> | null = null;

  // The failure the provider last reported through `onHealth`, so that
  // "works again" clears that one and not an unrelated reload failure.
  private _healthError: Error | null = null;

  constructor(options: FlagsCoreOptions) {
    super();
    if (!options || !options.provider) {
      raiseError("FlagsCore: `provider` is required.");
    }
    // Strict: a truthy `"false"` must not open what the option is there to
    // keep closed.
    if (options.allowIdentify !== undefined && typeof options.allowIdentify !== "boolean") {
      raiseError("FlagsCore: `allowIdentify` must be a boolean.");
    }
    const maxFlagsBytes = options.maxFlagsBytes ?? DEFAULT_MAX_FLAGS_BYTES;
    if (typeof maxFlagsBytes !== "number" || !(maxFlagsBytes > 0)) {
      raiseError("FlagsCore: `maxFlagsBytes` must be a positive number or Infinity.");
    }
    if (options.userContext) _assertUserContext("FlagsCore", options.userContext);
    this._target = options.target ?? this;
    this._provider = options.provider;
    this._userContext = options.userContext ?? null;
    this._allowIdentify = options.allowIdentify;
    this._maxFlagsBytes = maxFlagsBytes;

    if (this._userContext) {
      queueMicrotask(() => {
        // Already disposed, or the host started an identify itself.
        if (this._generation > 0) return;
        void this.ensureIdentified();
      });
    }
  }

  // --- Bindable properties --------------------------------------------------

  /**
   * Current flag map. Frozen snapshot; never mutated in place. A change
   * yields a new object reference so reactive frameworks that rely on
   * reference equality detect the update honestly.
   */
  get flags(): FlagMap {
    return this._flags;
  }

  get identified(): boolean {
    return this._identified;
  }

  get loading(): boolean {
    return this._loading;
  }

  /**
   * Last provider failure, or `null`. Cleared by the next attempt, or by
   * an update the provider pushes after it. A frozen, JSON-safe
   * {@link FlagsErrorInfo} — not an `Error` instance — because this
   * property crosses the remote wire; see `_toErrorInfo`.
   * `<feature-flags>` re-hydrates it into an `Error` on the browser side.
   * Server code that needs the exception itself reads `originalError`.
   */
  get error(): FlagsErrorInfo | null {
    return this._error;
  }

  /**
   * The exception behind `error`, as the Core caught it — for server-side
   * logging and monitoring. It is the provider's own `Error` instance, with
   * its class, `stack`, `cause` and any extra fields intact; for a failure
   * that was not an `Error` (a provider that throws a string, …), it is an
   * `Error` named `"Error"` whose message is `String(thrown)`, or
   * `"unserializable error value"` when `String(thrown)` itself throws — see
   * `_toError`. `null` exactly when `error` is `null`.
   *
   * It is set before the Core dispatches `feature-flags:error`, so a
   * listener on the Core (or on the `target` it was constructed with) can
   * read it:
   *
   * ```ts
   * core.addEventListener("feature-flags:error", () => {
   *   if (core.originalError) log.error(core.originalError);
   * });
   * ```
   *
   * This is the only way to see it in a remote setup: provider failures
   * (`identify` / `subscribe` / `reload`) are published on `error`, not
   * thrown, and `error` carries the provider's own text only when this
   * package wrote it (see `_toErrorInfo`). Precondition violations (an
   * invalid `userId`, a refused `identify()`, use after `dispose`) reject
   * without touching `error` and do not appear here; nor does the failure
   * of a superseded identify / reload, which is discarded.
   *
   * Deliberately NOT a declared `wcBindable` property (and must never
   * become one): `RemoteShellProxy` reads, forwards and accepts only the
   * declared names, so this value never reaches a `sync`, an `update` or a
   * command reply, and the browser keeps receiving the plain
   * {@link FlagsErrorInfo}. Returned as-is, not copied — it is the
   * exception object itself.
   */
  get originalError(): Error | null {
    return this._errorSource;
  }

  // --- Commands -------------------------------------------------------------

  /**
   * Replace the identity and load its flag snapshot. Resolves once the
   * attempt has settled, whether it succeeded or not: a provider failure is
   * published on `error`, not rejected.
   *
   * Rejects, without touching any state, when the Core is disposed, when
   * `userId` is not a non-empty string, when `attrs` is not an object, and
   * — `code: "FLAGS_IDENTIFY_NOT_ALLOWED"` — when the identity comes from a
   * user context and `allowIdentify` was not set. This is a declared
   * command, so the caller may be any connected browser; server code with a
   * new identity calls `updateUserContext()`.
   */
  async identify(userId: string, attrs?: Record<string, unknown>): Promise<void> {
    if (this._disposed) raiseError("FlagsCore: instance has been disposed.");
    if (!(this._allowIdentify ?? this._userContext === null)) throw _identifyRefused();
    _assertUserId("FlagsCore.identify: `userId`", userId);
    await this._startIdentify({ userId, attrs: _copyAttrs(attrs) });
  }

  /**
   * Reload the current identity's flag snapshot, bypassing any
   * provider-side cache. No-op if the Core has never been identified.
   */
  async reload(): Promise<void> {
    if (this._disposed) raiseError("FlagsCore: instance has been disposed.");

    // `_currentIdentity` is the authoritative record of "what identity are
    // we currently trying to run for". It is set at the start of every
    // identify cycle and is preserved across a failed one, so that a reload
    // retries the identity that failed instead of falling back to the one
    // `_userContext` describes.
    const identity = this._currentIdentity;
    if (!identity || !this._identified) {
      // Nothing is committed for the current identity: reload must not
      // publish flags for it without an identify cycle. Join the running
      // one, retry a failed one now, or start the auto-identify. Without a
      // `_userContext` either this is a silent no-op — callers that need a
      // hard failure can gate on `identified`.
      await this.ensureIdentified();
      return;
    }

    // NOTE on ordering: reload() deliberately does NOT bump
    // `_generation`. It runs *for the current identity*, not a new
    // one — bumping the generation would silently invalidate the
    // live `subscribe()` callback installed by `_runIdentify` (which
    // captured the pre-reload generation), permanently muting push
    // updates for an identity that was never replaced. So a
    // provider-push that interleaves with an in-flight reload()
    // shares this generation and is NOT dropped. The two can race
    // on `_publishFlags` order, but this is intentionally tolerated:
    // whichever lands last differs from the other by at most one
    // upstream tick, and the next push (or an explicit reload)
    // reconverges. The generation guard's job is to fence *superseded
    // identities*, not to serialize two refreshes of the same one.
    const myGen = this._generation;
    this._setError(null);
    if (this._generation !== myGen) return;
    this._setLoading(true);
    if (this._generation !== myGen) return;
    // The provider call itself is in the try so a synchronous throw is
    // caught by the same path as an async rejection. `_publishFlags` stays
    // inside it too: a map it rejects is a failed reload, published on
    // `error` with the committed map kept.
    try {
      const next = await this._provider.reload(identity);
      if (this._generation !== myGen) return;
      this._publishFlags(next);
      if (this._generation !== myGen) return;
      // A subscribe that failed after the identify left this identity
      // without updates. The error it published is gone by now, so this is
      // the last chance to notice.
      if (!this._subscribed) this._subscribe(identity, next, myGen);
    } catch (err) {
      if (this._generation !== myGen) return;
      this._setError(_toError(err));
    } finally {
      if (this._generation === myGen) this._setLoading(false);
    }
  }

  /**
   * Wait for the first snapshot. The constructor already starts the
   * identify when there is a `userContext`; this joins it. Concurrent
   * callers share one provider call. If the last attempt failed, it is made
   * again now instead of at the next scheduled retry.
   */
  async ensureIdentified(): Promise<void> {
    if (this._disposed || this._identified) return;
    if (this._pendingIdentify) return this._pendingIdentify;
    const identity = this._currentIdentity ?? (this._userContext && _buildIdentity(this._userContext));
    if (identity) await this._startIdentify(identity);
  }

  /**
   * Propagate a refreshed `UserContext`. Re-identifies if `sub` or any
   * targeting-relevant trait has changed, or if the Core currently runs for
   * another identity than the previous context described; otherwise no-ops.
   *
   * NOT part of the `wcBindable` surface: this is a server-side host
   * API, not a client-invokable command. The canonical caller is
   * `@csbc-dev/auth0`'s `onTokenRefresh` hook — see the README
   * composition examples (`onTokenRefresh: (core, user) =>
   * (core as FlagsCore).updateUserContext(user)`). The auth gate owns
   * the token lifecycle and pushes refreshed claims here.
   */
  async updateUserContext(user: UserContextLike): Promise<void> {
    if (this._disposed) return;
    _assertUserContext("FlagsCore.updateUserContext", user);
    const prev = this._userContext;
    this._userContext = user;

    // A change in `raw` alone (non-RBAC claims) doesn't warrant a
    // re-identify — the provider's attrs surface only carries the
    // structured RBAC / profile fields.
    //
    // The current identity is compared whole, attributes included, not by
    // user id: where `allowIdentify` lets identify() override the context,
    // an override that kept the id and changed only the traits
    // (`identify(sub, { roles: ["admin"] })`) would otherwise outlive every
    // token refresh.
    if (
      prev &&
      this._currentIdentity &&
      identityKey(this._currentIdentity) === identityKey(_buildIdentity(prev)) &&
      prev.sub === user.sub &&
      prev.email === user.email &&
      prev.name === user.name &&
      _sameStringSet(prev.permissions ?? [], user.permissions ?? []) &&
      _sameStringSet(prev.roles ?? [], user.roles ?? []) &&
      prev.orgId === user.orgId
    ) {
      return;
    }

    await this._startIdentify(_buildIdentity(user));
  }

  /**
   * End this Core: its subscription, its retries, and the effect of any
   * provider call still in flight. Call it when the connection it served
   * closes — nothing else does, and the provider keeps refreshing the
   * identity until then.
   *
   * The provider itself is left alone. It is shared by every Core built on
   * it; whoever constructed it disposes it when the last one is gone.
   *
   * Afterwards `identify()` / `reload()` reject. `flags` retains its last
   * value so an already-bound client does not see its state wiped.
   */
  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;
    this._generation++;
    this._pendingIdentify = null;
    this._cancelRetry();
    // Without waiting for calls in flight: the generation already discards
    // their results, and one that never answers must not keep the
    // subscription alive.
    this._unsubscribe();
    this._setLoading(false);
  }

  // --- Private --------------------------------------------------------------

  private _startIdentify(identity: FlagIdentity): Promise<void> {
    const myGen = ++this._generation;
    const run = this._runIdentify(identity, myGen);
    // A listener may have started a newer one (or disposed the Core) while
    // `_runIdentify` was dispatching; `_pendingIdentify` is theirs then.
    if (this._generation === myGen) {
      this._pendingIdentify = run;
      const done = (): void => {
        if (this._pendingIdentify === run) this._pendingIdentify = null;
      };
      run.then(done, done);
    }
    return run;
  }

  /**
   * One identify cycle. `myGen` was taken by the caller, so any still-running
   * prior identify / reload observes a mismatched generation on resume.
   */
  private async _runIdentify(identity: FlagIdentity, myGen: number): Promise<void> {
    // Tear down the previous subscription immediately. A provider that
    // keeps open SSE / polling per-identity would otherwise leak one
    // subscription per identify() call.
    this._cancelRetry();
    this._unsubscribe();

    const previous = this._currentIdentity;
    this._currentIdentity = identity;
    // `identified === true` means `flags` are the current identity's. They
    // stay on screen while the next one is evaluated, so say that they are
    // not its own. The same identity evaluated again keeps it.
    if (previous && identityKey(previous) !== identityKey(identity)) {
      this._setIdentified(false);
      if (this._generation !== myGen) return;
    }
    this._setError(null);
    if (this._generation !== myGen) return;
    this._setLoading(true);
    if (this._generation !== myGen) return;

    let initial: FlagMap;
    // The provider call itself is in the try so a synchronous throw is
    // caught here rather than escaping with `loading=true` left on. The
    // publish of its result belongs in the try as well, as in `reload()`:
    // `_publishFlags` throws when the map is not an object of flags or
    // cannot be enumerated at all (see `deepCloneAndFreeze`), and outside
    // the try that rejected `identify()` with `loading=true` and `error`
    // unset.
    try {
      initial = await this._provider.identify(identity);
      if (this._generation !== myGen) return;
      this._publishFlags(initial);
    } catch (err) {
      if (this._generation !== myGen) return;
      // The identify cycle for `identity` did NOT commit a flag map.
      // We already tore down the previous identity's subscription and
      // reassigned `_currentIdentity`, so the *old* `_flags` no longer
      // correspond to `_currentIdentity`. Reset the bindable surface so
      // consumers see: `flags === {}`, `identified === false`, `error`
      // describing `err`. `_currentIdentity` stays set to the failed target
      // for the retry and for `reload()`.
      //
      // A map the provider resolved but `_publishFlags` could not read
      // lands here too, before it changed any state: nothing was
      // committed for `identity`, exactly as if the provider had
      // rejected — so the same reset, and no subscription.
      this._publishFlags(EMPTY_FLAGS);
      if (this._generation !== myGen) return;
      this._setIdentified(false);
      if (this._generation !== myGen) return;
      this._setError(_toError(err));
      if (this._generation !== myGen) return;
      this._setLoading(false);
      if (this._generation !== myGen) return;
      this._scheduleRetry(identity, myGen, 1);
      return;
    }
    this._commit(identity, initial, myGen);
  }

  /**
   * Finish an identify cycle whose map has just been published.
   *
   * The subscription comes last so there is a well-defined ordering:
   * consumers see `identified=true` with a flag map that is guaranteed to be
   * at least as fresh as the subscribe-time snapshot.
   */
  private _commit(identity: FlagIdentity, initial: FlagMap, myGen: number): void {
    if (this._generation !== myGen) return;
    this._setError(null);
    if (this._generation !== myGen) return;
    this._setIdentified(true);
    if (this._generation !== myGen) return;
    this._setLoading(false);
    if (this._generation !== myGen) return;
    this._subscribe(identity, initial, myGen);
  }

  /**
   * Try a failed identify again after a delay that doubles with every
   * attempt. There is no attempt limit: an outage has no length to bet on,
   * and a Core that gave up would leave its session without flags until the
   * user reconnects. What ends it is success, another identify, or
   * `dispose()`.
   */
  private _scheduleRetry(identity: FlagIdentity, myGen: number, attempt: number): void {
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
    const timer = setTimeout(() => {
      this._retryTimer = null;
      void this._retryIdentify(identity, myGen, attempt);
    }, ceiling * (0.5 + Math.random() / 2));
    // Node-specific: do not keep the process alive for a retry.
    const t = timer as unknown as { unref?: () => void };
    /* v8 ignore start -- `unref` is missing only on non-Node timer backends */
    if (typeof t.unref === "function") t.unref();
    /* v8 ignore stop */
    this._retryTimer = timer;
  }

  /**
   * A background attempt: `loading` and `error` are left as the failure set
   * them, so a UI bound to them does not blink on every try. `error` is
   * published again only when the failure reads differently.
   */
  private async _retryIdentify(identity: FlagIdentity, myGen: number, attempt: number): Promise<void> {
    let initial: FlagMap;
    try {
      initial = await this._provider.identify(identity);
      if (this._generation !== myGen) return;
      this._publishFlags(initial);
    } catch (err) {
      if (this._generation !== myGen) return;
      const failure = _toError(err);
      if (!_sameFailure(this._errorSource, failure)) {
        this._setError(failure);
        if (this._generation !== myGen) return;
      }
      this._scheduleRetry(identity, myGen, attempt + 1);
      return;
    }
    this._commit(identity, initial, myGen);
  }

  private _cancelRetry(): void {
    if (this._retryTimer === null) return;
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
  }

  /**
   * Subscribe to the provider's updates for `identity`. `initial` is passed
   * as the baseline so the provider stays silent when its first internal
   * tick returns the data the client already has.
   */
  private _subscribe(identity: FlagIdentity, initial: FlagMap, myGen: number): void {
    let unsubscribe: FlagUnsubscribe;
    try {
      unsubscribe = this._provider.subscribe(
        identity,
        (next) => this._onPush(next, myGen),
        initial,
        (failure) => this._onHealth(failure, myGen),
      );
    } catch (err) {
      // Subscription failure is non-fatal: the snapshot is already
      // installed; we surface the error, and the next `reload()` tries to
      // subscribe again.
      if (this._generation === myGen) this._setError(_toError(err));
      return;
    }
    // The provider called back synchronously and the listener moved on to
    // another identity (or disposed the Core): this subscription is nobody's.
    if (this._generation !== myGen) {
      _callQuietly(unsubscribe);
      return;
    }
    this._unsubscribeProvider = unsubscribe;
    this._subscribed = true;
  }

  private _unsubscribe(): void {
    const unsubscribe = this._unsubscribeProvider;
    this._unsubscribeProvider = null;
    this._subscribed = false;
    this._healthError = null;
    if (unsubscribe) _callQuietly(unsubscribe);
  }

  private _onPush(next: FlagMap, myGen: number): void {
    if (this._generation !== myGen) return;
    // A pushed map that is not an object of flags or cannot be
    // enumerated is a provider failure like a `subscribe` throw:
    // published on `error`, with the last committed map kept. Thrown,
    // it would only reach the provider's fan-out, which isolates and
    // logs it — the update lost and nothing on `error`.
    try {
      this._publishFlags(next);
    } catch (err) {
      // A trap inside `next` may have re-identified before throwing;
      // the failure then belongs to the superseded identity.
      if (this._generation === myGen) this._setError(_toError(err));
      return;
    }
    if (this._generation !== myGen) return;
    // The newest map is on screen, so an earlier failure is over.
    this._setError(null);
  }

  private _onHealth(failure: unknown, myGen: number): void {
    if (this._generation !== myGen) return;
    if (failure === null || failure === undefined) {
      const reported = this._healthError;
      this._healthError = null;
      if (reported !== null && this._errorSource === reported) this._setError(null);
      return;
    }
    this._healthError = _toError(failure);
    this._setError(this._healthError);
  }

  /**
   * Publish a provider's map as the new `flags` snapshot. Throws — before
   * touching any state — when `next` is not an object of flags (a string,
   * an array, `null`, a built-in such as a `Map` / `Date` / `Promise`, …)
   * or cannot be enumerated at all (see
   * `deepCloneAndFreeze`; an entry that merely cannot be read, or that
   * nests deeper than the remote wire carries, is dropped — and logged —
   * there instead), or when its JSON form is larger than `maxFlagsBytes`.
   * Every caller with a provider's map runs this inside the `try` of the
   * identify / reload / push that delivered it, so that throw is published
   * on `error` as that operation's failure.
   */
  private _publishFlags(next: FlagMap): void {
    // Deep-clone-and-freeze every level. A shallow freeze would leave
    // object-shaped flag values (`{ enabled, value }` / JSON flags)
    // mutable to consumers and would share references back into the
    // Provider's rule definitions — violating the "Frozen snapshot;
    // never mutated in place" contract on `flags` and risking source
    // contamination from consumer-side writes. See `freeze.ts`.
    const snapshot = deepCloneAndFreeze(next);
    _assertFits(snapshot, this._maxFlagsBytes);
    this._flags = snapshot;
    this._target.dispatchEvent(new CustomEvent("feature-flags:flags-changed", {
      detail: snapshot,
      bubbles: true,
    }));
  }

  private _setIdentified(value: boolean): void {
    if (this._identified === value) return;
    this._identified = value;
    this._target.dispatchEvent(new CustomEvent("feature-flags:identified-changed", {
      detail: value,
      bubbles: true,
    }));
  }

  private _setLoading(value: boolean): void {
    if (this._loading === value) return;
    this._loading = value;
    this._target.dispatchEvent(new CustomEvent("feature-flags:loading-changed", {
      detail: value,
      bubbles: true,
    }));
  }

  /**
   * The one writer of `error` and `originalError`. Takes the failure
   * already normalized to an `Error` by `_toError` (or `null` to clear),
   * keeps it as `originalError`, and publishes its `_toErrorInfo`
   * reduction as `error`. Never pass a raw caught value: `null` here means
   * "clear", so a provider that throws `null` must go through `_toError`
   * (which turns it into `Error("null")`) like any other failure.
   */
  private _setError(source: Error | null): void {
    // Dedupe only the null → null case. A non-null error is always
    // re-dispatched — a successive distinct failure must stay
    // observable even when it happens to === the previous by
    // reference (pathological, but test frameworks do assert on it).
    if (source === null && this._error === null) return;
    // Both slots are written together (the reduction first, so they cannot
    // part ways) and before the dispatch, so a listener on the Core reads
    // the `originalError` that goes with this event's `detail`.
    const info = source === null ? null : _toErrorInfo(source);
    this._errorSource = source;
    this._error = info;
    this._target.dispatchEvent(new CustomEvent("feature-flags:error", {
      detail: this._error,
      bubbles: true,
    }));
  }
}

/**
 * Message of the `originalError` that stands in for a thrown value
 * `String()` rejects (see `_toError`). The same text
 * `@csbc-dev/ami-voice` uses for its own hostile-value fallback.
 */
const UNSERIALIZABLE_ERROR_MESSAGE = "unserializable error value";

/**
 * Normalize a caught provider failure to the `Error` kept as
 * `originalError` (and reduced by `_toErrorInfo` for `error`).
 *
 * An `Error` is returned as the same instance — class, `stack`, `cause`
 * and extra fields untouched. Anything else becomes
 * `new Error(String(err))`: name `"Error"`, message the string form. `String(err)`
 * is passed explicitly so that `throw undefined` still reads `"undefined"`
 * (`new Error(undefined)` would leave the message empty). As in
 * `@csbc-dev/s3-uploader`'s `toError`, the thrown value is not attached
 * as `cause`. (Unlike it, a plain object with a `message` is not mined
 * for `name` / `message`.)
 *
 * Never throws: it runs inside the Core's `catch` blocks, and a throw
 * there would escape the "publish to `error`, never reject" path with
 * `error` unset (and, in `identify`, `loading` stuck at `true`). A value
 * `String()` rejects — `Object.create(null)`, a throwing `toString` /
 * `Symbol.toPrimitive`, an object that converts to a symbol — or one
 * `instanceof` cannot inspect (a revoked `Proxy`) becomes
 * `new Error("unserializable error value")`. (A bare symbol is fine:
 * `String(Symbol("x"))` is `"Symbol(x)"`.)
 */
function _toError(err: unknown): Error {
  try {
    return err instanceof Error ? err : new Error(String(err));
  } catch {
    return new Error(UNSERIALIZABLE_ERROR_MESSAGE);
  }
}

/**
 * Reduce a caught provider failure (normalized by `_toError`) to the
 * JSON-safe {@link FlagsErrorInfo} published on `error` (both the getter
 * and the event `detail`).
 *
 * Why not publish the `Error` itself: `error` is a bindable property,
 * and `@wc-bindable/remote` (0.10+) only carries JSON values. An `Error`
 * instance is not one, so the remote shell would drop every `update` for
 * it and list it in `getterFailures` on `sync` (which reads `core.error`
 * directly — a declaration `getter` could not fix that, and the
 * declaration is shared with the Shell anyway). The browser would see the
 * flag map reset to `{}` with `error` still `null`, silently breaking the
 * "bind the error state" contract. (Before 0.10 the wire coerced it
 * through `JSON.stringify` to `{}`, which lost the message instead.)
 *
 * Kept: `name` and a string `code` — what `<feature-flags>` restores and a
 * UI can branch on. `message` only when this package wrote it
 * (`isOwnError`): an SDK's text names what it talked to —
 * `request to http://unleash.internal/api/client/features failed`, a file
 * path on the server, credentials that were part of a URL — and this object
 * goes to every connected browser. Anything else reads
 * `PROVIDER_FAILURE_MESSAGE`; a custom provider that wants the browser to
 * tell its failures apart sets a `code`. The original text, `stack`,
 * `cause` and any other field stay in-process on `originalError`.
 *
 * Never throws, for the same reason as `_toError` (it runs inside
 * `_setError`, called from the Core's `catch` blocks). A provider's own
 * `Error` can still carry a `name` that `String()` rejects, or a `name` /
 * `code` getter that throws; such an error is published under the plain name
 * `"Error"`, while `originalError` keeps the instance itself.
 */
function _toErrorInfo(err: Error): FlagsErrorInfo {
  const message = isOwnError(err) ? err.message : PROVIDER_FAILURE_MESSAGE;
  let info: { name: string; message: string; code?: string };
  try {
    info = { name: String(err.name), message };
    // Only a string `code` is kept (omitted otherwise, never `undefined`):
    // that is the discriminator shape Node system errors use, and the one
    // the remote error envelope forwards.
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") info.code = code;
  } catch {
    info = { name: "Error", message };
  }
  return Object.freeze(info);
}

/**
 * Whether two failures read the same, so that a retry that fails the same
 * way is not announced again on every attempt.
 */
function _sameFailure(a: Error | null, b: Error): boolean {
  try {
    return a !== null && String(a.name) === String(b.name) && String(a.message) === String(b.message);
  } catch {
    return false;
  }
}

/** A refusal the caller can tell from other rejections by its `code`, also across the wire. */
function _identifyRefused(): Error {
  return markOwnError(Object.assign(
    new Error(
      "[@csbc-dev/feature-flags] FlagsCore.identify: this Core's identity comes from its user context. Construct it with `allowIdentify: true` to let identify() replace it.",
    ),
    { code: "FLAGS_IDENTIFY_NOT_ALLOWED" },
  ));
}

/** Run a subscriber cleanup the Core did not write. Its errors are non-fatal. */
function _callQuietly(unsubscribe: FlagUnsubscribe): void {
  try {
    unsubscribe();
  } catch {
    // ignore
  }
}

function _assertUserId(where: string, userId: unknown): void {
  // `identify` can be invoked from a browser with any JSON value.
  if (typeof userId !== "string" || userId.length === 0) {
    raiseError(`${where} is required and must be a non-empty string.`);
  }
}

function _assertUserContext(where: string, user: UserContextLike): void {
  _assertUserId(`${where}: \`userContext.sub\``, user?.sub);
  for (const name of ["permissions", "roles"] as const) {
    // A string would be taken apart into its letters further down.
    if (user[name] !== undefined && !Array.isArray(user[name])) {
      raiseError(`${where}: \`userContext.${name}\` must be an array of strings.`);
    }
  }
}

/**
 * Throw when the JSON form of `snapshot` is larger than `limit` bytes.
 * Nothing further down would say so: the client transport drops the frame,
 * the browser keeps the map it had, and both sides carry on.
 */
function _assertFits(snapshot: FlagMap, limit: number): void {
  if (limit === Infinity) return;
  const json = JSON.stringify(snapshot);
  // A UTF-16 unit is at most 3 bytes of UTF-8; only a map that could be over
  // the limit is worth encoding.
  if (json.length * 3 <= limit) return;
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > limit) {
    throw markOwnError(new RangeError(
      `[@csbc-dev/feature-flags] the flag map is ${bytes} bytes of JSON, over the limit of ${limit} (\`maxFlagsBytes\`). Narrow it with the provider's flag filter.`,
    ));
  }
}

/**
 * The caller's `attrs` as the Core keeps them: a deep copy without
 * `undefined` entries. The Core evaluates the same identity again on every
 * reload and update, so an array the caller goes on mutating (`roles.push`)
 * must not change who the flags are for. Only arrays and plain objects are
 * copied; a `Date` or a class instance is passed on as it is, for the
 * provider to judge.
 */
function _copyAttrs(attrs: unknown): Record<string, unknown> | undefined {
  if (attrs === undefined || attrs === null) return undefined;
  if (Object.prototype.toString.call(attrs) !== "[object Object]") {
    raiseError("FlagsCore.identify: `attrs` must be an object of attributes.");
  }
  return _copyEntries(attrs as object, new Map());
}

function _copyEntries(from: object, copies: Map<object, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  copies.set(from, out);
  for (const [key, value] of Object.entries(from)) {
    if (value === undefined) continue;
    // Not `out[key] =`: an own `__proto__` key stays an entry.
    Object.defineProperty(out, key, {
      value: _copyValue(value, copies),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function _copyValue(value: unknown, copies: Map<object, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;
  const copied = copies.get(value);
  if (copied !== undefined) return copied;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    copies.set(value, out);
    for (const item of value) out.push(_copyValue(item, copies));
    return out;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value;
  return _copyEntries(value, copies);
}

/**
 * Flatten a auth0-gate `UserContext` into a {@link FlagIdentity} using
 * a Flagsmith-friendly trait shape:
 *
 *   userId → `sub`
 *   attrs  → { email, name, org_id, permissions, roles }
 *
 * Trait names match Flagsmith's documented convention (lowercase
 * snake-ish), and permission/role arrays are canonicalized by sorting
 * — Auth0 token refreshes do NOT guarantee stable claim ordering, and
 * these fields are semantically sets (membership matters, order does
 * not). Leaving the incoming order in place would let a reorder-only
 * refresh flip the Flagsmith identity key (which hashes `attrs` as-is
 * in its serialized form), tearing down and recreating the poller for
 * the same logical identity.
 *
 * Undefined fields are dropped so targeting rules can distinguish
 * "trait absent" from "trait present but empty".
 */
function _buildIdentity(user: UserContextLike): FlagIdentity {
  const attrs: Record<string, unknown> = {};
  if (user.email !== undefined) attrs.email = user.email;
  if (user.name !== undefined) attrs.name = user.name;
  if (user.orgId !== undefined) attrs.org_id = user.orgId;
  if (user.permissions !== undefined) attrs.permissions = _canonicalArray(user.permissions);
  if (user.roles !== undefined) attrs.roles = _canonicalArray(user.roles);
  return {
    userId: user.sub,
    attrs: Object.keys(attrs).length > 0 ? attrs : undefined,
  };
}

function _canonicalArray(a: readonly string[]): string[] {
  return [...a].sort();
}

/**
 * Set-equality on two string arrays. Used by `updateUserContext` to
 * decide whether an Auth0 token refresh actually changed the user's
 * RBAC membership, ignoring claim ordering that the provider does not
 * guarantee. Identity-contributing arrays are canonicalized elsewhere
 * (see `_buildIdentity`), so keeping comparison-time and identity-
 * construction-time logic aligned here is what makes a pure reorder a
 * true no-op end-to-end.
 */
function _sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const sa = _canonicalArray(a);
  const sb = _canonicalArray(b);
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return false;
  return true;
}
