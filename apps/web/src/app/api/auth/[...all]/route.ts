/**
 * better-auth handler mount — serves every /api/auth/* endpoint
 * (sign-up/sign-in/sign-out/session, …) from the single auth instance.
 */
import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "../../../../lib/auth";

export const { GET, POST } = toNextJsHandler(auth);
