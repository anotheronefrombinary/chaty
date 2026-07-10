import { beforeEach, describe, expect, it } from "vitest";
import { boot } from "../src/embed";
import { FROM_APP, TO_APP, widgetMessage } from "../src/protocol";

/**
 * No DOM environment is installed for this package, so the loader is exercised
 * against a tiny hand-rolled DOM double — enough of the surface boot() actually
 * touches to assert injection, idempotency, and the postMessage relay.
 */

interface Posted {
  msg: unknown;
  origin: string;
}

function makeStyle(): Record<string, unknown> {
  const s: Record<string, unknown> = {
    setProperty(this: Record<string, unknown>, k: string, v: string) {
      this[k] = v;
    },
  };
  return s;
}

class FakeEl {
  tag: string;
  id = "";
  className = "";
  type = "";
  title = "";
  src = "";
  innerHTML = "";
  textContent = "";
  style = makeStyle();
  attrs = new Map<string, string>();
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  posted: Posted[] = [];
  contentWindow: { postMessage: (m: unknown, o: string) => void };

  constructor(tag: string) {
    this.tag = tag;
    this.contentWindow = { postMessage: (m, o) => this.posted.push({ msg: m, origin: o }) };
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attrs.has(k) ? (this.attrs.get(k) as string) : null;
  }
  appendChild(c: FakeEl): FakeEl {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  remove(): void {
    if (this.parent) {
      const i = this.parent.children.indexOf(this);
      if (i >= 0) this.parent.children.splice(i, 1);
    }
  }
  addEventListener(t: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(t) ?? [];
    list.push(fn);
    this.listeners.set(t, list);
  }
  removeEventListener(t: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(t);
    if (list) this.listeners.set(t, list.filter((f) => f !== fn));
  }
  emit(t: string, ev: unknown): void {
    for (const fn of this.listeners.get(t) ?? []) fn(ev);
  }
  querySelector(sel: string): FakeEl | null {
    const cls = sel.startsWith(".") ? sel.slice(1) : null;
    const walk = (el: FakeEl): FakeEl | null => {
      for (const c of el.children) {
        if (cls && c.className.split(/\s+/).includes(cls)) return c;
        const found = walk(c);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }
  find(pred: (el: FakeEl) => boolean): FakeEl | null {
    const walk = (el: FakeEl): FakeEl | null => {
      for (const c of el.children) {
        if (pred(c)) return c;
        const f = walk(c);
        if (f) return f;
      }
      return null;
    };
    return walk(this);
  }
}

function makeDoc() {
  const documentElement = new FakeEl("html");
  const head = new FakeEl("head");
  const body = new FakeEl("body");
  return {
    documentElement,
    head,
    body,
    currentScript: null,
    createElement: (tag: string) => new FakeEl(tag),
  };
}

function makeWin() {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  return {
    innerHeight: 800,
    addEventListener(t: string, fn: (ev: unknown) => void) {
      const l = listeners.get(t) ?? [];
      l.push(fn);
      listeners.set(t, l);
    },
    removeEventListener(t: string, fn: (ev: unknown) => void) {
      const l = listeners.get(t);
      if (l) listeners.set(t, l.filter((f) => f !== fn));
    },
    emit(t: string, ev: unknown) {
      for (const fn of listeners.get(t) ?? []) fn(ev);
    },
  };
}

const SCRIPT_SRC = "https://app.chaty.ge/widget/embed.js";
const APP_ORIGIN = "https://app.chaty.ge";

function scriptEl(overrides: Record<string, string> = {}): FakeEl {
  const el = new FakeEl("script");
  el.src = overrides["src"] ?? SCRIPT_SRC;
  el.setAttribute("data-key", overrides["data-key"] ?? "pk_test");
  for (const [k, v] of Object.entries(overrides)) if (k !== "src") el.setAttribute(k, v);
  return el;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe("embed loader boot()", () => {
  let doc: ReturnType<typeof makeDoc>;
  let win: ReturnType<typeof makeWin>;

  beforeEach(() => {
    doc = makeDoc();
    win = makeWin();
  });

  function root(): FakeEl | null {
    return doc.body.children.find((c) => c.id === "chaty-widget-root") ?? null;
  }

  it("injects a style tag and a launcher, and does not create the iframe until opened", () => {
    const inst = boot(win as Any, doc as Any, { script: scriptEl() as Any });
    expect(inst).not.toBeNull();
    // One root under body, a <style> under head.
    expect(root()).not.toBeNull();
    expect(doc.head.children.some((c) => c.tag === "style")).toBe(true);
    const launcher = root()!.find((el) => el.className.includes("chaty-launcher"));
    expect(launcher).not.toBeNull();
    // Lazy iframe: none yet.
    expect(root()!.find((el) => el.tag === "iframe")).toBeNull();
    expect(inst!.isOpen()).toBe(false);
  });

  it("is idempotent — a second boot is a no-op and installs one root", () => {
    boot(win as Any, doc as Any, { script: scriptEl() as Any });
    const second = boot(win as Any, doc as Any, { script: scriptEl() as Any });
    expect(second).toBeNull();
    expect(doc.body.children.filter((c) => c.id === "chaty-widget-root")).toHaveLength(1);
  });

  it("does not install (and leaves the flag unset) when data-key is missing", () => {
    const el = new FakeEl("script");
    el.src = SCRIPT_SRC; // no data-key
    const inst = boot(win as Any, doc as Any, { script: el as Any });
    expect(inst).toBeNull();
    expect(root()).toBeNull();
    // A correct tag can still install afterwards.
    expect(boot(win as Any, doc as Any, { script: scriptEl() as Any })).not.toBeNull();
  });

  it("creates the iframe with the /w?key url and posts open on first open()", () => {
    const inst = boot(win as Any, doc as Any, { script: scriptEl() as Any })!;
    inst.open();
    const iframe = root()!.find((el) => el.tag === "iframe");
    expect(iframe).not.toBeNull();
    expect(iframe!.src).toBe(`${APP_ORIGIN}/w?key=pk_test`);
    expect(root()!.getAttribute("data-open")).toBe("true");
    const posted = iframe!.posted.map((p) => p.msg) as Array<{ type: string }>;
    expect(posted.some((m) => m.type === TO_APP.open)).toBe(true);
  });

  it("applies a trusted resize message and ignores an untrusted one", () => {
    const inst = boot(win as Any, doc as Any, { script: scriptEl() as Any })!;
    inst.open();
    const iframe = root()!.find((el) => el.tag === "iframe")!;
    const panel = root()!.find((el) => el.className.includes("chaty-panel"))!;

    // Untrusted (wrong source) — ignored.
    win.emit("message", { data: widgetMessage(FROM_APP.resize, { height: 500 }), origin: APP_ORIGIN, source: {} });
    expect(panel.style["height"]).toBeUndefined();

    // Trusted — applied (clamped to 500).
    win.emit("message", {
      data: widgetMessage(FROM_APP.resize, { height: 500 }),
      origin: APP_ORIGIN,
      source: iframe.contentWindow,
    });
    expect(panel.style["height"]).toBe("500px");
  });

  it("closes the panel on a requestClose message", () => {
    const inst = boot(win as Any, doc as Any, { script: scriptEl() as Any })!;
    inst.open();
    const iframe = root()!.find((el) => el.tag === "iframe")!;
    expect(inst.isOpen()).toBe(true);
    win.emit("message", {
      data: widgetMessage(FROM_APP.requestClose),
      origin: APP_ORIGIN,
      source: iframe.contentWindow,
    });
    expect(inst.isOpen()).toBe(false);
    expect(root()!.getAttribute("data-open")).toBe("false");
  });

  it("honors a data-position override on the launcher anchor", () => {
    boot(win as Any, doc as Any, { script: scriptEl({ "data-position": "bottom-left" }) as Any });
    expect(root()!.style["left"]).toBe("16px");
    expect(root()!.style["right"]).toBe("auto");
  });
});
