# Language release data

Plus keeps the official release data of the languages in one Durable Object, `LanguageReleases`, named `shared`. It is public data, shared by all installations (Proposal R13.10), holds nothing of any installation and is not deleted when an installation is removed. Node.js, .NET, PHP and Java are read so far.

## When it is read

Every GitHub webhook whose signature verifies pokes the object once its answer is decided (`check.ts`, called from `src/routes/github.ts`). The poke carries nothing from the webhook. The object starts a read only when an hour has passed since the last read started (R13.27). A failed read counts as a read and keeps the previous data; the next event an hour later reads again. No timer, cron or polling is used (R1.15): an alarm only runs the next step of a read already started. When the poke cannot reach the object it logs `releases-unreachable`, and the next event pokes again. Without the `LANGUAGE_RELEASES` binding nothing is poked.

## Reading the data

A `GET` to the object answers `{ languages: LanguageData[] }`, the stored data of every language that has any (none before the first read finished). The per-repository language check of an installation reads it this way, without credentials (`src/languages/`). Any other call is the poke.

## The read

A read goes through the sources in order, and through each source's steps one request per alarm (a public GET, 10-second timeout, 8 MB cap, no credentials). Each step is parsed into a compact part that is stored; after the last step the parts are combined into the language's data. A step that cannot be reached, answers other than 2xx, is too large or has a changed format ends that language's read (`releases-source-failed`): its parts are dropped and its previous data stays. Release sources get one try per read; the retries of R13.7 are for GitHub calls. An unexpected error such as a storage error makes the platform retry the alarm, at most 5 times; then the read is dropped (`releases-read-given-up`). A read left without an alarm resumes at the next poke; one older than an hour is replaced.

Keys: `checked` (when the last read started), `read` (the read in progress and its cursor), `part:<language>:<step>`, `data:<language>` and `sequence` (the highest notice number given).

## Node.js

- `https://nodejs.org/dist/index.json`: every release with its `security` flag. Pre-releases are skipped. A missing boolean `security` or a bad date makes the whole step unusable, so a changed format never drops security releases silently.
- `https://raw.githubusercontent.com/nodejs/Release/main/schedule.json`: each line's end-of-support date.

The data keeps every security release and the latest release of each line, with its version line, fix versions, announcement link (built from the version), `cves` and `severity` (empty: neither source gives them), and each line's end date (null when the schedule has none). A release of a line that has ended is still recorded.

## .NET

- `https://raw.githubusercontent.com/dotnet/core/main/release-notes/releases-index.json`: every version line with its end-of-support date and its latest release (with the `security` flag of that release).
- `.../release-notes/<line>/releases.json`: the releases of one line, each with its `security` flag and CVE ids. These files are large (up to about 1.7 MB), so only the lines whose latest release is a plain version and whose support has not ended, or ended within the last 365 days of the read's start, are read; newest first, at most 6, one per step. The URL is built from the validated line, never copied from the index.

The data keeps every stable security release of the lines that were read, with its CVE ids (only ids of the form `CVE-YYYY-NNNN`), and the newest release of each line. A line that was not read is recorded from the index alone: its latest release, with the index's security flag and no CVE ids. Pre-releases are skipped. The announcement link is the release notes page of dotnet/core, built from the version. No source gives a severity, so it is always null. Every index line is recorded with its end date.

## PHP

- `https://www.php.net/releases/branches.php`: every branch with its end-of-support dates (the security end is recorded).
- `https://www.php.net/releases/?json&version=<major>&max=-1`: every release of a major version with its date, its `security` tag and whether it has an announcement page. It is the machine-readable form of the releases page. Only majors that have a branch whose support has not ended or ended within the last 365 days are read (newest first, at most 2, one per step).

The data keeps every security release of the majors that were read and the newest release of each of their lines, with the announcement link built from the version when the source marks an announcement. Neither source gives CVE ids or a severity, so both stay empty (the CVE ids appear only in PHP's HTML announcement pages). Every branch is recorded with its end date; branches of majors that were not read get no releases.

## Java

OpenJDK publishes its security advisories only as web pages, so the source parses HTML with strict patterns.

- `https://openjdk.org/groups/vulnerability/advisories/` (step `index`): the list of advisory dates under the `advisories` heading, newest first. The 8 newest are kept; fewer than 8 dates, or a missing heading, makes the step unusable.
- `https://openjdk.org/groups/vulnerability/advisories/<date>` (steps `advisory-1` to `advisory-8`, newest first): one request per alarm. The URL is built from a validated date of the index, never copied from a page. The page gives the newest affected update of each line ("The affected versions are …, and earlier") and the OpenJDK risk matrix: one row per CVE with its CVSS score and a bullet in each affected line's column. The OpenJFX matrix is not read. A matrix whose only row is `None` gives no records.

Each advisory and each line with at least one bulleted CVE is one record. Its `version` is `<advisory date>:<line>` (the advisory names no fixed release, and several advisories share the same newest affected update). `fixedAfter` holds the newest affected update of the line as the page writes it; the fix is any later update of that line, and `fixVersions` is empty. `cves` are the line's CVE ids, `severity` is `CVSS <highest score>` as the page writes it (no rating is derived), and `announcement` is the advisory link. The page gives no end-of-support dates, so every line has `end: null`. One page that cannot be parsed fails the whole Java read (`releases-source-failed` with that step's name) and the previous Java data stays.

## Notice numbers

Each security release carries a `notice` number. On a language's first read every security release is a baseline (0). Later, each security release not seen before gets the next number of `sequence`, and the ones seen before keep theirs. The data and `sequence` are written in one commit, so a redo never numbers a release twice. A consumer keeps the highest number it has handled and acts on higher ones.

## Adding a language

Add a file that exports a `ReleaseSource` (`source.ts`): its steps (URL and `parse`) and `combine`; widen `Language`; and add it to `SOURCES`. When the URLs after the first depend on what the first answer lists (which lines exist and are supported), the source also gives `followUps(first, startedAt)`: the steps that follow its static steps, derived from the stored first part and the read's start time, so every alarm of one read sees the same list. A source without it has only its static steps.
