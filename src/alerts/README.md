# Alert requests

While a function is on for a repository, as it is by default, its new alerts, and those already open when it starts to apply, are collected in one open `request` (Proposal R13.14 to R13.18, R13.28 and R13.29). Whether it is on and who owns it is decided in [`src/settings/`](../settings/README.md). There are two such functions, "CodeQL alerts" and "Dependency vulnerabilities"; storage, job and settings routes take any `AlertFunction`, so another one adds a parser, a text and a page section.

- `codeql.ts` reads a `code_scanning_alert` delivery. Only alerts of the tool CodeQL count. `created`, `appeared_in_branch`, `reopened` and `reopened_by_user` raise an alert of the default branch (`ref`, or the most recent instance's when `ref` is empty); `closed_by_user` dismisses it. Only the number, link, rule id, severity, path, line and commit are kept: never the alert's message, the rule's description or source code.
- `dependabot.ts` reads a `dependabot_alert` delivery. `created`, `reopened` and `auto_reopened` raise an alert whose `state` is `open`, whatever earlier dismissal time it still carries; the last two end a dismissal. `dismissed` and `auto_dismissed` dismiss it. Only the number, link, GHSA and CVE ids, package, ecosystem, severity, vulnerable range, patched version and manifest path are kept: never the advisory's summary, description or references, nor the dismissal comment.
- `payload.ts` holds how both parsers read untrusted values.
- `receive.ts` stores or dismisses the alert in the installation's object and wakes the repository's job. The webhook makes no GitHub call.
- `job.ts` is the `AlertJob` Durable Object, one per function, installation and repository. It is the only writer of the request's title there, so that deliveries arriving together never open two.
- `existing.ts` reads one page of GitHub's list of open alerts, reusing the parsers' field rules (`codeqlAlert`, `dependabotAlert`), and follows the `Link` header's cursor only for the same list on `api.github.com`.
- `read.ts` is the job's read step. `scan.ts` wakes the jobs of due reads at an event of the repository.
- `assignee.ts` finds who a new request is assigned to.
- `text.ts` renders the request and its comments, with every payload text in a code span.

## The job

It has no timer and polls nothing: an alarm only runs the next step of work already received.

- `prepare` first starts the read step when the read of the open alerts is due. It then takes a batch of the waiting alerts in arrival order, all of one kind: webhook alerts, at most 20 of at most 4 commits whose text fits in one write, or alerts found by the read, which are limited by the text size alone (the caps exist for the Assignee search, which they skip). It checks that the function's owner is still admin, pausing the function and dropping the alerts if not, finds the Assignee, and reads the alerts again so that one dismissed meanwhile is left out.
- `file` writes the batch through the journaled client of [`src/filing/`](../filing/README.md), in as many steps as its GitHub calls need.
- A step that fails runs again, at most 5 times. Then the batch's records are dropped (`alerts-given-up`), so that redelivering the webhook files them. A failed filing is dropped the same way (`alerts-filing-failed`).

## The read of the open alerts

When a function starts to apply to a repository (install, repository added, turned on, confirmed or taken over, permission accepted, or a pause ended), the installation's object records `start` and sets its alarm, which wakes the repository's job. Repositories that were already working have no record, which counts as due at their next event. The job's `read` step then:

1. **Claims** the read with a stamp (the record becomes `pending`). An answer of `not-due` goes on to `prepare`.
2. **Checks the repository still belongs to the installation**, by minting the job's usual token right after the claim. A 4xx answer other than 401, 408 and 429 means the installation or repository is gone: the record is released and the job ends (`alerts-read-gone`). Another failure fails the step; when it gives up, a record the claim itself created is released too.
3. **Ends a pause** when the function is paused and the owner is admin again; an owner who is not admin leaves the read pending.
4. **Mints a read token** limited to the repository and the one permission (`security_events` or `vulnerability_alerts`, read). A refused token (403, 404, 422) or list leaves the read pending (`alerts-read-unavailable`).
5. **Reads the pages** (100 each, by the `Link` cursor) over several alarms, each page stored with the stamp; an alert with a record of any state (waiting, filed at any commit, dismissed) is skipped. The last page marks the read `filing`, or `done` when nothing waits.

A write with another stamp answers `stale`: a turn-off, a removal, a pause, or another start ended this read. A read that failed, or whose alerts were given up, is due again once an hour has passed since its last try, at a later event of the repository (every signed event pokes `scan.ts`). Starts ignore the hour. There is no timer and no give-up.

GitHub's Issue list may not show a request created moments ago, or still show one just closed. The number of the request last written is therefore stored, and that Issue is read on its own when the list gives another. A request that was closed, deleted, transferred, renamed or lost its `request` label is left alone, and the next alert opens a new one unless another open request has the title.

The token of each step reaches one repository. CodeQL tokens have `issues: write` and `pull_requests: read`; Dependabot tokens have `issues: write` only.

## The Assignee

A Dependabot alert names no commit, so its request goes to the function's owner. For CodeQL it is the first Assignee of the Nibfin Issue whose merged pull request (branch `nibfin/issue-<n>`, from the repository itself) holds an alert's commit, taking the pull request merged last. Without one, or when that Issue is deleted, missing, transferred or unassigned, or its Assignee cannot be assigned, the request goes to the function's owner. A reused request keeps its Assignees.

## Limits

When the outcome of a write stayed unknown and its batch was dropped, a redelivery can add one repeated comment. An alert dismissed after a batch's text was fixed for writing can still appear. A delivery processed after its repository was removed can leave the number of a dismissed alert, which redelivering the removal deletes. A repository with several hundred open alerts gets part of them as comments, and on a public repository the open alerts become visible in an Issue, as new ones are.
