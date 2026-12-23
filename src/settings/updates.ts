/*
 * Dependency updates: the opt-in function that has Plus ask for dependency upgrades. This is its
 * model: what is stored, which gate lets it be turned on, and what the page shows of it. It does no
 * I/O. It is off until an admin turns it on, and the admin who did is its owner.
 */
import type { NibfinConfig } from '../github/app.ts';
import { DEFAULT_FUNCTIONS, type Choice, type Owner } from './defaults.ts';

const UPDATES_FUNCTION = 'updates' as const;

/** The functions whose owner can be found not to be admin any more, and so get a pause record. */
export const PAUSABLE_FUNCTIONS = [...DEFAULT_FUNCTIONS, UPDATES_FUNCTION] as const;
export type PausableFunction = (typeof PAUSABLE_FUNCTIONS)[number];

/** A gate the repository lacks: a `test` stage in its verification line, or a saved Run filing workflow. */
export type GateMissing = 'verify-test' | 'filing';

/**
 * The `updates` section of a repository. `{ setBy, setAt }` is on and `{ off: true, setBy, setAt }`
 * is off; a repository without the section is off. `gateLost` is written when the gate was found
 * gone while the function was on, and goes with the next choice.
 */
export type UpdatesSection = Choice & { gateLost?: { missing: GateMissing[]; at: string } };

/** Which gate a repository has, or what it lacks. */
export type Gate = { gate: 'verify' | 'filing' } | { missing: GateMissing[] };

/**
 * The automated-test gate of a repository: a verification line with a `test` stage, or else a
 * workflow saved for Run filing (`filing` is the saved section, which is not trusted to have a shape).
 */
export function gateOf(config: NibfinConfig, filing: unknown): Gate {
  if (config.testStage) return { gate: 'verify' };
  const workflow = (filing as { workflow?: unknown } | null | undefined)?.workflow;
  if (typeof workflow === 'string' && workflow !== '') return { gate: 'filing' };
  return { missing: ['verify-test', 'filing'] };
}

/** What the page and the filing job read of the function for one repository. */
export type UpdatesState = {
  state: 'on' | 'off';
  /** The admin who turned it on; null while off. */
  owner: Owner | null;
  choice: UpdatesSection | null;
  /** Whether the owner was found not to be admin of the repository. */
  paused: boolean;
  gateLost: UpdatesSection['gateLost'] | null;
};

/** The state of the function from its stored section and the owner a pause record names, if any. */
export function updatesState(section: unknown, pausedOwnerId: number | undefined): UpdatesState {
  const choice = (section ?? null) as UpdatesSection | null;
  const on = choice !== null && !choice.off;
  const owner = on ? choice.setBy : null;
  return {
    state: on ? 'on' : 'off',
    owner,
    choice,
    paused: owner !== null && pausedOwnerId === owner.id,
    gateLost: on ? choice.gateLost ?? null : null,
  };
}
