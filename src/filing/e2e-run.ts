/*
 * Files the requests a completed nibfin-e2e run decided on (Proposal R13.4), from the requests
 * files its jobs uploaded as artifacts. nibfin-e2e decides what to file; the one request added
 * here says that a job's requests file could not be used. The format and the rules for a job that
 * left no usable result are those of nibfin-e2e's gate at commit
 * 39f3cdde49963f1ac0fcad879abe02b66c21686f (`src/gate/requests.ts`, `report.ts`,
 * `delivery-retest.ts`). That format is version 1, deprecated and still accepted. An artifact of
 * version 2, the public list format of `list.ts`, is read here too.
 */
import type { Result } from '../github/app.ts';
import type { FilingClient } from './client.ts';
import { cap, fence, fileRequests, type Carry, type Filed, type LegText, type Subject } from './index.ts';
import { parseList, type ListEntry } from './list.ts';
import { readZipEntry } from './zip.ts';

export const E2E_WORKFLOW_PATH = '.github/workflows/e2e.yml';
const E2E_WORKFLOW = 'e2e.yml';
/** The run name of a retest, which a delivery starts, begins with this. */
const RETEST_TITLE_PREFIX = 'e2e · retest ';
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
/** The final report's artifact; a leg's artifact is this name, a hyphen and the leg's matrix value. */
const FINAL_ARTIFACT = 'requests';
const FINAL_JOB = 'report';
const ENTRY = 'requests.json';
const STALE = 'uploaded before the job\'s last start (stale)';

export type FilingMode = 'log' | 'write';
/** The list format a setting declares: 1 is nibfin-e2e's deprecated one, 2 the public one. */
export type ListVersion = 1 | 2;

/** The run attempt whose completion is being handled. */
export type E2eRun = {
  id: number;
  attempt: number;
  /** When this attempt started. */
  since: string;
  url: string;
  /** The run name, when the event carried it. */
  title?: string;
};

export type Artifact = { id: number; name: string; expired?: boolean; created_at?: string };

export type Job = {
  name?: string;
  conclusion?: string | null;
  started_at?: string | null;
  run_attempt?: number;
  runner_name?: string | null;
  html_url?: string;
  steps?: { name?: string; conclusion?: string | null }[];
};

/** One log line about filing a run. It never carries a token, a body or a filing reason. */
export type E2eLine =
  | {
    reason: 'filing-artifact';
    artifact: string;
    state: 'usable' | 'missing' | 'stale' | 'unusable';
    problem: string | null;
    requests: number;
  }
  | { reason: 'filing-entry-dropped'; artifact: string; title: string; platform: string | null }
  | { reason: 'filing-not-filed'; note: string; artifact: string; job: string; laterRun: number }
  | { reason: 'filing-cancelled'; artifact: string; job: string; missing: string }
  | { reason: 'filing-would-file'; artifact: string; title: string; platforms: string[] }
  | {
    reason: 'filing-decision';
    artifact: string;
    title: string;
    decision: string;
    number: number | null;
    /** The login the request named that could not be assigned, so the owner was. */
    notAssignable: string | null;
  };

export type E2eFiling = {
  client: FilingClient;
  /** The `owner/repo` of the run, where its requests are filed. */
  repository: string;
  assignee: string;
  run: E2eRun;
  artifacts: readonly Artifact[];
  /** The jobs of the run's latest attempt. */
  jobs: readonly Job[];
  download: (id: number) => Promise<Result<Uint8Array>>;
  mode: FilingMode;
  log: (line: E2eLine) => void;
};

export type RequestsFile = { marker: string; requests: Subject[] };

export type Parsed = { ok: true; file: RequestsFile } | { ok: false; problem: string };

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isOneLine = (value: unknown): value is string => typeof value === 'string' && value !== '' && !/[\r\n]/.test(value);

export const runMarker = (runId: number) => `<!-- nibfin-e2e:run ${runId} -->`;
const legMarker = (runId: number, platform: string) => `<!-- nibfin-e2e:run ${runId} leg ${platform} -->`;

