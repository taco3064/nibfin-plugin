# Language release data

Plus keeps the official release data of the languages in one Durable Object, `LanguageReleases`, named `shared`. It is public data, shared by all installations (Proposal R13.10), holds nothing of any installation and is not deleted when an installation is removed. Node.js is the only language so far.

## When it is read

Every GitHub webhook whose signature verifies pokes the object once its answer is decided (`check.ts`, called from `src/routes/github.ts`). The poke carries nothing from the webhook. The object starts a read only when an hour has passed since the last read started (R13.27). A failed read counts as a read and keeps the previous data; the next event an hour later reads again. No timer, cron or polling is used (R1.15): an alarm only runs the next step of a read already started. When the poke cannot reach the object it logs `releases-unreachable`, and the next event pokes again. Without the `LANGUAGE_RELEASES` binding nothing is poked.

## The read

A read goes through the sources in order, and through each source's steps one request per alarm (a public GET, 10-second timeout, 8 MB cap, no credentials). Each step is parsed into a compact part that is stored; after the last step the parts are combined into the language's data. A step that cannot be reached, answers other than 2xx, is too large or has a changed format ends that language's read (`releases-source-failed`): its parts are dropped and its previous data stays. Release sources get one try per read; the retries of R13.7 are for GitHub calls. An unexpected error such as a storage error makes the platform retry the alarm, at most 5 times; then the read is dropped (`releases-read-given-up`). A read left without an alarm resumes at the next poke; one older than an hour is replaced.

Keys: `checked` (when the last read started), `read` (the read in progress and its cursor), `part:<language>:<step>`, `data:<language>` and `sequence` (the highest notice number given).

## Node.js

- `https://nodejs.org/dist/index.json`: every release with its `security` flag. Pre-releases are skipped. A missing boolean `security` or a bad date makes the whole step unusable, so a changed format never drops security releases silently.
- `https://raw.githubusercontent.com/nodejs/Release/main/schedule.json`: each line's end-of-support date.

The data keeps every security release and the latest release of each line, with its version line, fix versions, announcement link (built from the version), `cves` and `severity` (empty: neither source gives them), and each line's end date (null when the schedule has none). A release of a line that has ended is still recorded.

## Notice numbers

Each security release carries a `notice` number. On a language's first read every security release is a baseline (0). Later, each security release not seen before gets the next number of `sequence`, and the ones seen before keep theirs. The data and `sequence` are written in one commit, so a redo never numbers a release twice. A consumer keeps the highest number it has handled and acts on higher ones.

## Adding a language

Add a file that exports a `ReleaseSource` (`source.ts`): its steps (URL and `parse`) and `combine`; widen `Language`; and add it to `SOURCES`.
