/*
 * Where each function of a repository stands: whether it has a setting, or for a function that is
 * on by default, whether it is on. The overview and the disclosures both read it, so that they
 * cannot disagree.
 */
import type { RepositorySettings } from '../settings/index.ts';
import { upgradeMode } from '../upgrades/mode.ts';
import { DEFAULT_FUNCTIONS, type FunctionState } from '../settings/defaults.ts';
import type { UpdatesState } from '../settings/updates.ts';
import { FUNCTIONS, type FunctionName } from '../settings/store.ts';
import type { BadgeVariant } from './components/badge.tsx';

export type Status = { name: FunctionName; text: string; variant: BadgeVariant };

function toggleStatus({ state, paused }: FunctionState): Omit<Status, 'name'> {
  if (paused) return { text: 'Paused', variant: 'info' };
  if (state === 'confirm') return { text: 'Confirm', variant: 'info' };
  return state === 'on' ? { text: 'On', variant: 'success' } : { text: 'Off', variant: 'outline' };
}

function updatesStatus({ state, paused, gateLost }: UpdatesState): Omit<Status, 'name'> {
  if (state === 'off') return { text: 'Off', variant: 'outline' };
  if (paused) return { text: 'Paused', variant: 'info' };
  if (gateLost) return { text: 'Stopped', variant: 'info' };
  return { text: 'On', variant: 'success' };
}

/** The statuses of the functions, in the order the page shows them. */
export function functionStatuses({ sections, mappings, functions, updates }: RepositorySettings): Status[] {
  return FUNCTIONS.map((name) => {
    if (name === 'updates') return { name, ...updatesStatus(updates) };
    const toggle = DEFAULT_FUNCTIONS.find((known) => known === name);
    if (toggle) {
      // Language version upgrades that run by themselves say so.
      const automatic = name === 'language-upgrade' && !functions[toggle].paused && upgradeMode(functions[toggle]) === 'auto';
      return { name, ...(automatic ? { text: 'Automatic', variant: 'success' as const } : toggleStatus(functions[toggle])) };
    }
    // Retest is saved as a mapping, the other functions as a section of the repository.
    const saved = name === 'retest' ? mappings.some((mapping) => mapping.function === name) : Boolean(sections[name]);
    return saved ? { name, text: 'Set', variant: 'success' } : { name, text: 'Not set', variant: 'outline' };
  });
}
