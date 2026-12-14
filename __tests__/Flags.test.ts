import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { bootstrapFlags } from "../src/bootstrapFlags";
import type { Flags } from "../src/components/Flags";
import type { FlagMap } from "../src/types";

bootstrapFlags();

// Minimal session element that matches the SessionLike shape used by
// <feature-flags>. Holds a proxy (EventTarget with getters + invoke()),
// a `ready` boolean, and fires `auth0-session:ready-changed`.
class MockSession extends HTMLElement {
  proxy: (EventTarget & {
    constructor: { wcBindable: unknown };
    invoke: (name: string, ...args: unknown[]) => Promise<unknown>;
    flags: FlagMap;
    identified: boolean;
    loading: boolean;
    error: Error | null;
    _publish: (name: string, value: unknown) => void;
  }) | null = null;
  ready = false;

  setReady(value: boolean): void {
    this.ready = value;
    this.dispatchEvent(new CustomEvent("auth0-session:ready-changed", {
      detail: value,
      bubbles: true,
    }));
  }

  attachProxy(): void {
    const PROXY_EVENT_PREFIX = "@wc-bindable/remote:";
    const declProps = [
      { name: "flags", event: PROXY_EVENT_PREFIX + "flags" },
      { name: "identified", event: PROXY_EVENT_PREFIX + "identified" },
      { name: "loading", event: PROXY_EVENT_PREFIX + "loading" },
      { name: "error", event: PROXY_EVENT_PREFIX + "error" },
    ];
    const target = new EventTarget() as any;
    const values: Record<string, unknown> = {};
    for (const p of declProps) {
      Object.defineProperty(target, p.name, {
        configurable: true,
        get: () => values[p.name],
      });
    }
    target.invoke = async (name: string, ...args: unknown[]) => {
      target.__lastInvoke = { name, args };
      return undefined;
    };
    target._publish = (name: string, value: unknown) => {
      values[name] = value;
      const event = declProps.find((p) => p.name === name)?.event;
      if (event) target.dispatchEvent(new CustomEvent(event, { detail: value }));
    };
    Object.defineProperty(target.constructor, "wcBindable", {
      configurable: true,
      value: { protocol: "wc-bindable", version: 1, properties: declProps },
    });
    this.proxy = target;
  }
}
customElements.define("mock-session", MockSession);

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((r) => queueMicrotask(() => r()));
}

function makeSession(id = "sess"): MockSession {
  const s = document.createElement("mock-session") as MockSession;
  s.id = id;
  document.body.appendChild(s);
  s.attachProxy();
  return s;
}

function makeFlagsEl(target = "sess"): Flags {
  const el = document.createElement("feature-flags") as Flags;
  el.target = target;
  document.body.appendChild(el);
  return el;
}

