/*
 * The filing rules for `request` Issues (Proposal R8.20), ported from `src/gate/file.ts` of
 * taco3064/nibfin-e2e at commit 39f3cdde49963f1ac0fcad879abe02b66c21686f. This module decides what
 * is written for a subject; the modules it imports do the reads, the writes and the covering lookup.
 */

import { CallFailed, refused } from './client.ts';
import { legsMarked, mayWrite, wrote } from './context.ts';
import { coveringIssues, coverLegs, SCENARIO_FAILED } from './cover.ts';
import {
  commentsPath,
  readIssue,
  sinceQuery,
  type Comment,
  type CommentTarget,
  type Filed,
  type FilingContext,
  type Legs,
  type Subject,
} from './types.ts';
import { alreadyFiled, commentOnce, create, legText, markersOf, postComment, result } from './write.ts';

/**
 * Where `fileLegs` would file a new request: for a `Scenario failed` subject, first looks for a
 * covering Issue and comments there instead (Proposal R8.20). A subject of a public list, built
 * from `sections`, has no such lookup: its workflow names where to comment.
 * Without one, or when the lookup or
 * the comment cannot be completed, files the request as before and says why in the reason.
 */
async function fileOrCover(
  ctx: FilingContext,
  subject: Subject,
  legs: Legs,
  missing: readonly string[],
  before: string,
): Promise<Filed> {
  let file = [...missing];
  let why = '';
  if (!legs.sections && subject.title.startsWith(SCENARIO_FAILED)) {
    const lookup = await coveringIssues(ctx, subject.title);
    if ('unreadable' in lookup) {
      why = `the Origin chain could not be read (${lookup.unreadable}); `;
    } else {
      const bounded = lookup.bounded ? `${lookup.bounded}; ` : '';
      if (lookup.covers.length) {
        const done = await coverLegs(ctx, subject, legs, missing, lookup.covers, `${before}${bounded}`);
        if ('filed' in done) return done.filed;
        file = done.file;
        why = `${bounded}${done.why}`;
      } else {
        why = bounded;
      }
    }
  }
  const { issue, assignee } = await create(ctx, subject, legText(legs, file), markersOf(legs, file));
  return result(issue, subject, 'created', `${before}${why}filed ${file.join(', ')}`, assignee);
}

/** Files only the legs of `subject` that no Issue of this run with its title carries yet. */
async function fileLegs(ctx: FilingContext, subject: Subject, legs: Legs): Promise<Filed> {
  const own = ctx.runIssues.get(subject.title) ?? [];
  const marked = new Set(own.flatMap((r) => [...r.legs]));
  const missing = legs.platforms.filter((p) => !marked.has(p));
  if (!missing.length) {
    const target = own.find((r) => r.issue.state === 'open') ?? own[0];
    if (target) return alreadyFiled(ctx, subject, target.issue.number, `every leg (${legs.platforms.join(', ')})`);
  }
  const text = legText(legs, missing);
  const open = ctx.open.get(subject.title);
  if (open) {
    await postComment(ctx, ctx.repository, open.number, text, markersOf(legs, missing));
    wrote(ctx, { title: subject.title, number: open.number, created: false, legs: missing });
    const issue = await readIssue(ctx, open.number);
    if (issue.state === 'open')
      return result(issue, subject, 'commented', `reused open request #${open.number} for ${missing.join(', ')}`);
    ctx.open.delete(subject.title);
    return fileOrCover(ctx, subject, legs, missing, `#${open.number} was closed while this run commented; `);
  }
  const before = own.length ? `this run's #${own.map((r) => r.issue.number).join(', #')} is closed; ` : '';
  return fileOrCover(ctx, subject, legs, missing, `${before}no open request with this title; `);
}

