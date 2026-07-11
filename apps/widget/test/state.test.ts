import { describe, expect, it } from "vitest";
import { initialState, reducer, type WidgetState } from "../src/app/state";
import type { PublicWidgetConfig } from "../src/app/config";

const CONFIG: PublicWidgetConfig = {
  name: "Acme",
  brandColor: "#4f46e5",
  welcomeMessage: "Hi",
  aiDisclosure: true,
  disclosureText: "AI",
  suggestedQuestions: [],
  launcherPosition: "bottom-right",
  uploadsEnabled: false,
};

function ready(): WidgetState {
  return reducer(initialState, { type: "config_loaded", config: CONFIG });
}

describe("reducer", () => {
  it("config_loaded → ready, config_failed → unavailable", () => {
    expect(ready().status).toBe("ready");
    expect(reducer(initialState, { type: "config_failed" }).status).toBe("unavailable");
  });

  it("user_message appends, sets sending, and closes an open contact form", () => {
    let s: WidgetState = { ...ready(), contact: { open: true, sent: false, error: null } };
    s = reducer(s, { type: "user_message", id: "u1", text: "hello" });
    expect(s.sending).toBe(true);
    expect(s.contact.open).toBe(false);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]).toMatchObject({ id: "u1", role: "user", text: "hello" });
  });

  it("accumulates streaming deltas onto the assistant message", () => {
    let s = reducer(ready(), { type: "assistant_start", id: "a1" });
    s = reducer(s, { type: "assistant_delta", id: "a1", delta: "Hello " });
    s = reducer(s, { type: "assistant_delta", id: "a1", delta: "world" });
    const m = s.messages.find((x) => x.id === "a1");
    expect(m?.text).toBe("Hello world");
    expect(m?.streaming).toBe(true);
  });

  it("attaches product cards to the streaming assistant message", () => {
    let s = reducer(ready(), { type: "assistant_start", id: "a1" });
    s = reducer(s, {
      type: "assistant_products",
      id: "a1",
      cards: [{ id: "p1", name: "P", url: null, image: null, currency: "USD", fromPrice: "9.99" }],
    });
    expect(s.messages.find((x) => x.id === "a1")?.products).toHaveLength(1);
  });

  it("opens the contact form on done ONLY when a handoff was offered", () => {
    let s = reducer(ready(), { type: "assistant_start", id: "a1" });
    s = reducer(s, { type: "assistant_handoff", id: "a1" });
    s = reducer(s, { type: "assistant_done", id: "a1" });
    expect(s.sending).toBe(false);
    expect(s.contact.open).toBe(true);

    let t = reducer(ready(), { type: "assistant_start", id: "b1" });
    t = reducer(t, { type: "assistant_done", id: "b1" });
    expect(t.contact.open).toBe(false);
    expect(t.messages.find((x) => x.id === "b1")?.streaming).toBe(false);
  });

  it("offline → offline mode + contact form + an offline bubble", () => {
    const s = reducer(ready(), { type: "offline", id: "o1", text: "We're offline" });
    expect(s.mode).toBe("offline");
    expect(s.contact.open).toBe(true);
    expect(s.messages.find((x) => x.id === "o1")?.variant).toBe("offline");
  });

  it("queued → human mode (a human has joined)", () => {
    const s = reducer(ready(), { type: "queued" });
    expect(s.mode).toBe("human");
    expect(s.sending).toBe(false);
  });

  it("set_conversation only latches the first id", () => {
    let s = reducer(ready(), { type: "set_conversation", conversationId: "c1" });
    s = reducer(s, { type: "set_conversation", conversationId: "c2" });
    expect(s.conversationId).toBe("c1");
  });

  it("contact_sent marks the form sent", () => {
    const s = reducer(ready(), { type: "contact_sent" });
    expect(s.contact).toEqual({ open: true, sent: true, error: null });
  });
});
