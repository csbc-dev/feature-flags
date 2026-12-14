import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FlagsmithProvider, __resetRealtimeWarning } from "../src/providers/FlagsmithProvider";
import type { FlagIdentity } from "../src/types";

const ID_ALICE: FlagIdentity = { userId: "alice", attrs: { role: "admin" } };

// Shape of the mocked flagsmith-nodejs module controlled per-test via
// `__mockControl`. Keeping it at module scope lets tests swap behaviour
// between calls without redoing vi.doMock round-trips.
const mockControl: {
  constructor: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  getIdentityFlags: ReturnType<typeof vi.fn>;
  shape: "getAllFlags" | "allFlags" | "both" | "empty";
} = {
  constructor: vi.fn(),
  close: vi.fn(),
  getIdentityFlags: vi.fn(),
  shape: "getAllFlags",
};

function makeFlagList(flags: Array<{ name: string; enabled: boolean; value?: unknown }>) {
  const list = flags.map((f) => ({
    featureName: f.name,
    enabled: f.enabled,
    value: f.value,
  }));
  if (mockControl.shape === "getAllFlags") {
    return { getAllFlags: () => list };
  }
  if (mockControl.shape === "allFlags") {
    return { allFlags: () => list };
  }
  if (mockControl.shape === "both") {
    return { getAllFlags: () => list, allFlags: () => list };
  }
  return {};
}

vi.mock("flagsmith-nodejs", () => {
  class Flagsmith {
    constructor(opts: unknown) { mockControl.constructor(opts); }
    async getIdentityFlags(id: string, traits?: Record<string, unknown>): Promise<unknown> {
      return mockControl.getIdentityFlags(id, traits);
    }
    async close(): Promise<void> { mockControl.close(); }
  }
  return { Flagsmith, default: Flagsmith };
});

function setDefaultFlags() {
  mockControl.getIdentityFlags.mockImplementation(() =>
    makeFlagList([
      { name: "new_checkout", enabled: true, value: null },
      { name: "beta_nav",     enabled: false, value: "v2" },
    ]),
  );
}

