/*
 * The functions that are on without a saved choice: Worker Proposal sync, the alert functions, Language security updates and Language version upgrades.
 * Each has an owner, who is assigned its requests. This is the one place that decides whether such
 * a function is on for a repository, and who owns it; every reader uses it.
 */
import type { StoredRepositories } from './store.ts';

/** The functions that collect a repository's alerts in one request. */
export const ALERT_FUNCTIONS = ['codeql', 'dependabot'] as const;
export type AlertFunction = (typeof ALERT_FUNCTIONS)[number];

/** The function that files security releases of language runtimes the repository declares. */
export const LANGUAGE_FUNCTION = 'language' as const;

/** The function that files a request, which waits for a decision, when a repository declares an older language line than the target. */
export const UPGRADE_FUNCTION = 'language-upgrade' as const;

export const DEFAULT_FUNCTIONS = ['proposal', ...ALERT_FUNCTIONS, LANGUAGE_FUNCTION, UPGRADE_FUNCTION] as const;
export type DefaultFunction = (typeof DEFAULT_FUNCTIONS)[number];

/** A GitHub user. */
export type Owner = { id: number; login: string };

/** A saved choice: the admin who made it, and `off` when they turned the function off. */
export type Choice = { off?: true; setBy: Owner; setAt: string };

/** What is known of one function of one repository. */
export type Known = {
  choice?: Choice;
  /** Who added the repository to the installation, or else who installed the App. */
  recorded?: Owner;
  /** The account the repository belongs to, when it is a person's. */
  account?: Owner | null;
};

/** `confirm`: nobody is known who could own it, so it waits until an admin turns it on. */
export type State = { state: 'on'; owner: Owner } | { state: 'off' | 'confirm'; owner: null };

/** The first of these that is known decides: the saved choice, the recorded person, the account. */
export function resolveState({ choice, recorded, account }: Known): State {
  if (choice?.off) return { state: 'off', owner: null };
  const owner = choice?.setBy ?? recorded ?? account;
  return owner ? { state: 'on', owner } : { state: 'confirm', owner: null };
}

export type FunctionState = State & {
  choice: Choice | null;
  /** Whether the current owner was found not to be admin of the repository. */
  paused: boolean;
};

/** One function of one repository, from what the installation's object answered. */
export function functionState(
  name: DefaultFunction,
  { repositories, owners, pauses }: StoredRepositories,
  repositoryId: number,
  account: Owner | null = null,
): FunctionState {
  const choice = repositories[repositoryId]?.sections[name] as Choice | undefined;
  const state = resolveState({ choice, recorded: owners[repositoryId], account });
  const paused = state.owner !== null && pauses[repositoryId]?.[name] === state.owner.id;
  return { ...state, choice: choice ?? null, paused };
}

/**
 * The GitHub user a value of a payload or an API answer describes; null for anything else, such as
 * an organization or a bot, neither of which can be an admin or an Assignee.
 */
export function userOf(value: unknown): Owner | null {
  const { id, login, type } = (value ?? {}) as { id?: unknown; login?: unknown; type?: unknown };
  if (type !== 'User' || !Number.isSafeInteger(id) || (id as number) <= 0) return null;
  return typeof login === 'string' && login !== '' ? { id: id as number, login } : null;
}
