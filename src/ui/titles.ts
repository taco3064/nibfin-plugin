/* The name of each function, as the settings page shows it. */
import type { FunctionName } from '../settings/store.ts';

export const TITLES: Record<FunctionName, string> = {
  'retest': 'Verification notice / retest',
  'filing': 'Run filing',
  'notion': 'Spec sync / Notion',
  'proposal': 'Spec sync / Worker Proposal',
  'sentry': 'Error filing / Sentry',
  'codeql': 'CodeQL alerts',
  'dependabot': 'Dependency vulnerabilities',
  'language': 'Language security updates',
  'language-upgrade': 'Language version upgrades',
  'updates': 'Dependency updates',
};

/** The names the overview shows, where there is little room. */
export const SHORT_TITLES: Record<FunctionName, string> = {
  'retest': 'Retest',
  'filing': 'Run filing',
  'notion': 'Notion',
  'proposal': 'Proposal',
  'sentry': 'Sentry',
  'codeql': 'CodeQL',
  'dependabot': 'Dependencies',
  'language': 'Languages',
  'language-upgrade': 'Upgrades',
  'updates': 'Updates',
};