/** Whether `texts` holds one text for every non-empty subset of `platforms`, each in their order. */
function isEverySubset(texts: unknown, platforms: readonly string[]): texts is LegText[] {
  if (!Array.isArray(texts) || texts.length !== 2 ** platforms.length - 1) return false;
  const seen = new Set<string>();
  for (const entry of texts) {
    if (!isObject(entry) || typeof entry.text !== 'string') return false;
    const some = entry.platforms;
    if (!Array.isArray(some) || !some.length) return false;
    const at = some.map((p) => platforms.indexOf(p));
    if (at.some((index, i) => index <= (i ? (at[i - 1] as number) : -1))) return false;
    seen.add(at.join());
  }
  return seen.size === texts.length;
}

/** One request of a file, or what is wrong with it. The answer names the field and quotes nothing. */
function parseRequest(entry: unknown, runId: number, at: string): Subject | string {
  if (!isObject(entry)) return `${at} is not an object`;
  const { title, body, comment, assignee, legs } = entry;
  if (!isOneLine(title)) return `${at}.title is not a non-empty line`;
  if (typeof body !== 'string') return `${at}.body is not a string`;
  if (comment !== undefined && typeof comment !== 'string') return `${at}.comment is not a string`;
  if (assignee !== undefined && !isOneLine(assignee)) return `${at}.assignee is not a non-empty line`;
  const subject: Subject = { title, body, comment, assignee };
  if (legs === undefined) return subject;
  if (!isObject(legs)) return `${at}.legs is not an object`;
  const { platforms, markers, texts } = legs;
  if (!Array.isArray(platforms) || !platforms.length || !platforms.every(isOneLine)
    || new Set(platforms).size !== platforms.length) {
    return `${at}.legs.platforms is not a list of distinct names`;
  }
  if (!isObject(markers) || !platforms.every((p) => markers[p] === legMarker(runId, p))) {
    return `${at}.legs.markers are not this run's leg markers`;
  }
  if (!isEverySubset(texts, platforms)) return `${at}.legs.texts do not cover every subset of the platforms`;
  return { ...subject, legs: { platforms, markers: markers as Record<string, string>, texts } };
}

/**
 * Reads a requests file of format version 1. Fields the format does not name are ignored, since
 * fields are added within a version. The file and its markers must be those of the run `runId`,
 * so that an artifact cannot write under another run's marker.
 */
export function parseRequestsFile(
  text: string,
  expected: { runId: number; runAttempt: number; leg: boolean },
): Parsed {
  const bad = (problem: string): Parsed => ({ ok: false, problem });
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return bad('the file is not valid JSON');
  }
  if (!isObject(doc) || doc.version !== 1) return bad('version is not 1');
  const { run, leg, requests } = doc;
  if (!isObject(run) || run.id !== String(expected.runId)) return bad('run.id is not this run');
  if (run.marker !== runMarker(expected.runId)) return bad('run.marker is not this run\'s marker');
  const attempt = run.attempt;
  if (!Number.isInteger(attempt) || (attempt as number) < 1 || (attempt as number) > expected.runAttempt) {
    return bad('run.attempt is not an attempt of this run up to this one');
  }
  if (expected.leg ? !isObject(leg) || typeof leg.runner !== 'string' : leg !== null) {
    return bad(expected.leg ? 'leg does not name a runner' : 'leg is not null');
  }
  if (!Array.isArray(requests)) return bad('requests is not a list');
  const subjects: Subject[] = [];
  for (const [i, entry] of requests.entries()) {
    const subject = parseRequest(entry, expected.runId, `requests[${i}]`);
    if (typeof subject === 'string') return bad(subject);
    subjects.push(subject);
  }
  return { ok: true, file: { marker: run.marker, requests: subjects } };
}

const time = (value: string | null | undefined) => Date.parse(value ?? '');

/** The newest artifact of each requests name: an earlier attempt's uploads stay listed beside it. */
function newestByName(artifacts: readonly Artifact[]): Map<string, Artifact> {
  const uploaded = (a: Artifact) => time(a.created_at) || 0;
  const out = new Map<string, Artifact>();
  for (const artifact of artifacts) {
    const { name } = artifact;
    if (name !== FINAL_ARTIFACT && !name.startsWith(`${FINAL_ARTIFACT}-`)) continue;
    const seen = out.get(name);
    if (!seen || (uploaded(artifact) - uploaded(seen) || artifact.id - seen.id) > 0) out.set(name, artifact);
  }
  return out;
}

