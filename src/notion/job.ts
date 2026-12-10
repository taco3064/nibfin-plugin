/*
 * The durable job that files one page event into one repository, one job for each pair, so that
 * what is read with one installation's connection is never kept where another's is served. It
 * advances one persisted step per alarm: `read` checks the mapping and reads what changed, and
 * `file` writes the request through a journaled client, in as many steps as its GitHub calls need.
 * A step that fails runs again, at most `MAX_TRIES` times. The job keeps nothing once it ends.
 */
import { CallFailed } from '../filing/client.ts';
import { blobWrites, commit, MAX_STEP_CALLS, MAX_TRIES, readBlob, type JobStorage } from '../filing/job.ts';
import { journaledClient, type JournalEntry } from '../filing/journal.ts';
import { installationTokenFor, type AppCredentials } from '../github/app.ts';
import { specUpdated, type Changes } from '../proposal/index.ts';
import { Budget } from '../settings/budget.ts';
import { log as settingsLog } from '../settings/log.ts';
import { adminStillFor } from '../settings/mapping.ts';
import { notionTarget, type ObjectNamespace } from '../settings/store.ts';
import { MAX_NOTION_READS, NotionCalls } from './budget.ts';
import { describeChanges } from './changes.ts';
import { NotionConnection, revokeConnection, type Stores } from './connection.ts';
import type { SpecSyncInput } from './workspace.ts';

export type SpecSyncStorage = JobStorage & { deleteAll(): Promise<void> };

export type SpecSyncEnv = {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  NOTION_CLIENT_ID?: string;
  NOTION_CLIENT_SECRET?: string;
  INSTALLATIONS?: ObjectNamespace;
  NOTION_WORKSPACES?: ObjectNamespace;
};

type Found = { fullName: string; assignee: string; changes: Changes };

type JobRecord = {
  input: SpecSyncInput;
  /** Invocations of the current step that have started. */
  tries: number;
  /** Times the filing started over because its journal did not fit the rules. */
  restarts: number;
} & ({ step: 'read' } | ({ step: 'file' } & Found));

const JOB = 'job';
const JOURNAL = 'journal';

export class SpecSyncJob {
  private readonly storage: SpecSyncStorage;
  private readonly env: SpecSyncEnv;
  /** Whether a step is running now. */
  private busy = false;

  constructor(state: { storage: SpecSyncStorage }, env: SpecSyncEnv) {
    this.storage = state.storage;
    this.env = env;
  }

