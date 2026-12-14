import { bind } from "@wc-bindable/core";
import type { UnbindFn } from "@wc-bindable/core";
import type { RemoteCoreProxy } from "@wc-bindable/remote";
import { deepFreeze } from "../freeze.js";
import { raiseError } from "../raiseError.js";
import { EMPTY_FLAGS, FLAGS_WC_BINDABLE } from "../wcBindable.js";
import type { FlagMap, IWcBindable } from "../types.js";

/**
 * Element structurally matching `<auth0-session>`'s public surface.
 * Any element exposing `.proxy`, `.ready`, and the
 * `auth0-session:ready-changed` event works as a target — we do
 * not take a hard dependency on `@csbc-dev/auth0` so tests
 * (and future non-Auth0 session elements) can stand in their own
 * session-shaped host.
 */
interface SessionLike extends HTMLElement {
  readonly proxy: RemoteCoreProxy | null;
  readonly ready: boolean;
}

/**
 * `<feature-flags>` — declarative feature-flag observation shell.
 *
 * Subscribes to the flag-shaped bindable surface of a session element
 * (typically `<auth0-session>`) and re-dispatches those property
 * changes on itself so `data-wcs` can bind to a named DOM element
 * instead of a JS-only proxy. No transport, no flag evaluation —
 * every decision runs inside the server-side {@link FlagsCore}.
 *
 *   <auth0-gate id="auth" ... />
 *   <auth0-session target="auth" core="flags-core" id="auth-session" />
 *   <feature-flags
 *     target="auth-session"
 *     data-wcs="flags: currentFlags; identified: flagsReady">
 *   </feature-flags>
 *
 * Consumers read individual flags via `values.currentFlags.<flagKey>` —
 * the flag map is schema-less on the wire (see README §Schema-less design).
 */
export class Flags extends HTMLElement {
  // Shared with `FlagsCore` (the Core) — see `wcBindable.ts`. The
  // Shell re-dispatches exactly the surface the Core publishes;
  // defining the descriptor in one place prevents silent drift.
  static wcBindable: IWcBindable = FLAGS_WC_BINDABLE;

  static get observedAttributes(): string[] {
    return ["target"];
  }

  // Cached bindable state — published to the wcBindable surface.
  private _flags: FlagMap = EMPTY_FLAGS;
  private _identified = false;
  private _loading = false;
  private _error: Error | null = null;

  private _sessionEl: SessionLike | null = null;
  private _readyListener: ((e: Event) => void) | null = null;
  private _unbindProxy: UnbindFn | null = null;

  // Monotonic guard. Bumped whenever the subscription is torn down —
  // any resumed microtask from a prior attach sees a mismatched
  // generation and drops its work. Mirrors AuthSession's pattern.
  private _generation = 0;

  // Coalesce bursts of target attribute changes into a single re-attach.
  private _attrRestartScheduled = false;

  // Observer that rescues the "target element not yet in the DOM"
  // case — see `_waitForTarget()` for the rationale. `null` when no
  // rescue is pending (target resolved, or element detached).
  private _pendingTargetObserver: MutationObserver | null = null;
  // Polling timer paired with `_pendingTargetObserver`. Catches the
  // case where the target *element* already exists but its `.proxy`
  // / `.ready` are assigned imperatively later — property writes
  // are invisible to MutationObserver. Implemented as a self-rearming
  // setTimeout chain so the delay can grow exponentially under a
  // misconfigured target without burning CPU.
  private _pendingTargetPollTimer: ReturnType<typeof setTimeout> | null = null;
  // Hard cap on the rescue lifetime so a misconfigured `target`
  // (pointing at an id that never arrives) does not keep a 200 ms
  // interval alive forever — 30 s is generous for any plausible
  // framework / SSR hydration cycle, yet short enough to bound
  // wasted CPU/battery on long-lived pages with many mis-targeted
  // `<feature-flags>` elements. Paired with `_pendingTargetPollTimer`.
  private _pendingTargetTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  // Watches the attached session element itself — see `_watchSession()`.
  private _sessionObserver: MutationObserver | null = null;

  // --- Attributes -----------------------------------------------------------

  get target(): string {
    return this.getAttribute("target") || "";
  }

