/*
 * Whether each function of a repository has a setting. The overview and the disclosures both read
 * it, so that they cannot disagree.
 */
import type { RepositorySettings } from '../settings/index.ts';
import { ALERT_FUNCTIONS, FUNCTIONS, type FunctionName } from '../settings/store.ts';
import type { BadgeVariant } from './components/badge.tsx';

export type Status = { name: FunctionName; text: string; variant: BadgeVariant };

/** The functions that are only turned on or off. */
const TOGGLES: readonly FunctionName[] = ['proposal', ...ALERT_FUNCTIONS];

/** The statuses of the functions, in the order the page shows them. */
export function functionStatuses({ sections, mappings }: RepositorySettings): Status[] {
  return FUNCTIONS.map((name) => {
    // Retest is saved as a mapping, the other functions as a section of the repository.
    const saved = name === 'retest' ? mappings.some((mapping) => mapping.function === name) : Boolean(sections[name]);
    const [on, off] = TOGGLES.includes(name) ? ['On', 'Off'] : ['Set', 'Not set'];
    return saved ? { name, text: on, variant: 'success' } : { name, text: off, variant: 'outline' };
  });
}
