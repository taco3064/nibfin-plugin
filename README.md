<p align="center">
  <img src="assets/nibfin-logo.png" alt="Nibfin" width="360">
</p>

<h1 align="center">Nibfin Plus</h1>

<p align="center">The optional integrations of Nibfin: verification notices, failure requests, spec sync, error repair and alert requests.</p>

<p align="center">
  <a href="https://github.com/taco3064/nibfin-core">Core</a> ·
  <a href="https://github.com/taco3064/gh-nibfin">gh nibfin</a> ·
  <a href="https://github.com/taco3064/nibfin-e2e">e2e</a> ·
  <a href="https://github.com/taco3064/nibfin-plugin"><b>Plus</b></a> ·
  <a href="https://nibfin.com/">Website</a>
</p>

<p align="center">
  <a href="https://mcptry.com/servers/io.github.taco3064/nibfin"><img src="https://mcptry.com/badge/io.github.taco3064/nibfin" alt="mcptry"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/taco3064/nibfin-plugin"><img src="https://api.scorecard.dev/projects/github.com/taco3064/nibfin-plugin/badge" alt="OpenSSF Scorecard"></a>
</p>

Nibfin Plus is an optional GitHub App and the Cloudflare Worker (`nibfin-plus`) behind it, for integrations run by the operator. It is separate from the Nibfin product: it is not part of the image, the `gh-nibfin` executable or `init`, and it puts no files in users' repositories.

The Worker serves:

