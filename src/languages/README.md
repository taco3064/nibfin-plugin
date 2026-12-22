# Language security updates: the check of one repository

`LanguageJob` (`job.ts`) checks the repositories of one installation, one object per installation (`language:<installationId>`), one repository at a time. It reads the repository's version files, decides which declarations the stored release data shows as affected, and files or comments on the `Language security updates` request, assigned to the function's owner (Proposal R13.24 to R13.26).

## When a repository is checked

`wakeLanguageCheck(env, installationId, repositories)` (`wake.ts`) queues repositories; `dropLanguageChecks` deletes them. A repository is queued when:

- the App is installed or a repository is added (`src/routes/installation-events.ts`, from the `repositories` and `repositories_added` of the payload; an item without a positive `id` and an `owner/repo` `full_name` is skipped and logged as `language-check-skipped`);
- an admin turns the function on, confirms it or takes it over, which also ends a pause (`src/routes/alerts-settings.ts`);
- a later caller wakes it. An empty list tries the installation's pending checks again.

A wake that fails answers the delivery 500, so that it is redelivered, or shows the save error page, so that the admin saves again. A repository whose function is off or waits for confirmation is not checked. The repositories of a removal are dropped (`src/settings/removal.ts`).

## The steps

Each alarm runs one step of the head of the queue (the oldest entry that is not pending). Each stays under 50 subrequests, each GitHub call counted at its 4 attempts.

- `prepare`: reads the function's state; mints a token limited to the repository (`contents: read`, `issues: write`); checks the owner is still admin (not admin: the function is paused with `paused:language:<id>` and nothing is filed; admin and paused: the pause is cleared); reads the default branch and its recursive tree.
- `read`: reads up to 6 version files or workflow files per step and keeps the declarations that can be decided.
- `decide`: reads the release data from the shared object and the releases already raised, and keeps three sets of findings: the automatic request's (version files), the owner action request's workflow findings, and the ended lines. Nothing is filed without release data (`language-no-data`) or without a finding (`language-check-clear`).
- `file`: checks the function is still on, then files through the journaled filing client like the alert requests (an open `request` with the same title gets a comment, the request last written is used while GitHub's list lags), saves the journal, and records every raised release (`record-language`, refused when the function is off). When the owner action request has findings too, a second `file` step with its own batch and journal files it after the automatic one is recorded (`language-owner-filed`).

A wake during a check starts that repository again at its end. A step that fails runs again, at most 5 times; then the repository's check is kept pending (`language-check-pending`) and the others go on. A wake of the installation's checks tries pending ones again. No timer or polling is used: an alarm only runs the next step of work already received.

## What is read

`declarations.ts`: files named `.nvmrc` or `.node-version` in any directory of the default branch, except under `node_modules` and `.github/workflows/`, paths up to 300 characters, files up to 4 KB, the first 30 by path (`language-files-capped`). A tree GitHub cut short is read as far as it goes (`language-tree-truncated`). The first line with content, without a `#` comment, is the declaration: an optional `v`, then `X`, `X.Y`, `X.Y.Z`, `X.x` or `X.Y.x`. Anything else, and a bare `0`, is skipped. Version files for other languages are added to `VERSION_FILES` with their language's release data.

`gomod.ts` and `images.ts`: `go.mod`, `Dockerfile` and `Containerfile` files (also `Dockerfile.<x>` and `<x>.Dockerfile`, not `*.dockerignore`) in any directory except under `node_modules` and `.github/workflows/`, at most 20 files of at most 64 KB, the first by path (`language-files-capped`). The first `go` and `toolchain` lines of a `go.mod` are exact versions (`go 1.22` counts as `1.22.0`, `toolchain go1.22.4-custom` as `1.22.4`); `toolchain default` and pre-releases are skipped. A `FROM` line of `node`, `python`, `golang`, `php`, `eclipse-temurin` (Docker Hub, with or without `library/` or `docker.io/`) or `mcr.microsoft.com/dotnet/sdk|aspnet|runtime` with a numeric version tag is a declaration: a full version is exact, a shorter one allows its line, and .NET gives its line only. Digests, variables, untagged or alias tags, pre-release tags, other images, four-part Java versions, `8u` forms and continued `FROM` lines are skipped. These declarations are decided by the same rules; a language's findings appear once its release data is matched.

`workflows.ts`: after the version files, up to 20 YAML files (`.yml`, `.yaml`, at most 64 KB) directly in `.github/workflows/` are read, only through the GitHub API; Plus never writes there. Line by line, a scalar value of `node-version`, `php-version` or `dotnet-version` is a declaration (a trailing ` #` comment and one pair of quotes are dropped), at most 20 per file. A matrix, a list, a block (`|`, `>`), an expression (`${{ }}`), an alias or anchor, `lts/*`, `latest`, `nightly`, an empty value and anything that is not a version are skipped. `java-version`, `go-version` and `python-version` are not read yet: there is no release data they could be compared with.

A version line is the major version for Node.js and Java, and major and minor for PHP and .NET (and Go and Python); `lineOf` in `declarations.ts` is used for a declaration and for a fix version alike, so a PHP fix `8.3.15` belongs to line `8.3`. A two-part language needs both numbers: `8` and `8.x` are skipped, `8.3` and `8.3.x` allow the whole line. A .NET declaration names an SDK, which cannot be compared with the runtime versions that fix a release, so it only gives its line (`8.0.404` and the feature band `8.0.4xx` are line `8.0`) and can only be found as an ended line.

## The decision

`affected.ts`: a declaration is affected by a security release of its own line when the highest version it allows (`X.Y` allows any patch of `X.Y`; `X` allows the whole line) is below one of the release's fix versions of that line. A declaration of a whole line is never affected. A line whose end date is before today is left out, and so is any release already raised for the repository. A line with no end date, or missing from the data, counts as supported. The automatic request only gets declarations from version files; workflow declarations are decided the same way but go to the owner action request, with their own raised releases.

`ended.ts`: a declaration, from a version file or a workflow, whose line's end date is before today is an ended line when the same language has a release with `security` dated after that end. It is listed once per repository and line, with the declaring files and versions and the newest such release. A line with no end date (every Java line today) or missing from the data is never ended. An ended line without a later security release is listed at a later check once there is one.

## The text

`text.ts`: the title, the request body and the comment for an open request, which list the same findings. Paths are in code spans. Each finding gives the language, files, declared version, the version to upgrade to, and each release with its announcement link, CVE ids and severity (`not given` where the data has none). Every text ends with the reminder that a production runtime version set outside the repository is for the Owner to update. When a text would pass the body limit, the oldest releases of the longest finding are replaced by a count.

`owner-text.ts`: the `Language security updates: owner action` request (title, body and the comment on an open one, which starts "New findings need the Owner:"). Its sections are "Set in workflow files" (the same entries as the other request) and "Version lines whose support has ended" (the line, its end date, the declaring files, the newest security release since). A section with no entry is left out. It says the Owner has to change the versions or decide which line to move to, and ends with the same reminder. Each request follows its own same-title rule, and the owner action request does not affect the other.

## Keys

The job object: `installation`, `queue:<repositoryId>` (`{ fullName, wakes, queuedAt, pending? }`), `job` (the current repository's step) and `journal:*`. The records of raised releases, of the owner action request's releases and ended lines, and of both requests' numbers are in the installation's own object (see `src/settings/README.md`), and are deleted when the function is turned off or the repository or installation is removed. Logs are one JSON line with a reason, installation, repository and step, never a token, file content or path.
