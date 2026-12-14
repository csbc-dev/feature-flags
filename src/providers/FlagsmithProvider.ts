import type {
  FlagIdentity,
  FlagMap,
  FlagProvider,
  FlagsmithProviderOptions,
  FlagSubscriptionHealth,
  FlagUnsubscribe,
  FlagValue,
} from "../types.js";
import { raiseError } from "../raiseError.js";
import { deepCloneAndFreeze } from "../freeze.js";
import { createSubscriber, deliver, reportHealth, type SubscriberEntry } from "./_fanOut.js";
import { identityKey as _identityKey } from "./_identityKey.js";
import { assertFiniteNonNegative, MAX_TIMER_MS, MAX_TIMER_SECONDS } from "./_validate.js";

const DEFAULT_POLLING_INTERVAL_MS = 30_000;
const DEFAULT_ENVIRONMENT_REFRESH_SECONDS = 60;

/**
 * Consecutive failed polls before the subscribers are told. One or two are
 * a hiccup not worth an error banner; a revoked key or an outage is, because
 * the flags on screen are no longer being updated.
 */
const UNHEALTHY_AFTER_FAILURES = 3;

/**
 * Module-scope flag gating the "realtime accepted but not implemented"
 * warning to a single dispatch per process. Without this, every
 * FlagsmithProvider construction with `realtime: true` re-logs — a
 * framework that rebuilds the provider on every request would flood
 * the log stream with the same warning per request. Exposed for tests
 * via {@link __resetRealtimeWarning} so assertions on the warning's
 * presence / absence can run independently.
 */
let _realtimeWarningLogged = false;

/** Test-only reset of the one-shot realtime-warning guard. */
export function __resetRealtimeWarning(): void {
  _realtimeWarningLogged = false;
}

/**
 * Minimal shape we rely on from `flagsmith-nodejs`. Declared
 * structurally here rather than imported so the package compiles
 * without the peer dependency installed, and so future SDK releases
 * that add fields don't break type-checking.
 */
interface FlagsmithClientLike {
  getIdentityFlags(identifier: string, traits?: Record<string, unknown>): Promise<FlagsmithIdentityFlagsLike>;
  close?(): Promise<void> | void;
}

interface FlagsmithIdentityFlagsLike {
  /** Returns every flag as an array — Flagsmith v5 API. */
  getAllFlags?(): FlagsmithFlagLike[];
  /** Older API shape. */
  allFlags?(): FlagsmithFlagLike[];
}

interface FlagsmithFlagLike {
  featureName?: string;
  feature?: { name?: string };
  enabled: boolean;
  value?: unknown;
}

/**
 * Flagsmith-backed {@link FlagProvider}.
 *
 * Uses `flagsmith-nodejs` (declared as an optional peer dep) loaded via
 * dynamic import, so consumers who pick a different provider do not pay
 * the install cost.
 *
 * Update delivery is polling-only in v1. `options.realtime` is accepted
 * for forward compatibility but currently logs a warning and falls back
 * to polling — true SSE support (`realtime.flagsmith.com/sse`) will
 * land in a follow-up. The polling interval defaults to 30 s; set
 * `pollingIntervalMs: 0` to disable background polling entirely if the
 * application only cares about identify-time / explicit `reload()` values.
 *
 * Trait mapping: {@link FlagIdentity.attrs} is forwarded verbatim as
 * Flagsmith traits. `FlagsCore` already flattens an Auth0 `UserContext`
 * into a Flagsmith-friendly shape (`org_id`, `permissions`, `roles`,
 * `email`, `name`), so no further translation is applied here.
 */
/**
 * Shared polling state for every subscriber bound to the same identity key.
 * One bucket = one `setInterval`; each poll result goes to every subscriber
 * that does not already hold it (see `SubscriberEntry.last`).
 */