const jobName = (artifact: string) =>
  artifact === FINAL_ARTIFACT ? FINAL_JOB : `run (${artifact.slice(FINAL_ARTIFACT.length + 1)})`;

/** One requests artifact a run is read for: its newest upload, if any, and the job that made it. */
export type PlanItem = { name: string; artifact?: Artifact; job?: Job };

/** What a run's reading and filing cover: the artifacts in filing order, and whether `requests` is owed. */
export type Plan = { owed: boolean; items: PlanItem[] };

/**
 * The requests artifacts to read, in filing order: the leg files by name, then the final file
 * when the report ran or left one. A run that skipped its final report decided on nothing, so it
 * owes no final file.
 */
export function planRun(allArtifacts: readonly Artifact[], jobs: readonly Job[]): Plan {
  const artifacts = newestByName(allArtifacts);
  const jobOf = (artifact: string) => jobs.find((j) => j.name === jobName(artifact));
  const finalJob = jobOf(FINAL_ARTIFACT);
  const owed = finalJob !== undefined && finalJob.conclusion !== 'skipped';
  const names = [...artifacts.keys()].filter((name) => name !== FINAL_ARTIFACT).sort();
  if (owed || artifacts.has(FINAL_ARTIFACT)) names.push(FINAL_ARTIFACT);
  return { owed, items: names.map((name) => ({ name, artifact: artifacts.get(name), job: jobOf(name) })) };
}

export type Read =
  | { state: 'usable'; version: 1; file: RequestsFile }
  | { state: 'usable'; version: 2; entries: ListEntry[] }
  | { state: 'missing' | 'stale' | 'unusable'; problem: string };

type Content = { doc: unknown } | { problem: string };

/** The JSON document of an artifact, or why it has none. */
async function readDocument(download: E2eFiling['download'], artifact: Artifact): Promise<Content> {
  if (artifact.expired) return { problem: 'expired' };
  const archive = await download(artifact.id);
  if (!archive.ok) return { problem: 'download failed' };
  let text: string;
  try {
    text = new TextDecoder().decode(await readZipEntry(archive.data, ENTRY));
  } catch {
    return { problem: 'bad zip' };
  }
  try {
    return { doc: JSON.parse(text) };
  } catch {
    return { problem: 'the file is not valid JSON' };
  }
}

/**
 * Reads an artifact (none is a missing one) by the version its file names. A version 2 list is
 * used whichever job uploaded it. A version 1 file counts only if the last execution of its job
 * uploaded it; a job that a re-run did not run again keeps its original start, so its earlier
 * upload still counts. A file that names neither version is judged as the setting declares
 * (`declared`), so that a version 1 workflow keeps its problems as they were.
 */
export async function readRunArtifact(
  filing: Pick<E2eFiling, 'run' | 'download'>,
  artifact: Artifact | undefined,
  job: Job | undefined,
  declared: ListVersion = 1,
): Promise<Read> {
  if (!artifact) return { state: 'missing', problem: 'missing' };
  const unusable = (problem: string): Read => ({ state: 'unusable', problem });
  const content = await readDocument(filing.download, artifact);
  const doc = 'doc' in content ? content.doc : undefined;
  const version = isObject(doc) ? doc.version : undefined;
  if (version === 2) {
    const list = parseList(doc as Fields);
    return list.ok ? { state: 'usable', version: 2, entries: list.entries } : unusable(list.problem);
  }
  if (declared === 2 && version !== 1) return unusable('problem' in content ? content.problem : 'version is not 1 or 2');
  if (!job) return unusable('no job of this run has this name');
  if (job.conclusion === 'skipped' || !(time(artifact.created_at) >= time(job.started_at))) {
    return { state: 'stale', problem: STALE };
  }
  if ('problem' in content) return unusable(content.problem);
  const { id, attempt } = filing.run;
  // The parser reads text, so that one entry point validates a version 1 file.
  const parsed = parseRequestsFile(JSON.stringify(content.doc), {
    runId: id,
    runAttempt: attempt,
    leg: artifact.name !== FINAL_ARTIFACT,
  });
  return parsed.ok ? { state: 'usable', version: 1, file: parsed.file } : unusable(parsed.problem);
}