  set target(value: string) {
    this.setAttribute("target", value);
  }

  // --- Bindable properties --------------------------------------------------

  get flags(): FlagMap {
    return this._flags;
  }

  get identified(): boolean {
    return this._identified;
  }

  get loading(): boolean {
    return this._loading;
  }

  get error(): Error | null {
    return this._error;
  }

  // --- Public imperative API ------------------------------------------------

  /**
   * Re-identify on the server. Delegates to the session proxy's
   * `identify` command. Rejects if no session / proxy is attached, and
   * with `code: "FLAGS_IDENTIFY_NOT_ALLOWED"` when the Core takes its
   * identity from an authenticated user context (its `allowIdentify`
   * option).
   *
   * `attrs` crosses the wire, so it must be a JSON value: since
   * `@wc-bindable/remote` 0.10 the proxy rejects anything else (code
   * `WC_BINDABLE_INVALID_JSON_VALUE`) instead of coercing it. The two
   * `undefined`s this signature itself invites are handled here:
   *
   * - an omitted `attrs` is not sent at all — passing it through as an
   *   `undefined` argument would fail every plain `identify(userId)`;
   * - top-level `undefined` entries are dropped, which is what the
   *   providers already do with them ("trait absent") and what the
   *   pre-0.10 JSON coercion did silently.
   *
   * Anything deeper (a nested `undefined`, a `Date`, …) is left for the
   * proxy to reject — converting it is the caller's call.
   */
  async identify(userId: string, attrs?: Record<string, unknown>): Promise<void> {
    const proxy = this._sessionEl?.proxy;
    if (!proxy) {
      raiseError(
        "<feature-flags>: identify() called before a session proxy is attached. Wait for the target session's ready=true.",
      );
    }
    // `== null` also covers an untyped caller passing `null`, which the
    // Core reads as "no attrs" either way.
    if (attrs == null) {
      await proxy.invoke("identify", userId);
      return;
    }
    await proxy.invoke("identify", userId, _withoutUndefinedEntries(attrs));
  }

  /**
   * Force a reload of the server-side flag snapshot bypassing any
   * provider-side cache.
   */
  async reload(): Promise<void> {
    const proxy = this._sessionEl?.proxy;
    if (!proxy) {
      raiseError(
        "<feature-flags>: reload() called before a session proxy is attached. Wait for the target session's ready=true.",
      );
    }
    await proxy.invoke("reload");
  }

  // --- Lifecycle ------------------------------------------------------------

  connectedCallback(): void {
    // `<feature-flags>` is a headless observation node — it has no
    // visual representation by design. The inline style is the most
    // robust default (it works without the consumer shipping a
    // stylesheet rule), but it is an *inline* style: a consumer
    // stylesheet rule like `feature-flags { display: contents }` will
    // lose the specificity battle. Consumers who must override should
    // use `!important` or set `el.style.display = ""` themselves. This
    // is intentional — hidden-by-default is the safe choice for a
    // non-rendering element.
    this.style.display = "none";
    // Defer one microtask so sibling elements (notably the target
    // session) can finish upgrading before we resolve them by ID.
    queueMicrotask(() => {
      if (!this.isConnected) return;
      this._attach();
    });
  }

  disconnectedCallback(): void {
    this._detach();
    // Nothing is observed any more, so nothing is identified or loading.
    // Deferred: an element that is only being moved is connected again by
    // then, and should not blink on the way.
    queueMicrotask(() => {
      if (!this.isConnected) this._clearSessionState();
    });
  }

  attributeChangedCallback(
    _name: string,
    oldValue: string | null,
    newValue: string | null,
  ): void {
    if (!this.isConnected) return;
    if (oldValue === newValue) return;
    if (this._attrRestartScheduled) return;
    this._attrRestartScheduled = true;
    queueMicrotask(() => {
      this._attrRestartScheduled = false;
      if (!this.isConnected) return;
      this._reattach(false);
    });
  }

  // --- Private --------------------------------------------------------------

  /**
   * Attach to whatever `target` names now. `lost` when the session element
   * this one was attached to has left the document.
   */
  private _reattach(lost: boolean): void {
    this._attach(lost);
    // Bound to another live session, `bind()` has replayed its values. Not
    // bound yet, `identified: true` would still be the previous session's.
    // `flags` stay, as on a dropped transport.
    if (!this._unbindProxy) this._clearSessionState();
  }

