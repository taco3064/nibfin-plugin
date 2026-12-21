/*
 * Decides whether a Sentry error came from a build the target repository deployed: the latest
 * event's release is a main commit with a successful `push` or `workflow_dispatch` run of the
 * deploy workflow, and every in-app frame resolved through the source maps to a file of the source directory that exists at that
 * commit. Anything else, including a missing configuration or an API error, is unverified;
 * `verify` never throws. Ported from
 * `dashboard/src/sentry-relay/file/verify.ts` of taco3064/gh-nibfin at commit
 * e8f3ed12a4f44f4963d2e8de210b39b9606621cb.
 */
import type { FilingClient } from '../filing/index.ts';
import { isRecord, type SentryIssue } from './payload.ts';
import { SentryApiError, sentryGet } from './api.ts';
import type { Region, VerificationFields } from './connection.ts';

/** The `failed` of an error that could not be checked because nothing says how to. */
export const NOT_CONFIGURED = 'not configured';
export const MAX_FRAMES = 50;

export type Frame = {
  path: string;
  line: number;
  column?: number;
};

export type Verification =
  | { verified: true; release: string; frames: Frame[] }
  | { verified: false; release?: string; failed: string };

export type VerifyConfig = VerificationFields & {
  /**
   * Reads the Sentry issue's latest event. A function is asked only when an error is verified, and
   * once more with a token Sentry answered 401 to.
   */
  token: string | ((rejected: string | null) => Promise<string>);
  organization: string;
  region: Region;
};

/** The events whose successful runs of the deploy workflow count as a deployment. */
const DEPLOY_EVENTS = ['push', 'workflow_dispatch'] as const;

export type VerifyDeps = {
  /** The `owner/repo` that deploys the website. */
  repository: string;
  github: FilingClient;
  /** Without it nothing can be verified. */
  config?: VerifyConfig;
};

const SHA = /^[0-9a-f]{40}$/;
const REPO_PATH = /^[A-Za-z0-9._@/-]+$/;

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Maps a resolved frame filename to a repository path, or null. How Sentry shows a frame resolved
 * through Debug-ID source maps is not documented, so the accepted forms live here alone. A path
 * may start at the source directory's last segment, and may carry the site's base path.
 */
