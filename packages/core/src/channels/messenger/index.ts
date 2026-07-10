/**
 * Messenger channel adapter (SPEC §11.1) — a `MetaChannelAdapter` bound to
 * platform "messenger" and the webhook `object: "page"`. Registers itself on the
 * process-wide `channelAdapterRegistry` at import (the sanctioned pattern per
 * registry.ts) so the shared Meta webhook route can resolve it by platform.
 *
 * DORMANT: launchable only after Meta App Review grants `pages_messaging` and a
 * tenant connects a Page (OAuth) so a page access token exists.
 *
 * INTEGRATION (flagged): the @chaty/core barrel does not yet re-export this
 * module, so the registration side-effect does not run until the integrator adds
 * `export * from "./messenger/index";` (and the instagram sibling) to
 * packages/core/src/channels/index.ts. Until then the web route finds no adapter
 * and cleanly no-ops — correct for a dormant channel.
 */
import { channelAdapterRegistry } from "../registry";
import { MetaChannelAdapter } from "./meta";

export * from "./meta";

/** The singleton Messenger adapter (default fetch-based Graph client). */
export const messengerAdapter = new MetaChannelAdapter({
  platform: "messenger",
  webhookObject: "page",
});

channelAdapterRegistry.register(messengerAdapter);
