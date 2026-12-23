/*
 * The three choices of Language version upgrades for a repository (Proposal R13.30): notify, which
 * is the default, upgrade automatically, and off. The choice is the function's saved section: the
 * usual `{ setBy, setAt }` is notify, `{ off: true, ... }` is off, and `auto: true` marks automatic.
 * Ownership, pauses and the records of raised targets treat an automatic choice as any other
 * choice that is on.
 */
import type { Choice, FunctionState } from '../settings/defaults.ts';

/** The `language-upgrade` section; `auto: true` without `off` means automatic. */
export type UpgradeSection = Choice & { auto?: true };

export type UpgradeMode = 'auto' | 'notify' | 'off' | 'confirm';

/** The choice a function state stands for. */
export function upgradeMode(state: FunctionState): UpgradeMode {
  if (state.state !== 'on') return state.state;
  return (state.choice as UpgradeSection | null)?.auto === true ? 'auto' : 'notify';
}
