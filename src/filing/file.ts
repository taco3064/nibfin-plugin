/*
 * The filing rules for `request` Issues (Proposal R8.20), ported from `src/gate/file.ts` of
 * taco3064/nibfin-e2e at commit 39f3cdde49963f1ac0fcad879abe02b66c21686f. This module decides what
 * is written for a subject; the modules it imports do the reads, the writes and the covering lookup.
 */

import { wrote } from './context.ts';
import { coveringIssues, coverLegs, SCENARIO_FAILED } from './cover.ts';
import { readIssue, type Filed, type FilingContext, type Legs, type Subject } from './types.ts';
import { alreadyFiled, commentOnce, create, legText, markersOf, postComment, result } from './write.ts';

/**
 * Where `fileLegs` would file a new request: for a `Scenario failed` subject, first looks for a
 * covering Issue and comments there instead (Proposal R8.20). Without one, or when the lookup or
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
  if (subject.title.startsWith(SCENARIO_FAILED)) {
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
  const created = await create(ctx, subject, legText(legs, file), markersOf(legs, file));
  return result(created, subject, ctx.assignee, 'created', `${before}${why}filed ${file.join(', ')}`);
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
      return result(
        issue,
        subject,
        ctx.assignee,
        'commented',
        `reused open request #${open.number} for ${missing.join(', ')}`,
      );
    ctx.open.delete(subject.title);
    return fileOrCover(ctx, subject, legs, missing, `#${open.number} was closed while this run commented; `);
  }
  const before = own.length ? `this run's #${own.map((r) => r.issue.number).join(', #')} is closed; ` : '';
  return fileOrCover(ctx, subject, legs, missing, `${before}no open request with this title; `);
}

/**
 * Files one subject: reuses the open `request` with the same title by commenting once per
 * run, otherwise creates it with the label and the assignee in one call, then
 * reads it back. Safe to redo: a re-run attempt of the same run recognizes its marker, and an
 * Issue this run already filed under the title stays the filing even after it was closed.
 * A subject with `legs` is filed per leg (see `fileLegs`).
 */
export async function fileSubject(ctx: FilingContext, subject: Subject): Promise<Filed> {
  try {
    if (subject.legs) return await fileLegs(ctx, subject, subject.legs);
    const open = ctx.open.get(subject.title);
    if (open && (open.body ?? '').includes(ctx.run.marker)) {
      return result(
        await readIssue(ctx, open.number),
        subject,
        ctx.assignee,
        'already filed',
        `this run filed #${open.number}`,
      );
    }
    const closed = (ctx.runIssues.get(subject.title) ?? []).find((r) => r.issue.state !== 'open');
    if (closed) return await alreadyFiled(ctx, subject, closed.issue.number, 'this subject');
    if (open) {
      // A comment an earlier filing made counts without a comment list, which may not show it yet.
      const done = ctx.carried?.commented.has(open.number)
        ? { decision: 'already commented' as const, issue: await readIssue(ctx, open.number) }
        : await commentOnce(ctx, open, subject.comment ?? subject.body);
      if (done.issue.state === 'open') {
        return result(done.issue, subject, ctx.assignee, done.decision, `reused open request #${open.number}`);
      }
      ctx.open.delete(subject.title);
      const issue = await create(ctx, subject, subject.body);
      return result(
        issue,
        subject,
        ctx.assignee,
        'created',
        `#${open.number} was closed while this run commented; filed a new request`,
      );
    }
    const issue = await create(ctx, subject, subject.body);
    return result(issue, subject, ctx.assignee, 'created', 'no open request with this title');
  } catch (error) {
    return { title: subject.title, decision: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}
