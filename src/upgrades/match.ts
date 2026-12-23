/*
 * The Durable Object that matches every repository with Language version upgrades on against new
 * upgrade numbers of the shared release data (a new target, or a line whose support ended), one
 * object for all installations (Proposal R13.30). It is the matching of `languages/match.ts` with
 * the upgrade sequence (`GET /upgrades` of the release object), the function's state and the
 * upgrade job; its keys, batches and pending retries are the same, in its own storage.
 */
import { LanguageMatch, type LanguageMatchEnv } from '../languages/match.ts';
import type { JobStorage } from '../filing/job.ts';
import { wakeUpgradeCheck } from './wake.ts';

export class UpgradeMatch extends LanguageMatch {
  constructor(state: { storage: JobStorage }, env: LanguageMatchEnv) {
    super(state, env, { function: 'language-upgrade', path: '/upgrades', wake: wakeUpgradeCheck, prefix: 'upgrade-matching' });
  }
}
