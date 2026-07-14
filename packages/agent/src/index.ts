/**
 * @chaty/agent — the AI agent (SPEC §4 + §16). Public surface: the model
 * provider, the layered system prompt + instruction hierarchy, the §4 tool
 * suite, the §16.4 deterministic output guards, and the transport-agnostic
 * run loop (runAgent) that the /v1/chat handler and the playground wrap.
 *
 * Subpath exports (package.json): "@chaty/agent/model" | "/prompt" | "/tools" |
 * "/guards" | "/run". This root barrel re-exports all of them.
 */
export * from "./model/index";
export * from "./prompt/index";
export * from "./tools/index";
export * from "./guards/index";
export * from "./run";
export * from "./rephrase";
