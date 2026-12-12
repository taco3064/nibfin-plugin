/* The name of each function, as the settings page shows it. */
import type { FunctionName } from '../settings/store.ts';

export const TITLES: Record<FunctionName, string> = {
  retest: 'Verification notice / retest',
  filing: 'Run filing',
  notion: 'Spec sync / Notion',
  proposal: 'Spec sync / Worker Proposal',
  sentry: 'Error filing / Sentry',
};
