import type {
  FlagIdentity,
  FlagMap,
  FlagProvider,
  FlagSubscriptionHealth,
  FlagUnsubscribe,
  FlagValue,
  LaunchDarklyContext,
  LaunchDarklyProviderOptions,
  LaunchDarklySingleKindContext,
} from "../types.js";
import { raiseError } from "../raiseError.js";
import { deepCloneAndFreeze } from "../freeze.js";
import { createSubscriber, deliver, type SubscriberEntry } from "./_fanOut.js";
import { identityKey } from "./_identityKey.js";
import { assertFiniteNonNegative, assertFinitePositive, MAX_TIMER_SECONDS } from "./_validate.js";

const DEFAULT_INIT_TIMEOUT_MS = 5_000;

/**
 * Minimal structural shape we rely on from `@launchdarkly/node-server-sdk`.
 * Declared here rather than imported so the package compiles without the
 * peer dependency installed and remains resilient to minor SDK
 * revisions.
 */
interface LDClientLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  waitForInitialization?(arg?: unknown): Promise<unknown>;
  allFlagsState(context: LaunchDarklyContext, options?: unknown): Promise<LDFlagsStateLike>;
  close?(): Promise<void> | void;
}

interface LDFlagsStateLike {
  /**
   * `false` when the SDK could not produce a meaningful evaluation —
   * client never finished initialization, the LD store is unavailable,
   * or the context was rejected. `allValues()` in that state is an
   * empty (or stale) map, so `_evaluate` treats `valid === false` as a
   * hard failure rather than publishing a misleading empty flag map.
   */
  valid?: boolean;
  allValues?(): Record<string, unknown>;
}

interface LDBucket {
  identity: FlagIdentity;
  subscribers: Set<SubscriberEntry>;
  /**
   * Guard against stacking overlapping evaluations for the same bucket.
   * `update` can fire bursts (one per changed flag) and each evaluation
   * is async, so a naive `void this._fanOut(...)` would interleave
   * fan-outs and potentially deliver an older evaluation after a newer
   * one. We serialize per-bucket: while an evaluation is in flight, the
   * next `update` is marked `pending` and the in-flight task re-runs
   * once on completion.
   */
  inFlight: Promise<void> | null;
  pending: boolean;
  /** The last update could not be evaluated for this identity (and was logged). */
  failing: boolean;
}

/**
 * LaunchDarkly-backed {@link FlagProvider}.
 *
 * Uses `@launchdarkly/node-server-sdk` (declared as an optional peer dep)
 * loaded via dynamic import. Architecturally mirrors
 * {@link UnleashProvider}: the SDK streams upstream updates and emits
 * `update` on every flag change, so fan-out is event-driven — no
 * per-identity timer.
 *
 * The {@link FlagIdentity} → {@link LaunchDarklyContext} mapping
 * constructs a single-kind user context by default (`{ kind: "user",
 * key: identity.userId, ...identity.attrs }`). Override via
 * `options.contextBuilder` for multi-kind contexts or
 * project-specific attribute shapes.
 *
 * Output shape is controlled by {@link LaunchDarklyProviderOptions.valueShape}:
 * `"wrapped"` (default) publishes `{ enabled, value }` entries so a
 * single `data-wcs` template (`values.flags.X.enabled`) works across
 * Flagsmith / Unleash / LaunchDarkly identically; `"raw"` publishes
 * LD's native value types directly — pick this for an LD-only frontend
 * where wrapping would surprise readers used to LD's semantics.
 */
export class LaunchDarklyProvider implements FlagProvider {
  private _options: LaunchDarklyProviderOptions;
  private _clientPromise: Promise<LDClientLike> | null = null;
  private _client: LDClientLike | null = null;
  private _buckets: Map<string, LDBucket> = new Map();
  private _updateListener: ((...args: unknown[]) => void) | null = null;
  private _disposed = false;

