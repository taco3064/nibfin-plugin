# Alert requests

While a function is on for a repository, as it is by default, its new alerts are collected in one open `request` (Proposal R13.14 to R13.18). Whether it is on and who owns it is decided in [`src/settings/`](../settings/README.md). There are two such functions, "CodeQL alerts" and "Dependency vulnerabilities"; storage, job and settings routes take any `AlertFunction`, so another one adds a parser, a text and a page section.

- `codeql.ts` reads a `code_scanning_alert` delivery. Only alerts of the tool CodeQL count. `created`, `appeared_in_branch`, `reopened` and `reopened_by_user` raise an alert of the default branch (`ref`, or the most recent instance's when `ref` is empty); `closed_by_user` dismisses it. Only the number, link, rule id, severity, path, line and commit are kept: never the alert's message, the rule's description or source code.
- `dependabot.ts` reads a `dependabot_alert` delivery. `created`, `reopened` and `auto_reopened` raise an alert whose `state` is `open`, whatever earlier dismissal time it still carries; the last two end a dismissal. `dismissed` and `auto_dismissed` dismiss it. Only the number, link, GHSA and CVE ids, package, ecosystem, severity, vulnerable range, patched version and manifest path are kept: never the advisory's summary, description or references, nor the dismissal comment.
- `payload.ts` holds how both parsers read untrusted values.
- `receive.ts` stores or dismisses the alert in the installation's object and wakes the repository's job. The webhook makes no GitHub call.
- `job.ts` is the `AlertJob` Durable Object, one per function, installation and repository. It is the only writer of the request's title there, so that deliveries arriving together never open two.
- `assignee.ts` finds who a new request is assigned to.
- `text.ts` renders the request and its comments, with every payload text in a code span.

## The job

It has no timer and polls nothing: an alarm only runs the next step of work already received.

- `prepare` takes a batch of the waiting alerts in arrival order: at most 20 alerts of at most 4 commits whose text fits in one write. It checks that the function's owner is still admin, pausing the function and dropping the alerts if not, finds the Assignee, and reads the alerts again so that one dismissed meanwhile is left out.
- `file` writes the batch through the journaled client of [`src/filing/`](../filing/README.md), in as many steps as its GitHub calls need.
- A step that fails runs again, at most 5 times. Then the batch's records are dropped (`alerts-given-up`), so that redelivering the webhook files them. A failed filing is dropped the same way (`alerts-filing-failed`).

GitHub's Issue list may not show a request created moments ago, or still show one just closed. The number of the request last written is therefore stored, and that Issue is read on its own when the list gives another. A request that was closed, deleted, transferred, renamed or lost its `request` label is left alone, and the next alert opens a new one unless another open request has the title.

The token of each step reaches one repository. CodeQL tokens have `issues: write` and `pull_requests: read`; Dependabot tokens have `issues: write` only.

## The Assignee

A Dependabot alert names no commit, so its request goes to the function's owner. For CodeQL it is the first Assignee of the Nibfin Issue whose merged pull request (branch `nibfin/issue-<n>`, from the repository itself) holds an alert's commit, taking the pull request merged last. Without one, or when that Issue is deleted, missing, transferred or unassigned, or its Assignee cannot be assigned, the request goes to the function's owner. A reused request keeps its Assignees.

## Limits

When the outcome of a write stayed unknown and its batch was dropped, a redelivery can add one repeated comment. An alert dismissed after a batch's text was fixed for writing can still appear. A delivery processed after its repository was removed can leave the number of a dismissed alert, which redelivering the removal deletes.
