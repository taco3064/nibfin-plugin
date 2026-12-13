# Filing

This directory files `request` Issues for subjects someone else has decided on (Proposal R13.4). It has no route. The filing rules started as those of `src/gate/file.ts` in taco3064/nibfin-e2e at commit `39f3cdde49963f1ac0fcad879abe02b66c21686f`.

- `index.ts` has the entry point, `fileRequests`.
- `file.ts` decides what is written for one subject (`fileSubject`): comment, create, file per leg or cover.
- `types.ts` holds what the filing modules share: the limits, `cap` and `fence`, the types, the API paths and the read of one Issue.
- `context.ts` reads what filing needs, records its writes, and saves and loads the context as JSON.
- `write.ts` writes requests and comments with their markers and reads them back.
- `cover.ts` finds a covering Issue through `Origin:` lines and comments there.
- `list.ts` is the public list format (version 2): it validates a list (`parseList`), merges a run's lists into subjects (`mergeLists`) and decides the `Job failed` request of a version 2 run (`listFailure`).
- `e2e-run.ts` files what a completed nibfin-e2e run decided on: the pieces a step runs (`planRun`, `readRunArtifact`, `failedJobs`, `fileBatch`) and `fileE2eRun`, which composes them in one pass.
- `job.ts` is the `FilingJob` Durable Object that runs those pieces as persisted steps, one per alarm. A write-mode batch is filed over many steps (see "Batches").
- `journal.ts` is the client the job files through: it records each GitHub call, replays recorded ones, and stops a step after its budget of live calls.
- `zip.ts` reads one entry of an artifact's zip archive in memory.
- `client.ts` is the GitHub client built on an installation token (`filingClient`). It writes as whatever identity the token has.

## Inputs