  /** `identified` and `loading` describe a live session. `flags` are kept. */
  private _clearSessionState(): void {
    this._setIdentified(false);
    this._setLoading(false);
  }

  private _attach(lost = false): void {
    this._detach();
    const myGen = this._generation;

    const session = this._resolveSession();
    if (!session) {
      this._setError(new Error(
        `[@csbc-dev/feature-flags] <feature-flags>: target "${this.target}" did not resolve to a session element exposing \`.proxy\`.`,
      ));
      // Rescue path: target may be late-bound (SSR hydration, async
      // mount, framework-ordered insertion). Observe the DOM and
      // retry resolution whenever nodes are added, self-disconnecting
      // the moment the target shows up or this element is torn down.
      this._waitForTarget(myGen, lost);
      return;
    }
    this._sessionEl = session;
    this._watchSession(session);
    this._setError(null);

    // Subscribe to future ready transitions so we pick up the proxy
    // the moment it is built. `true` → bind to proxy; `false` → drop
    // subscription but keep the last known flag map (matches the
    // "initial value is not cleared on a dropped transport" contract).
    const listener = (e: Event): void => {
      /* v8 ignore start -- _detach removes this listener before bumping generation, so a stale myGen cannot be observed here */
      if (this._generation !== myGen) return;
      /* v8 ignore stop */
      const next = (e as CustomEvent).detail;
      if (next === true) {
        this._bindToProxy();
      } else if (next === false) {
        this._unbindFromProxy();
        // ready=false signals the session has lost its proxy. `flags`
        // is intentionally retained (last-known map matches the
        // documented "initial value is not cleared on a dropped
        // transport" contract), but `identified` / `loading` describe
        // the LIVE session state and would otherwise stay stuck at
        // their pre-drop values until a new proxy attaches and
        // re-publishes.
        this._clearSessionState();
      }
    };
    this._readyListener = listener;
    session.addEventListener("auth0-session:ready-changed", listener);

    // Catch the case where the session was already ready by the time
    // we attached — no future `ready-changed: true` will fire.
    if (session.ready) {
      this._bindToProxy();
    }
  }

