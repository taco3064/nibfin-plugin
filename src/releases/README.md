# Language release data

Plus keeps the official release data of the languages in one Durable Object, `LanguageReleases`, named `shared`. It is public data, shared by all installations (Proposal R13.10), holds nothing of any installation and is not deleted when an installation is removed. Node.js, .NET, PHP, Java, Go and Python are read so far.

## When it is read

Every GitHub webhook whose signature verifies pokes the object once its answer is decided (`check.ts`, called from `src/routes/github.ts`). The poke carries nothing from the webhook. The object starts a read only when an hour has passed since the last read started (R13.27). A failed read counts as a read and keeps the previous data; the next event an hour later reads again. No timer, cron or polling is used (R1.15): an alarm only runs the next step of a read already started. When the poke cannot reach the object it logs `releases-unreachable`, and the next event pokes again. Without the `LANGUAGE_RELEASES` binding nothing is poked.

The App subscribes to `security_advisory` only as such a wake-up. That event belongs to no repository and is answered as ignored, and its content is not read. A read it starts is matched at the next delivery.

## Reading the data

A `GET` to the object answers `{ languages: LanguageData[] }`, the stored data of every language that has any (none before the first read finished). The per-repository language check of an installation reads it this way, without credentials (`src/languages/`). A `GET` of `/sequence` answers `{ sequence }`, the highest notice number given (0 when none), which the matching object (see [`src/languages/`](../languages/README.md)) reads on every poke; it acts on numbers above the one it has handled. Any other call is the poke. The same background work that pokes this object also pokes the matching object, after it.

## The read

A read goes through the sources in order, and through each source's steps one request per alarm (a public GET, 10-second timeout, 8 MB cap, no credentials). Each step is parsed into a compact part that is stored; after the last step the parts are combined into the language's data. A step that cannot be reached, answers other than 2xx, is too large or has a changed format ends that language's read (`releases-source-failed`): its parts are dropped and its previous data stays. Release sources get one try per read; the retries of R13.7 are for GitHub calls. An unexpected error such as a storage error makes the platform retry the alarm, at most 5 times; then the read is dropped (`releases-read-given-up`). A read left without an alarm resumes at the next poke; one older than an hour is replaced.

Keys: `checked` (when the last read started), `read` (the read in progress and its cursor), `part:<language>:<step>` (and `part:<language>:plan`, the advisory entries to read), `data:<language>` and `sequence` (the highest notice number given). The upgrade targets use `upgrade:<language>` (the record) and `upgrade-sequence` (the highest upgrade number given); neither is a part, so a cleanup of parts never touches them.

## Node.js

- `https://nodejs.org/dist/index.json`: every release with its `security` flag. Pre-releases are skipped. A missing boolean `security` or a bad date makes the whole step unusable, so a changed format never drops security releases silently.
- `https://raw.githubusercontent.com/nodejs/Release/main/schedule.json`: each line's end-of-support date.

The data keeps every security release and the latest release of each line, with its version line, fix versions, announcement link (built from the version), `cves` and `severity` (empty: neither source gives them), and each line's end date (null when the schedule has none). A release of a line that has ended is still recorded.

## .NET

- `https://raw.githubusercontent.com/dotnet/core/main/release-notes/releases-index.json`: every version line with its end-of-support date and its latest release (with the `security` flag of that release).
- `.../release-notes/<line>/releases.json`: the releases of one line, each with its `security` flag and CVE ids. These files are large (up to about 1.7 MB), so only the lines whose latest release is a plain version and whose support has not ended, or ended within the last 365 days of the read's start, are read; newest first, at most 6, one per step. The URL is built from the validated line, never copied from the index.