interface PollerBucket {
  identity: FlagIdentity;
  timer: ReturnType<typeof setInterval> | null;
  subscribers: Set<SubscriberEntry>;
  /**
   * A poll is waiting for its answer. The next tick is skipped meanwhile:
   * against an API slower than the interval, requests would pile up and
   * their answers could land out of order.
   */
  polling: boolean;
  /**
   * Bumped by every `reload()` that lands. A poll that was already running
   * then holds an answer from before the reload and is dropped — the next
   * tick fetches again.
   */
  reloads: number;
  /** Polls failed in a row. See {@link UNHEALTHY_AFTER_FAILURES}. */
  failures: number;
}

export class FlagsmithProvider implements FlagProvider {
  private _options: FlagsmithProviderOptions;
  private _clientPromise: Promise<FlagsmithClientLike> | null = null;
  private _client: FlagsmithClientLike | null = null;
  /** `_client` has answered at least once. See {@link _discardUnstarted}. */
  private _clientWorked = false;
  /**
   * identityKey → PollerBucket. A single timer per identity fans out to
   * N subscribers, keeping API calls O(#identities) rather than
   * O(#subscribers).
   *
   * Baseline state is carried ONLY in the bucket. When the last
   * subscriber leaves and the bucket is destroyed, all identity-keyed
   * state is released with it — no long-lived cache keyed by identity
   * that would grow unboundedly on a long-running server.
   */
  private _pollers: Map<string, PollerBucket> = new Map();
  private _disposed = false;

  constructor(options: FlagsmithProviderOptions) {
    if (!options || !options.environmentKey) {
      raiseError("FlagsmithProvider: `environmentKey` is required.");
    }
    // Reject NaN / Infinity / negative values for the numeric options.
    // setInterval / SDK refresh loops treat negative or non-finite
    // intervals as 0 ms or implementation-defined garbage — the
    // resulting busy-loop can pin a CPU core for the lifetime of the
    // process. Validate at the user-input boundary rather than relying
    // on downstream defenses.
    if (options.pollingIntervalMs !== undefined) {
      assertFiniteNonNegative("FlagsmithProvider", "pollingIntervalMs", options.pollingIntervalMs, MAX_TIMER_MS);
    }
    if (options.environmentRefreshIntervalSeconds !== undefined) {
      assertFiniteNonNegative(
        "FlagsmithProvider",
        "environmentRefreshIntervalSeconds",
        options.environmentRefreshIntervalSeconds,
        MAX_TIMER_SECONDS,
      );
    }
    this._options = options;
    if (options.realtime && !_realtimeWarningLogged) {
      _realtimeWarningLogged = true;
      console.warn(
        "[@csbc-dev/feature-flags] FlagsmithProvider: `realtime` is accepted but not yet implemented — falling back to polling. Lower `pollingIntervalMs` for faster change detection. (This warning is logged once per process.)",
      );
    }
  }

  async identify(identity: FlagIdentity): Promise<FlagMap> {
    const client = await this._getClient();
    return this._fetch(client, identity);
  }

  subscribe(
    identity: FlagIdentity,
    onChange: (next: FlagMap) => void,
    initial?: FlagMap,
    onHealth?: FlagSubscriptionHealth,
  ): FlagUnsubscribe {
    if (this._disposed) {
      raiseError("FlagsmithProvider: cannot subscribe on a disposed provider.");
    }

    const intervalMs = this._options.pollingIntervalMs ?? DEFAULT_POLLING_INTERVAL_MS;
    const key = _identityKey(identity);

    let bucket = this._pollers.get(key);
    if (!bucket) {
      bucket = {
        identity,
        timer: null,
        subscribers: new Set(),
        polling: false,
        reloads: 0,
        failures: 0,
      };
      if (intervalMs > 0) {
        const capturedBucket = bucket;
        bucket.timer = setInterval(() => {
          void this._pollBucket(capturedBucket);
        }, intervalMs);
        // Node-specific: avoid preventing process exit. Silently
        // tolerated on platforms without `.unref()`.
        const t = bucket.timer as unknown as { unref?: () => void };
        /* v8 ignore start -- `unref` is always a function in Node; the guard is only for non-Node timer backends */
        if (typeof t.unref === "function") t.unref();
        /* v8 ignore stop */
      }
      this._pollers.set(key, bucket);
    }
    // The baseline is the subscriber's own `initial` (FlagsCore always
    // passes its identify() result). A direct API user who omits it gets
    // the first poll as the initial push.
    const entry = createSubscriber(onChange, initial, onHealth);
    bucket.subscribers.add(entry);

    return () => {
      const current = this._pollers.get(key);
      if (!current) return;
      if (!current.subscribers.delete(entry)) return;
      if (current.subscribers.size === 0) {
        if (current.timer) clearInterval(current.timer);
        this._pollers.delete(key);
      }
    };
  }

