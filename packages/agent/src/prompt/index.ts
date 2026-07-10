/**
 * @chaty/agent/prompt — system-prompt assembly and the §16.3 instruction
 * hierarchy.
 *
 *  - constitution.ts : the immutable platform constitution (layer 1, static).
 *  - render.ts       : renderSystemPrompt — the §17.2 layered, cache-stable prompt.
 *  - tool-desc.ts    : computeToolDesc — the dynamic search_products description (§4).
 *  - lint.ts         : lintTenantInstructions — layer-2 enforcement at settings save.
 */
export {
  PLATFORM_CONSTITUTION,
  CONSTITUTION_VERSION,
} from "./constitution";
export {
  renderSystemPrompt,
  type TenantPromptView,
  type RenderSystemPromptOptions,
  type RenderedSystemPrompt,
} from "./render";
export {
  computeToolDesc,
  computeToolDescParts,
  formatToolDesc,
  type ToolDescParts,
} from "./tool-desc";
export {
  lintTenantInstructions,
  ruleLintTenantInstructions,
  parseLintVerdict,
  type LintResult,
  type LintOptions,
} from "./lint";