| Input | Meaning |
|---|---|
| `client` | A `FilingClient`. The token must reach the target repository, and any other repository whose covering Issues should be commented on. |
| `repository` | The `owner/repo` the requests are filed in. |
| `assignee` | The fallback: the login assigned to a new request whose subject names none that can be assigned. |
| `run.marker` | A one-line HTML comment that identifies the run. |
| `run.since` | When the run started. Comments and this run's Issues are read from then on. |
| `subjects` | `title`, `body`, an optional `comment`, optional extra `labels` for a new request (each of 1 to 50 letters, digits, spaces or `_.:-`, and not `request`), an optional `assignee` (the login for a new request), optional `legs`: `platforms`, a hidden marker per platform in `markers`, and either `texts` (the text for every non-empty subset of the platforms, in platform order) or `sections` (a body per platform, from which a subset's text is built as `### <platform>` sections); and an optional `commentOn`: `repository`, `number` and a hidden `marker` of the subject. |
| `setter` | The admin who saved the setting; absent in a job handed over before this change. |

An optional `carry` (`{ records: [] }` at first) can be handed to successive calls for one run; see "Batches" below. The result is one decision per subject, in input order: `created`, `commented`, `already filed`, `already commented` or `failed`, with the Issue's number and URL where there is one, and a reason. Invalid input, or a failed first read, gives `failed` for every subject. Nothing is logged.

## Rules (Proposal R8.20)

- An open `request` with the same title is reused (the lowest number first) by commenting on it once per run. A new request is filed if it was closed meanwhile.
- A redo of the same run recognizes its own writes by the run marker. An Issue the run already filed stays the filing after it is closed.
- With `legs`, only the platforms the run has not yet marked on an Issue with the title are written.
- With `commentOn`, the subject is a comment on that Issue, once per run, subject and platform. `mayWrite` first checks a repository other than the filing one: same account, readable by the token, and the setter still its admin (any repository in a job handed over before this change, which has no setter). If not, or if the comments cannot be read or GitHub refuses the comment with a 4xx status, the subject is filed by the rules above instead and the reason says why; a comment whose outcome is unknown makes the subject `failed`, as it may be on the Issue already. Such comments carry the run marker and the subject's own, and are not taken for the run's comment on a request.
- With `texts` legs and a title starting with `Scenario failed: `, before filing a new request the module looks for an open `scope` or `request` Issue whose `Origin:` lines lead to an earlier request with that title, and comments there. It must lie in a public repository of the target's owner, and with a setter pass `mayWrite`; the target repository comes first. The walk follows at most 4 links and reads at most 40 timelines. If it is cut short, a read or the comment fails, or the Issue closes meanwhile, a new request is filed and the reason says why.
- A new request gets the `request` label, the subject's extra `labels` and one assignee, with a body capped at 60,000 characters (markers are never cut off). A reused Issue gets no label and keeps its assignees.
- The assignee of a new request is the subject's `assignee` when GitHub's assignee check says it can be assigned, otherwise the `assignee` input. A login GitHub reports as not assignable, or one that is not 1 to 39 letters, digits or hyphens, is named in the decision (`notAssignable` and the reason), and in a completed e2e run's `filing-decision` log line. A check that fails otherwise makes the subject `failed`, and nothing is created for it.
- Every write is read back. A wrong title or state, or a missing label, is `failed`. The assignee and extra labels are checked only on a request the call created.

Each GitHub call is attempted up to four times. In the one-pass `fileRequests` with `filingClient`, a write that creates an Issue or a comment is resent only after a read of the `since` list does not show the earlier send; if that read fails, the subject is `failed`.

The filing job writes through a journal (see "Batches"), with its own rules. A create or comment gets `WRITE_TIMEOUT_MS` (30 seconds) for each send; reads keep the 2 second bound. After a failed send the job first looks for the earlier write, and sends again only when GitHub answered with a 4xx status. When the outcome is unknown (no answer, a 5xx, or an unreadable answer), the write is never sent again: the subject is decided as for a successful write when the write is found, and `failed` otherwise. A create is looked for in the `since` list, then on the page of newest Issues, then by reading up to 10 numbers above the highest on that page, stopping at the first 404. A comment is looked for in the `since` list of comments only.

## A completed run

The job's input names the workflow, the list version the setting declares (`format`; absent, in a job handed over before this change, means 1) and the setter. Each usable file is filed by its own `version`. The rules for what left no usable list (`Job failed`, interruption) are version 1's when any usable file is version 1, or when none is usable and `format` is 1; otherwise version 2's (`listFailure`). The version 2 lists of a run are merged into one batch, filed last under `<!-- nibfin-plus:run <id> -->`; it reads its own snapshot, since the snapshot of the version 1 batches belongs to their marker. A job is named `inst:<installationId>:<repositoryId>#<run>#<attempt>`, and one handed over before this change may be named `<owner/repo>#<run>#<attempt>`.

The sections below describe version 1.


`fileE2eRun` (and the filing job, step by step) takes the run, its artifacts, the jobs of its latest attempt, a download function, the mode (`log` or `write`) and a log function. The only request it adds to what the run decided is the one for a job whose requests file cannot be used. The format and the treatment of such a job follow nibfin-e2e at the commit above (`src/gate/requests.ts`, `report.ts`, `delivery-retest.ts`, `zip.ts`).

### Artifacts

`requests` belongs to the job `report`, and `requests-<suffix>` to the job `run (<suffix>)`. Of several uploads with one name the latest `created_at` counts, then the highest id. Each is `usable`, `missing` (only an owed `requests`), `stale` (its job was skipped, or it was created before the job's latest start) or `unusable` (no such job, expired, download failed, bad zip or an invalid file). `requests` is owed when `report` was not skipped. A download is limited to 16 MiB and the `requests.json` entry to 8 MiB.

### Batches

The leg files are filed in name order, then `requests`, then the requests for jobs without a usable file, each as its own `fileRequests` call. In `write` mode the calls for one run share a record of their successful writes (`carry`). A later batch counts what earlier ones created or commented on, on the target repository's Issues and on covering Issues, even when GitHub's issue or comment lists do not show it yet. It reads each such Issue of the target repository again, so one closed meanwhile counts as closed. The filing job persists the record after each subject, so that a later batch in another invocation still counts it; if it is lost, a redo reads GitHub and recognizes its writes by the markers.

The job reads the open requests and this run's Issues (with their comments since the run started) once for the whole run, for the titles of all its batches, and keeps that snapshot (`readShared`). Each batch's context is built from the snapshot and the `carry` (`filingContext` with `shared`, then `seed`), which gives the view that a fresh list would give for this run's own writes; an Issue someone else closes meanwhile is seen by the read-backs, as within one batch. The earlier requests that a covering lookup needs are read at the first lookup and added to the snapshot, and a failed read of them fails only that batch's lookups.

The job files a subject over bounded steps. Its calls go through a journal (`journal.ts`): each answer, reduced to the fields the rules read, is recorded in order, and a later step runs the same rules again, answering from the journal until it reaches the first call not yet made. A step makes at most `MAX_STEP_CALLS` live calls and then continues in the next step. A write is saved as pending, with no status, before each send; if the step is cut off, the replay looks for the write and never sends it again. When the stored state has another `STATE_FORMAT`, or the journal does not fit the code, the batch starts over: its stored state is dropped and `carry` stays, so every earlier write is found again by its markers and nothing is filed twice.

### Validation

A file is used whole or not at all:

- valid JSON with `version` 1;
- `run.id` and `run.marker` are this run's, and `run.attempt` is a positive integer no greater than the event's attempt;
- `leg` names a runner in a leg artifact and is `null` in `requests`;
- each request has a non-empty one-line `title`, a string `body`, and optionally a string `comment`, a non-empty one-line `assignee` and `legs`;
- `legs.platforms` are distinct, `legs.markers` are this run's leg markers, and `legs.texts` has one text for every non-empty subset of the platforms, each in platform order.

Unknown fields are ignored.

### Jobs without a usable file

An unusable artifact, or an owed `requests` that is missing or stale, gives the request `Job failed: <job name>` (the artifact name when there is no job), under the run's marker, with the run, the problem, the job, its runner and the steps that did not succeed.

It is not filed when all of these hold (Proposal R8.28): the job's conclusion is `cancelled`; the run name starts with `e2e · retest ` (read from GitHub when the event has none); and another retest run of `e2e.yml` was created after this attempt started. A cancelled job that is filed anyway names the missing condition, including a failed read. The later retests are read at most once, and only when a cancelled job needs them.