  async reload(identity: FlagIdentity): Promise<FlagMap> {
    const client = await this._getClient();
    const map = await this._fetch(client, identity);
    // This is the newest answer for the identity, so every session of it
    // gets it now — not only the one that called. When no bucket exists the
    // caller owns the returned map and can pass it to a subsequent
    // subscribe() as `initial`.
    const bucket = this._pollers.get(_identityKey(identity));
    if (bucket) {
      bucket.reloads++;
      this._serviceAnswered(bucket);
      deliver("FlagsmithProvider", bucket.subscribers, map);
    }
    return map;
  }

  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;
    for (const bucket of this._pollers.values()) {
      if (bucket.timer) clearInterval(bucket.timer);
      bucket.subscribers.clear();
    }
    this._pollers.clear();
    const client = this._client;
    this._client = null;
    this._clientPromise = null;
    if (client) await _closeQuietly(client);
  }

  // --- Private --------------------------------------------------------------

  private async _getClient(): Promise<FlagsmithClientLike> {
    if (this._disposed) raiseError("FlagsmithProvider: provider has been disposed.");
    if (this._client) return this._client;
    if (this._clientPromise) return this._clientPromise;

    this._clientPromise = (async () => {
      let mod: { Flagsmith?: new (opts: unknown) => FlagsmithClientLike; default?: new (opts: unknown) => FlagsmithClientLike };
      try {
        /*
         * Optional peer dep — see UnleashProvider for the rationale.
         * TL;DR: a ts-expect-error directive flips between "needed"
         * (consumer has not installed the peer → TS2307) and "unused"
         * (consumer installed it → TS2578), breaking the build in
         * whichever install state it does not expect. ts-ignore is a
         * stable no-op across both states.
         */
        // @ts-ignore
        mod = await import("flagsmith-nodejs");
      } catch (err) {
        raiseError(
          "FlagsmithProvider: failed to load \"flagsmith-nodejs\" — install it as a peer dependency.",
          err,
        );
      }
      const Ctor = mod.Flagsmith ?? mod.default;
      if (!Ctor) {
        raiseError("FlagsmithProvider: `flagsmith-nodejs` module did not expose a Flagsmith constructor.");
      }
      const client = new Ctor({
        environmentKey: this._options.environmentKey,
        apiUrl: this._options.apiUrl,
        enableLocalEvaluation: this._options.enableLocalEvaluation ?? false,
        environmentRefreshIntervalSeconds:
          this._options.environmentRefreshIntervalSeconds ?? DEFAULT_ENVIRONMENT_REFRESH_SECONDS,
      });
      // Race-check: `dispose()` that fired while `await import()` was
      // pending could not close this client (it was still null on the
      // Provider); it only flipped `_disposed`. Constructing a fresh
      // client here (with local-evaluation the SDK starts an upstream
      // poller in its constructor) and then committing would strand
      // that SDK on a disposed Provider. Close it and bail now.
      if (this._disposed) {
        await _closeQuietly(client);
        raiseError("FlagsmithProvider: disposed during initialization.");
      }
      this._clientWorked = false;
      this._client = client;
      return client;
    })();

    try {
      return await this._clientPromise;
    } catch (err) {
      // Reset the promise so a subsequent call can retry (transient
      // module-resolution blips, misconfigured bundlers, etc.).
      this._clientPromise = null;
      throw err;
    }
  }

  private async _fetch(client: FlagsmithClientLike, identity: FlagIdentity): Promise<FlagMap> {
    // Sanitize traits before they hit Flagsmith's wire. `identity.attrs`
    // is typed `Record<string, unknown>` so user-code Providers /
    // identify() callers could slip in anything — nested objects,
    // functions, Symbols, raw tokens. Flagsmith's trait API only
    // meaningfully consumes scalars, so passing arbitrary structures
    // would at best be silently dropped by the SDK's JSON encoder and
    // at worst leak values the caller never intended to ship upstream.
    // Keep only primitives (string / number / boolean / bigint / null);
    // bigints are stringified to match UnleashProvider; arrays are
    // CSV-joined to match the Unleash context mapping; nested
    // objects are dropped rather than stringified — a stringified
    // object entering a rule predicate as a single opaque string is
    // a footgun, and the consumer should opt in explicitly if they
    // want that shape.
    const traits = _sanitizeTraits(identity.attrs);
    let result: FlagsmithIdentityFlagsLike;
    try {
      result = await client.getIdentityFlags(identity.userId, traits);
    } catch (err) {
      this._discardUnstarted(client);
      throw err;
    }
    if (this._client === client) this._clientWorked = true;
    return _flattenFlagsmithResult(result, this._options.flagFilter);
  }

  /**
   * Drop a local-evaluation client that failed before it ever answered, so
   * the next call builds a new one — what UnleashProvider and
   * LaunchDarklyProvider do when their SDK fails to initialize.
   *
   * `flagsmith-nodejs` 5 keeps the promise of its FIRST environment fetch
   * and awaits it on every evaluation. When that fetch fails, every later
   * evaluation rejects with the same error, although the SDK's own refresh
   * succeeds: one failed request at startup would cost every user their
   * flags until the process restarts.
   *
   * Remote evaluation keeps no such state, and a client that has worked
   * once refreshes by itself.
   */
  private _discardUnstarted(client: FlagsmithClientLike): void {
    if (!this._options.enableLocalEvaluation || this._clientWorked || this._client !== client) return;
    this._client = null;
    this._clientPromise = null;
    void _closeQuietly(client);
  }

  private async _pollBucket(bucket: PollerBucket): Promise<void> {
    /* v8 ignore start -- dispose() clears timers before the flag flips, so a disposed poll never actually starts in practice */
    if (this._disposed) return;
    /* v8 ignore stop */
    // The setInterval callback may still fire one tick after the bucket
    // was torn down by the final unsubscribe (clearInterval races with
    // an already-scheduled callback). Bail before issuing a fetch the
    // bucket no longer cares about.
    if (bucket.subscribers.size === 0 || this._pollers.get(_identityKey(bucket.identity)) !== bucket) return;
    if (bucket.polling) return;
    bucket.polling = true;
    const reloads = bucket.reloads;
    let next: FlagMap;
    try {
      const client = await this._getClient();
      next = await this._fetch(client, bucket.identity);
    } catch (err) {
      // A reload() that landed meanwhile already proved the service works.
      if (bucket.reloads !== reloads) return;
      // The last good map stays in place and the next tick tries again.
      // One failure is "no change", so a hiccup does not flicker the UI
      // error banner; the subscribers hear about it once it persists.
      if (++bucket.failures === UNHEALTHY_AFTER_FAILURES) {
        reportHealth("FlagsmithProvider", bucket.subscribers, err);
      }
      return;
    } finally {
      bucket.polling = false;
    }

    // A reload() that landed meanwhile delivered a later answer.
    if (bucket.reloads !== reloads) return;
    this._serviceAnswered(bucket);
    // A concurrent dispose / final-unsubscribe that landed while we were
    // awaiting the fetch left the set empty: nothing is delivered.
    deliver("FlagsmithProvider", bucket.subscribers, next);
  }

  /** End a reported outage of `bucket`'s background updates, if any. */
  private _serviceAnswered(bucket: PollerBucket): void {
    const wasReported = bucket.failures >= UNHEALTHY_AFTER_FAILURES;
    bucket.failures = 0;
    if (wasReported) reportHealth("FlagsmithProvider", bucket.subscribers, null);
  }
}