/**
 * Comments a subject on the Issue it names, once per run and platform. When Plus may not write
 * there, the Issue cannot be read, or GitHub refuses the comment, the subject is filed under its
 * title instead, so that no failure is dropped. A comment whose outcome is unknown (no answer, or
 * a 5xx) may be on the Issue already: the subject is then `failed`, not filed a second time.
 */
async function commentOnTarget(ctx: FilingContext, subject: Subject, target: CommentTarget): Promise<Filed> {
  const { repository, number, marker } = target;
  const name = `${repository}#${number}`;
  const instead = async (why: string): Promise<Filed> => {
    const filed = await fileSubject(ctx, { ...subject, commentOn: undefined });
    return { ...filed, reason: `${why}; ${filed.reason}` };
  };
  if (!(await mayWrite(ctx, repository))) return instead(`Plus may not write to ${name}`);
  const { legs } = subject;
  let decision: Filed['decision'] = 'already commented';
  let sending = false;
  try {
    const comments = await ctx.gh.list<Comment>(`${commentsPath(repository, number)}?${sinceQuery(ctx.run)}`);
    const ours = comments.map((c) => c.body ?? '').filter((text) => text.includes(marker));
    const marked = legsMarked(ours, [subject]);
    const missing = legs?.platforms.filter((p) => !marked.has(p)) ?? [];
    if (legs ? missing.length : !ours.length) {
      const text = legs ? legText(legs, missing) : subject.body;
      sending = true;
      await postComment(ctx, repository, number, text, [marker, ...(legs ? markersOf(legs, missing) : [])]);
      decision = 'commented';
    }
  } catch (error) {
    if (sending && !(error instanceof CallFailed && refused(error.failure.status))) throw error;
    return instead(`commenting on ${name} failed (${(error as Error).message})`);
  }
  const issue = await readIssue(ctx, number, repository);
  const reason = `${decision} on ${name}, which the entry names`;
  return { title: subject.title, decision, number, url: issue.html_url, reason };
}

/**
 * Files one subject: reuses the open `request` with the same title by commenting once per
 * run, which leaves its assignees alone, otherwise creates it with the label and the assignee in
 * one call, then reads it back. Safe to redo: a re-run attempt of the same run recognizes its marker, and an
 * Issue this run already filed under the title stays the filing even after it was closed.
 * A subject with `legs` is filed per leg (see `fileLegs`), and one with `commentOn` becomes a
 * comment there (see `commentOnTarget`).
 */
export async function fileSubject(ctx: FilingContext, subject: Subject): Promise<Filed> {
  try {
    if (subject.commentOn) return await commentOnTarget(ctx, subject, subject.commentOn);
    if (subject.legs) return await fileLegs(ctx, subject, subject.legs);
    const open = ctx.open.get(subject.title);
    if (open && (open.body ?? '').includes(ctx.run.marker)) {
      return result(await readIssue(ctx, open.number), subject, 'already filed', `this run filed #${open.number}`);
    }
    const closed = (ctx.runIssues.get(subject.title) ?? []).find((r) => r.issue.state !== 'open');
    if (closed) return await alreadyFiled(ctx, subject, closed.issue.number, 'this subject');
    if (open) {
      // A comment an earlier filing made counts without a comment list, which may not show it yet.
      const done = ctx.carried?.commented.has(open.number)
        ? { decision: 'already commented' as const, issue: await readIssue(ctx, open.number) }
        : await commentOnce(ctx, open, subject.comment ?? subject.body);
      if (done.issue.state === 'open') {
        return result(done.issue, subject, done.decision, `reused open request #${open.number}`);
      }
      ctx.open.delete(subject.title);
      const { issue, assignee } = await create(ctx, subject, subject.body);
      return result(
        issue,
        subject,
        'created',
        `#${open.number} was closed while this run commented; filed a new request`,
        assignee,
      );
    }
    const { issue, assignee } = await create(ctx, subject, subject.body);
    return result(issue, subject, 'created', 'no open request with this title', assignee);
  } catch (error) {
    return { title: subject.title, decision: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}
