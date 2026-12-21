/*
 * Whether each function of a repository has a setting. The overview and the disclosures both read
 * it, so that they cannot disagree.
 */
import type { RepositorySettings } from '../settings/index.ts';
import { FUNCTIONS, type FunctionName } from '../settings/store.ts';
import type { BadgeVariant } from './components/badge.tsx';

export type Status = { name: FunctionName; text: string; variant: BadgeVariant };

/** The statuses of the six functions, in the order the page shows them. */
export function functionStatuses({ sections, mappings }: RepositorySettings): Status[] {
  return FUNCTIONS.map((name) => {
    // Retest is saved as a mapping, the other functions as a section of the repository.
    const saved = name === 'retest' ? mappings.some((mapping) => mapping.function === name) : Boolean(sections[name]);
    // These two are only turned on or off.
    const [on, off] = name === 'proposal' || name === 'codeql' ? ['On', 'Off'] : ['Set', 'Not set'];
    return saved ? { name, text: on, variant: 'success' } : { name, text: off, variant: 'outline' };
  });
}
