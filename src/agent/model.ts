import { openrouterModel, type OpenRouterTags } from './openrouterModel.js';
import type { LanguageModel } from 'ai';
import type { SunnyConfig } from '../config/index.js';
import type { SpendSource } from '../spend/record.js';

/**
 * The cheap utility model: the interim-progress translator and the abnormal-turn-end
 * backstop (a turn that ended without final reply text — step limit, length cap, or an
 * error finish). Defaults to Haiku; overridable via `config.utilityModelId`.
 */
export function getUtilityModel(
  config: SunnyConfig,
  feature: string,
  tags?: OpenRouterTags,
  spend?: SpendSource,
): LanguageModel {
  return openrouterModel(config.utilityModelId, { feature, ...tags }, spend);
}

/**
 * Anthropic provider options for agentic turns (D-PS3):
 * - `adaptive` thinking with `display: 'omitted'` (reasoning private, reinforces
 *   D-MG8) + the effort tier from config — OR thinking fully `disabled` when
 *   `config.thinking === 'off'` (no native private reasoning channel; the model's
 *   plain-text scratchpad becomes its reasoning space).
 */
export function anthropicProviderOptions(
  config: SunnyConfig,
  effort: SunnyConfig['effort'] = config.effort,
) {
  if (config.thinking === 'off') {
    return { anthropic: { thinking: { type: 'disabled' as const } } };
  }
  return {
    anthropic: {
      thinking: { type: 'adaptive' as const, display: 'omitted' as const },
      effort,
    },
  };
}
