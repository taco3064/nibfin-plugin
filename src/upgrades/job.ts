/*
 * The durable job that checks one installation's repositories for Language version upgrades
 * (Proposal R13.30 to R13.32). It is the job of `languages/job.ts` with this function's files,
 * readings and decision: `prepare` and `read` are shared, `decide` compares the declarations with
 * the shared upgrade data and the records of targets already raised, and `file` writes one request
 * for each finding with the label `pending`, so that it waits for a person. When the owner chose
 * automatic upgrades (Proposal R13.33), `decide` also reads the test gate and works out which safety
 * conditions fail for each finding, and `file` leaves `pending` off only when none fails and the
 * choice is still automatic. It never comments on an open request and never opens a second one: an
 * open request with the title, whoever opened it, counts as raised and is recorded.
 */
import { useLastRequest } from '../alerts/job.ts';
import { CallFailed } from '../filing/client.ts';
import { readNibfinConfig } from '../github/app.ts';
import { startFiling } from '../filing/index.ts';
import { blobWrites, commit, MAX_STEP_CALLS, readBlob } from '../filing/job.ts';
import { journaledClient, type JournalEntry } from '../filing/journal.ts';
import { fileSubject } from '../filing/file.ts';
import { runText, type Filed, type Subject } from '../filing/types.ts';
import type { Declaration, VersionFile } from '../languages/declarations.ts';
import { JOB, JOURNAL, LanguageJob, type JobRecord } from '../languages/job.ts';
import type { JobNamespace } from '../index.ts';
import { SHARED } from '../releases/check.ts';
import type { UpgradeData } from '../releases/targets.ts';
import { repositorySettings, type RepositorySettings } from '../settings/index.ts';
import { recordUpgrade, upgradeRaised } from '../settings/store.ts';
import { gateOf } from '../settings/updates.ts';
import { autoWaits, type Wait } from './auto.ts';
import { upgradeDeclarations } from './declarations.ts';
import { upgradeFindings, type UpgradeFinding } from './decide.ts';
import { upgradeFiles } from './files.ts';
import { upgradeMode } from './mode.ts';
import { upgradeText } from './text.ts';

/** How long before the batch started the reads of its own writes reach, for clock differences. */
const SINCE_MARGIN_MS = 60_000;

/** A finding with the conditions that keep it waiting, when automatic upgrades were chosen at `decide`. */
type Planned = UpgradeFinding & { waits?: Wait[] | null };

export class UpgradeJob extends LanguageJob {
  protected override readonly functionName = 'language-upgrade' as const;
  protected override readonly prefix = 'upgrade';

  protected override matchBinding(): JobNamespace | undefined {
    return this.env.UPGRADE_MATCH;
  }

  protected override files(tree: unknown[]): { files: VersionFile[]; capped: boolean } {
    return upgradeFiles(tree);
  }

  protected override parse(file: VersionFile, text: string): Declaration[] {
    return upgradeDeclarations(file, text);
  }

  /** The stored upgrade data of the languages. */
  private async upgradeData(): Promise<UpgradeData[]> {
    const releases = this.env.LANGUAGE_RELEASES;
    if (!releases) throw new Error('a Durable Object binding is missing');
    const answer = await releases.get(releases.idFromName(SHARED)).fetch(new Request('https://releases.internal/upgrades'));
    if (!answer.ok) throw new Error('the upgrade data could not be read');
    const { languages } = await answer.json() as { languages?: unknown };
    if (!Array.isArray(languages)) throw new Error('the upgrade data is unusable');
    return languages as UpgradeData[];
  }

  protected override async decide(job: JobRecord): Promise<void> {
    const data = await this.upgradeData();
    if (!data.length) {
      this.log('upgrade-no-data', job);
      return this.finish(job);
    }
    const raised = await upgradeRaised(this.installation, this.store(), job.repositoryId);
    const found = upgradeFindings(job.declarations, data, raised);
    if (!found.length) {
      this.log('upgrade-check-clear', job, { declarations: job.declarations.length });
      return this.finish(job);
    }
    const upgrades: Planned[] = found;
    const { repositoryId, fullName } = job;
    const [settings] = await repositorySettings(this.env, this.installation, [{ id: repositoryId, fullName }], this.store().budget, job.account ?? null) as [RepositorySettings];
    if (upgradeMode(settings.functions[this.functionName]) === 'auto') {
      // The gate is read now, at the moment the conditions are judged.
      const config = await readNibfinConfig(await this.token(repositoryId), fullName);
      if (!config.ok) throw new CallFailed('the settings file could not be read', config);
      const gate = gateOf(config.data, settings.sections.filing);
      for (const finding of upgrades) finding.waits = autoWaits(finding, gate);
    }
    await this.advance(job, {
      step: 'file',
      upgrades,
      filed: 0,
      batch: { id: crypto.randomUUID(), startedAt: new Date().toISOString() },
      restarts: 0,
    });
  }