The data keeps every stable security release of the lines that were read, with its CVE ids (only ids of the form `CVE-YYYY-NNNN`), and the newest release of each line. A line that was not read is recorded from the index alone: its latest release, with the index's security flag and no CVE ids. Each security release of a line that was read also keeps its stable SDK versions (`sdks`, from `sdks[].version`, of the line, sorted); previews and other lines are dropped, and data stored before has none until the next read. Pre-releases are skipped. The announcement link is the release notes page of dotnet/core, built from the version. No source gives a severity, so it is always null. Every index line is recorded with its end date.

## PHP

- `https://www.php.net/releases/branches.php`: every branch with its end-of-support dates (the security end is recorded).
- `https://www.php.net/releases/?json&version=<major>&max=-1`: every release of a major version with its date, its `security` tag and whether it has an announcement page. It is the machine-readable form of the releases page. Only majors that have a branch whose support has not ended or ended within the last 365 days are read (newest first, at most 2, one per step).

The data keeps every security release of the majors that were read and the newest release of each of their lines, with the announcement link built from the version when the source marks an announcement. Neither source gives CVE ids or a severity, so both stay empty (the CVE ids appear only in PHP's HTML announcement pages). Every branch is recorded with its end date; branches of majors that were not read get no releases.

## Java

OpenJDK publishes its security advisories only as web pages, so the source parses HTML with strict patterns.

- `https://openjdk.org/groups/vulnerability/advisories/` (step `index`): the list of advisory dates under the `advisories` heading, newest first. The 8 newest are kept; fewer than 8 dates, or a missing heading, makes the step unusable.
- `https://openjdk.org/groups/vulnerability/advisories/<date>` (steps `advisory-1` to `advisory-8`, newest first): one request per alarm. The URL is built from a validated date of the index, never copied from a page. The page gives the newest affected update of each line ("The affected versions are …, and earlier") and the OpenJDK risk matrix: one row per CVE with its CVSS score and a bullet in each affected line's column. The OpenJFX matrix is not read. A matrix whose only row is `None` gives no records.

Each advisory and each line with at least one bulleted CVE is one record. Its `version` is `<advisory date>:<line>` (the advisory names no fixed release, and several advisories share the same newest affected update). `fixedAfter` holds the newest affected update of the line as the page writes it; the fix is any later update of that line, and `fixVersions` is empty. `cves` are the line's CVE ids, `severity` is `CVSS <highest score>` as the page writes it (no rating is derived), and `announcement` is the advisory link. The page gives no end-of-support dates, so every line has `end: null`. One page that cannot be parsed fails the whole Java read (`releases-source-failed` with that step's name) and the previous Java data stays.

## Go

`https://vuln.go.dev/index/modules.json` (the official Go vulnerability database, OSV format) lists each vulnerability of the modules `stdlib` (standard library) and `toolchain` (the go command) with the time it was last modified. Each advisory that is new, or whose modified time changed since the last read, is then fetched from `https://vuln.go.dev/ID/<id>.json`, one request per alarm. Only the `stdlib` and `toolchain` ranges are kept, each `introduced` paired with the `fixed` that follows; withdrawn advisories and those of other modules are left out. The source gives no severity.

## Python

The list of CPython advisories comes from psf/advisory-database (OSV format): one unauthenticated read of the repository tree (`api.github.com`, counted against GitHub's 60 requests an hour for the Worker's address; an exhausted limit is a failed read, retried an hour later). The blob sha of each advisory file marks a change; only new or changed files are read from `raw.githubusercontent.com`. Those OSV files hold commit ranges only, with no versions and no severity. So, in the same step, the advisory's first CVE id is looked up in the PSF's own CVE record (`https://cveawg.mitre.org/api/cve/<id>`, the record the OSV files are generated from) for the CPython version ranges, fix versions and severity. Each affected CPython entry of the record is stored as a range by the CVE record format: `lessThan` is the exclusive end (`fixed`), `lessThanOrEqual` an inclusive end (`last`), an entry with neither is one single version (`last` is that version), and an end that cannot be read leaves both out, which the comparison reads as every later version. An answer of 404, or an advisory without a CVE id, keeps the advisory with no ranges and no severity; any other failure fails the read.

