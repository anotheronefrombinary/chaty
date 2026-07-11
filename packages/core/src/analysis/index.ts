/**
 * @chaty/core/analysis — SPEC §11.4 AI conversation analysis.
 *
 * Public surface:
 *  - analyzeConversation(tenantId, conversationId, { analyzer }) — the idle
 *    analysis unit of work (worker analysis queue). Deterministic under the
 *    default heuristic analyzer; the worker injects a model-backed one.
 *  - getAnalysisAnalytics(tenantId, { days }) — the dashboard rollup
 *    (GET /api/admin/analytics).
 *  - heuristicAnalyze / heuristicAnalyzer — the deterministic, model-free
 *    analyzer used under MODEL_PROVIDER=mock and as the model-path fallback.
 *  - ANALYSIS_SYSTEM / buildTranscript / parseAnalysisResult — the reusable
 *    prompt + strict parse the worker's model analyzer is built on (core cannot
 *    import @chaty/agent — that would be circular).
 *
 * Rides the @chaty/core root barrel (the package.json exports map is frozen —
 * same pattern as ./facts, ./notify, ./billing, ./orders).
 */
export * from "./types";
export * from "./heuristic";
export * from "./prompt";
export * from "./analyze";
export * from "./analytics";
export * from "./memory";
export * from "./flywheel";