  /** The handoff. A job that is already running goes on as it is. */
  async fetch(request: Request): Promise<Response> {
    const input = await request.json() as SpecSyncInput;
    if (!await this.storage.get<JobRecord>(JOB)) {
      await commit(this.storage, { [JOB]: { input, step: 'read', tries: 0, restarts: 0 } satisfies JobRecord });
    }
    if (!this.busy && (await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now());
    return new Response('accepted', { status: 202 });
  }

  /** Runs the next step. A failure is thrown again, so that the platform retries the alarm. */
  async alarm(): Promise<void> {
    const job = await this.storage.get<JobRecord>(JOB);
    if (!job) return;
    // The invocations that started this step all ended without a result: the last one was cut off.
    if (job.tries >= MAX_TRIES || job.restarts >= MAX_TRIES) return this.giveUp(job);
    const tries = job.tries + 1;
    await commit(this.storage, { [JOB]: { ...job, tries } });
    this.busy = true;
    try {
      if (job.step === 'read') await this.read(job);
      else await this.file(job);
    } catch (error) {
      if (tries >= MAX_TRIES) return this.giveUp(job);
      this.log('spec-sync-retried', job.input, { step: job.step });
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private async giveUp(job: JobRecord): Promise<void> {
    this.log('spec-sync-given-up', job.input, { step: job.step });
    await this.storage.deleteAll();
  }

  private credentials(): AppCredentials {
    const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = this.env;
    if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) throw new Error('the App credentials are missing');
    return { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY };
  }

  /** The stores of one step: one lookup, a token swap or the five calls of a revocation. */
  private stores(): Stores {
    const { INSTALLATIONS, NOTION_WORKSPACES } = this.env;
    if (!INSTALLATIONS || !NOTION_WORKSPACES) throw new Error('a Durable Object binding is missing');
    const budget = new Budget(0, 6);
    return { installations: { objects: INSTALLATIONS, budget }, workspaces: { objects: NOTION_WORKSPACES, budget } };
  }

  private async read(job: JobRecord): Promise<void> {
    const { input } = job;
    const { workspaceId, pageId, installationId, repositoryId, event } = input;
    const stores = this.stores();
    const target = await notionTarget(installationId, stores.installations, repositoryId, workspaceId, pageId);
    // The entry stays: a save may be between its first write of it and its section.
    if (!target) return this.finish('notion-mapping-stale', input);
    const { fullName, section, auth } = target;
    const admin = await adminStillFor(this.credentials(), { installationId, repositoryId, fullName }, section.setBy);
    if (!admin.ok) {
      if (admin.reason === 'inactive') return this.finish('notion-mapping-inactive', input);
      throw new CallFailed('the setter\'s permission could not be read', admin);
    }
    const { NOTION_CLIENT_ID: id, NOTION_CLIENT_SECRET: secret } = this.env;
    const connection = new NotionConnection(auth, {
      client: id && secret ? { id, secret } : null,
      store: stores.installations,
      installationId,
      calls: new NotionCalls(MAX_NOTION_READS),
    });
    const changes = await describeChanges(connection, event);
    if (connection.revoked) {
      await revokeConnection(stores, installationId, connection.revoked.auth, connection.revoked.uses);
      settingsLog('notion-authorization-revoked', { installation: installationId });
      return this.finish('notion-mapping-stale', input);
    }
    const next: JobRecord = { input, step: 'file', tries: 0, restarts: 0, fullName, assignee: section.setBy.login, changes };
    await commit(this.storage, { [JOB]: next });
    await this.storage.setAlarm(Date.now());
  }

  private async file(job: Extract<JobRecord, { step: 'file' }>): Promise<void> {
    const { input, fullName, assignee, changes } = job;
    const { installationId, repositoryId, event } = input;
    const stored = await readBlob<JournalEntry[]>(this.storage, JOURNAL);
    const journal = stored?.value ?? [];
    let saved = stored?.chunks ?? 0;
    const persist = async () => {
      const { values, keys, chunks } = blobWrites(JOURNAL, journal, saved);
      saved = chunks;
      await commit(this.storage, values, keys);
    };
    const token = async () => {
      const issued = await installationTokenFor(this.credentials(), installationId, [repositoryId]);
      if (!issued.ok) throw new CallFailed('GitHub App token could not be minted', issued);
      return issued.data;
    };
    // The request's body is read, widened and written back, so a read of one Issue keeps all of it.
    const { client, halted } = journaledClient({ token, journal, budget: MAX_STEP_CALLS, persist, wholeIssueBody: true });
    const { id, pageId, blockIds, timestamp } = event;
    const filing = specUpdated({
      client,
      repository: fullName,
      assignee,
      event: { id, pageId, blockIds, timestamp, changes },
    });
    const outcome = await Promise.race([filing.then((filed) => ({ filed })), halted]);
    if ('filed' in outcome) {
      const { decision, number, reason } = outcome.filed;
      return this.finish(decision === 'failed' ? 'spec-failed' : 'spec-filed', input, {
        decision,
        issue: number ?? null,
        filing: reason,
      });
    }
    if (outcome.halt === 'error') throw outcome.error;
    if (outcome.halt === 'mismatch') {
      const keys = [...(await this.storage.list({ prefix: `${JOURNAL}:` })).keys()];
      await commit(this.storage, { [JOB]: { ...job, tries: 0, restarts: job.restarts + 1 } }, keys);
    } else {
      await persist();
      await commit(this.storage, { [JOB]: { ...job, tries: 0 } });
    }
    await this.storage.setAlarm(Date.now());
  }

  private async finish(reason: string, input: SpecSyncInput, fields: Record<string, unknown> = {}): Promise<void> {
    this.log(reason, input, fields);
    // This also removes the alarm.
    await this.storage.deleteAll();
  }

  /** One JSON line of fixed reasons and ids: never a token or text from Notion. */
  private log(reason: string, input: SpecSyncInput, fields: Record<string, unknown> = {}): void {
    const { installationId: installation, repositoryId: repository, event } = input;
    console.log(JSON.stringify({ reason, event: event.id, installation, repository, ...fields }));
  }
}
