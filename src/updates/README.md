# Dependency updates: filing the request

`UpdatesJob` (`job.ts`) files the `Dependency updates` request of one repository, one object for each installation and repository (`updates:<installationId>:<repositoryId>`). It files at most one request every 30 days, assigned to the admin who turned the function on (Proposal R13.19), after a gated pass on the default branch (R13.20). The switch and its page are in [`src/settings/`](../settings/README.md); Plus never checks package versions.

## When a repository is checked

`wakeUpdates` (`trigger.ts`) runs in the background of a verified webhook delivery, after the answer is decided, and does nothing without the `UPDATES_JOB` and `INSTALLATIONS` bindings. It reads the repository's settings (one object call) and, when the function is on, wakes the job (one object call):

- a `status` event of `Nibfin · verify` with state `success` for a commit on the default branch (`verifiedCommit`): trigger `verify`;
- a `workflow_run` event that is `completed` with conclusion `success`, of the default branch, whose head repository is the repository itself (a fork's branch of the same name never counts) and whose workflow path is under `.github/workflows/`: trigger `run:<path>`. It is passed on only when the path is the saved Run filing workflow, or when none is saved, so that a repository that lost its gate is noticed.

A wake that cannot reach the job is logged (`updates-trigger-unreachable`), and the next gated pass wakes it again. The answers to the deliveries do not change.

## The steps

Each alarm runs one step. Each stays under 50 subrequests, each GitHub call counted at its 4 attempts: `prepare` makes at most 14, `file` at most 38.

- `prepare`:
  1. Reads the settings; ends when the function is off.
  2. Reads `.nibfin/settings.json` on the default branch with a token limited to the repository (`contents: read`, `issues: write`) and finds the gate. When there is none, it records `gateLost` with what is missing (`updates-gate-lost`, once) and ends; when the gate is back, it clears the record.
  3. A repository whose verification line has a `test` stage uses only the `verify` trigger; any other uses only the run of its saved workflow. Another trigger ends the check (`updates-left-to-other-trigger`), so that one change never files twice.
  4. Ends when the last request Plus filed is less than 30 days old (`updates-not-due`).
  5. Checks the enabling admin is still admin. If not, the function is paused and nothing is filed (`updates-setting-inactive`); when the admin is back, the pause ends.
- `file`: checks the function is still on for the same owner, then files through the journaled client with the owner as assignee. Nothing is opened or commented when a `request` titled `Dependency updates` is open (`updates-request-open`), whoever opened it, or when an open Issue split from the last request is open (`updates-split-open`): one whose body has an `Origin:` line pointing to it, found on the last request's timeline (`split.ts`). The last request is read by its stored number, because GitHub's lists may lag. Otherwise it creates the request (`text.ts`) and, after saving the journal, records its time and number (`updates-filed`).

A wake during a step makes the job start again at its end, keeping the triggers it received. A step that fails runs again, at most 5 times; then it is given up (`updates-given-up`) and the next gated pass starts again. No timer or polling is used: an alarm only runs the next step of a wake already received.

## Records

`updates-filed:<repositoryId>` in the installation's object holds `{ at, number }`. It is written only while the function is on, kept when it is turned off and deleted with the repository or the installation. The job's own storage holds the job, the wake count, the triggers (at most 10) and the journal, and is deleted when the work ends. Logs are one JSON line of a fixed reason, ids and counts: never a token or the text of an Issue.
