/**
 * @chaty/core/knowledge — SPEC §7.2 retrieval (hybrid RRF + distance floor +
 * confidence gate). Ingestion lives at @chaty/core/ingest; the agent tool
 * that fronts this is week 3 (§4 search_knowledge).
 */
export {
  searchKnowledge,
  type KnowledgeChunk,
  type SearchKnowledgeResult,
} from "./search";
export {
  getKnowledgeSearchConfig,
  PRE_CALIBRATION_DEFAULTS,
  type KnowledgeSearchConfig,
} from "./config";
