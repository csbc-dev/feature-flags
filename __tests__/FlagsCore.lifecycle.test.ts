import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FlagsCore } from "../src/core/FlagsCore";
import { InMemoryFlagProvider } from "../src/providers/InMemoryFlagProvider";
import { PROVIDER_FAILURE_MESSAGE } from "../src/raiseError";
import type { FlagIdentity, FlagMap, FlagProvider, FlagSubscriptionHealth, UserContextLike } from "../src/types";

// What starts an identify, what ends it, and what happens in between: the
// parts of the Core a caller does not drive itself.

const USER: UserContextLike = { sub: "auth0|alice", roles: ["user"] };

interface Subscription {
  userId: string;
  push: (next: FlagMap) => void;
  health: FlagSubscriptionHealth | undefined;
  live: boolean;
}

function stub(overrides: Partial<FlagProvider> = {}) {
  const subscriptions: Subscription[] = [];
  const provider: FlagProvider = {
    identify: vi.fn(async (i: FlagIdentity) => ({ who: i.userId }) as FlagMap),
    reload: vi.fn(async (i: FlagIdentity) => ({ who: `${i.userId} reloaded` }) as FlagMap),
    subscribe: vi.fn((i, push, _initial, health) => {
      const s: Subscription = { userId: i.userId, push, health, live: true };
      subscriptions.push(s);
      return () => { s.live = false; };
    }),
    ...overrides,
  };
  return { provider, subscriptions, live: () => subscriptions.filter((s) => s.live).map((s) => s.userId) };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const surface = (c: FlagsCore) => ({ flags: c.flags, identified: c.identified, loading: c.loading, failed: c.error !== null });

describe("the identify a user context starts", () => {
  it("needs nobody to call anything", async () => {
    // The README server setup hands over a userContext and calls nothing.
    // The Core used to wait for a first command that neither
    // `<feature-flags>` nor the auth layer sends, so no flag was ever
    // evaluated — with no `error` either.
    const { provider } = stub();
    const core = new FlagsCore({ provider, userContext: USER });
    expect(provider.identify).not.toHaveBeenCalled(); // not inside the constructor
    await tick();
    expect(provider.identify).toHaveBeenCalledTimes(1);
    expect(surface(core)).toEqual({ flags: { who: USER.sub }, identified: true, loading: false, failed: false });
  });

  it("lets a listener attached right after construction see its failure", async () => {
    const boom = new Error("boom");
    const core = new FlagsCore({ provider: stub({ identify: async () => { throw boom; } }).provider, userContext: USER });
    const logged: unknown[] = [];
    core.addEventListener("feature-flags:error", () => { if (core.originalError) logged.push(core.originalError); });
    await tick();
    expect(logged).toEqual([boom]);
    await core.dispose();
  });

  it("gives way to an identify the host starts in the same turn", async () => {
    const { provider } = stub();
    const core = new FlagsCore({ provider, userContext: USER, allowIdentify: true });
    void core.identify("bob");
    await tick();
    expect(provider.identify).toHaveBeenCalledTimes(1);
    expect(core.flags).toEqual({ who: "bob" });
  });

  it("does not start on a Core disposed in the same turn, nor without a user context", async () => {
    const { provider } = stub();
    void new FlagsCore({ provider, userContext: USER }).dispose();
    void new FlagsCore({ provider });
    await tick();
    expect(provider.identify).not.toHaveBeenCalled();
  });

  it("is joined by ensureIdentified() and reload()", async () => {
    const answer = deferred<FlagMap>();
    const identify = vi.fn(() => answer.promise);
    const { provider } = stub({ identify });
    const core = new FlagsCore({ provider, userContext: USER });
    await Promise.resolve();
    const waiting = Promise.all([core.ensureIdentified(), core.reload()]);
    answer.resolve({ a: true });
    await waiting;
    expect(identify).toHaveBeenCalledTimes(1);
    expect(provider.reload).not.toHaveBeenCalled();
    expect(core.flags).toEqual({ a: true });
  });
});

describe("allowIdentify", () => {
  it("refuses identify() on a Core with a user context, without touching its state", async () => {
    const { provider } = stub();
    const core = new FlagsCore({ provider, userContext: USER });
    await core.ensureIdentified();
    await expect(core.identify("auth0|admin", { roles: ["admin"] })).rejects.toMatchObject({
      code: "FLAGS_IDENTIFY_NOT_ALLOWED",
    });
    expect(surface(core)).toEqual({ flags: { who: USER.sub }, identified: true, loading: false, failed: false });
    expect(provider.identify).toHaveBeenCalledTimes(1);
  });

  it("starts refusing once a user context arrives", async () => {
    const core = new FlagsCore({ provider: stub().provider });
    await core.identify("guest");
    await core.updateUserContext(USER);
    await expect(core.identify("guest")).rejects.toMatchObject({ code: "FLAGS_IDENTIFY_NOT_ALLOWED" });
  });

  it("true opens it, false closes it without a user context too", async () => {
    const open = new FlagsCore({ provider: stub().provider, userContext: USER, allowIdentify: true });
    await open.identify("bob");
    expect(open.flags).toEqual({ who: "bob" });
    const closed = new FlagsCore({ provider: stub().provider, allowIdentify: false });
    await expect(closed.identify("bob")).rejects.toMatchObject({ code: "FLAGS_IDENTIFY_NOT_ALLOWED" });
  });

  it("is not opened by a truthy non-boolean", () => {
    expect(() => new FlagsCore({ provider: stub().provider, userContext: USER, allowIdentify: "false" as never }))
      .toThrow(/`allowIdentify` must be a boolean/);
  });
});

describe("what counts as an identity", () => {
  it.each([[""], [null], [undefined], [123], [{ a: 1 }], [["alice"]]])("rejects %j as a userId", async (userId) => {
    const { provider } = stub();
    await expect(new FlagsCore({ provider }).identify(userId as never)).rejects.toThrow(/`userId` is required/);
    expect(provider.identify).not.toHaveBeenCalled();
  });

  it.each([["admin"], [["a", "b"]], [5], [true]])("rejects %j as attrs", async (attrs) => {
    // A string or an array was spread into traits named "0", "1", ….
    const { provider } = stub();
    await expect(new FlagsCore({ provider }).identify("alice", attrs as never)).rejects.toThrow(/`attrs` must be an object/);
    expect(provider.identify).not.toHaveBeenCalled();
  });

  it("rejects a user context it cannot identify with", async () => {
    const { provider } = stub();
    const make = (userContext: unknown) => () => new FlagsCore({ provider, userContext: userContext as UserContextLike });
    expect(make({ email: "a@x" })).toThrow(/`userContext.sub` is required/);
    expect(make({ sub: "u", roles: "admin" })).toThrow(/`userContext.roles` must be an array/);
    expect(make({ sub: "u", permissions: {} })).toThrow(/`userContext.permissions` must be an array/);

    const core = new FlagsCore({ provider, userContext: USER });
    await core.ensureIdentified();
    await expect(core.updateUserContext({ sub: "" })).rejects.toThrow(/`userContext.sub` is required/);
    await expect(core.updateUserContext(undefined as never)).rejects.toThrow(/`userContext.sub` is required/);
    expect(core.flags).toEqual({ who: USER.sub });
  });

  it("keeps its own copy of attrs", async () => {
    const seen: FlagIdentity[] = [];
    const { provider } = stub({ reload: async (i) => { seen.push(i); return {}; } });
    const core = new FlagsCore({ provider });
    const at = new Date(0);
    const attrs: Record<string, unknown> = { roles: ["user"], org: { id: 1, gone: undefined }, at, plan: undefined };
    attrs.self = attrs;
    attrs.list = [attrs.roles, attrs.list];
    await core.identify("alice", attrs);
    (attrs.roles as string[]).push("admin");
    (attrs.org as { id: number }).id = 2;
    attrs.extra = true;

    await core.reload();
    const got = seen[0].attrs!;
    expect(got.roles).toEqual(["user"]);
    expect(got.org).toEqual({ id: 1 });
    expect(Object.keys(got.org as object)).toEqual(["id"]);
    expect(got).not.toHaveProperty("extra");
    expect(got).not.toHaveProperty("plan");
    expect(got.at).toBe(at); // not a plain object: passed on as it is
    expect(got.self).toBe(got); // cycles and shared values survive
    expect((got.list as unknown[])[0]).toBe(got.roles);
  });

  it("keeps an own `__proto__` attribute an attribute", async () => {
    const { provider } = stub();
    const core = new FlagsCore({ provider });
    await core.identify("alice", JSON.parse('{"__proto__":{"admin":true}}') as Record<string, unknown>);
    const { attrs } = vi.mocked(provider.identify).mock.calls[0][0];
    expect(Object.keys(attrs!)).toEqual(["__proto__"]);
    expect((attrs as { admin?: boolean }).admin).toBeUndefined();
  });
});

describe("switching identities", () => {
  it("says that the flags on screen are not the new identity's yet", async () => {
    const bob = deferred<FlagMap>();
    const { provider } = stub({ identify: (i) => (i.userId === "bob" ? bob.promise : Promise.resolve({ who: i.userId })) });
    const core = new FlagsCore({ provider });
    await core.identify("alice");
    const switching = core.identify("bob");
    expect(surface(core)).toEqual({ flags: { who: "alice" }, identified: false, loading: true, failed: false });
    bob.resolve({ who: "bob" });
    await switching;
    expect(surface(core)).toEqual({ flags: { who: "bob" }, identified: true, loading: false, failed: false });
  });

  it("a reload() meanwhile waits for it instead of publishing around it", async () => {
    // It ran provider.reload(bob) and committed the result with
    // `loading: false` while bob's identify was still out — whose older
    // answer then landed on top.
    const bob = deferred<FlagMap>();
    const { provider } = stub({ identify: (i) => (i.userId === "bob" ? bob.promise : Promise.resolve({ who: i.userId })) });
    const core = new FlagsCore({ provider });
    await core.identify("alice");
    void core.identify("bob");
    const reload = core.reload();
    expect(core.loading).toBe(true);
    bob.resolve({ who: "bob" });
    await reload;
    expect(provider.reload).not.toHaveBeenCalled();
    expect(core.flags).toEqual({ who: "bob" });
  });
});

describe("a listener that calls back into the Core", () => {
  // Every state write dispatches synchronously, so the Core can be on
  // another identity — or disposed — when the write returns. The cycle that
  // was interrupted used to carry on: `identified: true`, `loading: false`
  // over the new one, and a subscription nobody could end any more.
  const EVENTS = ["flags-changed", "identified-changed", "loading-changed", "error"] as const;

  /** Run `act` at the n-th event of `type`. */
  function onNth(core: FlagsCore, type: string, n: number, act: () => void) {
    let seen = 0;
    core.addEventListener(`feature-flags:${type}`, () => { if (++seen === n) act(); });
  }

  for (const type of EVENTS) {
    for (const n of [1, 2, 3]) {
      it(`re-identify at ${type} #${n}: ends on the new identity with one subscription`, async () => {
        const failOnce = new Set(["bad"]);
        const s = stub({
          identify: async (i) => {
            await tick();
            if (failOnce.has(i.userId)) throw new Error("down");
            return { who: i.userId };
          },
        });
        const core = new FlagsCore({ provider: s.provider });
        let switched = false;
        onNth(core, type, n, () => { switched = true; void core.identify("final"); });
        // Exercises success, switch, reload and failure, in that order.
        await core.identify("alice");
        if (!switched) await core.reload();
        if (!switched) await core.identify("bad");
        if (!switched) await core.identify("carol");
        if (!switched) await core.identify("final");
        await vi.waitFor(() => expect(core.identified).toBe(true));
        await tick();
        await tick();
        expect(surface(core)).toEqual({ flags: { who: "final" }, identified: true, loading: false, failed: false });
        expect(s.live()).toEqual(["final"]);
        await core.dispose();
        expect(s.live()).toEqual([]);
      });

      it(`dispose at ${type} #${n}: nothing is left subscribed or loading`, async () => {
        const s = stub({ identify: async (i) => { if (i.userId === "bad") throw new Error("down"); return { who: i.userId }; } });
        const core = new FlagsCore({ provider: s.provider });
        onNth(core, type, n, () => void core.dispose());
        for (const step of [
          () => core.identify("alice"), () => core.reload(), () => core.identify("bad"), () => core.identify("carol"),
        ]) await step().catch(() => {});
        await core.dispose();
        expect(s.live()).toEqual([]);
        expect(core.loading).toBe(false);
      });
    }
  }

  it.each([
    // [where it interrupts, event, the detail it waits for, what leads there]
    ["reload() clearing an earlier error", "error", null, ["alice", "reload!", "reload"]],
    ["a failed re-evaluation withdrawing `identified`", "identified-changed", false, ["alice", "alice!"]],
    ["a failed identify lowering `loading`", "loading-changed", false, ["alice!"]],
    ["a successful retry clearing the error", "error", null, ["alice!", "retry"]],
  ] as Array<[string, string, unknown, string[]]>)("%s", async (_where, type, detail, steps) => {
    vi.useFakeTimers();
    try {
      let fail = false;
      const answer = async (i: FlagIdentity) => {
        if (fail && i.userId !== "final") throw new Error("down");
        return { who: i.userId } as FlagMap;
      };
      const s = stub({ identify: answer, reload: answer });
      const core = new FlagsCore({ provider: s.provider });
      let switched = false;
      core.addEventListener(`feature-flags:${type}`, (e) => {
        if (switched || (e as CustomEvent).detail !== detail) return;
        switched = true;
        void core.identify("final");
      });
      for (const step of steps) {
        fail = step.endsWith("!");
        const name = step.replace("!", "");
        if (name === "reload") await core.reload();
        else if (name === "retry") await vi.advanceTimersByTimeAsync(1_000);
        else await core.identify(name);
      }
      await vi.advanceTimersByTimeAsync(600_000);
      expect(switched).toBe(true);
      expect(surface(core)).toEqual({ flags: { who: "final" }, identified: true, loading: false, failed: false });
      expect(s.live()).toEqual(["final"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a provider that pushes from inside subscribe(): the abandoned subscription is ended", async () => {
    const ended: string[] = [];
    const { provider } = stub({
      subscribe: (i, push) => {
        if (i.userId === "alice") push({ who: "alice, pushed" });
        return () => { ended.push(i.userId); };
      },
    });
    const core = new FlagsCore({ provider });
    let pushes = 0;
    core.addEventListener("feature-flags:flags-changed", () => { if (++pushes === 2) void core.identify("bob"); });
    await core.identify("alice");
    expect(ended).toEqual(["alice"]);
    await vi.waitFor(() => expect(core.flags).toEqual({ who: "bob" }));
  });

  it("a subscribe() that re-identifies and then throws leaves the new identity's state alone", async () => {
    const { provider } = stub({
      subscribe: (i, push) => {
        if (i.userId !== "alice") return () => {};
        push({ who: "alice, pushed" });
        throw new Error("subscribe");
      },
    });
    const core = new FlagsCore({ provider });
    let pushes = 0;
    core.addEventListener("feature-flags:flags-changed", () => { if (++pushes === 2) void core.identify("bob"); });
    await core.identify("alice");
    await vi.waitFor(() => expect(core.flags).toEqual({ who: "bob" }));
    expect(core.error).toBeNull();
  });
});

describe("retrying a failed identify", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("recovers by itself, and subscribes", async () => {
    // A service that was down for one second when the user connected left
    // that session without flags until something called reload().
    const identify = vi.fn<FlagProvider["identify"]>()
      .mockRejectedValueOnce(new Error("503"))
      .mockResolvedValue({ a: true });
    const s = stub({ identify });
    const core = new FlagsCore({ provider: s.provider, userContext: USER });
    await vi.advanceTimersByTimeAsync(0);
    expect(surface(core)).toEqual({ flags: {}, identified: false, loading: false, failed: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(surface(core)).toEqual({ flags: { a: true }, identified: true, loading: false, failed: false });
    expect(core.originalError).toBeNull();
    expect(s.live()).toEqual([USER.sub]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(identify).toHaveBeenCalledTimes(2);
  });

  it("waits longer every time, up to a minute", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1); // the long end of each window
    const at: number[] = [];
    const start = Date.now();
    const { provider } = stub({ identify: async () => { at.push((Date.now() - start) / 1000); throw new Error("503"); } });
    const core = new FlagsCore({ provider, userContext: USER });
    await vi.advanceTimersByTimeAsync(250_000);
    expect(at).toEqual([0, 1, 3, 7, 15, 31, 63, 123, 183, 243]);
    await core.dispose();
    await vi.advanceTimersByTimeAsync(250_000);
    expect(at).toHaveLength(10); // dispose() ends it
  });

  it("does not blink: `loading` stays down and the same failure is announced once", async () => {
    const failures = [new Error("503"), new Error("503"), new Error("401"), Object.assign(new Error(), { message: Object.create(null) })];
    const identify = vi.fn<FlagProvider["identify"]>();
    for (const f of failures) identify.mockRejectedValueOnce(f);
    identify.mockResolvedValue({ a: true });
    const core = new FlagsCore({ provider: stub({ identify }).provider });
    const events: unknown[] = [];
    core.addEventListener("feature-flags:loading-changed", (e) => events.push(`loading ${(e as CustomEvent).detail}`));
    core.addEventListener("feature-flags:error", () => events.push(core.originalError));
    await core.identify("alice");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual(["loading true", failures[0], "loading false", failures[2], failures[3], null]);
  });

  it("is replaced by another identify and by reload()", async () => {
    const identify = vi.fn<FlagProvider["identify"]>()
      .mockRejectedValueOnce(new Error("503"))
      .mockRejectedValueOnce(new Error("503"))
      .mockResolvedValue({ a: true });
    const core = new FlagsCore({ provider: stub({ identify }).provider });
    await core.identify("alice");
    await core.reload(); // now, not in a second
    expect(identify).toHaveBeenCalledTimes(2);
    await core.identify("bob");
    expect(core.identified).toBe(true);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(identify).toHaveBeenCalledTimes(3);
  });

  it("a retry overtaken while it waits for its answer changes nothing", async () => {
    for (const settle of ["resolve", "reject"] as const) {
      const late = deferred<FlagMap>();
      const identify = vi.fn<FlagProvider["identify"]>()
        .mockRejectedValueOnce(new Error("503"))
        .mockReturnValueOnce(late.promise)
        .mockResolvedValue({ who: "bob" });
      const s = stub({ identify });
      const core = new FlagsCore({ provider: s.provider });
      await core.identify("alice");
      await vi.advanceTimersByTimeAsync(1_000);
      await core.identify("bob");
      if (settle === "resolve") late.resolve({ who: "alice" });
      else late.reject(new Error("late"));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(surface(core)).toEqual({ flags: { who: "bob" }, identified: true, loading: false, failed: false });
      expect(s.live()).toEqual(["bob"]);
      expect(identify).toHaveBeenCalledTimes(3);
    }
  });

  it("a listener may end it from the error it announces", async () => {
    const identify = vi.fn<FlagProvider["identify"]>()
      .mockRejectedValueOnce(new Error("503"))
      .mockRejectedValue(new Error("401"));
    const core = new FlagsCore({ provider: stub({ identify }).provider });
    core.addEventListener("feature-flags:error", () => {
      if (core.originalError?.message === "401") void core.dispose();
    });
    await core.identify("alice");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(identify).toHaveBeenCalledTimes(2);
  });
});

describe("recovering updates", () => {
  it("reload() subscribes again when the subscription had failed", async () => {
    const s = stub();
    const working = s.provider.subscribe;
    s.provider.subscribe = vi.fn<FlagProvider["subscribe"]>(() => { throw new Error("no stream"); });
    const core = new FlagsCore({ provider: s.provider });
    await core.identify("alice");
    expect(core.originalError?.message).toBe("no stream");

    await core.reload(); // still broken: says so again instead of looking healthy
    expect(core.originalError?.message).toBe("no stream");
    expect(core.identified).toBe(true);

    s.provider.subscribe = working;
    await core.reload();
    expect(core.error).toBeNull();
    s.subscriptions[0].push({ pushed: true });
    expect(core.flags).toEqual({ pushed: true });
    await core.reload();
    expect(s.subscriptions).toHaveLength(1);
  });

  it("an update after a failure clears the error", async () => {
    const s = stub({ reload: async () => { throw new Error("timeout"); } });
    const core = new FlagsCore({ provider: s.provider });
    await core.identify("alice");
    await core.reload();
    expect(core.error).not.toBeNull();
    s.subscriptions[0].push({ newer: true });
    expect(core.flags).toEqual({ newer: true });
    expect(core.error).toBeNull();
  });

  it("publishes a provider's outage next to the last flags, and its end", async () => {
    const s = stub();
    const core = new FlagsCore({ provider: s.provider });
    await core.identify("alice");
    const { health } = s.subscriptions[0];
    const revoked = new Error("401");
    health!(revoked);
    expect(core.originalError).toBe(revoked);
    expect(surface(core)).toEqual({ flags: { who: "alice" }, identified: true, loading: false, failed: true });
    health!(null);
    expect(core.error).toBeNull();
    health!(undefined); // nothing reported: nothing to clear
    expect(core.error).toBeNull();
  });

  it("the end of an outage does not clear a failure of something else", async () => {
    const s = stub({ reload: async () => { throw new Error("reload failed"); } });
    const core = new FlagsCore({ provider: s.provider });
    await core.identify("alice");
    s.subscriptions[0].health!(new Error("401"));
    await core.reload();
    s.subscriptions[0].health!(null);
    expect(core.originalError?.message).toBe("reload failed");
  });

  it("ignores both from a subscription that is over", async () => {
    const s = stub();
    const core = new FlagsCore({ provider: s.provider });
    await core.identify("alice");
    await core.identify("bob");
    s.subscriptions[0].health!(new Error("stale"));
    s.subscriptions[0].push({ stale: true });
    expect(surface(core)).toEqual({ flags: { who: "bob" }, identified: true, loading: false, failed: false });
  });
});

describe("what the browser is told about a failure", () => {
  it("a message this package wrote, or a fixed one", async () => {
    // `error` goes to every connected browser, and an SDK's message names
    // what it talked to.
    const leaky = Object.assign(
      new Error("request to http://user:pw@unleash.internal/api/client/features failed"),
      { name: "FetchError", code: "ECONNREFUSED" },
    );
    const core = new FlagsCore({ provider: stub({ identify: async () => { throw leaky; } }).provider });
    await core.identify("alice");
    expect(core.error).toEqual({ name: "FetchError", message: PROVIDER_FAILURE_MESSAGE, code: "ECONNREFUSED" });
    expect(core.originalError).toBe(leaky);
    await core.dispose();

    const closed = new InMemoryFlagProvider();
    closed.dispose();
    const own = new FlagsCore({ provider: closed });
    await own.identify("alice");
    expect(own.error?.message).toBe("[@csbc-dev/feature-flags] InMemoryFlagProvider: provider has been disposed.");
    await own.dispose();
  });
});

describe("maxFlagsBytes", () => {
  const provider = (value: string) => new InMemoryFlagProvider({ flags: [{ key: "v", defaultValue: value }] });

  it("a map the wire would drop is a failure, and the committed one stays", async () => {
    const p = provider("small");
    const core = new FlagsCore({ provider: p });
    await core.identify("alice");
    p.setFlag("v", "x".repeat(1_100_000));
    expect(core.flags).toEqual({ v: "small" });
    expect(core.error).toMatchObject({ name: "RangeError", message: expect.stringMatching(/1100008 bytes of JSON, over the limit of 1044480/) });
    p.setFlag("v", "small again");
    expect(core.error).toBeNull();
  });

  it("counts bytes, not characters", async () => {
    // {"v":"…"} is 8 bytes around the value; each of these is 3 bytes.
    const at = async (n: number) => {
      const core = new FlagsCore({ provider: provider("あ".repeat(n)), maxFlagsBytes: 308 });
      await core.identify("alice");
      await core.dispose();
      return core.identified;
    };
    expect(await at(100)).toBe(true);
    expect(await at(101)).toBe(false);
  });

  it("Infinity turns it off; anything else that is not a positive number is refused", async () => {
    const core = new FlagsCore({ provider: provider("x".repeat(1_100_000)), maxFlagsBytes: Infinity });
    await core.identify("alice");
    expect(core.identified).toBe(true);
    for (const bad of [0, -1, NaN, "1024"]) {
      expect(() => new FlagsCore({ provider: provider(""), maxFlagsBytes: bad as number })).toThrow(/maxFlagsBytes/);
    }
  });
});
