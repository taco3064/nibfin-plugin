# Filing

This directory files `request` Issues for subjects someone else has decided on (Proposal R13.4). It has no route and decides nothing about what to file. The rules are those of `src/gate/file.ts` in taco3064/nibfin-e2e at commit `39f3cdde49963f1ac0fcad879abe02b66c21686f`.

- `index.ts` has the entry point, `fileRequests`.
- `file.ts` holds the filing rules.
- `client.ts` is the GitHub client built on an installation token (`filingClient`). It writes as whatever identity the token has.

## Inputs

| Input | Meaning |
|---|---|
| `client` | A `FilingClient`. The token must reach the target repository, and any other repository whose covering Issues should be commented on. |
| `repository` | The `owner/repo` the requests are filed in. |
| `assignee` | The login assigned to a new request. |
| `run.marker` | A one-line HTML comment that identifies the run. |
| `run.since` | When the run started. Comments and this run's Issues are read from then on. |
| `subjects` | `title`, `body`, an optional `comment`, optional extra `labels` for a new request (each of 1 to 50 letters, digits, spaces or `_.:-`, and not `request`), and optional `legs`: `platforms`, a hidden marker per platform in `markers`, and in `texts` the text for every non-empty subset of the platforms, in platform order. |

The result is one decision per subject, in input order: `created`, `commented`, `already filed`, `already commented` or `failed`, with the Issue's number and URL where there is one, and a reason. Invalid input, or a failed first read, gives `failed` for every subject. Nothing is logged.

## Rules (Proposal R8.20)

- An open `request` with the same title is reused (the lowest number first) by commenting on it once per run. A new request is filed if it was closed meanwhile.
- A redo of the same run recognizes its own writes by the run marker. An Issue the run already filed stays the filing after it is closed.
- With `legs`, only the platforms the run has not yet marked on an Issue with the title are written.
- With `legs` and a title starting with `Scenario failed: `, before filing a new request the module looks for an open `scope` or `request` Issue whose `Origin:` lines lead to an earlier request with that title, and comments there. It must lie in a public repository of the target's owner; the target repository comes first. The walk follows at most 4 links and reads at most 40 timelines. If it is cut short, a read or the comment fails, or the Issue closes meanwhile, a new request is filed and the reason says why.
- A new request gets the `request` label, the subject's extra `labels` and the assignee, with a body capped at 60,000 characters (markers are never cut off). A reused Issue gets no label.
- Every write is read back. A wrong title or state, or a missing label or assignee, is `failed`. Extra labels are checked only on a request the call created.

Each GitHub call is attempted up to four times. A write that creates an Issue or a comment is resent only after a read shows that the earlier send had no effect; if that read fails, the subject is `failed`.