/** `client.close()`, where the SDK version has one. Never throws or rejects. */
async function _closeQuietly(client: FlagsmithClientLike): Promise<void> {
  try {
    await client.close?.();
  } catch {
    // Non-fatal.
  }
}

/**
 * Coerce a free-form `identity.attrs` bag into the scalar trait shape
 * Flagsmith consumes. Accepts string / number / boolean / bigint / null;
 * bigints are stringified to mirror UnleashProvider's `_buildContext`.
 * Arrays are CSV-joined (stringifying any nested objects); nested plain
 * objects, functions, Symbols, and `undefined` values are dropped
 * outright. Returns `undefined` when the sanitized bag is empty, so the
 * underlying SDK call receives no traits argument rather than an empty
 * object — matches the pre-sanitization behaviour for callers that never
 * supplied attrs at all.
 *
 * `null` is forwarded as-is. Note: some Flagsmith SDK versions interpret
 * a `null` trait value as a request to delete the trait on the server
 * for that identity. Callers who want a trait to be absent (rather than
 * deleted) should omit the key entirely or use `undefined`, which is
 * dropped here. This deliberately diverges from `FlagsCore._buildIdentity`,
 * which only ships keys that are actually present.
 */
function _sanitizeTraits(
  attrs: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (!attrs) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v === null) {
      out[k] = null;
    } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else if (typeof v === "bigint") {
      // Stringify bigint to match UnleashProvider's `_buildContext`,
      // which routes the same `FlagIdentity.attrs` through `String(v)`.
      // Without this branch, a bigint trait silently disappears here
      // but reaches Unleash, causing a same-identity targeting drift
      // between the two providers.
      out[k] = String(v);
    } else if (Array.isArray(v)) {
      // CSV join, stringifying nested objects element-wise so the
      // shape matches UnleashProvider's context mapping.
      out[k] = v
        .map((e) => (typeof e === "string" ? e : JSON.stringify(e)))
        .join(",");
    }
    // Everything else (nested objects, functions, Symbols, undefined)
    // is intentionally dropped rather than stringified — see comment
    // at the call site for the rationale.
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function _flattenFlagsmithResult(
  result: FlagsmithIdentityFlagsLike,
  filter: ((name: string) => boolean) | undefined,
): FlagMap {
  // Probe both the v5 (`getAllFlags`) and the older (`allFlags`) shape.
  // If NEITHER is present, the SDK returned something this Provider
  // does not understand — throw rather than fall back to an empty
  // list. A silent `{}` fallback is indistinguishable from a real
  // "this identity has zero flags" result, so it would mask an SDK
  // upgrade / wiring bug as a legitimate (but wrong) empty flag map
  // published all the way to the client. Throwing routes the failure
  // onto FlagsCore's `error` channel where it is observable.
  let list: FlagsmithFlagLike[];
  if (typeof result.getAllFlags === "function") {
    list = result.getAllFlags();
  } else if (typeof result.allFlags === "function") {
    list = result.allFlags();
  } else {
    raiseError(
      "FlagsmithProvider: the `flagsmith-nodejs` identity-flags result exposed neither `getAllFlags()` nor `allFlags()` — the installed SDK version is not supported.",
    );
  }
  const out: Record<string, FlagValue> = {};
  for (const f of list) {
    const name = f.featureName ?? f.feature?.name;
    if (!name) continue;
    if (filter && !filter(name)) continue;
    // Shape chosen to match Flagsmith's mental model:
    //   enabled: boolean toggle state
    //   value:   remote config value (may be null for pure toggles)
    // Access via `values.flags.<name>.enabled` / `.value`.
    out[name] = {
      enabled: !!f.enabled,
      value: (f.value ?? null) as FlagValue,
    };
  }
  // Deep-clone-and-freeze every level. `f.value` is the SDK's own
  // remote-config object — a shallow `Object.freeze(out)` would leave
  // those nested values mutable AND share references back into the
  // SDK's flag objects. Cloning isolates both sides. Matches
  // UnleashProvider / LaunchDarklyProvider / InMemoryFlagProvider.
  return deepCloneAndFreeze(out);
}