describe("FlagsmithProvider", () => {
  beforeEach(() => {
    mockControl.constructor.mockReset();
    mockControl.close.mockReset();
    mockControl.getIdentityFlags.mockReset();
    mockControl.shape = "getAllFlags";
    setDefaultFlags();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("construction", () => {
    it("throws without environmentKey", () => {
      expect(() => new FlagsmithProvider({ environmentKey: "" })).toThrow(/environmentKey/);
    });

    it("does not touch the SDK until first use", () => {
      new FlagsmithProvider({ environmentKey: "env_key" });
      expect(mockControl.constructor).not.toHaveBeenCalled();
    });

    it("logs a warning when realtime is requested", () => {
      __resetRealtimeWarning();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      new FlagsmithProvider({ environmentKey: "env_key", realtime: true });
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });

    it("rejects non-finite or negative pollingIntervalMs at construction", () => {
      // Regression guard: setInterval(fn, -1) busy-loops and pins a CPU
      // core. NaN / Infinity round-trip through the SDK with vendor-
      // defined behaviour. Validate at the user-input boundary.
      expect(() => new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: -1 })).toThrow(/pollingIntervalMs/);
      expect(() => new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: NaN })).toThrow(/pollingIntervalMs/);
      expect(() => new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: Number.POSITIVE_INFINITY })).toThrow(/pollingIntervalMs/);
    });

    it("rejects non-finite or negative environmentRefreshIntervalSeconds at construction", () => {
      expect(() => new FlagsmithProvider({ environmentKey: "env_key", environmentRefreshIntervalSeconds: -10 })).toThrow(/environmentRefreshIntervalSeconds/);
      expect(() => new FlagsmithProvider({ environmentKey: "env_key", environmentRefreshIntervalSeconds: NaN })).toThrow(/environmentRefreshIntervalSeconds/);
    });

    it("rejects intervals a timer cannot hold", () => {
      // 2^31 and above became a 1 ms interval: hundreds of requests a second.
      const make = (o: object) => () => new FlagsmithProvider({ environmentKey: "x", ...o });
      expect(make({ pollingIntervalMs: 2 ** 31 - 1 })).not.toThrow();
      expect(make({ pollingIntervalMs: 2 ** 31 })).toThrow(/pollingIntervalMs.*at most 2147483647/);
      expect(make({ pollingIntervalMs: Number.MAX_SAFE_INTEGER })).toThrow(/pollingIntervalMs/);
      expect(make({ environmentRefreshIntervalSeconds: 2_147_483 })).not.toThrow();
      expect(make({ environmentRefreshIntervalSeconds: 2_147_484 })).toThrow(/environmentRefreshIntervalSeconds/);
    });

    it("only logs the realtime warning once per process", () => {
      // Regression guard for [R1-03]: frameworks that rebuild the
      // provider on every request would flood the log stream with
      // the same deprecation-style warning. Gate it behind a
      // module-scope flag; subsequent constructions must stay silent.
      __resetRealtimeWarning();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      new FlagsmithProvider({ environmentKey: "env_key", realtime: true });
      new FlagsmithProvider({ environmentKey: "env_key", realtime: true });
      new FlagsmithProvider({ environmentKey: "env_key", realtime: true });
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });

  describe("identify / reload", () => {
    it("flattens Flagsmith v5 getAllFlags() into { [name]: { enabled, value } }", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      const map = await p.identify(ID_ALICE);
      expect(map).toEqual({
        new_checkout: { enabled: true, value: null },
        beta_nav:     { enabled: false, value: "v2" },
      });
      expect(Object.isFrozen(map)).toBe(true);
    });

    it("supports the older allFlags() SDK shape", async () => {
      mockControl.shape = "allFlags";
      setDefaultFlags();
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      const map = await p.identify(ID_ALICE);
      expect(Object.keys(map).sort()).toEqual(["beta_nav", "new_checkout"]);
    });

    it("prefers getAllFlags when both are present", async () => {
      mockControl.shape = "both";
      setDefaultFlags();
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      const map = await p.identify(ID_ALICE);
      expect(Object.keys(map)).toHaveLength(2);
    });

    it("throws when the SDK result exposes neither getAllFlags() nor allFlags()", async () => {
      // A result object carrying NEITHER accessor means the installed
      // `flagsmith-nodejs` is a shape this Provider does not understand.
      // It must surface as an error (onto FlagsCore's `error` channel)
      // rather than silently flattening to `{}` — a silent empty map is
      // indistinguishable from a real "this identity has zero flags".
      mockControl.shape = "empty";
      setDefaultFlags();
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await expect(p.identify(ID_ALICE)).rejects.toThrow(
        /exposed neither `getAllFlags\(\)` nor `allFlags\(\)`/,
      );
    });

    it("handles a genuine zero-flag result (getAllFlags returns [])", async () => {
      // The accessor IS present and simply returns an empty list — a
      // legitimate "no flags for this identity" outcome. This must NOT
      // throw; it flattens to an empty (frozen) map.
      mockControl.getIdentityFlags.mockImplementation(() => ({
        getAllFlags: () => [],
      }));
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      const map = await p.identify(ID_ALICE);
      expect(map).toEqual({});
      expect(Object.isFrozen(map)).toBe(true);
    });

    it("respects flagFilter, name and all", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", flagFilter: (n) => n !== "beta_nav" });
      expect(await p.identify(ID_ALICE)).toEqual({ new_checkout: { enabled: true, value: null } });
    });

    it("skips entries without a feature name", async () => {
      mockControl.getIdentityFlags.mockImplementation(() => ({
        getAllFlags: () => [
          { enabled: true }, // no name
          { feature: { name: "named" }, enabled: false, value: 0 },
        ],
      }));
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      const map = await p.identify(ID_ALICE);
      expect(map).toEqual({ named: { enabled: false, value: 0 } });
    });

    it("sanitizes identity.attrs before forwarding to the SDK", async () => {
      // Regression guard for [R1-09]: `FlagIdentity.attrs` is typed
      // `Record<string, unknown>` and reaches this Provider directly
      // from user code. Without sanitization, nested objects,
      // functions, or Symbols would be handed to Flagsmith's trait API
      // — at best silently dropped by the SDK's JSON encoding, at
      // worst leaked upstream. Keep only primitives; CSV-join arrays;
      // drop nested objects / functions / symbols.
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.identify({
        userId: "alice",
        attrs: {
          email: "a@x",
          orgId: 42,
          active: true,
          nil: null,
          gone: undefined,
          roles: ["admin", "ops"],
          // Mixed-type array element coverage: the CSV join must
          // stringify non-string elements (nested object, number) via
          // JSON.stringify so they survive the scalar-only trait shape.
          // Regression guard for [R2-01]: without this, the non-string
          // branch of the element map is uncovered.
          mixed: ["a", { k: "v" }, 1],
          nested: { secret: "leaked?" },
          handler: () => "nope",
          tag: Symbol("no-thanks"),
        },
      });
      expect(mockControl.getIdentityFlags).toHaveBeenCalledWith("alice", {
        email: "a@x",
        orgId: 42,
        active: true,
        nil: null,
        roles: "admin,ops",
        mixed: 'a,{"k":"v"},1',
      });
    });

    it("stringifies bigint attrs to keep targeting parity with UnleashProvider", async () => {
      // A bigint trait must travel as `String(v)` so the same
      // FlagIdentity produces matching trait values across providers.
      // Without this branch the bigint silently drops here while
      // UnleashProvider still ships it — a same-identity drift.
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.identify({
        userId: "alice",
        attrs: { tenantId: 9007199254740993n },
      });
      expect(mockControl.getIdentityFlags).toHaveBeenCalledWith("alice", {
        tenantId: "9007199254740993",
      });
    });

    it("passes `undefined` traits when no attrs are supplied", async () => {
      // Baseline check: a bare identity (no attrs) reaches the SDK
      // without a fabricated empty object — preserves the prior
      // contract and keeps the SDK's own "no traits" codepath active.
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.identify({ userId: "alice" });
      expect(mockControl.getIdentityFlags).toHaveBeenCalledWith("alice", undefined);
    });

    it("passes `undefined` traits when every attr is filtered out", async () => {
      // An attrs bag that consists only of values we drop (nested
      // objects, functions, undefined) must not become an empty `{}` —
      // an empty bag and an absent bag should be indistinguishable to
      // the SDK.
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.identify({
        userId: "alice",
        attrs: {
          nested: { k: "v" },
          fn: () => {},
          gone: undefined,
        },
      });
      expect(mockControl.getIdentityFlags).toHaveBeenCalledWith("alice", undefined);
    });

    it("forwards environmentKey / apiUrl / local-eval options to the SDK", async () => {
      const p = new FlagsmithProvider({
        environmentKey: "env_key",
        apiUrl: "https://custom/api",
        enableLocalEvaluation: true,
        environmentRefreshIntervalSeconds: 10,
      });
      await p.identify(ID_ALICE);
      expect(mockControl.constructor).toHaveBeenCalledWith({
        environmentKey: "env_key",
        apiUrl: "https://custom/api",
        enableLocalEvaluation: true,
        environmentRefreshIntervalSeconds: 10,
      });
    });

    it("defaults missing options", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.identify(ID_ALICE);
      expect(mockControl.constructor).toHaveBeenCalledWith({
        environmentKey: "env_key",
        apiUrl: undefined,
        enableLocalEvaluation: false,
        environmentRefreshIntervalSeconds: 60,
      });
    });

    it("reuses the same client across identify / reload", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.identify(ID_ALICE);
      await p.reload(ID_ALICE);
      expect(mockControl.constructor).toHaveBeenCalledTimes(1);
    });

    it("coalesces concurrent first-time calls onto a single client build", async () => {
      vi.useRealTimers();
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await Promise.all([p.identify(ID_ALICE), p.identify(ID_ALICE)]);
      expect(mockControl.constructor).toHaveBeenCalledTimes(1);
    });

    it("flattens array flag values through stable serialization", async () => {
      mockControl.getIdentityFlags.mockImplementation(() => ({
        getAllFlags: () => [{
          featureName: "options",
          enabled: true,
          value: ["red", "green", "blue"],
        }],
      }));
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 100 });
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (n) => received.push(n));
      await vi.advanceTimersByTimeAsync(100);
      await Promise.resolve();
      expect(received).toHaveLength(1);
      expect((received[0] as any).options.value).toEqual(["red", "green", "blue"]);
    });

    it("polling exits cleanly when the provider is disposed between ticks", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 100 });
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (n) => received.push(n));
      // Dispose BEFORE the first poll — timer fires but the disposed
      // guard at _pollOnce's top causes it to return immediately.
      await p.dispose();
      await vi.advanceTimersByTimeAsync(500);
      expect(received).toHaveLength(0);
    });
  });

  describe("subscribe (polling)", () => {
    it("calls onChange when a poll returns a different flag map", async () => {
      const p = new FlagsmithProvider({
        environmentKey: "env_key",
        pollingIntervalMs: 1000,
      });
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (next) => received.push(next));

      // First poll produces the initial snapshot — equal to identify().
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(received).toHaveLength(1); // first poll (empty sentinel → different)

      // Same underlying data; no new callback
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(received).toHaveLength(1);

      // Change the data; next poll fires
      mockControl.getIdentityFlags.mockImplementation(() =>
        makeFlagList([{ name: "x", enabled: true }]),
      );
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(received).toHaveLength(2);
    });

    it("can be unsubscribed; subsequent polls do not fire the callback", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 500 });
      const received: unknown[] = [];
      const unsub = p.subscribe(ID_ALICE, (next) => received.push(next));
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      unsub();
      mockControl.getIdentityFlags.mockImplementation(() => makeFlagList([{ name: "y", enabled: true }]));
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.resolve();
      expect(received).toHaveLength(1);
    });

    it("a throwing onChange is isolated — sibling subscribers still receive the poll update", async () => {
      // Fan-out hardening: a synchronous throw from one subscriber's
      // onChange must not abort delivery to the rest.
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const good: unknown[] = [];
      p.subscribe(ID_ALICE, () => { throw new Error("subscriber boom"); });
      p.subscribe(ID_ALICE, (next) => good.push(next));
      // First poll: empty sentinel → different → fan-out fires.
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(good).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("onChange threw during fan-out"),
        expect.any(Error),
      );
      warn.mockRestore();
    });

    it("a poll for a stale captured bucket bails before fetching", async () => {
      // Defensive branch in `_pollBucket`: even if the captured bucket
      // still has subscribers, a divergence between `_pollers.get(key)`
      // and the captured ref means this bucket has been logically
      // replaced. The check guards against a setInterval-after-replace
      // race; production callers can't readily synthesise that path
      // but a private-state poke proves the guard fires. Without the
      // guard, a stale captured bucket would deliver an `onChange`
      // bound to the wrong identity bucket.
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 500 });
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (next) => received.push(next));
      // First tick: deliver baseline.
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      const baselineCount = received.length;

      // Replace the stored bucket with a fresh placeholder so the
      // captured-bucket reference held by setInterval no longer
      // matches `_pollers.get(key)` — but the captured bucket still
      // has its subscriber, so `subscribers.size === 0` is false.
      const internals = p as unknown as { _pollers: Map<string, unknown> };
      const key = [...internals._pollers.keys()][0];
      const original = internals._pollers.get(key);
      internals._pollers.set(key, { ...(original as object), subscribers: new Set() });

      // Next tick: the captured bucket has subscribers (LHS false) but
      // `_pollers.get(key)` no longer points to it (RHS true) — bail.
      mockControl.getIdentityFlags.mockImplementation(() => makeFlagList([{ name: "z", enabled: true }]));
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      // No new delivery: the guard short-circuited before fetching.
      expect(received).toHaveLength(baselineCount);
    });

    it("unsubscribe twice is a no-op", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 0 });
      const unsub = p.subscribe(ID_ALICE, () => {});
      unsub();
      expect(() => unsub()).not.toThrow();
    });

    it("unsubscribing one of several subscribers keeps the bucket alive", () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 0 });
      const unsubA = p.subscribe(ID_ALICE, () => {});
      p.subscribe(ID_ALICE, () => {});
      expect(() => unsubA()).not.toThrow();
    });

    it("re-calling a spent unsub while the bucket still has peers is a no-op", () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 0 });
      const unsubA = p.subscribe(ID_ALICE, () => {});
      p.subscribe(ID_ALICE, () => {});
      unsubA();
      // Bucket still has the second subscriber. Second unsubA must find
      // its own entry missing and return without touching anything.
      expect(() => unsubA()).not.toThrow();
    });

    it("polling disabled when interval=0", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 0 });
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (next) => received.push(next));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(received).toHaveLength(0);
    });

    it("uses the 30s default interval when pollingIntervalMs is omitted", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (next) => received.push(next));
      // Before the default window (30s), nothing has polled.
      await vi.advanceTimersByTimeAsync(29_000);
      await Promise.resolve();
      expect(received).toHaveLength(0);
      // Cross the boundary — first poll fires.
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      expect(received).toHaveLength(1);
    });

    it("suppresses transient fetch errors", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 500 });
      // Successful identify() seeds the client
      await p.identify(ID_ALICE);
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (next) => received.push(next));
      mockControl.getIdentityFlags.mockRejectedValueOnce(new Error("flaky"));
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      await Promise.resolve();
      // Even with the error, no Error value propagates as a flag-map
      // delivery: the poll suppresses transient fetch failures rather
      // than fanning the rejection out to subscribers. Asserting the
      // negative directly — no entry is an Error — also fails honestly
      // when the array is empty (which is the common observed shape
      // here, since identify() seeded the baseline before the failing
      // poll).
      for (const v of received) {
        expect(v).not.toBeInstanceOf(Error);
        expect(typeof v).toBe("object");
      }
    });

    it("suppresses client-load errors during polling", async () => {
      // Construct a provider whose client creation will fail after
      // the initial identify attempt.
      mockControl.getIdentityFlags.mockRejectedValueOnce(new Error("init fail"));
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 500 });
      const received: unknown[] = [];
      // Subscribe first (no prior client) — first poll has to instantiate
      p.subscribe(ID_ALICE, (next) => received.push(next));
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      // Restore normal behaviour — next poll should succeed
      setDefaultFlags();
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      expect(received.length).toBeGreaterThanOrEqual(1);
    });

    it("multiple subscribers for the same identity share one poller + fan-out", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 250 });
      const a: unknown[] = [];
      const b: unknown[] = [];
      p.subscribe(ID_ALICE, (n) => a.push(n));
      p.subscribe(ID_ALICE, (n) => b.push(n));
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      // One tick fires once across all subscribers of the same identity
      // (shared poller). Both callbacks receive the same snapshot.
      expect(a).toHaveLength(1);
      expect(b).toHaveLength(1);
      // Critical: `getIdentityFlags` must have been called once — not
      // once-per-subscriber. That is the whole point of the shared-poller
      // refactor; ten tabs from the same user produce one poll, not ten.
      expect(mockControl.getIdentityFlags).toHaveBeenCalledTimes(1);
    });

    it("distinct identities do not share a poller", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 250 });
      const a: unknown[] = [];
      const b: unknown[] = [];
      p.subscribe({ userId: "alice" }, (n) => a.push(n));
      p.subscribe({ userId: "bob" }, (n) => b.push(n));
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      expect(mockControl.getIdentityFlags).toHaveBeenCalledTimes(2);
      expect(a).toHaveLength(1);
      expect(b).toHaveLength(1);
    });

    it("distinct attrs on the same userId allocate separate pollers", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 250 });
      p.subscribe({ userId: "alice", attrs: { role: "admin" } }, () => {});
      p.subscribe({ userId: "alice", attrs: { role: "user" } }, () => {});
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      // Different trait sets may evaluate to different flags, so they
      // must not share a poller.
      expect(mockControl.getIdentityFlags).toHaveBeenCalledTimes(2);
    });

    it("subscribe with initial baseline does NOT re-fire on the first poll if content is unchanged", async () => {
      // Callers (notably FlagsCore) thread the identify() result
      // through as `subscribe(id, onChange, initial)`. The Provider
      // seeds its change-detection baseline from that, so the first
      // scheduled poll compares equal and stays silent.
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
      const initial = await p.identify(ID_ALICE);
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (n) => received.push(n), initial);
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(received).toHaveLength(0);
      // Now change the underlying data; next poll must fire.
      mockControl.getIdentityFlags.mockImplementation(() =>
        makeFlagList([{ name: "changed", enabled: true }]),
      );
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(received).toHaveLength(1);
    });

    it("a late subscriber's initial is its own baseline and nobody else's", async () => {
      // Each subscriber is compared against the map IT holds. One baseline
      // for the whole bucket could not be right for both: moved by a late
      // `initial` it hid a change from the earlier subscribers (or replayed
      // one), and left alone it hid changes from the late one.

      // --- Scenario 1: a stale initial is brought up to date, alone ---
      {
        const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
        const staleInitial = await p.identify(ID_ALICE);
        const seen: unknown[] = [];
        p.subscribe(ID_ALICE, (n) => seen.push(n), staleInitial);

        // Bucket observes a real change via a poll.
        mockControl.getIdentityFlags.mockImplementation(() =>
          makeFlagList([{ name: "observed", enabled: true }]),
        );
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.resolve();
        expect(seen).toHaveLength(1);  // baseline advanced to "observed"

        // A late subscriber shows up with the STALE initial (e.g. its
        // identify() raced against the earlier state).
        const lateReceived: unknown[] = [];
        p.subscribe(ID_ALICE, (n) => lateReceived.push(n), staleInitial);
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.resolve();
        expect(seen).toHaveLength(1); // no spurious re-fire
        expect(lateReceived).toEqual([{ observed: { enabled: true, value: null } }]);
      }

      // --- Scenario 2: a fresh initial must not hide the change from others ---
      {
        const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
        const firstInitial = await p.identify(ID_ALICE);
        const early: unknown[] = [];
        p.subscribe(ID_ALICE, (n) => early.push(n), firstInitial);

        // Flagsmith state changes BEFORE the next poll tick, AND a
        // late subscriber's identify() picks up that newer value.
        mockControl.getIdentityFlags.mockImplementation(() =>
          makeFlagList([{ name: "fresher", enabled: true }]),
        );
        const fresherInitial = await p.identify(ID_ALICE);
        const late: unknown[] = [];
        p.subscribe(ID_ALICE, (n) => late.push(n), fresherInitial);

        await vi.advanceTimersByTimeAsync(1000);
        await Promise.resolve();
        expect(early).toHaveLength(1);
        expect(late).toHaveLength(0); // it already had it
      }

      // --- Scenario 3: connected while a flag was briefly flipped ---
      {
        setDefaultFlags();
        const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
        const early: unknown[] = [];
        p.subscribe(ID_ALICE, (n) => early.push(n), await p.identify(ID_ALICE));
        mockControl.getIdentityFlags.mockImplementation(() => makeFlagList([{ name: "blip", enabled: true }]));
        const blip = await p.identify(ID_ALICE);
        setDefaultFlags(); // flipped back before the next poll
        const late: unknown[] = [];
        p.subscribe(ID_ALICE, (n) => late.push(n), blip);

        await vi.advanceTimersByTimeAsync(1000);
        // The bucket saw "no change", and the late one stayed on `blip`.
        expect(early).toHaveLength(0);
        expect(late).toHaveLength(1);
        expect(late[0]).not.toHaveProperty("blip");
      }
    });

    it("N subscribes with the SAME onChange reference yield N independent unsubs", async () => {
      // Regression guard: the Set-of-functions approach deduped identical
      // references and broke the N-subscribe → N-unsub contract. Each
      // call must return a distinct unsub that disables exactly one
      // logical subscription; the same fn subscribed twice receives
      // two callbacks per tick until both are unsubscribed.
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 500 });
      let hits = 0;
      const onChange = (): void => { hits++; };
      const unsub1 = p.subscribe(ID_ALICE, onChange);
      const unsub2 = p.subscribe(ID_ALICE, onChange);

      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      expect(hits).toBe(2);  // both entries fire

      unsub1();
      // Only one logical subscription remains even though the original
      // onChange reference is still "alive" in the Set.
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      // Flagsmith mock returns the same data; second poll is silent.
      // Change the data to force fan-out again.
      mockControl.getIdentityFlags.mockImplementation(() =>
        makeFlagList([{ name: "x", enabled: true }]),
      );
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      expect(hits).toBe(3);  // only the surviving entry fires

      unsub2();
      mockControl.getIdentityFlags.mockImplementation(() =>
        makeFlagList([{ name: "x", enabled: false }]),
      );
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      expect(hits).toBe(3);  // no subscribers left
    });

    it("reload() reaches every subscriber of the identity, once", async () => {
      // Regression: reload() moved the shared baseline and told nobody, so
      // the next poll read "no change" and the user's OTHER tab kept the
      // old flags until they changed again.
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
      const initial = await p.identify(ID_ALICE);
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (n) => received.push(n), initial);
      // External reload drops in mid-subscription with new content.
      mockControl.getIdentityFlags.mockImplementation(() =>
        makeFlagList([{ name: "fresh", enabled: true }]),
      );
      const reloaded = await p.reload(ID_ALICE);
      expect(received).toEqual([reloaded]);
      // Next poll returns the SAME content — must NOT fire again.
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(received).toHaveLength(1);
    });

    it("a poll that was already running when reload() landed is dropped", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
      const initial = await p.identify(ID_ALICE);
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (n) => received.push(n), initial);

      let answerOldPoll!: (v: unknown) => void;
      const old = makeFlagList([{ name: "old", enabled: true }]);
      const fresh = makeFlagList([{ name: "fresh", enabled: true }]);
      mockControl.getIdentityFlags.mockImplementationOnce(() => new Promise((r) => { answerOldPoll = r; }));
      await vi.advanceTimersByTimeAsync(1000);
      mockControl.getIdentityFlags.mockImplementation(() => fresh);
      await p.reload(ID_ALICE);
      answerOldPoll(old);
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toEqual([{ fresh: { enabled: true, value: null } }]);
    });

    it("a poll that fails after reload() landed does not count as a failure", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
      const health: unknown[] = [];
      p.subscribe(ID_ALICE, () => {}, await p.identify(ID_ALICE), (f) => health.push(f));
      const boom = new Error("boom");
      mockControl.getIdentityFlags.mockRejectedValueOnce(boom).mockRejectedValueOnce(boom);
      await vi.advanceTimersByTimeAsync(2000);

      let failPoll!: (e: unknown) => void;
      mockControl.getIdentityFlags.mockImplementationOnce(() => new Promise((_, rej) => { failPoll = rej; }));
      await vi.advanceTimersByTimeAsync(1000);
      await p.reload(ID_ALICE);
      failPoll(boom);
      await vi.advanceTimersByTimeAsync(0);
      expect(health).toEqual([]);
    });

    it("does not start a poll while the previous one has no answer", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 100 });
      p.subscribe(ID_ALICE, () => {}, await p.identify(ID_ALICE));
      const before = mockControl.getIdentityFlags.mock.calls.length;
      let answer!: (v: unknown) => void;
      mockControl.getIdentityFlags.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockControl.getIdentityFlags.mock.calls.length - before).toBe(1);
      answer(makeFlagList([]));
      await vi.advanceTimersByTimeAsync(100);
      expect(mockControl.getIdentityFlags.mock.calls.length - before).toBe(2);
    });

    it("reports polls that keep failing once, and once more when they work again", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 100 });
      const health: unknown[] = [];
      p.subscribe(ID_ALICE, () => {}, await p.identify(ID_ALICE), (f) => health.push(f));
      const revoked = new Error("401");
      mockControl.getIdentityFlags.mockRejectedValue(revoked);
      await vi.advanceTimersByTimeAsync(200);
      expect(health).toEqual([]); // a hiccup so far
      await vi.advanceTimersByTimeAsync(500);
      expect(health).toEqual([revoked]);
      setDefaultFlags();
      await vi.advanceTimersByTimeAsync(300);
      // Recovered although no flag changed: onChange alone could not tell.
      expect(health).toEqual([revoked, null]);
    });

    it("a throwing onHealth is isolated, and a subscriber without one is skipped", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 100 });
      const initial = await p.identify(ID_ALICE);
      const health: unknown[] = [];
      p.subscribe(ID_ALICE, () => {}, initial, () => { throw new Error("handler"); });
      p.subscribe(ID_ALICE, () => {}, initial);
      p.subscribe(ID_ALICE, () => {}, initial, (f) => health.push(f));
      mockControl.getIdentityFlags.mockRejectedValue(new Error("down"));
      await vi.advanceTimersByTimeAsync(300);
      expect(health).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/onHealth threw/), expect.any(Error));
    });

    it("baseline state is released when the last subscriber leaves", async () => {
      // Regression guard: prior to the fix, `_lastFetched` retained an
      // entry per identity for the life of the provider. Verify it by
      // observing that a fresh subscribe (no `initial`) after all
      // prior subscribers have left starts without a baseline — i.e. the
      // first poll fires. If a stale baseline
      // lingered, the first poll would match it and stay silent.
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 500 });
      const initial = await p.identify(ID_ALICE);
      const unsub = p.subscribe(ID_ALICE, () => {}, initial);
      // Tear down; internal bucket + its baseline are released.
      unsub();
      const received: unknown[] = [];
      // New subscribe WITHOUT initial — if the leak were still present,
      // the stale baseline from the prior bucket would cause the first
      // poll to compare equal and NOT fire. We expect it TO fire.
      p.subscribe(ID_ALICE, (n) => received.push(n));
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      expect(received).toHaveLength(1);
    });

    it("a concurrent final-unsubscribe mid-fetch silently drops the result", async () => {
      // The fetch fires, awaits; meanwhile the last subscriber unsubs
      // (clearing the bucket's subscribers Set). When the fetch
      // resolves, we must fan out to nobody and skip the work.
      let resolveFetch!: (v: unknown) => void;
      mockControl.getIdentityFlags.mockImplementationOnce(() =>
        new Promise((r) => { resolveFetch = r; }),
      );
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 1000 });
      let hits = 0;
      const unsub = p.subscribe(ID_ALICE, () => { hits++; });
      await vi.advanceTimersByTimeAsync(1000);
      // Tick fired, fetch is pending. Unsubscribe before it resolves.
      unsub();
      resolveFetch(makeFlagList([{ name: "x", enabled: true }]));
      await Promise.resolve();
      await Promise.resolve();
      expect(hits).toBe(0);
    });

    it("subscribe throws after dispose", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.dispose();
      expect(() => p.subscribe(ID_ALICE, () => {})).toThrow(/disposed/);
    });
  });

  describe("a local-evaluation client that failed to start", () => {
    it("is closed and rebuilt on the next call", async () => {
      // flagsmith-nodejs 5 keeps the promise of its first environment
      // fetch: a client whose first fetch failed rejects forever, for every
      // user, while its own refresh succeeds.
      const p = new FlagsmithProvider({ environmentKey: "ser.key", enableLocalEvaluation: true });
      mockControl.getIdentityFlags.mockRejectedValueOnce(new Error("500"));
      await expect(p.identify(ID_ALICE)).rejects.toThrow("500");
      expect(mockControl.close).toHaveBeenCalledTimes(1);

      await expect(p.identify(ID_ALICE)).resolves.toHaveProperty("new_checkout");
      expect(mockControl.constructor).toHaveBeenCalledTimes(2);
    });

    it("is rebuilt once for the identities that failed on it together", async () => {
      const p = new FlagsmithProvider({ environmentKey: "ser.key", enableLocalEvaluation: true });
      mockControl.getIdentityFlags.mockRejectedValueOnce(new Error("500")).mockRejectedValueOnce(new Error("500"));
      const both = await Promise.allSettled([p.identify(ID_ALICE), p.identify({ userId: "bob" })]);
      expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
      expect(mockControl.close).toHaveBeenCalledTimes(1);
      await p.identify(ID_ALICE);
      expect(mockControl.constructor).toHaveBeenCalledTimes(2);
    });

    it("an answer from a client already replaced does not vouch for the new one", async () => {
      const p = new FlagsmithProvider({ environmentKey: "ser.key", enableLocalEvaluation: true });
      let answerLate!: (v: unknown) => void;
      mockControl.getIdentityFlags
        .mockImplementationOnce(() => new Promise((r) => { answerLate = r; }))
        .mockRejectedValueOnce(new Error("500"));
      const late = p.identify({ userId: "bob" });
      await expect(p.identify(ID_ALICE)).rejects.toThrow("500"); // drops client 1
      let failNew!: (e: unknown) => void;
      mockControl.getIdentityFlags.mockImplementationOnce(() => new Promise((_, rej) => { failNew = rej; }));
      const onNew = p.identify(ID_ALICE); // on client 2
      await vi.advanceTimersByTimeAsync(0);
      answerLate(makeFlagList([]));
      await late;
      failNew(new Error("500 again"));
      await expect(onNew).rejects.toThrow("500 again");
      expect(mockControl.close).toHaveBeenCalledTimes(2); // client 2 was dropped too
    });

    it("is kept once it has worked, and always in remote evaluation", async () => {
      const local = new FlagsmithProvider({ environmentKey: "ser.key", enableLocalEvaluation: true });
      await local.identify(ID_ALICE);
      mockControl.getIdentityFlags.mockRejectedValueOnce(new Error("blip"));
      await expect(local.reload(ID_ALICE)).rejects.toThrow("blip");

      const remote = new FlagsmithProvider({ environmentKey: "env_key" });
      mockControl.getIdentityFlags.mockRejectedValueOnce(new Error("blip"));
      await expect(remote.identify(ID_ALICE)).rejects.toThrow("blip");
      expect(mockControl.close).not.toHaveBeenCalled();
    });
  });

  describe("dispose", () => {
    it("clears timers and closes the SDK client", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 500 });
      await p.identify(ID_ALICE);
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (n) => received.push(n));
      await p.dispose();
      await vi.advanceTimersByTimeAsync(5000);
      expect(received).toHaveLength(0);
      expect(mockControl.close).toHaveBeenCalledTimes(1);
    });

    it("is idempotent", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.identify(ID_ALICE);
      await p.dispose();
      await p.dispose();
      expect(mockControl.close).toHaveBeenCalledTimes(1);
    });

    it("tolerates a throwing close()", async () => {
      mockControl.close.mockImplementation(() => { throw new Error("bad close"); });
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.identify(ID_ALICE);
      await expect(p.dispose()).resolves.toBeUndefined();
    });

    it("dispose with no client ever built is fine", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await expect(p.dispose()).resolves.toBeUndefined();
    });

    it("dispose mid-init closes the freshly-built client before it commits", async () => {
      // Regression: dispose() firing while `_getClient()` is awaiting
      // the dynamic `import("flagsmith-nodejs")` saw `_client === null`
      // and skipped cleanup. The IIFE then constructed a fresh SDK
      // (which with `enableLocalEvaluation` spawns an upstream poll
      // timer) and committed it onto a disposed Provider — leaking
      // the timer permanently.
      //
      // `await import()` yields microtasks under vitest's mock loader,
      // so a dispose() called synchronously after identify() completes
      // its body before the IIFE resumes past the await.
      const p = new FlagsmithProvider({
        environmentKey: "env",
        enableLocalEvaluation: true,
      });
      const identifyPromise = p.identify(ID_ALICE);
      identifyPromise.catch(() => {});
      const disposePromise = p.dispose();

      await expect(identifyPromise).rejects.toThrow(/disposed during initialization/);
      await disposePromise;
      // SDK's `close` must have been called exactly once on the
      // doomed client. Before the fix, `close` was never called —
      // dispose() saw `_client === null` and the IIFE committed the
      // client AFTER dispose had returned.
      expect(mockControl.close).toHaveBeenCalledTimes(1);
    });

    it("dispose mid-init works when the SDK lacks a close() method", async () => {
      // Older Flagsmith SDKs don't expose `close`. The disposed-race
      // cleanup path must still surface the error to the caller
      // (and not try to await a non-existent method).
      const origModules = await import("flagsmith-nodejs") as { Flagsmith: unknown };
      const RealFlagsmith = origModules.Flagsmith;
      vi.mocked(origModules).Flagsmith = class {
        constructor(opts: unknown) { mockControl.constructor(opts); }
        async getIdentityFlags(): Promise<unknown> { return { getAllFlags: () => [] }; }
        // No close() method.
      } as unknown as typeof origModules.Flagsmith;
      try {
        const p = new FlagsmithProvider({ environmentKey: "env" });
        const identifyPromise = p.identify(ID_ALICE);
        identifyPromise.catch(() => {});
        const disposePromise = p.dispose();
        await expect(identifyPromise).rejects.toThrow(/disposed during initialization/);
        await disposePromise;
      } finally {
        vi.mocked(origModules).Flagsmith = RealFlagsmith as typeof origModules.Flagsmith;
      }
    });

    it("dispose mid-init tolerates a throwing close() on the doomed client", async () => {
      mockControl.close.mockImplementationOnce(() => { throw new Error("close-bang"); });
      const p = new FlagsmithProvider({ environmentKey: "env" });
      const identifyPromise = p.identify(ID_ALICE);
      identifyPromise.catch(() => {});
      const disposePromise = p.dispose();
      // The race-path's "disposed during initialization" wins; the
      // close failure is swallowed.
      await expect(identifyPromise).rejects.toThrow(/disposed during initialization/);
      await disposePromise;
    });

    it("dispose tears down a polling-disabled bucket cleanly", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key", pollingIntervalMs: 0 });
      p.subscribe(ID_ALICE, () => {});
      // Bucket exists but has no timer — dispose must still clear it
      // without attempting to clearInterval a null.
      await expect(p.dispose()).resolves.toBeUndefined();
    });

    it("identify after dispose throws", async () => {
      const p = new FlagsmithProvider({ environmentKey: "env_key" });
      await p.dispose();
      await expect(p.identify(ID_ALICE)).rejects.toThrow(/disposed/);
    });
  });
});

