/*
 * Test helper: files a completed version 1 run in one pass, from the same pieces the filing job
 * runs as separate steps (`planRun`, `readRunArtifact`, `failedJobs`, `fileRequests`), so tests can
 * compare the job's steps against one pass.
 */
import {
  artifactLine,
  failedJobs,
  logBatch,
  logDecision,
  planRun,
  readRunArtifact,
  type Batch,
  type E2eFiling,
  type ReadSummary,
} from '../../src/filing/e2e-run.ts';
import { fileRequests, type Carry } from '../../src/filing/index.ts';

/** Files a batch, adding what it writes to `carry`, and logs each decision. */
export async function fileBatch(
  filing: Pick<E2eFiling, 'client' | 'repository' | 'assignee' | 'run' | 'log'>,
  { marker, entries }: Batch,
  carry: Carry,
): Promise<void> {
  const { client, repository, assignee, run, log } = filing;
  const filed = await fileRequests({
    client,
    repository,
    assignee,
    run: { marker, since: run.since },
    subjects: entries.map((e) => e.subject),
    carry,
  });
  for (const [i, decision] of filed.entries()) logDecision(entries[i] as Batch['entries'][number], decision, log);
}

/** Files, or in `log` mode only logs, what a completed version 1 run decided, in one pass. */
export async function fileE2eRun(filing: E2eFiling): Promise<void> {
  const { client, repository, run, jobs, mode, log } = filing;
  const plan = planRun(filing.artifacts, jobs);
  const batches: Batch[] = [];
  const reads: ReadSummary[] = [];
  for (const { name, artifact, job } of plan.items) {
    const read = await readRunArtifact(filing, artifact, job);
    log(artifactLine(name, read));
    if (read.state === 'usable' && read.version === 1) {
      batches.push({ marker: read.file.marker, entries: read.file.requests.map((subject) => ({ artifact: name, subject })) });
    }
    reads.push({ name, job, state: read.state, problem: read.state === 'usable' ? null : read.problem });
  }
  batches.push(await failedJobs({ client: async () => client, repository, run, owed: plan.owed, log }, reads));
  const carry: Carry = { records: [] };
  for (const batch of batches) {
    if (!batch.entries.length) continue;
    if (mode === 'log') logBatch(batch, log);
    else await fileBatch(filing, batch, carry);
  }
}
