/**
 * @chaty/core/crypto — SPEC §14.6 credential encryption.
 *
 * Rides the @chaty/core root barrel (the package.json exports map is frozen —
 * same pattern as ./facts, ./notify, ./billing, ./orders). Consumers import
 * encryptCredential/decryptCredential from "@chaty/core".
 */
export * from "./credential";