## Advisories

Go and Python data also hold `advisories`: id, `revision` (what marks a change at the source), affected ranges per component, fix versions, link (built from the id on a fixed host), CVE ids, severity and `notice`. An advisory the source no longer lists is dropped. These sources add a plan after their fixed step: the entries to read are stored as `part:<language>:plan` with the last fixed part, and a cursor step at or above the number of fixed steps is entry number `step - steps` of the plan. A failed read removes the plan with the parts and keeps the previous data.

## Notice numbers

Each security release carries a `notice` number. On a language's first read every security release is a baseline (0). Later, each security release not seen before gets the next number of `sequence`, and the ones seen before keep theirs. Advisories follow the same rule, and an advisory that gains a fix version its previous record lacked also gets the next number. The data and `sequence` are written in one commit, so a redo never numbers a release twice. A consumer keeps the highest number it has handled and acts on higher ones.

## Upgrade targets

Besides the security data the object keeps, for Node.js, PHP, .NET, Go, Python and Java, the version line a project should be on (Proposal R13.30), so that a repository that is a major version behind can be told. After the last security source the same read goes through the target sources (`target-sources.ts`), one public GET per alarm, apart from the security parsers. They are read again on purpose: a failure here must never drop the security data of the language.

- Node.js `schedule.json`: a line is a candidate when its `start` and `lts` dates are on or before the day the read started and its end has not passed. A line without `lts` never is.
- .NET `releases-index.json`: `release-type` `lts`, `support-phase` `active` or `maintenance`, and a plain latest release of the line. Previews never are.
- PHP `branches.php`: state `stable` or `security` and a plain latest release; the end is the security support end.
- Python `release-cycle.json`: status `bugfix` or `security` and a first release on or before the day of the read; the end is a month (`YYYY-MM`).
- Go `go.dev/dl/?mode=json`: the stable lines it lists, without dates. A line that is no longer listed ends on the day Plus first saw it missing.
- Java `available_releases`: `available_lts_releases`, without dates, so Java has no ends.

The target is the newest long-term support line for Node.js, .NET and Java, and the newest stable line for PHP, Go and Python. A line that appears after the first read of its language becomes the target only 7 days after Plus first saw it as a candidate; lines present at the first read need no wait. No timer is used: the age is checked at each read, from the start time of the read, so a retried step gives the same result. A target never moves to an older line.

`upgrade:<language>` holds the `candidates` (with when each was first seen), the `support` dates the source gives (stored apart from the `lines` of the security data, which the security updates still use), every target the language had (`targets`, the last is the current one, with `since` and `notice`) and the `ends` of lines older than the target. Every target and every end gets the next number of `upgrade-sequence`, a sequence of its own that starts at 1 and never moves `sequence`. On the first read of a language its target is numbered too, and lines that had already ended get no number. A line older than the target gets an end, and a number, once its end date has passed (months for Python), or for Go once it leaves the list.

Each step writes the record, the upgrade number and the read cursor in one commit, so a redo never numbers anything twice. A target source that cannot be reached, answers other than 2xx, is too large or has changed format logs `releases-target-failed`, keeps that language's record (the 7-day and end checks still run on it) and does not touch the security data. A `GET` of `/upgrades` answers `{ sequence, languages }`: the stored records in the order of the sources. The upgrade check of Language version upgrades reads the records (`src/upgrades/job.ts`), and its matching object reads `sequence` on every poke (`src/upgrades/match.ts`).

## Adding a language

Add a file that exports a `ReleaseSource` (`source.ts`): its steps (URL and `parse`), `combine` and, for a source that reads one request per advisory, `entries`; widen `Language`; and add it to `SOURCES`. When the URLs after the first depend on what the first answer lists (which lines exist and are supported), the source also gives `followUps(first, startedAt)`: the steps that follow its static steps, derived from the stored first part and the read's start time, so every alarm of one read sees the same list. A source without it has only its static steps.