/**
 * v1.3 §2 pricing & promotions engine barrel: the pure integer-cents price
 * resolver (effective), the promotion zod configs + CRUD (promotions), the pure
 * deterministic discount engine (apply), and the DB-side active-promotion loader
 * (loader). Consumed by the products/orders services and the agent tools.
 */
export * from "./effective";
export * from "./promotions";
export * from "./apply";
export * from "./loader";