  constructor(options: LaunchDarklyProviderOptions) {
    if (!options || !options.sdkKey) {
      raiseError("LaunchDarklyProvider: `sdkKey` is required.");
    }
    // `"multi"` is reserved for the root of a multi-kind context and
    // invalid on a single-kind context. TypeScript cannot natively
    // express "any string except 'multi'" on the `contextKind` field
    // without forcing casts everywhere, so we gate it at runtime —
    // otherwise the default builder would silently produce
    // `{ kind: "multi", key: userId }`, which LD rejects downstream
    // with a far less actionable error.
    //
    // Scope: this check covers only the default-builder path. A custom
    // `contextBuilder` is free to return a malformed `{ kind: "multi",
    // key }` single-kind-shaped object; the Provider does not
    // re-validate its output and the LD SDK's own context validation
    // surfaces the error at evaluation time. Extending this guard to
    // contextBuilder results would couple the Provider to LD's
    // validation rules and duplicate work the SDK already performs.
    if (options.contextKind === "multi") {
      raiseError(
        "LaunchDarklyProvider: `contextKind: \"multi\"` is reserved for multi-kind contexts. Supply a `contextBuilder` returning a LaunchDarklyMultiKindContext instead.",
      );
    }
    // Reject NaN / Infinity / negative values for numeric options
    // forwarded into the LD SDK or its `waitForInitialization` timer.
    // `initializationTimeoutMs` must additionally be strictly positive
    // — `Math.max(1, NaN)` propagates NaN to the SDK, and `0` is
    // ambiguous (treated as "no timeout" by some SDK versions).
    if (options.pollInterval !== undefined) {
      assertFiniteNonNegative("LaunchDarklyProvider", "pollInterval", options.pollInterval, MAX_TIMER_SECONDS);
    }
    if (options.initializationTimeoutMs !== undefined) {
      // Whole seconds reach the SDK (see `_getClient`), hence this maximum.
      assertFinitePositive(
        "LaunchDarklyProvider",
        "initializationTimeoutMs",
        options.initializationTimeoutMs,
        MAX_TIMER_SECONDS * 1000,
      );
    }
    this._options = options;
  }

  async identify(identity: FlagIdentity): Promise<FlagMap> {
    const client = await this._getClient();
    return this._evaluate(client, identity);
  }

  subscribe(
    identity: FlagIdentity,
    onChange: (next: FlagMap) => void,
    initial?: FlagMap,
    // Accepted to match {@link FlagProvider}, and never called: the SDK
    // reconnects a broken stream by itself and only logs it.
    onHealth?: FlagSubscriptionHealth,
  ): FlagUnsubscribe {
    if (this._disposed) {
      raiseError("LaunchDarklyProvider: cannot subscribe on a disposed provider.");
    }
    const key = identityKey(identity);
    let bucket = this._buckets.get(key);
    if (!bucket) {
      bucket = {
        identity,
        subscribers: new Set(),
        inFlight: null,
        pending: false,
        failing: false,
      };
      this._buckets.set(key, bucket);
    }
    const entry = createSubscriber(onChange, initial, onHealth);
    bucket.subscribers.add(entry);

    return () => {
      const current = this._buckets.get(key);
      if (!current) return;
      if (!current.subscribers.delete(entry)) return;
      if (current.subscribers.size === 0) {
        this._buckets.delete(key);
      }
    };
  }