type WorkflowRun = { id?: number; display_title?: string; created_at?: string };

const isRetest = (title: unknown) => typeof title === 'string' && title.startsWith(RETEST_TITLE_PREFIX);

/**
 * The id of the earliest retest run of the e2e workflow, other than `ownRunId`, created strictly
 * after `since`, or null when there is none. Retests share one concurrency group, so the first
 * newer one is what cancelled the run started at `since`. Every page is read and ties go to the
 * lowest id, so the order GitHub lists runs in does not matter. Other runs' titles are only
 * compared, never written, because they come from dispatch payloads.
 */
export async function laterRetest(
  client: FilingClient,
  repository: string,
  ownRunId: number,
  since: string,
): Promise<number | null> {
  const query = `event=repository_dispatch&created=${encodeURIComponent(`>=${since}`)}`;
  const runs = await client.list<WorkflowRun>(
    `/repos/${repository}/actions/workflows/${E2E_WORKFLOW}/runs?${query}`,
    'workflow_runs',
  );
  let best: { id: number; at: number } | null = null;
  for (const run of runs) {
    if (typeof run.id !== 'number' || run.id === ownRunId || !isRetest(run.display_title)) continue;
    const at = time(run.created_at);
    if (!(at > Date.parse(since))) continue;
    if (!best || at < best.at || (at === best.at && run.id < best.id)) best = { id: run.id, at };
  }
  return best?.id ?? null;
}

type Interruption = { interrupted: true; laterRun: number } | { interrupted: false; missing?: string };

/**
 * Tells whether a job without a usable requests file was interrupted by a later delivery's
 * retest, which is not a failure (Proposal R8.28). All three must hold: GitHub records the job as
 * cancelled (a timed-out job is not), this run is a retest, and a later retest run was created
 * after this attempt started. A cancelled job that is filed anyway names the missing condition.
 * The run and the later retests are read only for a cancelled job, and at most once.
 */
function interruptionCheck({ client: clientOf, repository, run }: Pick<FailedJobs, 'client' | 'repository' | 'run'>) {
  let title: Promise<string | undefined> | undefined;
  let later: Promise<number | null> | undefined;
  const readTitle = async (client: FilingClient) =>
    (await client.rest<WorkflowRun | null>('GET', `/repos/${repository}/actions/runs/${run.id}`)).data?.display_title;
  return async (job: Job | undefined): Promise<Interruption> => {
    if (job?.conclusion !== 'cancelled') return { interrupted: false };
    // A client that cannot be had is not an answer about retests: it fails the caller.
    const client = await clientOf();
    try {
      title ??= run.title === undefined ? readTitle(client) : Promise.resolve(run.title);
      if (!isRetest(await title)) {
        const missing = `not a retest run (its run name does not start with \`${RETEST_TITLE_PREFIX}\`)`;
        return { interrupted: false, missing };
      }
      later ??= laterRetest(client, repository, run.id, run.since);
      const laterRun = await later;
      if (laterRun !== null) return { interrupted: true, laterRun };
      return { interrupted: false, missing: `no later retest run for a delivery was found created after ${run.since}` };
    } catch (error) {
      return { interrupted: false, missing: `later retest runs could not be read: ${cap((error as Error).message, 300)}` };
    }
  };
}

const oneLine = (name: string) => cap(name, 200).replace(/\s+/g, ' ');

/**
 * The request for a job whose requests file could not be used. It has the title and layout of the
 * gate's request for a job without a usable result, so that both group under one title.
 */
