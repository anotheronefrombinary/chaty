import { describe, expect, it } from "vitest";
import {
  anchorStyle,
  buildIframeSrc,
  clampPanelHeight,
  computeAppOrigin,
  interpretAppMessage,
  isTrustedAppMessage,
  normalizePosition,
  readAppUrlAttr,
  readColorAttr,
  readPositionAttr,
  readPublicKey,
} from "../src/embed-core";
import { FROM_APP, widgetMessage } from "../src/protocol";

function attrs(map: Record<string, string>): { getAttribute(n: string): string | null } {
  return { getAttribute: (n) => (n in map ? map[n]! : null) };
}

describe("script-attribute readers", () => {
  it("reads and trims the public key", () => {
    expect(readPublicKey(attrs({ "data-key": "  pk_live_1 " }))).toBe("pk_live_1");
    expect(readPublicKey(attrs({}))).toBeNull();
    expect(readPublicKey(null)).toBeNull();
  });
  it("reads a valid position / color override, ignoring junk", () => {
    expect(readPositionAttr(attrs({ "data-position": "bottom-left" }))).toBe("bottom-left");
    expect(readPositionAttr(attrs({ "data-position": "top" }))).toBeNull();
    expect(readColorAttr(attrs({ "data-color": "#AB0" }))).toBe("#ab0");
    expect(readColorAttr(attrs({ "data-color": "blue" }))).toBeNull();
  });
  it("normalizes a data-app-url to its origin", () => {
    expect(readAppUrlAttr(attrs({ "data-app-url": "https://app.chaty.ge/x/y" }))).toBe("https://app.chaty.ge");
    expect(readAppUrlAttr(attrs({ "data-app-url": "not a url" }))).toBeNull();
    expect(readAppUrlAttr(attrs({}))).toBeNull();
  });
});

describe("computeAppOrigin / buildIframeSrc", () => {
  it("derives the origin from the loader script src", () => {
    expect(computeAppOrigin("https://app.chaty.ge/widget/embed.js")).toBe("https://app.chaty.ge");
  });
  it("falls back to the build-time url on an unparseable src", () => {
    expect(computeAppOrigin(null, "https://fallback.example/")).toBe("https://fallback.example");
    expect(computeAppOrigin("::::", "https://fb.example")).toBe("https://fb.example");
  });
  it("builds the /w iframe url with an encoded key", () => {
    expect(buildIframeSrc("https://app.chaty.ge", "pk_a b")).toBe("https://app.chaty.ge/w?key=pk_a%20b");
  });
});

describe("layout helpers", () => {
  it("anchors to the correct side", () => {
    expect(anchorStyle("bottom-right")).toEqual({ left: "auto", right: "16px" });
    expect(anchorStyle("bottom-left")).toEqual({ left: "16px", right: "auto" });
  });
  it("clamps panel height within [min, min(max, viewport-margin)]", () => {
    expect(clampPanelHeight(500, 800)).toBe(500);
    expect(clampPanelHeight(9999, 800)).toBe(640); // capped at max
    expect(clampPanelHeight(100, 800)).toBe(360); // floored at min
    expect(clampPanelHeight(500, 400)).toBe(360); // small viewport → min
    expect(clampPanelHeight(NaN, 800)).toBe(360);
  });
  it("normalizePosition guards unknown values", () => {
    expect(normalizePosition("bottom-left")).toBe("bottom-left");
    expect(normalizePosition("elsewhere")).toBeNull();
  });
});

describe("interpretAppMessage", () => {
  it("maps ready/config with position + brand", () => {
    const m = widgetMessage(FROM_APP.ready, { launcherPosition: "bottom-left", brandColor: "#ABCDEF" });
    expect(interpretAppMessage(m)).toEqual({ kind: "ready", position: "bottom-left", brandColor: "#abcdef" });
  });
  it("maps resize / unread with numeric coercion", () => {
    expect(interpretAppMessage(widgetMessage(FROM_APP.resize, { height: 480 }))).toEqual({ kind: "resize", height: 480 });
    expect(interpretAppMessage(widgetMessage(FROM_APP.unread, { count: 3.9 }))).toEqual({ kind: "unread", count: 3 });
    expect(interpretAppMessage(widgetMessage(FROM_APP.unread, { count: -5 }))).toEqual({ kind: "unread", count: 0 });
  });
  it("maps requestClose and ignores unknown types", () => {
    expect(interpretAppMessage(widgetMessage(FROM_APP.requestClose))).toEqual({ kind: "requestClose" });
    expect(interpretAppMessage(widgetMessage("chaty:bogus"))).toEqual({ kind: "ignore" });
  });
});

describe("isTrustedAppMessage", () => {
  const iframeWin = { name: "iframe" };
  const origin = "https://app.chaty.ge";
  const good = widgetMessage(FROM_APP.resize, { height: 1 });

  it("accepts our envelope from the iframe window at the app origin", () => {
    expect(isTrustedAppMessage({ data: good, origin, source: iframeWin }, iframeWin, origin)).toBe(true);
  });
  it("rejects a message from a different window (unspoofable source check)", () => {
    expect(isTrustedAppMessage({ data: good, origin, source: { other: 1 } }, iframeWin, origin)).toBe(false);
  });
  it("rejects a wrong origin and a non-widget payload", () => {
    expect(isTrustedAppMessage({ data: good, origin: "https://evil", source: iframeWin }, iframeWin, origin)).toBe(false);
    expect(isTrustedAppMessage({ data: { hello: 1 }, origin, source: iframeWin }, iframeWin, origin)).toBe(false);
  });
});
