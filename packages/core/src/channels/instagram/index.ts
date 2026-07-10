/**
 * Instagram DM channel adapter (SPEC §11.1) — a `MetaChannelAdapter` bound to
 * platform "instagram" and the webhook `object: "instagram"`. Shares ALL logic
 * (signature verification, event parsing, Graph send) with Messenger via the
 * same class in ../messenger/meta — the "one Meta app for both" design. Sends
 * still use the connected Page's access token against Graph `/me/messages`.
 *
 * Registers itself on `channelAdapterRegistry` at import (see ../messenger/index
 * for the integration flag — the barrel must re-export this module for the
 * registration side-effect to run).
 *
 * DORMANT: launchable only after Meta App Review grants
 * `instagram_manage_messages` and a tenant connects an IG Professional account.
 */
import { channelAdapterRegistry } from "../registry";
import { MetaChannelAdapter } from "../messenger/meta";

/** The singleton Instagram adapter (default fetch-based Graph client). */
export const instagramAdapter = new MetaChannelAdapter({
  platform: "instagram",
  webhookObject: "instagram",
});

channelAdapterRegistry.register(instagramAdapter);