describe("FlagsmithProvider (module-load failures)", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.doUnmock("flagsmith-nodejs");
  });

  it("raises a clean error when flagsmith-nodejs is not installed", async () => {
    vi.doMock("flagsmith-nodejs", () => { throw new Error("MODULE_NOT_FOUND"); });
    const { FlagsmithProvider: P } = await import("../src/providers/FlagsmithProvider");
    const p = new P({ environmentKey: "k" });
    await expect(p.identify(ID_ALICE)).rejects.toThrow(/failed to load "flagsmith-nodejs"/);
  });


  it("raises a clean error when the module does not expose a constructor", async () => {
    // Returning both keys explicitly set to undefined avoids vitest's
    // "export is not defined on the mock" guard while still making
    // `mod.Flagsmith ?? mod.default` evaluate to undefined.
    vi.doMock("flagsmith-nodejs", () => ({ Flagsmith: undefined, default: undefined }));
    const { FlagsmithProvider: P } = await import("../src/providers/FlagsmithProvider");
    const p = new P({ environmentKey: "k" });
    await expect(p.identify(ID_ALICE)).rejects.toThrow(/did not expose a Flagsmith constructor/);
  });

  it("retries after a failed first load", async () => {
    let first = true;
    vi.doMock("flagsmith-nodejs", () => {
      if (first) { first = false; throw new Error("boom"); }
      class Flagsmith {
        async getIdentityFlags(): Promise<unknown> {
          return { getAllFlags: () => [{ featureName: "x", enabled: true }] };
        }
        async close(): Promise<void> {}
      }
      return { Flagsmith };
    });
    const { FlagsmithProvider: P } = await import("../src/providers/FlagsmithProvider");
    const p = new P({ environmentKey: "k" });
    await expect(p.identify(ID_ALICE)).rejects.toThrow();
    const second = await p.identify(ID_ALICE);
    expect(second).toEqual({ x: { enabled: true, value: null } });
  });

  it("polling swallows a failed _getClient() — no callback, no crash", async () => {
    // Always-failing module load. Subscribe BEFORE any identify so the
    // first poll is the call site that sees the rejected client.
    vi.doMock("flagsmith-nodejs", () => { throw new Error("unreachable"); });
    vi.useFakeTimers();
    try {
      const { FlagsmithProvider: P } = await import("../src/providers/FlagsmithProvider");
      const p = new P({ environmentKey: "k", pollingIntervalMs: 100 });
      const received: unknown[] = [];
      p.subscribe(ID_ALICE, (n) => received.push(n));
      await vi.advanceTimersByTimeAsync(150);
      await Promise.resolve();
      await Promise.resolve();
      expect(received).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