- `GET /health`: a liveness check.
- `POST /github`: the GitHub App webhook. A request whose `X-Hub-Signature-256` does not match its body gets 401. It tells a source repository's target repository to retest what the source delivered, as described below. When a workflow run completes (`workflow_run`, any conclusion, cancelled included), the Worker answers 202 and reads the installation's settings; a run of the workflow its repository's filing setting names is handed to a durable filing job, which files what the run uploaded, as described below. The webhook itself makes no GitHub call. A `repository_dispatch` `nibfin-proposal-updated` from a Nibfin App bot files the Worker Proposal version it reports, as described in [Filing Worker Proposal versions](#filing-worker-proposal-versions). A `code_scanning_alert` of CodeQL on the default branch is stored and filed, as described in [Filing CodeQL alerts](#filing-codeql-alerts). A `dependabot_alert` is stored and filed, as described in [Filing Dependabot alerts](#filing-dependabot-alerts). `installation` `new_permissions_accepted` makes the open-alert read due for the repositories it names; every signed event of a repository can start a pending read, as described in [Filing CodeQL alerts](#filing-codeql-alerts). `installation` `created` and `installation_repositories` `added` record their sender as the owner of the [functions that are on by default](#functions-that-are-on-by-default), and are answered after the record is written (500 when it cannot be, so that the delivery can be redelivered); `installation` `deleted` and `installation_repositories` `removed` delete data. Other signed events are ignored. A GitHub call that still fails after 3 retries (1 retry for reading `.nibfin/settings.json`) is logged with a fixed reason and the status, and the event is dropped.
- `POST /notion/events`: the webhook of the public Notion connection, for the mapped pages of every user. While `NOTION_EVENTS_VERIFICATION_TOKEN` is unset, only Notion's verification request is accepted, and its token is logged. Afterwards a request whose `X-Notion-Signature` does not match its body gets 401, and one without the expected fields gets 400. It answers 200 only after the event is recorded, so that Notion sends it again otherwise. See [`src/notion/`](src/notion/README.md).
- `GET /notion/connect` and `GET /notion/oauth/callback`: connecting the signed-in user's Notion to an installation.
- `POST /sentry`: the webhook of a Sentry internal integration. `POST /sentry?installation=<id>&repository=<id>` is that of a connection saved on the settings page (see [Filing a Sentry project's errors](#filing-a-sentry-projects-errors)). A request whose `Sentry-Hook-Signature` does not match its body gets 401, as does one for a repository with no connection or without that query. For a `created` or `unresolved` `issue` event of the integration's project, the Worker answers 200 and then files the `request` `Website error: <shortId>` in its repository, or comments on the open one with that title. A request that is not verified against a deployed build also gets `pause`, and new requests are capped at 5 per UTC day in each repository. Other signed events are ignored. A GitHub call that still fails after 3 retries is logged with a fixed reason and the status, and the event is dropped. See [`src/sentry/`](src/sentry/README.md).
- `POST /sentry/integration`: the one webhook of Plus's Sentry public integration (see [Plus's Sentry public integration](#pluss-sentry-public-integration)). A request whose `Sentry-Hook-Signature` does not match its body under the integration's client secret gets 401. A `created` or `unresolved` `issue` event is answered 200 and then filed, as above, into the repository chosen for its project. `installation` `deleted` removes that connection and its project choices before answering, and answers 503 if it cannot. Other signed events are ignored.
- `GET /sentry/connect` and `GET /sentry/callback`: installing that integration in the signed-in admin's Sentry organization.
- `GET /login`, `GET /login/callback` and `POST /logout`: sign-in with GitHub through the App's user authorization, and sign-out.
- `GET /settings`, `POST /settings/mapping`, `POST /settings/mapping/delete`, `POST /settings/filing`, `POST /settings/filing/delete`, `POST /settings/proposal`, `POST /settings/proposal/delete`, `POST /settings/alerts`, `POST /settings/alerts/delete`, `POST /settings/updates`, `POST /settings/updates/delete`, `POST /settings/upgrades/auto`, `POST /settings/sentry`, `POST /settings/sentry/delete`, `GET /settings/sentry/project`, `POST /settings/sentry/project`, `POST /settings/sentry/revoke`, `POST /settings/notion`, `POST /settings/notion/delete` and `POST /settings/notion/revoke`: the settings page and its forms, as described below.

## Per-installation settings

Anyone can install the App. Each installation has its own settings and data, which are read and written only under that installation. Nothing is placed in users' repositories.

- `/settings` lists the installations the signed-in user reaches, and each installation's repositories. Settings are shown and changed only for repositories where the user has admin permission, checked live with the user's token on every request; other repositories are listed by name only. The page has one section per function. Retest, run filing, error filing, spec sync (from Notion and from the Worker Proposal), CodeQL alerts, Dependency vulnerabilities, Language security updates and Dependency updates have their forms. Spec sync from the Worker Proposal, CodeQL alerts, Dependency vulnerabilities and Language security updates are [on by default](#functions-that-are-on-by-default); the others do nothing until they are set up.
- A mapping from a source to a target repository can be saved only by a user who is admin of both, with Plus installed on both. It records who saved it. The retest function acts on its mappings; a mapping of another function takes effect when that function moves onto stored settings. A function does not act on a mapping whose setter has since lost admin permission.
- Spec sync: each admin connects their own Notion and maps a page to a repository they administer. Only the owner of a connection can revoke it; other admins can delete a repository's mapping.
- Sessions last at most an hour and live in an encrypted `HttpOnly` cookie. No GitHub user token is stored. Users' Notion tokens are stored under their installation, until they revoke the connection or the App is removed.
- Uninstalling the App deletes the installation's settings and mappings, and the mappings elsewhere that name its repositories. Removing a repository from an installation does the same for that repository. If a removal fails, or involves more than 40 other installations, Notion workspaces and Sentry connections together, the webhook answers 500 and logs it: **redeliver it from the App's settings** until it succeeds, since GitHub does not send it again on its own.

Two exceptions are shared by all installations: the public language release data, which holds nothing of any installation and is not deleted when an installation is uninstalled, and the matching progress of Language security updates, which holds only installation and repository ids; an uninstall or a repository removal deletes its entries.

The key layout and the limits are in [src/settings/README.md](src/settings/README.md).

For the page, set these in the App's settings:

- Callback URL: `https://<worker>/login/callback`.
- Keep user access tokens expiring. "Request user authorization (OAuth) during installation" is not needed.
- A client secret. Set it and the client id as the secrets `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET` with `wrangler secret put`. While either is missing, the sign-in and settings routes answer 503 and the other routes are unaffected.

The `installation` and `installation_repositories` events reach every GitHub App without a subscription.

## Functions that are on by default

Worker Proposal sync, CodeQL alert requests, Dependency vulnerabilities requests and Language security updates work as soon as Plus is installed or a repository is added to it, with no settings step. **Alerts are filed as Issues that everyone who can read the repository sees**, so on a public repository the vulnerable packages and code scanning findings become public. Turn a function off on the settings page if that is not what you want. Plus needs no Administration permission.

Each function of a repository has an owner, who is assigned its requests:

- Whoever added the repository to the installation, or else whoever installed Plus. A bot is not recorded.
- Without such a record (installed before this was recorded): on a personal account, the account owner. In an organization the function waits until an admin turns it on once; events before that are not filed or stored.
- Once an admin turns a function on or takes it over on the settings page, that admin.

**Turn off** stops the function, and for alerts deletes their records. It stays off through later events, redeliveries and other people adding the repository, until an admin turns it on. An open request keeps its assignees when the owner changes.

Before filing, Plus checks that the owner is still admin of the repository. If not, nothing is filed and the settings page shows the function as paused until another admin takes over, or until the owner is admin again at a later event. Plus learns of a lost permission only from such an event.

## Language security updates

Language security updates covers the language runtimes Node.js, PHP, .NET, Go, Python and Java. It is [on by default](#functions-that-are-on-by-default) with the same owner rules as the alert functions: the owner is who installed Plus or added the repository, or the admin who last changed its switch, and the function pauses when the owner is no longer an admin. An admin turns it off, turns it on or takes it over in the repository's **Language security updates** section of the settings page, which uses the same forms as the alert functions. Its requests are assigned to the owner; a separate `Language security updates: owner action` request covers what only the Owner can change: versions set in workflow files, version lines whose support has ended, and Go and Python lines that only another line fixes.

**What is filed now.** Plus reads the version files `.nvmrc`, `.node-version`, `.python-version`, `.php-version`, `.java-version`, `.go-version` and `global.json` (the `sdk.version` of the .NET SDK, with its `rollForward`) of the default branch, in any directory (not under `node_modules` or `.github/workflows/`, at most 30 files of at most 4 KB), and compares what they declare with the official security releases of their language. Only the first version line of a plain file is read. A declaration is affected when the highest version it allows is below the fix version of its own line, so `24` is never affected, `24.1` is affected by a fix in `24.5.0`, and `24.6.0` is not. Values that cannot be decided, such as `lts/*` or `>=20`, are skipped. Plus then opens one `Language security updates` request, or comments on the open request with that title, listing for each declared version the files, the version to upgrade to and each release with its announcement link, CVE ids and severity where the data gives them. Every request reminds that a production runtime version set outside the repository is for the Owner to update. A release is raised once for a repository. A repository is checked once when the App is installed or the repository is added, and when an admin turns the function on, confirms it or takes it over; the owner's admin permission is checked first, and the function pauses when it is gone. A check that fails is kept pending and tried again at the next GitHub event Plus receives, without a limit. When new security releases are found, Plus checks every repository with the function on (not archived, not of a suspended installation), in batches, reading the installations and repositories from GitHub at that time; a repository whose check fails stays pending and is retried the same way. The check also reads the scalar `node-version`, `php-version`, `dotnet-version`, `java-version`, `go-version` and `python-version` inputs of up to 20 workflow files directly in `.github/workflows/` (read only; matrices, expressions and aliases such as `lts/*` are skipped). A workflow version that a security release of its own supported line affects, and a declared version line whose support has ended when the same language has a security release after that end (once per line), go in the `Language security updates: owner action` request instead, assigned to the owner like the other, which says the Owner must change the version or decide which line to move to; it follows its own same-title rule and keeps its own records, and does not affect the other request. Ended lines are only judged where the official source gives an end date. Plus never edits workflow files. The check also reads `go.mod` (`go` and `toolchain` lines) and the base images in the `FROM` lines of Dockerfiles and Containerfiles (official Node.js, Python, Go, PHP, Java and .NET images with a version tag) in any directory, at most 20 files of at most 64 KB, and lists affected ones with their file in the same request. All six languages are compared with their release data: a Java update at or below the newest affected update of its line is affected (the request asks for a later update), a Go or Python version inside an affected range of an advisory with a fix is affected (the request names the lowest fixed version of the declared line that no advisory still affects, and a line that only another line fixes goes to the owner action request, once per line), and a .NET runtime or SDK version is affected when it is below the fix of a security release (an SDK is compared with the SDKs that release ships). `go` and `toolchain` in `go.mod` count as exact versions. In `global.json`, no `rollForward` or `patch`, `feature`, `minor`, `major` and `disable` count as the exact version, `latestPatch` allows its feature band, `latestFeature` its line, and `latestMinor`, `latestMajor` or an unknown value are skipped. Turning the function off, removing the repository or uninstalling deletes the records of raised releases and ended lines, of both requests, and any queued check; removing also deletes the choice and pause.

Plus also keeps the official release data of the languages (Node.js, .NET, PHP, Java, Go and Python so far), shared by all installations and read at most once an hour on incoming GitHub events (see [`src/releases/`](src/releases/README.md)). The data of every language is compared with the declarations the check reads from version files, workflow inputs and base images, and Go also from `go.mod`, as described above.

For the operator: subscribe the Plus App to the **Security advisory** event. GitHub sends it when it publishes, updates or withdraws an advisory it has reviewed. Such a delivery belongs to no repository, and Plus does not read its content. Like any other signed delivery, it pokes the hourly release check and the matching, so new security releases can be found even when no repository is active. Releases found by a read are matched at the next delivery.

## Dependency updates

Dependency updates is **off by default**. An admin of the repository turns it on in the repository's **Dependency updates** section of the settings page, and becomes the admin that its requests will go to. Once it is on, Plus files a `Dependency updates` `request` Issue, assigned to that admin, after a gated pass on the default branch (see below), and at most once every 30 days: the 30 days count from the last request Plus filed in the repository, and turning the function off and on does not restart them. Plus asks for the upgrade work and does not check package versions: the request tells the Job to find the outdated direct dependencies of each language with that language's own package tool (for example `npm outdated` or `go list -m -u`), or the language's official registry when the tool is missing or shows no major versions, to put the minor updates in one Issue and each new major version in its own, and to split the work as the project's Proposal says. Nothing is opened, and nothing is commented, while a `request` titled `Dependency updates` is open, or while an Issue split from the last request (its `Origin:` line points to it) is open. How it works is in [`src/updates/`](src/updates/README.md).

It is only for repositories whose default branch is gated by automated tests, and Plus checks this when the admin turns it on:

- With a verification line (`verify` in `.nibfin/settings.json`, without `waitForCi: true`) that declares a `test` stage, the trigger is a default-branch commit that passes the verification line.
- Otherwise the trigger is the default-branch success of the workflow saved under **Run filing**.
- With neither, it cannot be turned on, and the page lists what is missing. If the gate is lost after it is on, filing stops and the page shows it as Stopped, with the missing settings. An admin can take over to check the gate again. Plus sees a lost gate when a trigger arrives, so the page shows Stopped after the next gated event or successful default-branch run.

Before turning it on the page shows the full upgrade rule text in English, in a read-only box that can be selected and copied in one go. The rules are for the project's Proposal; they can be added with Nibfin MCP. Plus never reads or changes the Proposal. The switch is accepted only after the admin ticks that the rules are added. The page also suggests Sonnet or a stronger model for the Scope stage, which plans the upgrade Issues.

When the admin who turned it on is no longer an admin of the repository, checked when a request is due, the function pauses and nothing is filed; the page asks another admin to take over. An admin turns it off with **Turn off**, which needs no tick and no gate. Removing the repository or uninstalling deletes its choice, pause and the record of the last request.

## Filing a Sentry project's errors

New and unresolved errors of your Sentry project are filed as `Website error` `request` Issues in a repository you choose, once per error.

Before you start: install the Nibfin Plus App on the repository, with admin permission on it. The App needs read and write access to Issues there, and read access to Actions and Contents if errors are to be verified.

### Connect Sentry

1. Sign in at `https://<worker>/settings`, open the installation, find the repository's **Error filing / Sentry** section and choose **Connect Sentry**.
2. Sentry asks you to install **Nibfin Plus** in your organization. Accept, and you return to Plus.
3. Choose the Sentry project whose errors are filed into this repository. The first 100 projects are suggested; any other project slug can be typed. Optionally fill in the **Verification** fields described below.

No secret or token is entered. To file another project of the same organization into another repository, open that repository's section and choose **Choose a project in <organization>**. Only the person who connected an organization can choose its projects. New requests are assigned to the admin who chose the project, and choosing a project replaces an internal integration saved for that repository.

Limits:

- Until Sentry has published the integration, only the organization that created it can install it. Other organizations use an internal integration, as below.
- A Sentry organization can be connected to one Plus installation at a time.
- Reconnecting requires uninstalling **Nibfin Plus** in Sentry first.
- One project files into one repository. To move it, disconnect Sentry in the first repository.
- Errors that happened before a project was chosen are not filed.
- Projects hosted in a region other than `us` or `de` are not supported.

Uninstalling **Nibfin Plus** in Sentry removes the connection and its project choices here. If that notice is missed, the person who connected the organization can choose **Remove** in the page's **Sentry connections** card; uninstall it in Sentry too.

### Use an internal integration instead

While Plus's public integration is configured, these steps are under **Use an internal integration instead**, and the button reads **Save internal integration**.

1. Sign in at `https://<worker>/settings`, open the installation, and find the repository's **Error filing / Sentry** section. Copy the webhook URL shown there. It is for this repository only.
2. In Sentry, open your organization's **Settings > Integrations > Custom Integrations** (it may be listed under Developer Settings) and create a new **Internal Integration**.
3. Set its **Webhook URL** to the URL you copied, give it the **Issue & Event: Read** permission, and under **Webhooks** select **issue**. Save it.
4. Copy the integration's **Client Secret**, and its **token** if you want errors verified.
5. In the repository's section of the settings page, fill in the form and choose **Connect Sentry**:
   - **Organization slug**, **Region** (`us` or `de`, where your Sentry organization's data is hosted) and **Project slug**. Only this project's errors are filed.
   - **Client secret**.
   - **API token** (optional).
   - **Verification** (optional): the **Deploy workflow file** (for example `deploy.yml`), the **Source directory** of the website in the repository (for example `src`), and the **Site base**, the path segment the website is served under (leave blank when it is served at the root).

### Filing and disconnecting

An error is checked against the deployed build only when the connection has the verification fields, and, for an internal integration, the API token too. The check needs your Sentry release to be the full commit SHA, a successful run of the deploy workflow on `main` for that commit, started by `push` or `workflow_dispatch`, and source maps in Sentry. A request that was not checked, or failed the check, gets the `pause` label: anyone can send an event through your project's public DSN, so remove `pause` once you have read it.

A new request is assigned to the admin who saved the connection, and at most 5 are filed per repository per UTC day. If that person is no longer admin of the repository, nothing is filed until an admin saves the connection again. Saving again replaces the whole connection, so enter the secret and token each time. The page never shows them.

**Disconnect Sentry** deletes the repository's connection, and with an internal integration its credentials, as does removing the repository from the App. The connected Sentry organization of the public integration stays, for its other repositories, until it is removed or the App is uninstalled, which deletes its token. Remove the integration in Sentry too.

## Plus's Sentry public integration

The operator creates one public integration in Sentry with:

- Redirect URL: `https://<worker>/sentry/callback`.
- Webhook URL: `https://<worker>/sentry/integration`.
- Permissions: **Project: Read**, **Issue & Event: Read** and **Organization: Read**.
- Webhooks: **issue**.

Then set its client id, client secret and slug (the name in its install address, `https://sentry.io/sentry-apps/<slug>/`) as the secrets `SENTRY_INTEGRATION_CLIENT_ID`, `SENTRY_INTEGRATION_CLIENT_SECRET` and `SENTRY_INTEGRATION_SLUG`. While any of them is missing, the routes of the public integration answer 503, the settings page shows no **Connect Sentry** button for it, and everything else works.

## The public Notion connection

Create a public Notion connection that can read content only, with the redirect URI `https://<worker>/notion/oauth/callback`. Set its client id and secret as the secrets `NOTION_CLIENT_ID` and `NOTION_CLIENT_SECRET`. A connection has one webhook subscription: create it for `https://<worker>/notion/events` and set its token as `NOTION_EVENTS_VERIFICATION_TOKEN`, in the order given under [Configuration](#configuration).

## Retesting a source repository's delivery

On the settings page, an admin of both repositories maps a source repository to a target repository, with Plus installed on both. A source has one target; saving another replaces it, and several sources may share a target.

An event of a repository goes to the target of the retest mapping saved in the event's own installation. A mapping saved in another installation is never used. Without one, it goes nowhere (`retest-unmapped`).

Deleting a mapping, or removing its repository or installation, stops the notice.

Each source repository has one trigger, chosen by the `.nibfin/settings.json` on its default branch:

| Source repository | Trigger | `client_payload` |
|---|---|---|
| Has a verification line: `verify` is present and `waitForCi` is not `true` | A `status` event with context `Nibfin · verify` and state `success`, on a commit of the default branch | `{"repository": "<owner/repo>", "sha": "<commit>"}` |
| Has none: `waitForCi: true`, no `verify`, no `.nibfin/settings.json`, or a file that does not parse | An Issue labelled `delivered` is closed | `{"repository": "<owner/repo>", "issue": <number>}` |

- For either event the Worker answers 202, then reads the installation's settings. When they name a target, it reads `.nibfin/settings.json` with a token limited to the source repository. It reads both anew for each event, so a change applies at once. If the settings cannot be read, the event is dropped (`retest-settings-unreadable`).
- Before a dispatch through a saved mapping, the Worker checks that whoever saved it is still admin of both repositories. If not, nothing is sent (`retest-mapping-inactive`).
- When the event is the repository's trigger, the Worker sends `repository_dispatch` with `event_type: issue-delivered` and the payload above to the target, with a token of the target's installation (`retest-dispatched`). Otherwise it sends nothing (`retest-left-to-other-trigger`), so one change never triggers twice.
- Other states (`pending`, `failure`, `error`), other contexts and other branches are ignored without a GitHub call, and an unmapped repository causes none. GitHub names at most 10 branches in a `status` event: a success on a commit whose list omits the default branch is ignored.
- When `.nibfin/settings.json` cannot be read (any failure other than 404), the event is logged with step `config` and dropped, because the mode is unknown.
- A GitHub call that still fails is logged with its step and status, and the event is dropped.
- Log lines carry the repository and the Issue number or `sha`; a dispatch through a saved mapping also names the target.
- The background work makes one settings read and up to six GitHub calls, at most 23 subrequests. In an outage where every attempt times out, it can exceed the 30 seconds Cloudflare gives it, and is then cancelled without a log line. Redelivering the webhook from the App's settings sends the event again; redelivering one that was already dispatched dispatches again.

The App needs a subscription to the Status event with read access to Commit statuses, and read access to Contents on the source repositories (included in the Contents write that the dispatch needs).

## Filing a workflow's failures

Your workflow decides what to file and Plus writes it: it uploads a list as an artifact, and each entry becomes a `request` Issue in the workflow's repository.

Before you start: install the Nibfin Plus App on the repository, with admin permission on it. The App needs read access to Actions, write access to Issues and a subscription to the Workflow run event.

### The setting

Sign in at `https://<worker>/settings`, open the installation, and fill in the repository's **Run filing** section:

- **Workflow file**: such as `.github/workflows/ci.yml`. One workflow per repository.
- **Mode**: `log` writes nothing and only logs what would be filed; `write` files it.
- **List version**: `2`, the public format below, or `1`, nibfin-e2e's deprecated format. Each file carries its own version and is filed by it. The setting's version decides only what is filed for a run **without a usable list**.

Only an admin of the repository can save or delete the setting. If that person is no longer admin when a run completes, nothing is filed (`filing-setting-inactive`) until an admin saves it again. A run from a fork is never filed.

### The list format (version 2)

Upload an artifact named `requests`, or `requests-<anything>` (one per job of a matrix, for example), that holds a file `requests.json`:

```json
{
  "version": 2,
  "requests": [
    { "title": "Scenario failed: sign-in", "body": "…", "platform": "linux", "assignee": "octocat" },
    { "title": "Scenario failed: sign-in", "body": "…", "platform": "macos" },
    { "title": "Flaky setup", "body": "…", "commentOn": "owner/repo#123" }
  ]
}
```

| Field | Required | Value |
|---|---|---|
| `version` | yes | `2` |
| `requests` | yes | A list of entries; it may be empty. |
| `title` | yes | One line of 1 to 256 characters (surrounding spaces are removed). |
| `body` | yes | A string. A long body is cut off at 60,000 characters. |
| `assignee` | no | A login for a new request. |
| `commentOn` | no | `owner/repo#<number>`: comment on this Issue instead of opening a request. |
| `platform` | no | 1 to 40 letters, digits or `._-`. |

Other fields are ignored. A file is used whole or not at all. Of several uploads with one name, the newest counts.

For example, in a job's last step:

```yaml
- if: failure()
  uses: actions/upload-artifact@v4
  with:
    name: requests
    path: requests.json
```

### What is written

- One `request` per entry. If an open `request` with the same title exists, the run is added to it as a comment instead. A redelivery of the same run files nothing twice.
- All lists of a run are read together, in artifact name order. Entries with the same title and different platforms become one Issue with a section per platform, at most 16; a re-run adds only the sections not yet written. The first entry of a title decides its `assignee` and `commentOn`; other duplicates of a title are dropped and logged (`filing-entry-dropped`).
- An entry with `commentOn` becomes a comment there. The Issue must be in a repository of the same installation of which the setter is admin. Otherwise, or when it cannot be read or GitHub refuses the comment, a `request` is filed under the entry's title and the log says why. When the outcome of the comment is unknown (no answer, or a 5xx), nothing else is filed for the entry, which is logged as `failed`.
- A new request is assigned to the entry's `assignee` when it can be assigned, else to the admin who saved the setting. A reused Issue keeps its assignees.

Which requests to file, where to merge them and whom to comment to is your workflow's judgement: for a job that was interrupted and should not be reported, list nothing for it.

### A run without a usable list (version 2)

- A run with a job that did not succeed (a conclusion other than `success`, `skipped` or `neutral`) and no usable list gets one request, `Job failed: <workflow file name>`, which names those jobs and their steps.
- An uploaded list that cannot be used (invalid, unknown version, expired, not downloadable) gets that request too, saying why.
- Without a usable list, a run with a cancelled job is not filed when a newer run of the same workflow was created after this attempt started: it was interrupted, not failed.
- A successful run without a list files nothing.

### Version 1 (deprecated)

Version 1 is nibfin-e2e's own format, accepted for at least one release cycle after version 2. Its jobs upload `requests` (job `report`) and `requests-<os>` (job `run (<os>)`). A setting that declares version 1 keeps these rules for runs without a usable list:

- An unusable artifact, or a missing or stale `requests` when `report` was not skipped, files one `Job failed: <job name>` per job that says why. A missing or stale leg artifact is not reported.
- Such a job is not filed when a newer delivery interrupted it: its conclusion is `cancelled`, the run name starts with `e2e · retest `, and another retest run was created after this attempt started.
- An upload counts only when it was created no earlier than its job's latest start.
- A `Scenario failed: ` request with legs is commented on a covering Issue found through `Origin:` lines, where there is one in a repository the setter is admin of.

### The filing job

A durable job (the `FilingJob` Durable Object, one per installation's repository, run and attempt) reads the run and files it. The rules are in [src/filing/README.md](src/filing/README.md).

- An event for an attempt that a newer attempt has replaced files nothing (`filing-superseded`).
- The job advances one persisted step per invocation (a Durable Object alarm), so that no single invocation has to do all the work: read the run (token, the setter's permission, artifact and job lists, the superseded check), read each artifact (one download each, validated), decide the `Job failed` requests and merge the version 2 lists, file each non-empty batch, and finish. A step gets a new installation token; no token is stored. A step that fails, or is cut off, runs again from the persisted state, at most 5 times.
- Log lines, one JSON line each with fixed reasons, statuses and identifiers: `filing-job-accepted` (with what the job found: `new`, `running`, `given-up`, `busy`, `finished` or `restarted`), `filing-step-done`, `filing-step-retried`, `filing-finished`, `filing-superseded`, `filing-setting-inactive`, `filing-entry-dropped`, `filing-batch-restarted` (with its cause, `format` or `mismatch`), and `filing-given-up`, which names the run, the step and the last status of a step that kept failing. The route logs `filing-settings-unreadable` when the settings cannot be read (the event is dropped), `filing-event-unusable` for a run it cannot file, and `filing-job-unreachable` when it cannot hand a run over.
- Resuming: redelivering the run's `workflow_run` event continues a job that stalled or gave up from its persisted step. A job that finished files nothing again; one that finished in another mode (for example `log`, then `write`) starts over. If the job's state is gone, filing starts over and recognizes its earlier writes by the run markers. A setting changed or deleted while a job runs does not change that job.
- The job needs no resource beyond the Durable Object class that `wrangler deploy` creates from `wrangler.jsonc`. A finished job keeps only a small record; the parsed requests are deleted when it finishes.
- A batch is filed in steps too, so that no step's GitHub calls grow with the run's subjects or with the repository's request history. A step makes at most one token (two calls) and `MAX_STEP_CALLS` (8) other calls, each counted at its four attempts: at most 40 subrequests, under the 50 of a Workers Free invocation. What the subjects of a run share is read once for the run and stored: the open requests, this run's Issues and their comments, and, at the first covering lookup, the earlier requests by title. Later batches reuse it, and still count what earlier batches wrote through the persisted `carry`. Each subject is filed by its own steps. Within a subject, every GitHub call is recorded in a journal and replayed in the next step, which then goes on with at most `MAX_STEP_CALLS` new calls; so the covering lookup keeps its rules, order and bounds (4 links, 40 timelines) and simply continues across steps. A create or comment is saved as pending before it is sent, gets 30 seconds to be answered, and is sent again only after GitHub refused it with a 4xx status and a read did not find it; when its outcome is unknown it is never sent again. Only the fields filing uses are stored.
- After a deploy that changes the format of that stored state (`STATE_FORMAT`), a batch in progress starts over: it reads the run's Issues again and recognizes its earlier writes by the run and leg markers (`filing-batch-restarted`, cause `format`). A journal that does not fit the rules (cause `mismatch`) also starts the batch over and fails the step, so that it is retried from fresh state; if that keeps happening the job gives up (`filing-given-up`) and a redelivery starts again.

The token for filing reaches the installation's repositories, with only `issues: write` and `actions: read`.

## Filing Worker Proposal versions

Each new version of a project's Worker Proposal is filed in the repository's single "Spec updated" `request`, which Notion changes share.

Setup: install the Nibfin Plus App on the repository. The sync is [on by default](#functions-that-are-on-by-default): new requests are assigned to its owner. In the repository's **Spec sync / Worker Proposal** section of the settings page an admin of the repository can turn it off, turn it on again or take it over. Removing the repository from the App or uninstalling it deletes the setting.

For the operator: subscribe the Plus App to the **Repository dispatch** event. It needs read access to Contents, which the App already has.

The Nibfin App reports a version with a `repository_dispatch` of type `nibfin-proposal-updated`. Anyone who can write to a repository can send one, so only those whose sender is a login in `PROPOSAL_SENDERS` are acted on; any other sender is logged (`proposal-sender-refused`) and ignored. The `client_payload` is:

```json
{"project":{"id":"<id>","name":"<name>"},"version":7,"previous":6,"added":[],"changed":[],"deleted":[],"text":false,"truncated":false}
```

The Worker answers 202, reads the installation's settings and hands the version to a durable job; the webhook makes no GitHub call. A repository where the sync is off or waits for confirmation files nothing (`proposal-sync-off`). When its owner is no longer admin of the repository, nothing is filed and the sync is paused (`proposal-sync-inactive`).

The request lists the added, changed and deleted rule ids and the project, and points to the Nibfin MCP version diff from the previous version to the new one. It says when content without rule ids changed and when the lists were cut. The payload carries no time, so the event time is when Plus received it. A second delivery of the same version writes nothing new while the first one's writes are less than an hour older; a later redelivery may add one comment.

A version whose handoff is cut short is dropped and not resent: redeliver it from the App's settings. See [`src/proposal/`](src/proposal/README.md).

## Filing CodeQL alerts

New CodeQL alerts on a repository's default branch are collected in one open `CodeQL alerts` `request`, which lists each alert's link, rule, severity, file and line, and commit. Everyone who can read the repository's Issues can see it.

Before you start:

- Turn on CodeQL code scanning in the repository.
- Install the Nibfin Plus App on the repository, with admin permission on it, and accept its read access to **Code scanning alerts** and **Pull requests**.

The function is [on by default](#functions-that-are-on-by-default), so nothing else is needed. The repository's **CodeQL alerts** section of the settings page lists these prerequisites, links to the repository's security settings and says which permission the installation has not accepted; until then the function does nothing and the others are not affected.

- Only an admin of the repository can turn it off, turn it on or take it over. While its owner is not an admin, it is paused.
- A new request is assigned to the first Assignee of the Nibfin Issue whose pull request brought in the alert's commit, or else to the function's owner. A request made of alerts that were already open is assigned to the function's owner.
- Later alerts are comments on the open request. An alert is listed once for each commit it is raised on. Other tools (such as Scorecard), other branches and pull requests are ignored, and a dismissed alert is not raised again unless a user reopens it.
- Alerts that are already open when the function starts to apply are read once and filed too: when Plus is installed, the repository is added, an admin turns the function on, confirms it or takes it over, the installation accepts the permission it needs, or a paused function resumes. They are listed with the same fields and filters as new alerts and go to the function's owner, in the open request or a new one; as many as the size limit allows go in the body of a new request and the rest are comments. An alert already filed or dismissed is not filed again by the read, and a dismissed one is not filed. If the read fails, the permission is not accepted, code scanning is not on, or the owner is not an admin, the repository stays pending and the read is tried again at a later event of that repository once an hour has passed since the last try. Turning the function off or removing the repository deletes this state with the records, so alerts still open are filed again when it is next turned on or added.
- Plus does not close the request when alerts are fixed.
- **Turn off** deletes the records of its alerts and keeps the function off. Removing the repository from the App or uninstalling it deletes the setting and the records.

For the operator: give the Plus App read access to **Code scanning alerts** and **Pull requests**, and subscribe it to the **Code scanning alert** event. See [`src/alerts/`](src/alerts/README.md).

## Filing Dependabot alerts

New Dependabot alerts of a repository are collected in one open `Dependency vulnerabilities` `request`, which lists each alert's link, advisory (GHSA and CVE), package and ecosystem, severity, vulnerable versions, patched version and manifest path. Everyone who can read the repository's Issues can see it.

Dependabot alerts do not cover language toolchains and standard libraries, for example the Go standard library. Those need the project's own version updates.

Before you start:

- Turn on Dependabot alerts in the repository.
- Install the Nibfin Plus App on the repository, with admin permission on it, and accept its read access to **Dependabot alerts**.

The function is [on by default](#functions-that-are-on-by-default), so nothing else is needed. The repository's **Dependency vulnerabilities** section of the settings page lists these prerequisites, links to the repository's security settings and says when the installation has not accepted the permission; until then the function does nothing and the others are not affected.

- Only an admin of the repository can turn it off, turn it on or take it over. While its owner is not an admin, it is paused.
- A new request is assigned to the function's owner.
- Later alerts are comments on the open request. An alert is listed once. A manually or automatically dismissed alert is not raised again unless a person or GitHub reopens it.
- An alert dismissed after a request's text was fixed for writing can still appear, and redelivering an old reopening after a newer dismissal files the alert again.
- Alerts that are already open when the function starts to apply are read once and filed too: when Plus is installed, the repository is added, an admin turns the function on, confirms it or takes it over, the installation accepts the permission it needs, or a paused function resumes. They are listed with the same fields and filters as new alerts and go to the function's owner, in the open request or a new one; as many as the size limit allows go in the body of a new request and the rest are comments. An alert already filed or dismissed is not filed again by the read, and a dismissed one is not filed. If the read fails, the permission is not accepted, Dependabot alerts is not on, or the owner is not an admin, the repository stays pending and the read is tried again at a later event of that repository once an hour has passed since the last try. Turning the function off or removing the repository deletes this state with the records, so alerts still open are filed again when it is next turned on or added.
- Plus does not close the request when alerts are fixed, and opens no Dependabot pull requests.
- **Turn off** deletes the records of its alerts and keeps the function off. Removing the repository from the App or uninstalling it deletes the setting and the records.

For the operator: give the Plus App read access to **Dependabot alerts**, and subscribe it to the **Dependabot alert** event. See [`src/alerts/`](src/alerts/README.md).

## Configuration

| Name | Kind | Value |
|---|---|---|
| `NOTION_CLIENT_ID` | secret | The public Notion connection's client id. |
| `NOTION_CLIENT_SECRET` | secret | The public Notion connection's client secret. |
| `NOTION_EVENTS_VERIFICATION_TOKEN` | secret | The token of the public connection's webhook subscription. |
| `SENTRY_INTEGRATION_CLIENT_ID` | secret | The client id of Plus's Sentry public integration. |
| `SENTRY_INTEGRATION_CLIENT_SECRET` | secret | Its client secret. It also signs its webhooks. |
| `SENTRY_INTEGRATION_SLUG` | secret | Its slug, as in its install address. |
| `PROPOSAL_SENDERS` | variable in `wrangler.jsonc` | Comma-separated logins of the Nibfin App bots (production and staging) whose `nibfin-proposal-updated` dispatches are filed. While unset they are dropped. |
| `GITHUB_WEBHOOK_SECRET` | secret | The App's webhook secret. |
| `GITHUB_APP_ID` | secret | The App ID. |
| `GITHUB_APP_PRIVATE_KEY` | secret | The App private key, in PKCS#8 form. |
| `GITHUB_APP_CLIENT_ID` | secret | The App's client id, for sign-in. |
| `GITHUB_APP_CLIENT_SECRET` | secret | The App's client secret. It also derives the cookie keys. |

Set each secret with `wrangler secret put <NAME>`. The private key GitHub lets you download is PKCS#1, which the Worker rejects; convert it first:

```sh
openssl pkcs8 -topk8 -nocrypt -in downloaded.pem -out pkcs8.pem
```

Notion sends the verification token of the public connection's webhook only to the endpoint, so set it up in this order:

1. Run `wrangler tail`.
2. Create the Notion webhook subscription for `https://<worker host>/notion/events`.
3. Read `verification_token` from the `notion-verification-token` log line.
4. Run `wrangler secret put NOTION_EVENTS_VERIFICATION_TOKEN` with it, and confirm the subscription in Notion with the same token.

Persisted Workers Logs are turned off in `wrangler.jsonc`, so that line is only seen live.

The Worker relies on Wrangler's default build conditions, which include `browser`, to bundle the WebCrypto builds of its GitHub packages. Do not set `WRANGLER_BUILD_CONDITIONS` to a list without `browser`.

## Local development

Requires Node 24 or later. Install the locked dependencies with `npm ci`.

| Command | What it does |
|---|---|
| `npm run build` | Compiles the stylesheet and bundles the Worker into `dist/` with a Wrangler dry run; nothing is uploaded. |
| `npm run build:css` | Compiles `src/styles/theme.css` into `src/ui/stylesheet.ts`. |
| `npm run typecheck` | Type-checks the sources and tests. |
| `npm run lint` | Checks code and formatting with ESLint, then runs knip's production dead-code check (configured in `knip.jsonc`). |
| `npm test` | Runs the tests with Node's test runner and requires full coverage of the source files they load. |
| `npm run screenshots` | Captures the pages at 375, 768, 1280 and 1920 px, in dark and light, into `.screenshots/` and fails when one is wider than the screen. First run `npx playwright install --only-shell chromium`. |

Node cannot load `.tsx` files by itself, so a single test is run with the loader:

```sh
node --import ./test/tsx.ts --test test/settings/page.test.ts
```

## The pages

The sign-in and settings pages are React components in `src/ui/`, rendered to static HTML on the Worker; they send no script. Their Tailwind stylesheet is compiled at build time and inlined. `src/ui/stylesheet.ts` is generated but committed: after changing a component's classes or a file in `src/styles/`, run `npm run build:css` and commit the result (a test compares it). The fonts in `public/fonts/` and the brand images in `public/assets/` are served as static assets, and everything in `public/` is readable without sign-in. Colors follow the system's light or dark preference: `scripts/stylesheet.ts` applies the light values of `tokens.css` under `prefers-color-scheme`, so the pages use no Tailwind `dark:` utility.

The theme is that of Nibfin's Dashboard, copied from [gh-nibfin](https://github.com/taco3064/gh-nibfin) at commit `04b2362bb3fc2a395eab15eed39ce2be3ded985d`. To refresh it:

1. Copy `dashboard/src/styles/tokens.css` and `bindings.css` over the files of the same name in `src/styles/`, keeping the first line that names the source, with the new commit.
2. Carry changes of `dashboard/src/styles/theme.css` and of the components in `dashboard/src/components/ui/` into `src/styles/theme.css` and `src/ui/components/`.
3. When the Dashboard moves to another Fontsource version, replace the files in `public/fonts/`, their version in the file names, and the rules in `src/styles/fonts.css`.
4. Run `npm run build:css`, `npm test` and `npm run screenshots`.

The logo and icons are copied from the same repository; `src/ui/assets.ts` names their sources and commit.

## Deployment

Deployment is by workflow, never from a local machine. The workflow is added separately.