  /**
   * Re-attach when `session` stops being the element `target` names: it
   * left the document, or its `id` changed. A framework that re-creates the
   * session element (a changed key, a conditional block) puts a new element
   * under the same id, and the old one never fires an event that says so —
   * without this, the element went on observing the detached one, with the
   * last flags on screen and no `error`.
   *
   * The callback runs once per batch of DOM changes and does two property
   * reads. An element moved within one task is back by the time it runs.
   */
  private _watchSession(session: SessionLike): void {
    const observer = new MutationObserver(() => {
      if (session.isConnected && session.id === this.target) return;
      this._reattach(true);
    });
    observer.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["id"],
    });
    this._sessionObserver = observer;
  }

  private _bindToProxy(): void {
    const session = this._sessionEl;
    /* v8 ignore start -- defensive: _bindToProxy is only reached after _attach sets _sessionEl */
    if (!session) return;
    /* v8 ignore stop */
    const proxy = session.proxy;
    if (!proxy) return;

    // Already bound (e.g. a redundant ready→ready event). Avoid
    // double-subscribing, which would cause every proxy update to
    // fire twice on this element.
    if (this._unbindProxy) return;

    // NOTE on re-bind cost: `bind()` synchronously replays the proxy's
    // current property values into the callback below (that is how a
    // late binder gets the initial snapshot). Each replayed `flags`
    // value goes through `_asFlagMap` → `deepFreeze`, so an
    // unstable transport whose session `ready` flickers true↔false
    // pays one whole-map deep freeze walk + a `feature-flags:flags-changed`
    // dispatch per re-bind. This is intentional and correct — a re-bind
    // genuinely re-establishes the surface and consumers must see the
    // (re-)initial value — but it is not free; the churn is bounded by
    // how often the upstream session toggles `ready`, not by this
    // element. `identified` / `loading` re-dispatches are deduped by
    // their setters, so only `flags` (intentionally never deduped, see
    // `_setFlags`) and `error` actually re-fire on a no-op re-bind.
    //
    // A new session starts out empty: its Core publishes `{}` with
    // `identified: false` until the first evaluation is done. Taken over as
    // it is, every reconnect would blank the flags that were on screen — a
    // UI written as `!flag?.enabled` would flash its fallback each time the
    // network hiccups. So until this session has been identified once, an
    // empty map does not replace a filled one; it is held, and published
    // should the identity turn out to have no flags at all.
    let sessionIdentified = false;
    let held: FlagMap | null = null;
    this._unbindProxy = bind(proxy, (name, value) => {
      switch (name) {
        case "flags": {
          const next = _asFlagMap(value);
          if (!sessionIdentified && _isEmpty(next) && !_isEmpty(this._flags)) {
            held = next;
            break;
          }
          held = null;
          this._setFlags(next);
          break;
        }
        case "identified":
          if (value === true) {
            sessionIdentified = true;
            if (held !== null) {
              this._setFlags(held);
              held = null;
            }
          }
          this._setIdentified(value === true);
          break;
        case "loading":
          this._setLoading(value === true);
          break;
        case "error":
          this._setError(_asErrorOrNull(value));
          break;
        default:
          // Silently ignore unknown properties — forward compatibility
          // for future FlagsCore surface extensions.
          break;
      }
    });
  }

  private _unbindFromProxy(): void {
    if (this._unbindProxy) {
      this._unbindProxy();
      this._unbindProxy = null;
    }
  }

  private _detach(): void {
    this._generation++;
    this._unbindFromProxy();
    if (this._sessionEl && this._readyListener) {
      this._sessionEl.removeEventListener("auth0-session:ready-changed", this._readyListener);
    }
    this._readyListener = null;
    this._sessionEl = null;
    if (this._sessionObserver) {
      this._sessionObserver.disconnect();
      this._sessionObserver = null;
    }
    this._stopWaitingForTarget();
  }

  private _stopWaitingForTarget(): void {
    if (this._pendingTargetObserver) {
      this._pendingTargetObserver.disconnect();
      this._pendingTargetObserver = null;
    }
    this._stopPolling();
    if (this._pendingTargetTimeoutTimer) {
      clearTimeout(this._pendingTargetTimeoutTimer);
      this._pendingTargetTimeoutTimer = null;
    }
  }

  private _stopPolling(): void {
    if (this._pendingTargetPollTimer) {
      clearTimeout(this._pendingTargetPollTimer);
      this._pendingTargetPollTimer = null;
    }
  }

  /**
   * Rescue for target-resolution failures at attach time. Re-runs
   * {@link _resolveSession} on two complementary triggers:
   *
   * 1. **MutationObserver** (DOM tree changes). Catches element
   *    insertion and `id` attribute retargeting — fast and event-
   *    driven.
   * 2. **setInterval fallback** (property-level changes). Catches
   *    the case where the target element EXISTS in the DOM but its
   *    `.proxy` / `.ready` properties are assigned imperatively
   *    afterwards (custom-element upgrade firing a constructor that
   *    sets the getters, or an SDK that grafts the session surface
   *    onto a plain element). Property writes are invisible to
   *    MutationObserver, so only a timer can observe them.
   *
   * Both triggers share a single `_tryResolve` path and tear down in
   * one shot as soon as the target resolves, or — through
   * `_detach()` — when this element is detached, its target
   * attribute changes, or a later `_attach()` cycle supersedes this
   * one. Without this rescue, a framework that mounts `<feature-flags>`
   * before its session target (or before the session's property
   * upgrade) is fatal: the initial resolve failure sets `error` and
   * the element stays stuck at `flags={}` forever.
   *
   * The 30 s limit differs for a session that was there and left
   * (`lost`): a page may take it out for minutes and bring it back, which
   * worked as long as this element simply held on to it. The polling stops
   * and the error says so, but the DOM observer stays.
   */
  private _waitForTarget(myGen: number, lost: boolean): void {
    // No DOM to observe — bail. This keeps SSR / Node usage (where
    // `document` exists under happy-dom but may not have a `body`)
    // from throwing. Consumers in a live browser always have body.
    const root = document.body;
    /* v8 ignore start -- happy-dom and real browsers always expose a <body> on a connected element; guard is defensive */
    if (!root) return;
    /* v8 ignore stop */

    const tryResolve = (): void => {
      /* v8 ignore start -- `_detach` tears down both triggers before bumping `_generation` or after `disconnectedCallback` fires; a stale callback can only land if a dispatch raced past the teardown, which is not deterministically reproducible in tests */
      if (this._generation !== myGen) {
        this._stopWaitingForTarget();
        return;
      }
      if (!this.isConnected) {
        this._stopWaitingForTarget();
        return;
      }
      /* v8 ignore stop */
      const session = this._resolveSession();
      if (!session) return;  // keep waiting
      this._stopWaitingForTarget();
      // Clear the "did not resolve" error before the re-attach so
      // consumers see `error: null` synchronously with the attach.
      this._setError(null);
      this._attach();
    };

    const observer = new MutationObserver(tryResolve);
    // `attributes` + filter on `id` catches the case where an
    // already-present element gains the matching id later (e.g. an
    // SDK bootstraps a container and only then brands it with the
    // expected id).
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["id"],
    });
    this._pendingTargetObserver = observer;

    // Exponential-backoff poll covers property-level upgrades
    // (assignments / custom-element upgrades) that MutationObserver
    // cannot see. Starts at 200 ms — fast enough for the first render
    // tick to catch the upgrade — then doubles up to a 2 s ceiling so
    // a misconfigured `target` on a long-lived page costs only a
    // handful of wakeups per minute instead of one every 200 ms.
    // Re-armed via `setTimeout` chaining; teardown clears the latest
    // timer through `_pendingTargetPollTimer`.
    let nextDelay = 200;
    const POLL_MAX_DELAY_MS = 2_000;
    const schedulePoll = (): void => {
      const handle = setTimeout(() => {
        tryResolve();
        // Bail out if a teardown path (resolved, generation drift,
        // detach, hard-cap timeout) ran between scheduling and firing,
        // OR if `tryResolve()` synchronously re-armed the rescue (e.g.
        // a successful resolve called `_attach()` → `_detach()` →
        // a new `_waitForTarget()` cycle replaced the timer). The
        // strict identity check `!== handle` distinguishes "I am still
        // the latest scheduled timer" from "someone else already owns
        // the slot" — without it, a re-armed slot would get a second
        // re-arm chained on top.
        if (this._pendingTargetPollTimer !== handle) return;
        nextDelay = Math.min(nextDelay * 2, POLL_MAX_DELAY_MS);
        schedulePoll();
      }, nextDelay);
      const t = handle as unknown as { unref?: () => void };
      /* v8 ignore start -- `unref` is a Node-only extension; happy-dom / real browsers do not expose it */
      if (typeof t.unref === "function") t.unref();
      /* v8 ignore stop */
      this._pendingTargetPollTimer = handle;
    };
    schedulePoll();

    // Hard cap the rescue: if `target` is pointed at an id that never
    // arrives, we refuse to keep polling forever. 30 s is well past
    // any plausible framework / SSR hydration cycle — a target that
    // hasn't shown up by then is a configuration error, not a timing
    // race. Tears down both triggers so CPU/battery stay bounded on
    // long-lived pages with many mis-targeted elements. We also
    // surface a final `error` so consumers binding to it observe a
    // distinct "we gave up" state instead of the original "did not
    // resolve" message they may already have cleared.
    const timeout = setTimeout(() => {
      /* v8 ignore start -- defensive: _stopWaitingForTarget clears this timer before generation can drift, so a stale myGen here is not deterministically reachable */
      if (this._generation !== myGen) return;
      /* v8 ignore stop */
      if (lost) {
        this._stopPolling();
        this._setError(new Error(
          `[@csbc-dev/feature-flags] <feature-flags>: the session element "${this.target}" left the document and was not replaced within 30s. ` +
          "It is picked up again when an element with that id appears.",
        ));
        return;
      }
      this._stopWaitingForTarget();
      this._setError(new Error(
        `[@csbc-dev/feature-flags] <feature-flags>: target "${this.target}" did not resolve within 30s; giving up. ` +
        `To retry, set the \`target\` attribute to a different value and back, or re-insert the element into the DOM — ` +
        `re-assigning the SAME \`target\` value is a no-op (see attributeChangedCallback).`,
      ));
    }, 30_000);
    const tt = timeout as unknown as { unref?: () => void };
    /* v8 ignore start -- `unref` is a Node-only extension; happy-dom / real browsers do not expose it */
    if (typeof tt.unref === "function") tt.unref();
    /* v8 ignore stop */
    this._pendingTargetTimeoutTimer = timeout;
  }

  private _resolveSession(): SessionLike | null {
    const id = this.target;
    if (!id) return null;
    const el = document.getElementById(id);
    if (!el) return null;
    // Structural check: requires `.proxy` / `.ready`. We don't gate
    // on tag name so alternative session implementations can plug in.
    if (!("proxy" in el) || !("ready" in el)) return null;
    return el as SessionLike;
  }

  // --- State setters --------------------------------------------------------

  private _setFlags(next: FlagMap): void {
    // Flags are re-dispatched on every push from the proxy — NOT
    // deduped like `identified` / `loading`. Rationale:
    //   1. The upstream `FlagsCore` already dedupes via its own
    //      change-detection (providers only push when content
    //      actually differs), so the proxy does not deliver spurious
    //      duplicates in practice.
    //   2. Doing a content-level dedupe here would require stable
    //      serialization on the hot path — the cost dwarfs the
    //      (usually nil) saved downstream work.
    //   3. A missed dispatch is strictly worse than a redundant one:
    //      consumers binding through `data-wcs` tolerate a redundant
    //      assignment gracefully, but a silently dropped update is
    //      a bug that only surfaces in the rare case where two
    //      upstream snapshots happen to be ref-equal.
    this._flags = next;
    this.dispatchEvent(new CustomEvent("feature-flags:flags-changed", {
      detail: next,
      bubbles: true,
    }));
  }

  private _setIdentified(value: boolean): void {
    if (this._identified === value) return;
    this._identified = value;
    this.dispatchEvent(new CustomEvent("feature-flags:identified-changed", {
      detail: value,
      bubbles: true,
    }));
  }

  private _setLoading(value: boolean): void {
    if (this._loading === value) return;
    this._loading = value;
    this.dispatchEvent(new CustomEvent("feature-flags:loading-changed", {
      detail: value,
      bubbles: true,
    }));
  }

  private _setError(value: Error | null): void {
    // Dedupe only the null → null case. A non-null error is always
    // re-dispatched — a distinct failure must stay observable even
    // when it happens to === a prior by reference (the pathological
    // but test-asserted case).
    if (value === null && this._error === null) return;
    this._error = value;
    this.dispatchEvent(new CustomEvent("feature-flags:error", {
      detail: value,
      bubbles: true,
    }));
  }
}