export function normalizePath(name: string, { sourceDir, siteBase }: Omit<VerificationFields, 'workflow'>): string | null {
  let p = name.trim();
  if (/^https?:\/\//i.test(p)) return null;
  p = p.replace(/^(webpack|app):\/\/[^/]*\//, '').replace(/^(webpack|app):\/\//, '');
  p = p.replace(/^~\//, '').replace(/^\/+/, '');
  for (;;) {
    const before = p;
    p = p.replace(/^\.\.?\//, '');
    if (siteBase && p.startsWith(`${siteBase}/`)) p = p.slice(siteBase.length + 1);
    if (p === before) break;
  }
  const inside = `${sourceDir}/`;
  const last = sourceDir.slice(sourceDir.lastIndexOf('/') + 1);
  if (!p.startsWith(inside) && p.startsWith(`${last}/`)) p = sourceDir.slice(0, -last.length) + p;
  if (!p.startsWith(inside) || !REPO_PATH.test(p)) return null;
  if (p.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) return null;
  return p;
}

const fail = (failed: string, release?: string): Verification => ({ verified: false, failed, release });

type RawFrame = {
  frame: Record<string, unknown>;
  raw?: Record<string, unknown>;
};

/**
 * The in-app frames of every exception entry, each with the raw (minified) frame at the same
 * index, when Sentry kept one.
 */
export function inAppFrames(event: Record<string, unknown>): RawFrame[] {
  const out: RawFrame[] = [];
  for (const entry of list(event.entries)) {
    if (!isRecord(entry) || entry.type !== 'exception' || !isRecord(entry.data)) continue;
    for (const value of list(entry.data.values)) {
      if (!isRecord(value)) continue;
      const frames = isRecord(value.stacktrace) ? list(value.stacktrace.frames) : [];
      const raws = isRecord(value.rawStacktrace) ? list(value.rawStacktrace.frames) : [];
      frames.forEach((frame, i) => {
        const raw = raws[i];
        if (isRecord(frame) && frame.inApp === true) out.push({ frame, raw: isRecord(raw) ? raw : undefined });
      });
    }
  }
  return out;
}

function frameName(f: Record<string, unknown>): string | undefined {
  if (typeof f.filename === 'string' && f.filename !== '') return f.filename;
  if (typeof f.absPath === 'string' && f.absPath !== '') return f.absPath;
  return undefined;
}

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** The latest event of the Sentry issue. */
async function latestEvent(issue: SentryIssue, { token, region, organization }: VerifyConfig): Promise<unknown> {
  const path = `organizations/${organization}/issues/${issue.id}/events/latest/`;
  if (typeof token === 'string') return sentryGet(token, region, path);
  const held = await token(null);
  try {
    return await sentryGet(held, region, path);
  } catch (error) {
    if (!(error instanceof SentryApiError) || error.status !== 401) throw error;
    return sentryGet(await token(held), region, path);
  }
}

async function check(issue: SentryIssue, { repository, github, config }: VerifyDeps): Promise<Verification> {
  if (!config) return fail(NOT_CONFIGURED);
  const { workflow, sourceDir } = config;
  let event: unknown;
  try {
    event = await latestEvent(issue, config);
  } catch (error) {
    return fail((error as Error).message);
  }
  if (!isRecord(event)) return fail('sentry api: unexpected answer');

  const rel = event.release;
  const version = isRecord(rel) ? rel.version : rel;
  if (typeof version !== 'string' || !SHA.test(version)) return fail('release: missing or not a full commit SHA');
  const sha = version;

  // One filtered query per accepted event: GitHub's `event` filter takes a single value, and
  // filtering server-side keeps runs of other events (such as fork `pull_request` runs that
  // report `main`) out of the answer. At most two calls are made.
  let deployed = false;
  for (const runEvent of DEPLOY_EVENTS) {
    const runs = (await github.rest(
      'GET',
      `/repos/${repository}/actions/workflows/${workflow}/runs?head_sha=${sha}&branch=main&event=${runEvent}&status=success&per_page=1`,
    )).data;
    if (isRecord(runs) && typeof runs.total_count === 'number' && runs.total_count >= 1) {
      deployed = true;
      break;
    }
  }
  if (!deployed) return fail('release: no successful Website run on main', sha);

  for (const e of list(event.errors)) {
    const type = isRecord(e) && typeof e.type === 'string' ? e.type : '';
    if (type.startsWith('js_')) {
      return fail(`frames: source map processing error ${type.replace(/[^a-z0-9_]/gi, '').slice(0, 60)}`, sha);
    }
  }

  const frames = inAppFrames(event).slice(0, MAX_FRAMES);
  if (frames.length === 0) return fail('frames: no in-app frame', sha);

  const resolved: Frame[] = [];
  for (const [i, { frame, raw }] of frames.entries()) {
    const name = frameName(frame);
    const rawName = raw ? frameName(raw) : undefined;
    const path = name === undefined || name === rawName ? null : normalizePath(name, config);
    if (path === null || !positive(frame.lineNo)) return fail(`frames: ${i} not resolved to ${sourceDir}/`, sha);
    resolved.push({ path, line: frame.lineNo, ...(positive(frame.colNo) ? { column: frame.colNo } : {}) });
  }

  const tree = (await github.rest('GET', `/repos/${repository}/git/trees/${sha}?recursive=1`)).data;
  if (!isRecord(tree) || !Array.isArray(tree.tree)) return fail('frames: unexpected tree answer', sha);
  if (tree.truncated === true) return fail('frames: tree truncated', sha);
  const blobs = new Set(
    tree.tree.flatMap((t: unknown) => (isRecord(t) && t.type === 'blob' && typeof t.path === 'string' ? [t.path] : [])),
  );
  for (const f of resolved) {
    if (!blobs.has(f.path)) return fail(`frames: ${f.path} not in the repository at ${sha.slice(0, 7)}`, sha);
  }

  const unique = new Map(resolved.map((f) => [`${f.path}:${f.line}:${f.column ?? ''}`, f]));
  return { verified: true, release: sha, frames: [...unique.values()] };
}

export async function verify(issue: SentryIssue, deps: VerifyDeps): Promise<Verification> {
  try {
    return await check(issue, deps);
  } catch (error) {
    // A GitHub call failed while checking. The filing client's message names the call and
    // status, never a response body.
    return fail(`check failed: ${(error as Error).message.slice(0, 200)}`);
  }
}