  async reload(identity: FlagIdentity): Promise<FlagMap> {
    // Re-evaluate against the SDK's current cache. The SDK's own
    // streaming/polling controls upstream freshness; applications
    // needing sub-stream freshness should lower `pollInterval` (or
    // flush via LD's operational tools) rather than spam `reload()`.
    const client = await this._getClient();
    const map = await this._evaluate(client, identity);
    // Every session of this identity gets it, not only the caller — see
    // FlagsmithProvider.reload().
    const bucket = this._buckets.get(identityKey(identity));
    if (bucket) deliver("LaunchDarklyProvider", bucket.subscribers, map);
    return map;
  }

  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;
    for (const bucket of this._buckets.values()) bucket.subscribers.clear();
    this._buckets.clear();
    const client = this._client;
    if (client) {
      if (this._updateListener && client.off) {
        try {
          client.off("update", this._updateListener);
        } catch {
          // Non-fatal.
        }
      }
      if (client.close) {
        try {
          await client.close();
        } catch {
          // Non-fatal.
        }
      }
    }
    this._client = null;
    this._clientPromise = null;
    this._updateListener = null;
  }

  // --- Private --------------------------------------------------------------

  private async _getClient(): Promise<LDClientLike> {
    if (this._disposed) raiseError("LaunchDarklyProvider: provider has been disposed.");
    if (this._client) return this._client;
    if (this._clientPromise) return this._clientPromise;

    this._clientPromise = (async () => {
      let mod: Record<string, unknown>;
      try {
        /*
         * Optional peer dep. Use a ts-ignore (not a ts-expect-error)
         * because the directive needs to stay a no-op both when the
         * consumer HAS `@launchdarkly/node-server-sdk` installed and
         * when they DO NOT (TS2307) — the ignore is stable across
         * both install states.
         */
        // @ts-ignore
        mod = await import("@launchdarkly/node-server-sdk");
      } catch (err) {
        raiseError(
          "LaunchDarklyProvider: failed to load \"@launchdarkly/node-server-sdk\" — install it as a peer dependency.",
          err,
        );
      }

      // Probe for `init(sdkKey, options)`. LD's Node SDK exposes it
      // as a named export (ESM) and on the default export (CJS
      // interop path). Probe `mod` first (native ESM), then
      // `mod.default` (CJS consumer). `in` guards avoid vitest's
      // strict-mock error on accessing undefined named exports.
      let init: ((key: string, opts?: unknown) => LDClientLike) | null = null;
      if ("init" in mod && typeof (mod as { init?: unknown }).init === "function") {
        init = (mod as { init: (key: string, opts?: unknown) => LDClientLike }).init;
      } else if ("default" in mod) {
        const def = (mod as { default?: unknown }).default;
        /* v8 ignore start -- the object / typeof / nested init guards are defensive against malformed default exports (e.g. `default: null`); the covered CJS path has a well-formed object default */
        if (def && typeof def === "object" && "init" in def
            && typeof (def as { init?: unknown }).init === "function") {
          /* v8 ignore stop */
          init = (def as { init: (key: string, opts?: unknown) => LDClientLike }).init;
        }
      }
      if (!init) {
        raiseError("LaunchDarklyProvider: `@launchdarkly/node-server-sdk` module did not expose `init`.");
      }

      const sdkOptions: Record<string, unknown> = {};
      if (this._options.streamUri !== undefined) sdkOptions.streamUri = this._options.streamUri;
      if (this._options.baseUri !== undefined) sdkOptions.baseUri = this._options.baseUri;
      if (this._options.eventsUri !== undefined) sdkOptions.eventsUri = this._options.eventsUri;
      if (this._options.stream !== undefined) sdkOptions.stream = this._options.stream;
      if (this._options.pollInterval !== undefined) sdkOptions.pollInterval = this._options.pollInterval;
      if (this._options.disableEvents !== undefined) sdkOptions.sendEvents = !this._options.disableEvents;

      const client = init(this._options.sdkKey, sdkOptions);

      // From this point on the SDK has already begun background work
      // (streaming socket / polling loop, events flush). Any failure
      // before we commit the client must tear it down, or retries
      // after a transient outage would leak dead SDK instances.
      try {
        if (client.waitForInitialization) {
          // `@launchdarkly/node-server-sdk` v9 accepts `{ timeout }` in
          // seconds (integer); older majors accept a bare number. The
          // peer-dep range is `^9`, so we commit to the object form.
          // Round up so a sub-second `initializationTimeoutMs` is not
          // truncated to `0` (which the SDK may treat as "no timeout"),
          // and floor at 1 s for the same reason.
          const timeoutSeconds = Math.max(
            1,
            Math.ceil((this._options.initializationTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS) / 1000),
          );
          await client.waitForInitialization({ timeout: timeoutSeconds });
        }

        // Race-check: `dispose()` that ran while we were awaiting
        // initialization could not tear down this client because
        // `_client` was still null — it only flipped `_disposed`.
        // If we commit now, the half-built client lives forever on a
        // disposed Provider with its streaming / events loops still
        // running. Raise into the catch below so the standard
        // cleanup path runs.
        if (this._disposed) {
          raiseError("LaunchDarklyProvider: disposed during initialization.");
        }

        // Wire the update fan-out once the client is ready.
        const onUpdate = (...args: unknown[]): void => this._onUpdate(args);
        this._updateListener = onUpdate;
        client.on("update", onUpdate);

        this._client = client;
        return client;
      } catch (err) {
        if (client.close) {
          try {
            await client.close();
          } catch {
            // Non-fatal: the original init error is what we care about.
          }
        }
        throw err;
      }
    })();

    try {
      return await this._clientPromise;
    } catch (err) {
      // Reset so a subsequent caller retries (transient module-load
      // or upstream failures should not be terminal).
      this._clientPromise = null;
      throw err;
    }
  }

  private async _evaluate(client: LDClientLike, identity: FlagIdentity): Promise<FlagMap> {
    const context = this._buildContext(identity);
    const state = await client.allFlagsState(
      context,
      this._options.clientSideOnly ? { clientSideOnly: true } : undefined,
    );
    // `valid === false` means the SDK could not produce a real
    // evaluation (uninitialized client, unavailable store, rejected
    // context). `allValues()` is empty / stale in that state, so
    // publishing it would silently hand the client an empty flag map
    // that is indistinguishable from a legitimate "no flags" result.
    // Throw instead so the failure lands on FlagsCore's `error`
    // channel. Only `=== false` trips this — `valid` is optional in
    // the SDK shape and an absent value is treated as "assume valid"
    // (older SDKs / mocks that do not set it).
    if (state.valid === false) {
      raiseError(
        "LaunchDarklyProvider: `allFlagsState()` returned an invalid state (valid=false) — the SDK client is uninitialized or the context was rejected.",
      );
    }
    const values = typeof state.allValues === "function" ? state.allValues() : {};
    const filter = this._options.flagFilter;
    const shape = this._options.valueShape ?? "wrapped";
    const out: Record<string, FlagValue> = {};
    for (const k of Object.keys(values)) {
      if (filter && !filter(k)) continue;
      out[k] = shape === "wrapped"
        ? _wrapValue(values[k])
        // Raw shape: normalise `undefined` to `null` so the published
        // map honours the `FlagValue` contract (which excludes
        // `undefined`). Mirrors the wrapped path's `_wrapValue`
        // handling of an absent variation.
        : (values[k] === undefined ? null : (values[k] as FlagValue));
    }
    // Deep-clone-and-freeze every level. LD's `allValues()` can hand
    // back JSON-variation objects whose references are owned by the
    // SDK's in-process cache; a shallow `Object.freeze` would leave
    // those nested values mutable AND share refs back into the SDK.
    // Matches FlagsmithProvider / UnleashProvider / InMemoryFlagProvider.
    return deepCloneAndFreeze(out);
  }

  private _buildContext(identity: FlagIdentity): LaunchDarklyContext {
    if (this._options.contextBuilder) return this._options.contextBuilder(identity);
    const kind = this._options.contextKind ?? "user";
    const ctx: LaunchDarklySingleKindContext = {
      kind,
      key: identity.userId,
    };
    const attrs = identity.attrs ?? {};
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      // Skip undefined — LD's context schema treats undefined as
      // "attribute not present" and serializing it as null would
      // change targeting semantics. Preserve null explicitly (it is
      // a valid trait value in LD).
      if (v === undefined) continue;
      // Never allow caller attrs to overwrite the structural keys
      // (`kind`, `key`) — those define the context's identity and a
      // non-default `kind` must come from `contextKind` / a
      // `contextBuilder`, not a stray trait.
      //
      // `_meta` and `anonymous` are deliberately NOT stripped: they
      // are first-class LD context fields, and `attrs._meta` is the
      // *documented* way for a consumer on the default-builder path to
      // declare `privateAttributes` (analytics redaction) without
      // having to write a full `contextBuilder`. See `types.ts`
      // (`LaunchDarklyContextCommon`) and the LaunchDarklyProvider
      // test suite ("forwards `_meta` from identity.attrs"). The
      // default builder never sets `_meta` / `anonymous` itself, so
      // there is nothing here for a caller attr to "overwrite" — it is
      // pure passthrough by design.
      if (k === "kind" || k === "key") continue;
      // A context is sent upstream as JSON, which has no bigint; the other
      // two providers send the same string.
      ctx[k] = typeof v === "bigint" ? String(v) : v;
    }
    return ctx;
  }

  private _onUpdate(args: unknown[]): void {
    const client = this._client;
    /* v8 ignore start -- _onUpdate is only attached after _client is set and detached on dispose; the double-guard is defense-in-depth */
    if (this._disposed || !client) return;
    /* v8 ignore stop */
    // LD emits `update` with `{ key }` per changed flag. When a
    // `flagFilter` is configured, an update for a filtered-out flag
    // cannot change any visible value — short-circuit before doing
    // an O(N buckets × M flags) re-evaluation.
    const filter = this._options.flagFilter;
    if (filter) {
      const payload = args[0];
      if (payload && typeof payload === "object" && typeof (payload as { key?: unknown }).key === "string") {
        // The host's function, called from inside the SDK's event
        // dispatch: a throw here would surface as an unhandled rejection
        // and end a Node process — a filter that looks the name up in a
        // table does that on the first flag nobody added yet. Fall through
        // to the fan-out, where the same throw is contained per identity.
        let visible = true;
        try {
          visible = filter((payload as { key: string }).key);
        } catch {
          // Reported by `_startFanOut`.
        }
        if (!visible) return;
      }
    }
    for (const bucket of this._buckets.values()) {
      /* v8 ignore start -- the unsubscribe closure deletes empty buckets eagerly; an empty bucket reaching this line would require a concurrent unsub race that the synchronous `update` dispatch does not admit */
      if (bucket.subscribers.size === 0) continue;
      /* v8 ignore stop */
      if (bucket.inFlight) {
        // Coalesce: re-run after the current evaluation finishes.
        bucket.pending = true;
        continue;
      }
      this._startFanOut(client, bucket);
    }
  }

  private _startFanOut(client: LDClientLike, bucket: LDBucket): void {
    bucket.inFlight = (async () => {
      do {
        bucket.pending = false;
        let next: FlagMap;
        try {
          next = await this._evaluate(client, bucket.identity);
        } catch (err) {
          // "No change" for this identity: the last good map stays in
          // place, and a background hiccup does not flicker the UI error
          // banner. Warned once until it evaluates again.
          if (!bucket.failing) {
            bucket.failing = true;
            console.warn(
              "[@csbc-dev/feature-flags] LaunchDarklyProvider: evaluating one identity failed on an update; it keeps its last flags. Check `contextBuilder` / `flagFilter`.",
              err,
            );
          }
          // Not `return`: an update that arrived meanwhile still gets its run.
          continue;
        }
        bucket.failing = false;
        // A concurrent dispose / final-unsubscribe that landed while
        // we were awaiting the evaluation may have torn this bucket
        // down. Silently drop the result rather than fanning out to
        // an empty Set.
        if (this._disposed || bucket.subscribers.size === 0) return;
        deliver("LaunchDarklyProvider", bucket.subscribers, next);
      } while (bucket.pending);
    })().finally(() => {
      bucket.inFlight = null;
    });
  }
}

/**
 * Map a raw LD flag value into the wrapped `{ enabled, value }` shape
 * used by Flagsmith/Unleash. Rules:
 *
 * - `true` / `false` → `{ enabled: v, value: v }` — boolean flags carry
 *   identical enabled/value for callers who only want one axis.
 * - `null` / `undefined` → `{ enabled: false, value: null }` — treated
 *   as "flag missing / no variation".
 * - everything else (string / number / array / object) →
 *   `{ enabled: true, value: v }` — non-boolean variations always count
 *   as "flag delivered a variation".
 *
 * This produces a FlagValue that satisfies the package-wide
 * `values.flags.X.enabled` / `.value` access pattern without losing
 * the typed payload.
 */
function _wrapValue(v: unknown): FlagValue {
  if (typeof v === "boolean") return { enabled: v, value: v };
  if (v === null || v === undefined) return { enabled: false, value: null };
  return { enabled: true, value: v as FlagValue };
}