function _isEmpty(map: FlagMap): boolean {
  return Object.keys(map).length === 0;
}

function _asFlagMap(value: unknown): FlagMap {
  if (value && typeof value === "object") {
    // Deep-freeze so consumers cannot mutate nested flag values (e.g.
    // Flagsmith's `{ enabled, value }` objects) via `values.flags.x.enabled = true`.
    //
    // Freeze-in-place, NOT clone: `<feature-flags>` is remote-only by
    // design, so the value reaching this `bind()` callback was just
    // deserialized off the wire by `RemoteCoreProxy` — a fresh object
    // graph this Shell solely owns. The Core already did a
    // `deepCloneAndFreeze` on the server before serialization; cloning
    // a second time here would be redundant work on the update hot
    // path with no upstream owner left to isolate from.
    return deepFreeze(value as FlagMap);
  }
  return EMPTY_FLAGS;
}

/**
 * Copy of `attrs` without its top-level `undefined` entries (see
 * `identify()`). `Object.fromEntries` defines own data properties, so an
 * own `__proto__` key stays an entry instead of re-pointing the copy's
 * prototype (which would make the whole argument a non-JSON value).
 */
function _withoutUndefinedEntries(attrs: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== undefined));
}

/**
 * Message of the `Error` that stands in for an `error` payload nothing
 * readable can be extracted from.
 */