function jobFailed(run: E2eRun, artifact: string, job: Job | undefined, problem: string, missing?: string): Subject {
  const steps = (job?.steps ?? [])
    .filter((s) => s.conclusion !== 'success' && s.conclusion !== 'skipped')
    .map((s) => `${s.name ?? 'unnamed step'}: ${s.conclusion ?? 'no conclusion'}`);
  const body = [
    `The release gate run ${run.url} (attempt ${run.attempt}) completed.`,
    '',
    'Nibfin Plus could not file this job\'s requests, because its requests file could not be used:',
    '',
    fence(cap(`artifact ${artifact}: ${problem}`)),
    '',
    ...(missing ? [`Cancelled but filed: ${missing}`, ''] : []),
    `- Job: ${job?.html_url ?? 'no link'}`,
    `- Runner: ${job?.runner_name ? `\`${job.runner_name.replace(/`/g, '\'')}\`` : 'none assigned'}`,
    '- Related rules: none recorded (no result)',
    '- Steps that did not succeed:',
    '',
    fence(cap(steps.join('\n') || 'none reported')),
    '',
    'Nibfin Plus files this without classifying the failure, choosing the owning repository or deciding whether it is transient; the Scope stage judges it (Proposal R3.2, R8.20).',
  ].join('\n');
  return { title: `Job failed: ${oneLine(job?.name ?? artifact)}`, body };
}

/** Subjects filed together under one run marker, each with the artifact it came from. */
export type Batch = { marker: string; entries: { artifact: string; subject: Subject }[] };

/** The log line of an artifact's read. */
export function artifactLine(artifact: string, read: Read): E2eLine {
  const usable = read.state === 'usable';
  return {
    reason: 'filing-artifact',
    artifact,
    state: read.state,
    problem: usable ? null : read.problem,
    requests: usable ? (read.version === 1 ? read.file.requests : read.entries).length : 0,
  };
}

/** What `failedJobs` needs of an artifact's read. */
export type ReadSummary = { name: string; job?: Job; state: Read['state']; problem: string | null };

export type FailedJobs = {
  /** Gives the client for the reads about retests; asked only for a cancelled job. */
  client: () => Promise<FilingClient>;
  repository: string;
  run: E2eRun;
  /** Whether the run owes a final `requests` file. */
  owed: boolean;
  log: (line: E2eLine) => void;
};

/**
 * The `Job failed` requests of the jobs whose requests file could not be used, in the order of
 * `reads`. A leg without a file is not reported, because the final report files a leg that left
 * no usable result itself. A job a later delivery interrupted is not filed (Proposal R8.28).
 */
export async function failedJobs(filing: FailedJobs, reads: readonly ReadSummary[]): Promise<Batch> {
  const { run, owed, log } = filing;
  const interruption = interruptionCheck(filing);
  const failures: Batch = { marker: runMarker(run.id), entries: [] };
  for (const { name, job, state, problem } of reads) {
    if (state === 'usable' || (state !== 'unusable' && !(name === FINAL_ARTIFACT && owed))) continue;
    const check = await interruption(job);
    const jobLabel = oneLine(job?.name ?? name);
    if (check.interrupted) {
      const note = 'not filed: interrupted by a delivery';
      log({ reason: 'filing-not-filed', note, artifact: name, job: jobLabel, laterRun: check.laterRun });
      continue;
    }
    if (check.missing) log({ reason: 'filing-cancelled', artifact: name, job: jobLabel, missing: check.missing });
    failures.entries.push({ artifact: name, subject: jobFailed(run, name, job, problem as string, check.missing) });
  }
  return failures;
}

/** Logs what a batch would file, and writes nothing. */
export function logBatch({ entries }: Batch, log: (line: E2eLine) => void): void {
  for (const { artifact, subject } of entries) {
    log({ reason: 'filing-would-file', artifact, title: subject.title, platforms: subject.legs?.platforms ?? [] });
  }
}

/** The log line of the decision for one entry of a batch. */
export function logDecision(
  { artifact }: Batch['entries'][number],
  { title, decision, number, notAssignable }: Filed,
  log: (line: E2eLine) => void,
): void {
  log({
    reason: 'filing-decision',
    artifact,
    title,
    decision,
    number: number ?? null,
    notAssignable: notAssignable ?? null,
  });
}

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

/**
 * Files, or in `log` mode only logs, what a completed version 1 run decided, in one pass: the leg files in
 * name order, then the final file, then a request for each job whose file could not be used. The
 * filing job runs the same pieces as separate steps. A redo makes the same decisions from what
 * GitHub holds, and filing recognizes its own writes. Within one call, a later batch also counts
 * what earlier ones wrote before GitHub lists it.
 */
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