describe("<feature-flags>", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("registered as a custom element", () => {
    expect(customElements.get("feature-flags")).toBeDefined();
  });

  it("exposes the expected bindable surface", async () => {
    const { Flags } = await import("../src/components/Flags");
    expect(Flags.wcBindable.properties.map((p) => p.name))
      .toEqual(["flags", "identified", "loading", "error"]);
    expect(Flags.wcBindable.commands?.map((c) => c.name))
      .toEqual(["identify", "reload"]);
  });

  it("target attribute round-trips", () => {
    const el = makeFlagsEl("abc");
    expect(el.target).toBe("abc");
    el.target = "xyz";
    expect(el.getAttribute("target")).toBe("xyz");
  });

  it("publishes an error when target does not resolve", async () => {
    const el = makeFlagsEl("does-not-exist");
    await flush();
    expect(el.error).not.toBeNull();
    expect(el.error?.message).toMatch(/target "does-not-exist"/);
  });

  it("recovers when the target session is inserted AFTER <feature-flags>", async () => {
    // Regression: framework / SSR-hydrate / async-mount ordering
    // sometimes lands <feature-flags> in the DOM before its target
    // session. Before the fix this left the element permanently
    // stuck with `error` set and `flags = {}` even after the target
    // appeared. The rescue observer retries resolution on DOM
    // mutations and clears the error once the target shows up.
    const el = makeFlagsEl("late");
    await flush();
    expect(el.error).not.toBeNull();

    // Now insert the late-bound session.
    const sess = makeSession("late");
    sess.ready = true;
    // MutationObserver callbacks fire on the next microtask boundary
    // — yield enough for the observer to pick up the insertion.
    await flush();
    await flush();

    expect(el.error).toBeNull();
    sess.proxy!._publish("flags", { late_flag: true });
    expect(el.flags).toEqual({ late_flag: true });
  });

  it("keeps observing if an unrelated element is inserted first", async () => {
    const el = makeFlagsEl("late");
    await flush();
    expect(el.error).not.toBeNull();

    // Unrelated insertion — observer fires but resolve still fails.
    const decoy = document.createElement("div");
    decoy.id = "decoy";
    document.body.appendChild(decoy);
    await flush();
    await flush();
    expect(el.error).not.toBeNull();

    // Actual target arrives — observer reattempts and succeeds.
    const sess = makeSession("late");
    sess.ready = true;
    await flush();
    await flush();
    expect(el.error).toBeNull();
    expect(el.flags).toEqual({});
  });

  it("the rescue observer disconnects on disconnectedCallback", async () => {
    const el = makeFlagsEl("gone");
    await flush();
    expect(el.error).not.toBeNull();

    // Detach the element — observer must be torn down.
    el.remove();

    // A subsequent matching insert must NOT re-attach (element is
    // disconnected, and even if the observer fired it would abort).
    const sess = makeSession("gone");
    sess.ready = true;
    await flush();
    await flush();

    // Element stays detached, no listeners to assert — sanity check:
    // emitting from the session should not reach the old element.
    let hits = 0;
    el.addEventListener("feature-flags:flags-changed", () => hits++);
    sess.proxy!._publish("flags", { should_not_fire: true });
    expect(hits).toBe(0);
  });

  it("recovers when the target element exists but its proxy/ready are ASSIGNED in place later", async () => {
    // Regression: `<feature-flags>`'s structural contract is "any
    // element exposing `.proxy` / `.ready`". MutationObserver only
    // sees DOM-tree / attribute mutations — NOT property writes —
    // so a matching `<div id="late">` that gets its session surface
    // grafted on afterwards (custom-element upgrade, imperative
    // SDK wiring) was leaving <feature-flags> permanently stuck.
    vi.useFakeTimers();
    try {
      // Plain container present BEFORE <feature-flags>, but lacking
      // `.proxy` / `.ready` — fails the structural check.
      const late = document.createElement("div");
      late.id = "late";
      document.body.appendChild(late);

      const el = makeFlagsEl("late");
      await vi.advanceTimersByTimeAsync(0);
      expect(el.error).not.toBeNull();

      // Now graft the session surface onto the existing element —
      // pure property assignments. MutationObserver cannot observe
      // these; only the 200 ms poll fallback picks them up.
      const PROXY_EVENT_PREFIX = "@wc-bindable/remote:";
      const declProps = [
        { name: "flags", event: PROXY_EVENT_PREFIX + "flags" },
        { name: "identified", event: PROXY_EVENT_PREFIX + "identified" },
        { name: "loading", event: PROXY_EVENT_PREFIX + "loading" },
        { name: "error", event: PROXY_EVENT_PREFIX + "error" },
      ];
      const target = new EventTarget() as any;
      const values: Record<string, unknown> = { flags: { grafted: true } };
      for (const p of declProps) {
        Object.defineProperty(target, p.name, { configurable: true, get: () => values[p.name] });
      }
      target.invoke = async () => undefined;
      Object.defineProperty(target.constructor, "wcBindable", {
        configurable: true,
        value: { protocol: "wc-bindable", version: 1, properties: declProps },
      });
      (late as any).proxy = target;
      (late as any).ready = true;

      // Advance past one poll interval.
      await vi.advanceTimersByTimeAsync(250);
      expect(el.error).toBeNull();
      expect(el.flags).toEqual({ grafted: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers when the target gets its `id` attribute set AFTER insertion", async () => {
    // An element is already in the DOM but without the matching id.
    // Later it's branded with `id="late"` via attribute set — this
    // is a mutation MutationObserver DOES see (when we filter on
    // `id`), so rescue should complete without needing the poll
    // fallback.
    vi.useFakeTimers();
    try {
      const sess = document.createElement("mock-session") as MockSession;
      // Intentionally no id yet.
      document.body.appendChild(sess);
      sess.attachProxy();
      sess.ready = true;

      const el = makeFlagsEl("late");
      await vi.advanceTimersByTimeAsync(0);
      expect(el.error).not.toBeNull();

      sess.id = "late";
      // A single microtask tick lets MutationObserver drain without
      // needing a full poll interval.
      await vi.advanceTimersByTimeAsync(0);
      expect(el.error).toBeNull();
      sess.proxy!._publish("flags", { branded: true });
      expect(el.flags).toEqual({ branded: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rescue stops itself after ~30s if the target never arrives", async () => {
    // Regression guard for [R1-01]: without a lifetime cap, a
    // `<feature-flags target="gone">` whose target is misconfigured
    // would keep a 200 ms setInterval running forever. 30 s is
    // generous for any plausible hydration / SSR cycle; a target
    // that hasn't appeared by then is a config bug, not a race.
    vi.useFakeTimers();
    try {
      const el = makeFlagsEl("never-ever");
      await vi.advanceTimersByTimeAsync(0);
      expect(el.error).not.toBeNull();

      // Let the rescue run past its hard cap.
      await vi.advanceTimersByTimeAsync(31_000);

      // Now drop a matching session in — the rescue should NOT
      // resurrect, because its triggers were torn down by the cap.
      const sess = makeSession("never-ever");
      sess.ready = true;
      await vi.advanceTimersByTimeAsync(500);
      // flags stays empty and error stays set: rescue really is off.
      expect(el.flags).toEqual({});
      expect(el.error).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("poll timer is cleared on disconnectedCallback even when target never arrives", async () => {
    vi.useFakeTimers();
    try {
      const el = makeFlagsEl("never");
      await vi.advanceTimersByTimeAsync(0);
      expect(el.error).not.toBeNull();
      el.remove();
      // Run a long while — no work should happen, no errors thrown.
      await vi.advanceTimersByTimeAsync(10_000);
      // State stays where we left it; timer was cleared cleanly.
      expect(el.error).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("changing the target attribute disconnects the prior rescue observer", async () => {
    // If `target` is flipped from "first" to "second" before the
    // first target is ever inserted, the old observer must be
    // disconnected so a "first" element that arrives later cannot
    // drive a late attach to the wrong session.
    const el = makeFlagsEl("first");
    await flush();
    expect(el.error).not.toBeNull();

    el.target = "second";
    await flush();
    expect(el.error).not.toBeNull();  // "second" doesn't exist yet

    // Inserting the ORIGINAL target must not resolve — we are now
    // watching for "second".
    const firstSess = makeSession("first");
    firstSess.ready = true;
    firstSess.proxy!._publish("flags", { wrong: true });
    await flush();
    await flush();
    expect(el.flags).toEqual({});
    expect(el.error).not.toBeNull();

    // Inserting the NEW target resolves cleanly.
    const secondSess = makeSession("second");
    secondSess.ready = true;
    await flush();
    await flush();
    expect(el.error).toBeNull();
    secondSess.proxy!._publish("flags", { right: true });
    expect(el.flags).toEqual({ right: true });
  });

  it("binds to proxy once the target becomes ready", async () => {
    const sess = makeSession("sess");
    const el = makeFlagsEl("sess");
    await flush();
    const seen: FlagMap[] = [];
    el.addEventListener("feature-flags:flags-changed", (e) => {
      seen.push((e as CustomEvent).detail as FlagMap);
    });

    sess.proxy!._publish("flags", { a: true });
    sess.setReady(true);
    sess.proxy!._publish("flags", { a: false });

    expect(seen[seen.length - 1]).toEqual({ a: false });
    expect(el.flags).toEqual({ a: false });
  });

  it("picks up proxy state that was already ready at attach time", async () => {
    const sess = makeSession("sess");
    sess.ready = true;
    sess.proxy!._publish("flags", { pre: true });
    const el = makeFlagsEl("sess");
    await flush();
    expect(el.flags).toEqual({ pre: true });
  });

  it("re-dispatches identified / loading / error changes", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();

    const events: Array<{ type: string; detail: unknown }> = [];
    for (const type of ["feature-flags:identified-changed", "feature-flags:loading-changed", "feature-flags:error"]) {
      el.addEventListener(type, (e) => events.push({ type, detail: (e as CustomEvent).detail }));
    }

    sess.proxy!._publish("identified", true);
    sess.proxy!._publish("loading", true);
    const err = new Error("push");
    sess.proxy!._publish("error", err);

    expect(el.identified).toBe(true);
    expect(el.loading).toBe(true);
    expect(el.error?.message).toBe("push");
    expect(events.some((e) => e.type === "feature-flags:identified-changed" && e.detail === true)).toBe(true);
    expect(events.some((e) => e.type === "feature-flags:loading-changed" && e.detail === true)).toBe(true);
  });

  it("unbinds when session signals ready=false but keeps last flag map", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("flags", { a: true });
    sess.setReady(false);
    // After ready=false, further proxy pushes must NOT leak through
    sess.proxy!._publish("flags", { a: false });
    expect(el.flags).toEqual({ a: true });
  });

  it("deep-freezes flag values from the proxy", async () => {
    const sess = makeSession();
    sess.ready = true;
    const el = makeFlagsEl();
    await flush();
    sess.proxy!._publish("flags", { new_checkout: { enabled: true, value: null } });
    const flag = el.flags.new_checkout as { enabled: boolean };
    expect(Object.isFrozen(flag)).toBe(true);
    expect(() => { (flag as { enabled: boolean }).enabled = false; }).toThrow(TypeError);
  });

  it("treats non-object flag values as empty map", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("flags", "not-an-object");
    expect(el.flags).toEqual({});
  });

  it("wraps non-Error error payloads", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", "plain string");
    expect(el.error?.message).toBe("plain string");
    sess.proxy!._publish("error", { toString() { return "boom"; } });
    expect(el.error?.message).toContain("boom");
  });

  it("unwraps the .message field from Error-shaped POJO payloads", async () => {
    // Remote-mode delivers errors as deserialized plain objects with
    // a string `message` — we must pull that out rather than fall
    // through to the `String(value)` / JSON branches.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", { message: "remote boom", name: "Error" });
    expect(el.error?.message).toBe("remote boom");
  });

  it("restores .name and .cause on Error-shaped POJO payloads", async () => {
    // Remote-mode flattens the Error prototype chain to a POJO; the
    // unwrap path must put the discriminator back so consumers can
    // still tell e.g. AbortError from a generic Error.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", {
      message: "fetch aborted",
      name: "AbortError",
      cause: { code: "ABORT" },
    });
    expect(el.error?.message).toBe("fetch aborted");
    expect(el.error?.name).toBe("AbortError");
    expect((el.error as Error & { cause?: unknown }).cause).toEqual({ code: "ABORT" });
  });

  it("ignores empty / non-string .name and absent .cause on Error-shaped POJO payloads", async () => {
    // Empty `name` falls back to the synthesised Error's default
    // ("Error"); `cause` is left untouched when the payload does not
    // declare it.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", { message: "boom", name: "" });
    expect(el.error?.message).toBe("boom");
    expect(el.error?.name).toBe("Error");
    expect("cause" in (el.error as object)).toBe(false);
  });

  it("re-hydrates FlagsCore's `{ name, message, code }` error payload into an Error", async () => {
    // The exact shape FlagsCore publishes on `error` (a JSON value, so it
    // survives @wc-bindable/remote 0.10). `el.error` must look like the
    // provider's original error again.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", { name: "TypeError", message: "connect refused", code: "ECONNREFUSED" });
    expect(el.error).toBeInstanceOf(Error);
    expect(el.error?.name).toBe("TypeError");
    expect(el.error?.message).toBe("connect refused");
    expect((el.error as Error & { code?: unknown }).code).toBe("ECONNREFUSED");
  });

  it("ignores a non-string `code` on an Error-shaped payload", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", { message: "http", code: 503 });
    expect(el.error?.message).toBe("http");
    expect("code" in (el.error as object)).toBe(false);
  });

  it("accepts an empty message when it is paired with a name (a bare `new Error()` from the Core)", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", { name: "AbortError", message: "" });
    expect(el.error).toBeInstanceOf(Error);
    expect(el.error?.name).toBe("AbortError");
    expect(el.error?.message).toBe("");
  });

  it("does not treat an empty message without a usable name as Error-shaped", async () => {
    // Neither payload names an error, so the JSON fallback keeps the
    // fields observable instead of producing an anonymous empty Error.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", { message: "" });
    expect(el.error?.message).toBe('{"message":""}');
    sess.proxy!._publish("error", { name: "", message: "" });
    expect(el.error?.message).toBe('{"name":"","message":""}');
  });

  it("JSON-stringifies plain-object error payloads whose String() collapses to [object Object]", async () => {
    // A vanilla `{ code, detail }` payload (no `message`, default
    // `toString`) yields the useless "[object Object]" sentinel via
    // `String(value)`. The wrap path falls back to `JSON.stringify`
    // so the actual fields stay observable to consumers binding to
    // `feature-flags:error`.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", { code: 503, detail: "bad gateway" });
    expect(el.error?.message).toBe('{"code":503,"detail":"bad gateway"}');
  });

  it("falls back to String() when JSON.stringify throws on the [object Object] payload", async () => {
    // Cyclic plain object: `String(value)` is "[object Object]" so
    // the JSON branch is taken, but `JSON.stringify` throws on the
    // cycle. The catch keeps the wrap from propagating and surfaces
    // the sentinel string rather than swallowing the error entirely.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    sess.proxy!._publish("error", cyclic);
    expect(el.error?.message).toBe("[object Object]");
  });

  it("JSON-stringifies an empty-array error payload instead of producing an empty-message Error", async () => {
    // Regression guard: `String([])` is `""`, which is neither
    // `"[object Object]"` nor a useful message — the pre-fix code
    // produced `new Error("")`. An array payload whose `String()`
    // collapses to empty must route to the JSON-stringify fallback so
    // a non-empty, observable message reaches the error channel.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", []);
    expect(el.error?.message).toBe("[]");
  });

  it("falls back to a stable sentinel when an empty-String() payload also fails JSON.stringify", async () => {
    // A cyclic array: `String(value)` is `""` (Array.prototype.toString
    // renders the cycle as empty), so the empty-string branch is taken,
    // but `JSON.stringify` throws on the cycle. The catch must never
    // surface an empty-message Error — it falls back to a sentinel.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    sess.proxy!._publish("error", cyclicArr);
    expect(el.error?.message).toBe("[unserializable error payload]");
  });

  it("JSON-stringifies an error payload whose String() throws", async () => {
    // A JSON object whose own `toString` is not a function has no string
    // form (`String()` throws) — and, unlike the hostile values below, the
    // remote wire can carry one. Treated like a useless String(): the JSON
    // fallback keeps its fields observable.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    const fromWire = JSON.parse('{"toString":1,"detail":"bad gateway"}');
    expect(() => String(fromWire)).toThrow(); // the premise
    sess.proxy!._publish("error", fromWire);
    expect(el.error?.message).toBe('{"toString":1,"detail":"bad gateway"}');
    sess.proxy!._publish("error", Object.assign(Object.create(null), { code: 503 }));
    expect(el.error?.message).toBe('{"code":503}');
    // …and the sentinel when JSON.stringify fails too.
    const cyclic = Object.create(null);
    cyclic.self = cyclic;
    sess.proxy!._publish("error", cyclic);
    expect(el.error?.message).toBe("[unserializable error payload]");
  });

  it.each([
    ["a revoked Proxy", () => { const r = Proxy.revocable({}, {}); r.revoke(); return r.proxy; }],
    ["a throwing message getter", () => ({ get message(): string { throw new Error("trap"); } })],
    ["a throwing name getter", () => ({ message: "m", get name(): string { throw new Error("trap"); } })],
    ["a function whose toString throws", () => Object.assign(() => {}, { toString() { throw new Error("trap"); } })],
  ])("an error payload that cannot be read (%s) becomes the sentinel instead of throwing", async (_label, make) => {
    // Only a mock / in-process proxy can deliver these. A throw from the
    // bind() callback would leave `el.error` stale.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", make());
    expect(el.error).toBeInstanceOf(Error);
    expect(el.error?.message).toBe("[unserializable error payload]");
    // The binding is intact.
    sess.proxy!._publish("loading", true);
    sess.proxy!._publish("error", null);
    expect(el.loading).toBe(true);
    expect(el.error).toBeNull();
  });

  it("an unreadable error payload present at bind time does not abort the initial sync", async () => {
    // A throw from the callback during bind()'s initial replay makes bind()
    // remove its listeners and rethrow — the element would never bind.
    const sess = makeSession();
    sess.ready = true;
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    sess.proxy!._publish("error", revoked.proxy);
    const el = makeFlagsEl();
    await flush();
    expect(el.error?.message).toBe("[unserializable error payload]");
    sess.proxy!._publish("flags", { post: true });
    expect(el.flags).toEqual({ post: true });
  });

  it("wraps primitive non-string error payloads via String()", async () => {
    // Numbers / booleans / bigints / symbols hit the final fallback
    // (neither null/undefined, nor Error, nor string, nor object).
    // They must surface as `new Error(String(value))` rather than
    // being silently dropped.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    sess.proxy!._publish("error", 42);
    expect(el.error?.message).toBe("42");
  });

  it("clearing error back to null is idempotent", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    let nullCount = 0;
    el.addEventListener("feature-flags:error", (e) => {
      if ((e as CustomEvent).detail === null) nullCount++;
    });
    sess.proxy!._publish("error", null);
    sess.proxy!._publish("error", null);
    expect(nullCount).toBe(0);
  });

  it("identified-changed is deduped when the same value is re-emitted", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    let hits = 0;
    el.addEventListener("feature-flags:identified-changed", () => hits++);
    sess.proxy!._publish("identified", true);
    sess.proxy!._publish("identified", true);
    expect(hits).toBe(1);
  });

  it("loading-changed is deduped", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    let hits = 0;
    el.addEventListener("feature-flags:loading-changed", () => hits++);
    sess.proxy!._publish("loading", true);
    sess.proxy!._publish("loading", true);
    expect(hits).toBe(1);
  });

  it("forwards identify() to the proxy", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    await el.identify("alice", { role: "admin" });
    expect((sess.proxy as any).__lastInvoke).toEqual({
      name: "identify",
      args: ["alice", { role: "admin" }],
    });
  });

  it("identify(userId) without attrs sends only the userId (no undefined argument)", async () => {
    // Regression: `invoke("identify", userId, undefined)` is rejected by
    // @wc-bindable/remote 0.10 ("args[1] is undefined"); 0.4–0.9 had
    // silently coerced it to null. See Flags.remote.test.ts for the same
    // path through the real proxy.
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    await el.identify("alice");
    expect((sess.proxy as any).__lastInvoke).toEqual({ name: "identify", args: ["alice"] });
  });

  it("identify(userId, null) from an untyped caller also sends only the userId", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    await el.identify("alice", null as unknown as Record<string, unknown>);
    expect((sess.proxy as any).__lastInvoke).toEqual({ name: "identify", args: ["alice"] });
  });

  it("identify() drops top-level undefined attrs and does not mutate the caller's object", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    const attrs = { plan: "pro", country: undefined, meta: { nested: null } };
    await el.identify("alice", attrs);
    const sent = (sess.proxy as any).__lastInvoke.args[1] as Record<string, unknown>;
    expect(sent).toEqual({ plan: "pro", meta: { nested: null } });
    expect(Object.keys(sent)).toEqual(["plan", "meta"]);
    expect(sent).not.toBe(attrs);
    expect("country" in attrs).toBe(true);
  });

  it("identify() keeps an own `__proto__` attr key as an entry", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    const attrs = JSON.parse('{"__proto__": {"x": 1}, "plan": "pro"}') as Record<string, unknown>;
    await el.identify("alice", attrs);
    const sent = (sess.proxy as any).__lastInvoke.args[1] as Record<string, unknown>;
    expect(Object.getPrototypeOf(sent)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(sent, "__proto__")?.value).toEqual({ x: 1 });
    expect(sent.plan).toBe("pro");
  });

  it("forwards reload() to the proxy", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    await el.reload();
    expect((sess.proxy as any).__lastInvoke).toEqual({ name: "reload", args: [] });
  });

  it("identify() without a proxy throws", async () => {
    const el = makeFlagsEl("missing");
    await flush();
    await expect(el.identify("alice")).rejects.toThrow(/proxy is attached/);
  });

  it("reload() without a proxy throws", async () => {
    const el = makeFlagsEl("missing");
    await flush();
    await expect(el.reload()).rejects.toThrow(/proxy is attached/);
  });

  it("a redundant ready=true does not double-subscribe", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    // Wait for the element to attach its ready listener first, then
    // emit the two ready=true events — otherwise the listener misses
    // them and both `_bindToProxy` calls never happen.
    await flush();
    sess.setReady(true);
    sess.setReady(true);
    let hits = 0;
    el.addEventListener("feature-flags:flags-changed", () => hits++);
    sess.proxy!._publish("flags", { a: 1 });
    expect(hits).toBe(1);
  });

  it("tolerates ready=false when no subscription was active", async () => {
    const sess = makeSession();
    makeFlagsEl();
    await flush();
    expect(() => sess.setReady(false)).not.toThrow();
  });

  it("detaches on disconnectedCallback — subsequent ready signals are ignored", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    sess.ready = true;
    await flush();
    let hits = 0;
    el.addEventListener("feature-flags:flags-changed", () => hits++);
    el.remove();
    sess.proxy!._publish("flags", { after: true });
    expect(hits).toBe(0);
  });

  it("re-attaches when target attribute changes", async () => {
    const a = makeSession("a");
    const b = makeSession("b");
    a.ready = true;
    b.ready = true;
    const el = makeFlagsEl("a");
    await flush();
    a.proxy!._publish("flags", { src: "a" });
    expect(el.flags).toEqual({ src: "a" });

    el.target = "b";
    await flush();
    b.proxy!._publish("flags", { src: "b" });
    expect(el.flags).toEqual({ src: "b" });
    // Pushes to the OLD session must no longer reach us
    a.proxy!._publish("flags", { src: "a-again" });
    expect(el.flags).toEqual({ src: "b" });
  });

  it("attributeChangedCallback coalesces bursts of attribute writes", async () => {
    const a = makeSession("a");
    a.ready = true;
    const el = makeFlagsEl("a");
    await flush();
    el.target = "b";
    el.target = "c";
    // A second synchronous write must not fire a second microtask-rescheduled attach
    await flush();
    expect(el.error).not.toBeNull(); // "c" does not exist
  });

  it("ignores attributeChangedCallback when disconnected", async () => {
    const a = makeSession("a");
    a.ready = true;
    const el = makeFlagsEl("a");
    await flush();
    el.remove();
    // Changing an attribute on a detached element must not restart binding
    el.setAttribute("target", "a");
    await flush();
    expect(el.error).toBeNull();
  });

  it("attr change → detach race: microtask exits if element detached before it runs", async () => {
    const a = makeSession("a");
    const b = makeSession("b");
    a.ready = true;
    b.ready = true;
    const el = makeFlagsEl("a");
    await flush();
    // Schedule the attribute-restart microtask, then detach synchronously
    // so the microtask observes `!this.isConnected` and returns early.
    el.setAttribute("target", "b");
    el.remove();
    await flush();
    // No attach to "b" happened — the microtask bailed.
    expect(el.error).toBeNull();
  });

  it("ignores attribute no-op (same value)", async () => {
    const a = makeSession("a");
    a.ready = true;
    const el = makeFlagsEl("a");
    await flush();
    // Setting the same value again should be a short-circuit branch
    el.setAttribute("target", "a");
    await flush();
    expect(el.error).toBeNull();
  });

  it("falls back gracefully when target element lacks proxy/ready", async () => {
    const bogus = document.createElement("div");
    bogus.id = "bogus";
    document.body.appendChild(bogus);
    const el = makeFlagsEl("bogus");
    await flush();
    expect(el.error).not.toBeNull();
  });

  it("falls back when target attribute is empty", async () => {
    const el = makeFlagsEl("");
    await flush();
    expect(el.error).not.toBeNull();
  });

  it("exits _attach cleanly if element is removed before the microtask runs", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    el.remove();
    await flush();
    expect(el.flags).toEqual({});
    expect(el.error).toBeNull();
    // Prevent `sess` unused warning
    expect(sess.ready).toBe(false);
  });

  it("bindToProxy with a proxy that has no values yet leaves state untouched", async () => {
    const sess = makeSession();
    sess.ready = true;
    // Don't publish anything — proxy getters all return undefined.
    const el = makeFlagsEl();
    await flush();
    expect(el.flags).toEqual({});
    expect(el.identified).toBe(false);
  });

  it("skips bindToProxy when session has no proxy yet", async () => {
    const sess = makeSession();
    sess.proxy = null;
    sess.ready = true;
    const el = makeFlagsEl();
    await flush();
    // Neither an error nor any flag update — the bind call short-circuits.
    expect(el.flags).toEqual({});
    expect(el.error).toBeNull();
  });

  it("ignores ready-changed events with non-boolean details", async () => {
    const sess = makeSession();
    const el = makeFlagsEl();
    await flush();
    // Dispatch a ready-changed with a non-true, non-false detail —
    // the listener must fall through without action.
    sess.dispatchEvent(new CustomEvent("auth0-session:ready-changed", {
      detail: "weird",
      bubbles: true,
    }));
    expect(el.flags).toEqual({});
    expect(el.error).toBeNull();
  });

  it("ignores unknown proxy properties (forward compatibility)", async () => {
    // Augment the mock's declaration with a 5th property the Shell
    // does not recognize. Exercises the `default` branch in the
    // bind() switch.
    const sess = makeSession();
    sess.ready = true;
    const PROXY_EVENT_PREFIX = "@wc-bindable/remote:";
    const proxy = sess.proxy!;
    const currentDecl = (proxy.constructor as any).wcBindable;
    Object.defineProperty(proxy.constructor, "wcBindable", {
      configurable: true,
      value: {
        protocol: "wc-bindable",
        version: 1,
        properties: [
          ...currentDecl.properties,
          { name: "futureSurface", event: PROXY_EVENT_PREFIX + "futureSurface" },
        ],
      },
    });
    Object.defineProperty(proxy, "futureSurface", {
      configurable: true,
      get: () => (proxy as any).__futureSurface,
    });
    (proxy as any).__futureSurface = "hello";

    const el = makeFlagsEl();
    await flush();
    // No crash, no side effect on the known surface.
    expect(el.flags).toEqual({});

    // Runtime-emitted future event is also ignored.
    proxy.dispatchEvent(new CustomEvent(PROXY_EVENT_PREFIX + "futureSurface", { detail: "hi" }));
    expect(el.flags).toEqual({});
  });

  describe("when the session element changes under it", () => {
    /** A session that is ready, identified and carries `flags`. */
    function liveSession(flags: FlagMap, id = "sess"): MockSession {
      const s = makeSession(id);
      s.proxy!._publish("flags", flags);
      s.proxy!._publish("identified", true);
      s.setReady(true);
      return s;
    }
    const domSettled = () => new Promise<void>((r) => setTimeout(r, 0));

    it("a replaced session element is picked up", async () => {
      // A framework that re-creates <auth0-session> (a changed key, a
      // conditional block) puts a new element under the same id. The old one
      // was observed for good: stale flags, no error, no way to notice.
      const old = liveSession({ v: "old" });
      const el = makeFlagsEl();
      await flush();
      expect(el.flags).toEqual({ v: "old" });

      old.setReady(false);
      old.remove();
      liveSession({ v: "new" });
      await domSettled();
      expect(el.flags).toEqual({ v: "new" });
      expect(el.identified).toBe(true);
      expect(el.error).toBeNull();

      old.proxy!._publish("flags", { v: "from the detached one" });
      expect(el.flags).toEqual({ v: "new" });
    });

    it("a session that moves within one task is kept", async () => {
      const s = liveSession({ v: 1 });
      const el = makeFlagsEl();
      await flush();
      const events: unknown[] = [];
      for (const t of ["flags-changed", "identified-changed", "error"]) el.addEventListener(`feature-flags:${t}`, (e) => events.push(e));
      const box = document.createElement("div");
      document.body.appendChild(box);
      box.appendChild(s);
      await domSettled();
      expect(events).toEqual([]);
      s.proxy!._publish("flags", { v: 2 });
      expect(el.flags).toEqual({ v: 2 });
    });

    it("an id that moves to another element moves the binding", async () => {
      const a = liveSession({ v: "a" });
      const b = liveSession({ v: "b" }, "other");
      const el = makeFlagsEl();
      await flush();
      a.id = "retired";
      b.id = "sess";
      await domSettled();
      expect(el.flags).toEqual({ v: "b" });
    });

    it("a session gone for longer than 30 s is still picked up when it returns", async () => {
      vi.useFakeTimers();
      try {
        const s = liveSession({ v: 1 });
        const el = makeFlagsEl();
        await vi.advanceTimersByTimeAsync(0);
        s.remove();
        await vi.advanceTimersByTimeAsync(0);
        expect(el.error?.message).toMatch(/did not resolve/);
        expect(el.identified).toBe(false);
        expect(el.flags).toEqual({ v: 1 }); // the last known ones

        await vi.advanceTimersByTimeAsync(31_000);
        expect(el.error?.message).toMatch(/left the document and was not replaced within 30s/);
        expect(vi.getTimerCount()).toBe(0); // no more polling

        await vi.advanceTimersByTimeAsync(600_000);
        document.body.appendChild(s);
        await vi.advanceTimersByTimeAsync(0);
        expect(el.error).toBeNull();
        expect(el.identified).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not go on saying `identified` for a session it left", async () => {
      const s = liveSession({ v: 1 });
      s.proxy!._publish("loading", true);
      const el = makeFlagsEl();
      await flush();
      expect([el.identified, el.loading]).toEqual([true, true]);

      makeSession("not-ready-yet");
      el.target = "not-ready-yet";
      await flush();
      expect([el.identified, el.loading]).toEqual([false, false]);
      expect(el.flags).toEqual({ v: 1 });
    });

    it("switching between two live sessions does not blink", async () => {
      liveSession({ v: 1 });
      liveSession({ v: 2 }, "second");
      const el = makeFlagsEl();
      await flush();
      const seen: unknown[] = [];
      el.addEventListener("feature-flags:identified-changed", (e) => seen.push((e as CustomEvent).detail));
      el.target = "second";
      await flush();
      expect(el.flags).toEqual({ v: 2 });
      expect(seen).toEqual([]);
    });

    it("removed from the document it is neither identified nor loading; moved, it does not blink", async () => {
      liveSession({ v: 1 });
      const el = makeFlagsEl();
      await flush();
      const seen: unknown[] = [];
      el.addEventListener("feature-flags:identified-changed", (e) => seen.push((e as CustomEvent).detail));
      const box = document.createElement("div");
      document.body.appendChild(box);
      box.appendChild(el);
      await flush();
      expect(seen).toEqual([]);
      el.remove();
      await flush();
      expect(seen).toEqual([false]);
      expect(el.flags).toEqual({ v: 1 });
    });
  });

  describe("across a reconnect", () => {
    /** Drop the transport and come back with a new proxy, as <auth0-session> does. */
    async function reconnect(s: MockSession): Promise<void> {
      s.setReady(false);
      s.attachProxy();
      s.proxy!._publish("flags", {});
      s.proxy!._publish("identified", false);
      s.setReady(true);
      await flush();
    }

    async function connected() {
      const s = makeSession();
      s.proxy!._publish("flags", { v: 1 });
      s.proxy!._publish("identified", true);
      s.setReady(true);
      const el = makeFlagsEl();
      await flush();
      const seen: unknown[] = [];
      el.addEventListener("feature-flags:flags-changed", (e) => seen.push((e as CustomEvent).detail));
      return { s, el, seen };
    }

    it("keeps the flags until the new session has evaluated its own", async () => {
      // The new Core starts at `{}`. Published as it came, every network
      // hiccup blanked the map, and `!flag?.enabled` flashed its fallback.
      const { s, el, seen } = await connected();
      await reconnect(s);
      expect(el.flags).toEqual({ v: 1 });
      expect(el.identified).toBe(false);
      s.proxy!._publish("flags", { v: 2 });
      s.proxy!._publish("identified", true);
      expect(seen).toEqual([{ v: 2 }]);
    });

    it("publishes an empty map once it is the new identity's real one", async () => {
      const { s, el, seen } = await connected();
      await reconnect(s);
      s.proxy!._publish("identified", true);
      expect(seen).toEqual([{}]);
      expect(el.flags).toEqual({});
      expect(el.identified).toBe(true);
    });

    it("a failed identify later in the session still empties the map", async () => {
      const { s, el } = await connected();
      s.proxy!._publish("identified", false);
      s.proxy!._publish("flags", {});
      expect(el.flags).toEqual({});
    });
  });
});