  /** Goes on with the next finding, which is filed as a step of its own with a journal of its own, or ends the check. */
  private async next(job: JobRecord): Promise<void> {
    const filed = (job.filed as number) + 1;
    if (filed >= (job.upgrades as UpgradeFinding[]).length) return this.finish(job);
    const batch = { id: crypto.randomUUID(), startedAt: new Date().toISOString() };
    await commit(this.storage, { [JOB]: { ...job, filed, batch, tries: 0, restarts: 0 } }, await this.journalKeys());
    await this.storage.setAlarm(Date.now());
  }

  protected override async file(job: JobRecord): Promise<void> {
    const { repositoryId, fullName, batch } = job;
    const finding = (job.upgrades as Planned[])[job.filed as number] as Planned;
    const store = this.store();
    // The function may have been turned off, or the repository removed, since `decide`.
    const [settings] = await repositorySettings(this.env, this.installation, [{ id: repositoryId, fullName }], store.budget, job.account ?? null) as [RepositorySettings];
    const state = settings.functions[this.functionName];
    if (state.state !== 'on') return this.finish(job);
    const owner = state.owner;
    // Without `pending` only while the choice is still automatic and every condition held at `decide`.
    const waits = upgradeMode(state) === 'auto' ? finding.waits ?? null : null;
    const starts = waits !== null && waits.length === 0;

    const stored = await readBlob<JournalEntry[]>(this.storage, JOURNAL);
    const journal = stored?.value ?? [];
    let saved = stored?.chunks ?? 0;
    const persist = async () => {
      const { values, keys, chunks } = blobWrites(JOURNAL, journal, saved);
      saved = chunks;
      await commit(this.storage, values, keys);
    };
    const { client, halted } = journaledClient({ token: () => this.token(repositoryId), journal, budget: MAX_STEP_CALLS, persist });
    const { title, body } = upgradeText(finding, waits);
    const subject: Subject = { title, body, assignee: owner.login, ...(starts ? {} : { labels: ['pending'] }) };
    const run = {
      marker: `<!-- nibfin-plus:upgrade ${batch.id} -->`,
      since: new Date(Date.parse(batch.startedAt) - SINCE_MARGIN_MS).toISOString(),
    };
    const unit = async (): Promise<{ filed: Filed } | { open: number }> => {
      const started = await startFiling({ client, repository: fullName, assignee: owner.login, run, setter: owner, subjects: [subject] });
      if ('failed' in started) return { filed: started.failed[0] as Filed };
      const { context } = started;
      if (finding.last !== null) await useLastRequest(context, title, finding.last);
      // This function never comments: an open request, whoever wrote it, counts as raised.
      const open = context.open.get(title);
      if (open && !runText(open.body, run.marker)) return { open: open.number };
      return { filed: await fileSubject(context, subject) };
    };
    const outcome = await Promise.race([unit(), halted]);
    if ('open' in outcome || 'filed' in outcome) {
      let number: number;
      if ('open' in outcome) {
        number = outcome.open;
        this.log('upgrade-request-open', job, { issue: number });
      } else {
        const { decision } = outcome.filed;
        if (decision === 'failed') {
          // The journal would answer the same failure again, so the filing starts over, a limited number of times.
          await commit(this.storage, { [JOB]: { ...job, tries: 0, restarts: job.restarts + 1 } }, await this.journalKeys());
          return this.storage.setAlarm(Date.now());
        }
        number = outcome.filed.number as number;
        this.log('upgrade-filed', job, { decision, issue: number, kind: finding.kind });
      }
      // Saved first, so that a step run again after recording answers its writes from the journal.
      await persist();
      await recordUpgrade(this.installation, store, repositoryId, finding.language, finding.target, finding.ended, number, job.account ?? null);
      return this.next(job);
    }
    if (outcome.halt === 'error') throw outcome.error;
    if (outcome.halt === 'mismatch') {
      await commit(this.storage, { [JOB]: { ...job, tries: 0, restarts: job.restarts + 1 } }, await this.journalKeys());
    } else {
      await persist();
      await commit(this.storage, { [JOB]: { ...job, tries: 0 } });
    }
    await this.storage.setAlarm(Date.now());
  }
}
