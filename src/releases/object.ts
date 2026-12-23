/*
 * The Durable Object that holds the public release data of the languages, one object for all
 * installations. A poke from a GitHub webhook starts a read when an hour has passed since the last
 * one started; the read then runs one source request per alarm. The alarm only runs the next step of
 * a read already started: no timer or polling starts one. A failed or partial read of a language
 * keeps that language's previous data, and still counts as a read.
 *
 * Keys: `checked` (when the last read started), `read` (the read in progress and its cursor),
 * `part:<language>:<step>` (parsed parts of the language being read, and `part:<language>:plan`, the entries to read), `data:<language>` (the current
 * data) and `sequence` (the highest notice number given). The upgrade targets are kept apart:
 * `upgrade:<language>` (the record) and `upgrade-sequence` (the highest upgrade number given). After
 * the security sources the same read goes through the target sources, one request per alarm; a
 * failure there keeps that language's record and never touches the security data.
 */
import { commit, MAX_TRIES, type JobStorage } from '../filing/job.ts';
import { TARGETS, type TargetSource } from './target-sources.ts';
import { advance, type UpgradeData } from './targets.ts';
import { SOURCES, type Entry, type Language, type LanguageData, type ReleaseSource, type SourceStep } from './source.ts';

/** How long a read, successful or not, holds off the next one. */
const HOUR_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
/** The most bytes of one source answer that are read. */
const MAX_BYTES = 8 * 1024 * 1024;

const CHECKED = 'checked';
const READ = 'read';
const SEQUENCE = 'sequence';
const UPGRADE_SEQUENCE = 'upgrade-sequence';
const upgradeKey = (language: string): string => `upgrade:${language}`;
const dataKey = (language: Language): string => `data:${language}`;
const partKey = (language: Language, step: number): string => `part:${language}:${step}`;
/** The entries still to read, stored with the parts so that every cleanup of parts removes it. */
const planKey = (language: Language): string => `part:${language}:plan`;

/** The read in progress: where it started and the source and step to run next. */
type ReadRecord = { startedAt: string; source: number; step: number; tries: number };

/** What one request gave: the text, or the HTTP status (0 when none) of the failure. */
type Fetched = { text: string } | { status: number };

/** The text of the body, or null once it is longer than `MAX_BYTES`. */
async function readCapped(response: Response): Promise<string | null> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of response.body as ReadableStream<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

