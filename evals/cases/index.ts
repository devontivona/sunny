import type { Dimension, EvalCase } from '../types.js';
import { elicitationCases } from './elicitation.js';
import { elicitationMissCases } from './elicitationMisses.js';
import { realElicitationCases } from './elicitationReal.js';
import { familyCases } from './families.js';
import { memoryCases } from './memory.js';
import { privacyCases } from './privacy.js';
import { steeringCases } from './steering.js';
import { toolSelectionCases } from './toolSelection.js';
import { welcomeCases } from './welcome.js';

/** The full versioned dataset (task 7.2 loader). */
export const ALL_CASES: EvalCase[] = [
  ...elicitationCases,
  ...elicitationMissCases,
  ...realElicitationCases,
  ...memoryCases,
  ...toolSelectionCases,
  ...familyCases,
  ...welcomeCases,
  ...steeringCases,
  ...privacyCases,
];

/** Select cases by dimension; `'all'` (or undefined) returns the whole dataset. */
export function loadCases(dimension?: Dimension | 'all'): EvalCase[] {
  if (!dimension || dimension === 'all') return ALL_CASES;
  return ALL_CASES.filter((c) => c.dimension === dimension);
}

export {
  elicitationCases,
  elicitationMissCases,
  realElicitationCases,
  memoryCases,
  toolSelectionCases,
  familyCases,
  welcomeCases,
  steeringCases,
  privacyCases,
};