const UNSERIALIZABLE_ERROR_PAYLOAD = "[unserializable error payload]";

/**
 * The proxy's `error` value as an `Error` (or `null` to clear).
 *
 * Never throws: it runs inside the `bind()` callback, where a throw during
 * the initial sync makes `bind()` tear down its listeners and rethrow
 * (leaving this element unbound), and a throw on an update leaves `error`
 * stale. A payload whose `instanceof` / field reads / `String()` throw — a
 * revoked `Proxy`, a throwing getter, `Object.create(null)`, … — becomes
 * the `"[unserializable error payload]"` sentinel instead.
 */
function _asErrorOrNull(value: unknown): Error | null {
  if (value === null || value === undefined) return null;
  try {
    return _payloadToError(value);
  } catch {
    return new Error(UNSERIALIZABLE_ERROR_PAYLOAD);
  }
}

function _payloadToError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === "string") return new Error(value);
  if (typeof value === "object") {
    // Prefer an explicit `message` field — covers Error-shaped POJOs
    // and remote errors deserialized as plain objects, notably the
    // `{ name, message, code? }` that `FlagsCore` publishes. Restore
    // `name`, `code` and `cause` from the same payload so consumers can
    // still distinguish AbortError / TypeError / etc. after the
    // round-trip through the wire flattens the prototype chain. `cause`
    // is forwarded as a shallow value (no recursive rebuild) — we trust
    // the producer to keep it shallow; pathological cycles would
    // already have failed serialization upstream.
    //
    // An empty `message` is accepted only alongside a non-empty `name`:
    // that pair is what `FlagsCore` sends for a bare `new Error()`, and
    // restoring it keeps `el.error` identical to the original error. A
    // lone empty `message` is not Error-shaped enough and falls through.
    const msg = (value as { message?: unknown }).message;
    const name = (value as { name?: unknown }).name;
    if (typeof msg === "string" && (msg.length > 0 || (typeof name === "string" && name.length > 0))) {
      return _restoreErrorMeta(new Error(msg), value);
    }
    // Fall back to `String(value)` so callers that supply a custom
    // toString() still surface a useful message. Two results are
    // rejected as useless and routed to the JSON-stringify fallback
    // instead:
    //   - `"[object Object]"` — the default Object.prototype.toString
    //     sentinel; a plain `{ code, detail }` POJO must not flatten
    //     to it.
    //   - `""` — an empty string. `String([])` is `""`, and an array
    //     payload (or any object whose toString() returns empty) would
    //     otherwise become a useless `new Error("")` with no message
    //     on the error channel. JSON-stringifying keeps the payload's
    //     contents observable to consumers binding to `error`.
    // A `String()` that throws is as useless as an empty one. That is
    // not only a hostile in-process value: a JSON object whose own
    // `toString` is not a function (`{"toString":1}`) — which the remote
    // wire can carry — has no string form either.
    let s = "";
    try {
      s = String(value);
    } catch {
      // keep `s` empty
    }
    if (s !== "[object Object]" && s !== "") return new Error(s);
    try {
      return new Error(JSON.stringify(value));
    } catch {
      // `JSON.stringify` threw (cycle / BigInt). Surface `s` if it
      // carries anything, otherwise a stable sentinel — never an
      // empty-message Error.
      return new Error(s !== "" ? s : UNSERIALIZABLE_ERROR_PAYLOAD);
    }
  }
  return new Error(String(value));
}

function _restoreErrorMeta(err: Error, source: unknown): Error {
  const name = (source as { name?: unknown }).name;
  if (typeof name === "string" && name.length > 0) err.name = name;
  // String `code` only — the shape `FlagsCore` publishes (and Node system
  // errors use), mirroring how `@wc-bindable/remote` revives a `throw`.
  const code = (source as { code?: unknown }).code;
  if (typeof code === "string") (err as Error & { code?: string }).code = code;
  // `cause` is structurally optional on Error in ES2022. Use the
  // bracket form so older lib targets accept the assignment without a
  // declaration merge.
  if ("cause" in (source as object)) {
    (err as Error & { cause?: unknown }).cause = (source as { cause?: unknown }).cause;
  }
  return err;
}