async function request(url: string): Promise<Fetched> {
  try {
    const response = await fetch(url, { headers: { 'User-Agent': 'nibfin-plus' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) return { status: response.status };
    const text = await readCapped(response);
    return text === null ? { status: response.status } : { text };
  } catch {
    return { status: 0 };
  }
}

/** The static steps of a source and the follow-up steps its first part gives, for the read in progress. */
const stepsOf = (source: ReleaseSource, first: unknown, read: ReadRecord): readonly SourceStep[] =>
  [...source.steps, ...(source.followUps?.(first, Date.parse(read.startedAt)) ?? [])];

export class LanguageReleases {
  private readonly storage: JobStorage;
  private readonly sources: readonly ReleaseSource[];
  private readonly targets: readonly TargetSource[];
  /** Whether a step is running now. */
  private busy = false;

  constructor(state: { storage: JobStorage }, _env: unknown, sources: readonly ReleaseSource[] = SOURCES, targets: readonly TargetSource[] = TARGETS) {
    this.storage = state.storage;
    this.sources = sources;
    this.targets = targets;
  }

  /**
   * A `GET` answers with the stored data of every language that has any, to the checks of the
   * installations, and a `GET` of `/sequence` with only the highest notice number given. Any other call is the poke of a webhook, which takes no input.
   */
  async fetch(request?: Request): Promise<Response> {
    if (request?.method === 'GET') {
      // The highest notice number only, for the consumers that read it on every event.
      const { pathname } = new URL(request.url);
      if (pathname === '/sequence') return Response.json({ sequence: await this.storage.get<number>(SEQUENCE) ?? 0 });
      if (pathname === '/upgrades') return this.upgrades();
      return this.read();
    }
    const now = Date.now();
    const accepted = new Response('accepted', { status: 202 });
    const read = await this.storage.get<ReadRecord>(READ);
    if (read && now - Date.parse(read.startedAt) < HOUR_MS) {
      // A read whose alarm was lost resumes here.
      if (!this.busy && (await this.storage.getAlarm()) === null) await this.storage.setAlarm(now);
      return accepted;
    }
    const checked = await this.storage.get<string>(CHECKED);
    if (checked && now - Date.parse(checked) < HOUR_MS) return accepted;
    const startedAt = new Date(now).toISOString();
    const fresh: ReadRecord = { startedAt, source: 0, step: 0, tries: 0 };
    await commit(this.storage, { [CHECKED]: startedAt, [READ]: fresh }, await this.partKeys());
    await this.storage.setAlarm(now);
    this.log('releases-read-started');
    return accepted;
  }

  private async read(): Promise<Response> {
    const languages: LanguageData[] = [];
    for (const { language } of this.sources) {
      const data = await this.storage.get<LanguageData>(dataKey(language));
      if (data) languages.push(data);
    }
    return Response.json({ languages });
  }

  /** The stored upgrade records, in the order of the target sources, and the highest upgrade number given. */
  private async upgrades(): Promise<Response> {
    const languages: UpgradeData[] = [];
    for (const { language } of this.targets) {
      const data = await this.storage.get<UpgradeData>(upgradeKey(language));
      if (data) languages.push(data);
    }
    return Response.json({ sequence: await this.storage.get<number>(UPGRADE_SEQUENCE) ?? 0, languages });
  }

  /** Runs the next step. An unexpected error is thrown again, so that the platform retries the alarm. */
  async alarm(): Promise<void> {
    const read = await this.storage.get<ReadRecord>(READ);
    if (!read) return;
    if (read.tries >= MAX_TRIES) return this.giveUp();
    const tries = read.tries + 1;
    await commit(this.storage, { [READ]: { ...read, tries } });
    this.busy = true;
    try {
      await this.step({ ...read, tries });
    } catch (error) {
      if (tries >= MAX_TRIES) return await this.giveUp();
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private async partKeys(): Promise<string[]> {
    return [...(await this.storage.list({ prefix: 'part:' })).keys()];
  }

  /** Drops the read and its parts; all data stays, and the next read waits for the hour. */
  private async giveUp(): Promise<void> {
    await commit(this.storage, {}, [READ, ...await this.partKeys()]);
    this.log('releases-read-given-up');
  }

  /** One target source: its record and the upgrade number are written with the cursor in one commit. A failed source keeps the record. */
  private async targetStep(read: ReadRecord, source: TargetSource): Promise<void> {
    const { language } = source;
    const fetched = await request(source.url);
    const fresh = 'text' in fetched ? source.parse(fetched.text, read.startedAt.slice(0, 10)) : null;
    if (!fresh) this.log('releases-target-failed', { language, status: 'status' in fetched ? fetched.status : 200 });
    const previous = await this.storage.get<UpgradeData>(upgradeKey(language)) ?? null;
    const sequence = await this.storage.get<number>(UPGRADE_SEQUENCE) ?? 0;
    const advanced = advance(previous, fresh, source, read.startedAt, sequence);
    const values = advanced ? { [upgradeKey(language)]: advanced.data, [UPGRADE_SEQUENCE]: advanced.sequence } : {};
    await this.next(read, values, language);
    if (fresh) {
      const { data, sequence: last } = advanced as NonNullable<typeof advanced>;
      this.log('releases-target-read', { language, target: data.targets.at(-1)?.line ?? null, numbered: last - sequence });
    }
  }

  private async step(read: ReadRecord): Promise<void> {
    if (read.source >= this.sources.length) return this.targetStep(read, this.targets[read.source - this.sources.length] as TargetSource);
    const source = this.sources[read.source] as ReleaseSource;
    const { language } = source;
    const stored = read.step === 0 || !source.followUps ? undefined : await this.storage.get(partKey(language, 0));
    const listed = read.step === 0 ? source.steps : stepsOf(source, stored, read);
    if (read.step >= listed.length) return this.entryStep(read, source, listed.length);
    const step = listed[read.step] as SourceStep;
    const fetched = await request(step.url);
    const part = 'text' in fetched ? step.parse(fetched.text) : null;
    if (part === null) return this.fail(read, language, step.name, fetched);
    const steps = read.step === 0 ? stepsOf(source, part, read) : listed;
    const key = partKey(language, read.step);
    if (read.step < steps.length - 1) {
      await commit(this.storage, { [key]: part, [READ]: { ...read, step: read.step + 1, tries: 0 } });
      return this.storage.setAlarm(Date.now());
    }
    if (source.entries) {
      const parts: unknown[] = [];
      for (let at = 0; at < read.step; at += 1) parts.push(await this.storage.get(partKey(language, at)));
      const plan = source.entries.plan([...parts, part], await this.previous(language));
      if (plan.length) {
        await commit(this.storage, { [key]: part, [planKey(language)]: plan, [READ]: { ...read, step: steps.length, tries: 0 } });
        return this.storage.setAlarm(Date.now());
      }
    }
    return this.finish(read, source, new Map([[key, part]]), steps.length, step.name);
  }

  /** One planned entry: its request, and the second request its part names, in one alarm. `fixed` is the number of fixed steps. */
  private async entryStep(read: ReadRecord, source: ReleaseSource, fixed: number): Promise<void> {
    const { language } = source;
    const reader = source.entries;
    const plan = await this.storage.get<Entry[]>(planKey(language));
    const entry = plan?.[read.step - fixed];
    if (!reader || !plan || !entry) return this.fail(read, language, 'entry', { status: 0 });
    const fetched = await request(entry.url);
    let part = 'text' in fetched ? reader.parse(fetched.text, entry) : null;
    if (part === null) return this.fail(read, language, 'entry', fetched);
    const follow = reader.follow?.(part);
    if (follow) {
      const second = await request(follow.url);
      part = 'text' in second ? follow.parse(second.text, part) : second.status === 404 ? follow.parse(null, part) : null;
      if (part === null) return this.fail(read, language, 'cve', second);
    }
    const key = partKey(language, read.step);
    if (read.step + 1 < fixed + plan.length) {
      await commit(this.storage, { [key]: part, [READ]: { ...read, step: read.step + 1, tries: 0 } });
      return this.storage.setAlarm(Date.now());
    }
    return this.finish(read, source, new Map([[key, part]]), fixed, 'entry');
  }

  private async previous(language: Language): Promise<LanguageData | null> {
    const stored = await this.storage.get<LanguageData>(dataKey(language));
    return stored ? { ...stored, advisories: stored.advisories ?? [] } : null;
  }

  /** A step that gave nothing usable: the language keeps its previous data and the read moves on. */
  private async fail(read: ReadRecord, language: Language, step: string, fetched: Fetched): Promise<void> {
    this.log('releases-source-failed', { language, step, status: 'status' in fetched ? fetched.status : 200 });
    return this.next(read, {}, language);
  }

  /** Combines the parts (those stored, and `last` not yet stored), numbers what is new, and writes the data. */
  private async finish(read: ReadRecord, source: ReleaseSource, last: Map<string, unknown>, fixed: number, stepName: string): Promise<void> {
    const { language } = source;
    const stored = new Map(await this.storage.list({ prefix: `part:${language}:` }));
    for (const [key, value] of last) stored.set(key, value);
    const parts: unknown[] = [];
    for (let at = 0; at < fixed; at += 1) parts.push(stored.get(partKey(language, at)));
    const plan = stored.get(planKey(language)) as Entry[] | undefined;
    for (let at = 0; at < (plan?.length ?? 0); at += 1) parts.push(stored.get(partKey(language, fixed + at)));
    const previous = await this.previous(language);
    const combined = source.combine(parts, previous);
    if (!combined) return this.fail(read, language, stepName, { text: '' });
    let sequence = await this.storage.get<number>(SEQUENCE) ?? 0;
    const known = new Map((previous?.releases ?? []).map(({ version, notice }) => [version, notice]));
    let fresh = 0;
    const releases = combined.releases.map((release) => {
      if (!release.security) return { ...release, notice: null };
      let notice = known.get(release.version) ?? null;
      if (notice === null) {
        // The first read of a language is a baseline: its releases are not new.
        notice = previous ? ++sequence : 0;
        if (previous) fresh += 1;
      }
      return { ...release, notice };
    });
    const seen = new Map((previous?.advisories ?? []).map((advisory) => [advisory.id, advisory]));
    let freshAdvisories = 0;
    const advisories = combined.advisories.map((advisory) => {
      const old = seen.get(advisory.id);
      let notice = old?.notice ?? null;
      // A new id, or a fix version the previous record lacked, is a new fixing release.
      if (!previous) notice = 0;
      else if (!old || advisory.fixVersions.some((version) => !old.fixVersions.includes(version))) {
        notice = ++sequence;
        freshAdvisories += 1;
      } else notice ??= 0;
      return { ...advisory, notice };
    });
    const data: LanguageData = { language, readAt: new Date().toISOString(), releases, lines: combined.lines, advisories };
    await this.next(read, { [dataKey(language)]: data, [SEQUENCE]: sequence }, language);
    this.log('releases-language-read', { language, releases: releases.length, fresh, advisories: advisories.length, freshAdvisories });
  }

  /** Moves to the next source in one commit with `values`, drops the language's parts, and sets the alarm when one remains. */
  private async next(read: ReadRecord, values: Record<string, unknown>, language: Language): Promise<void> {
    const parts = [...(await this.storage.list({ prefix: `part:${language}:` })).keys()];
    const more = read.source + 1 < this.sources.length + this.targets.length;
    if (more) await commit(this.storage, { ...values, [READ]: { ...read, source: read.source + 1, step: 0, tries: 0 } }, parts);
    else await commit(this.storage, values, [READ, ...parts]);
    if (more) await this.storage.setAlarm(Date.now());
  }

  /** One JSON line of a fixed reason, the language, the step, a status and counts: never a body or an error message. */
  private log(reason: string, fields: Record<string, unknown> = {}): void {
    console.log(JSON.stringify({ reason, ...fields }));
  }
}
