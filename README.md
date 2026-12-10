# nibfin-plugin

Nibfin Plus is an optional GitHub App and the Cloudflare Worker (`nibfin-plus`) behind it, for integrations run by the operator. It is separate from the Nibfin product: it is not part of the image, the `gh-nibfin` executable or `init`, and it puts no files in users' repositories.

The Worker serves:

- `GET /health`: a liveness check.
- `POST /github`: the GitHub App webhook. A request whose `X-Hub-Signature-256` does not match its body gets 401. It tells a source repository's target repository to retest what the source delivered, as described below. When a run of `.github/workflows/e2e.yml` in `FILING_REPOSITORY` completes (`workflow_run`, any conclusion, cancelled included), the Worker answers 202 and hands the run to a durable filing job, which files the requests the run decided on, as described below. The webhook itself makes no GitHub call. Other signed events are ignored. A GitHub call that still fails after 3 retries (1 retry for reading `.nibfin.json`) is logged with a fixed reason and the status, and the event is dropped.
- `POST /notion`: the webhook of the operator's own Notion connection, for the Nibfin Proposal page, until a saved page mapping takes over. While `NOTION_VERIFICATION_TOKEN` is unset, only Notion's verification request is accepted, and its token is logged. Afterwards a request whose `X-Notion-Signature` does not match its body gets 401, and one without the expected fields gets 400. A `page.content_updated` or `page.properties_updated` event of the page in `NOTION_PAGE_ID` is answered with 200 and then opens or updates the single open "Spec updated" `request` in `PROPOSAL_REPOSITORY`, listing block ids only (see `src/proposal/README.md`). Once a saved mapping of that page names `PROPOSAL_REPOSITORY`, the route files nothing for it (`notion-legacy-superseded`). It checks at most 5 mappings of the page; with more, it logs `notion-legacy-check-cut`. Other signed events are ignored. Because the event is acknowledged before the work, Notion does not send it again: an event whose GitHub calls still fail after 3 retries, or whose work is cut short, is dropped and not redelivered, with a log line for a failure the Worker can report (Proposal R13.7). The App needs read and write access to Issues on its installation in `PROPOSAL_REPOSITORY`.
- `POST /notion/events`: the webhook of the public Notion connection, for the mapped pages of every user. It is verified like `/notion`, with `NOTION_EVENTS_VERIFICATION_TOKEN`, and answers 200 only after the event is recorded, so that Notion sends it again otherwise. See [`src/notion/`](src/notion/README.md).
- `GET /notion/connect` and `GET /notion/oauth/callback`: connecting the signed-in user's Notion to an installation.
- `POST /sentry`: the webhook of a Sentry internal integration. `POST /sentry?installation=<id>&repository=<id>` is that of a connection saved on the settings page (see [Filing a Sentry project's errors](#filing-a-sentry-projects-errors)); without a query it is the operator's integration set in the variables, which files in `SENTRY_TARGET` and assigns `taco3064`. A request whose `Sentry-Hook-Signature` does not match its body gets 401, as does one for a repository with no connection. For a `created` or `unresolved` `issue` event of the integration's project, the Worker answers 200 and then files the `request` `Website error: <shortId>` in its repository, or comments on the open one with that title. A request that is not verified against a deployed build also gets `pause`, and new requests are capped at 5 per UTC day in each repository. Other signed events are ignored. A GitHub call that still fails after 3 retries is logged with a fixed reason and the status, and the event is dropped. See [`src/sentry/`](src/sentry/README.md).
- `GET /login`, `GET /login/callback` and `POST /logout`: sign-in with GitHub through the App's user authorization, and sign-out.
- `GET /settings`, `POST /settings/mapping`, `POST /settings/mapping/delete`, `POST /settings/sentry`, `POST /settings/sentry/delete`, `POST /settings/notion`, `POST /settings/notion/delete` and `POST /settings/notion/revoke`: the settings page and its forms, as described below.

## Per-installation settings

Anyone can install the App. Each installation has its own settings and data, which are read and written only under that installation. Nothing is placed in users' repositories.

- `/settings` lists the installations the signed-in user reaches, and each installation's repositories. Settings are shown and changed only for repositories where the user has admin permission, checked live with the user's token on every request; other repositories are listed by name only. The page has one section per function. Retest, error filing and spec sync have their forms; the other functions add theirs later.
- A mapping from a source to a target repository can be saved only by a user who is admin of both, with Plus installed on both. It records who saved it. The retest function acts on its mappings; a mapping of another function takes effect when that function moves onto stored settings. A function does not act on a mapping whose setter has since lost admin permission.
- The variables below are the operator's settings until settings are saved on the page. Run filing still reads the variables, as does error filing for the operator's integration until a connection is saved and the webhook is moved to it; retest reads them only for a listed repository without a saved mapping; spec sync reads them until a saved page mapping names `PROPOSAL_REPOSITORY`.
- Spec sync: each admin connects their own Notion and maps a page to a repository they administer. Only the owner of a connection can revoke it; other admins can delete a repository's mapping.
- Sessions last at most an hour and live in an encrypted `HttpOnly` cookie. No GitHub user token is stored. Users' Notion tokens are stored under their installation, until they revoke the connection or the App is removed.
- Uninstalling the App deletes the installation's settings and mappings, and the mappings elsewhere that name its repositories. Removing a repository from an installation does the same for that repository. If a removal fails, or involves more than 40 other installations, the webhook answers 500 and logs it: **redeliver it from the App's settings** until it succeeds, since GitHub does not send it again on its own.

The key layout and the limits are in [src/settings/README.md](src/settings/README.md).

For the page, set these in the App's settings:

- Callback URL: `https://<worker>/login/callback`.
- Keep user access tokens expiring. "Request user authorization (OAuth) during installation" is not needed.
- A client secret. Set it and the client id as the secrets `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET` with `wrangler secret put`. While either is missing, the sign-in and settings routes answer 503 and the other routes are unaffected.

The `installation` and `installation_repositories` events reach every GitHub App without a subscription.

## Filing a Sentry project's errors

New and unresolved errors of your Sentry project are filed as `Website error` `request` Issues in a repository you choose, once per error.

Before you start: install the Nibfin Plus App on the repository, with admin permission on it. The App needs read and write access to Issues there, and read access to Actions and Contents if errors are to be verified.

1. Sign in at `https://<worker>/settings`, open the installation, and find the repository's **Error filing / Sentry** section. Copy the webhook URL shown there. It is for this repository only.
2. In Sentry, open your organization's **Settings > Integrations > Custom Integrations** (it may be listed under Developer Settings) and create a new **Internal Integration**.
3. Set its **Webhook URL** to the URL you copied, give it the **Issue & Event: Read** permission, and under **Webhooks** select **issue**. Save it.
4. Copy the integration's **Client Secret**, and its **token** if you want errors verified.
5. In the repository's section of the settings page, fill in the form and choose **Connect Sentry**:
   - **Organization slug**, **Region** (`us` or `de`, where your Sentry organization's data is hosted) and **Project slug**. Only this project's errors are filed.
   - **Client secret**.
   - **API token** (optional).
   - **Verification** (optional): the **Deploy workflow file** (for example `deploy.yml`), the **Source directory** of the website in the repository (for example `src`), and the **Site base**, the path segment the website is served under (leave blank when it is served at the root).

An error is checked against the deployed build only when the connection has both the API token and the verification fields. The check needs your Sentry release to be the full commit SHA, a successful push run of the deploy workflow on `main` for that commit, and source maps in Sentry. A request that was not checked, or failed the check, gets the `pause` label: anyone can send an event through your project's public DSN, so remove `pause` once you have read it.

A new request is assigned to the admin who saved the connection, and at most 5 are filed per repository per UTC day. If that person is no longer admin of the repository, nothing is filed until an admin saves the connection again. Saving again replaces the whole connection, so enter the secret and token each time. The page never shows them.

**Disconnect Sentry** deletes the connection and its credentials, as does uninstalling the App or removing the repository from it. Remove the internal integration in Sentry too.

For the operator, whose integration is set in the variables: after saving the repository's connection, change that integration's webhook URL to the one on the page, then remove `SENTRY_PROJECT_SLUG` and `SENTRY_TARGET` from `wrangler.jsonc` and delete the secrets `SENTRY_CLIENT_SECRET` and `SENTRY_API_TOKEN`.

## The public Notion connection

Create a public Notion connection that can read content only, with the redirect URI `https://<worker>/notion/oauth/callback`. Set its client id and secret as the secrets `NOTION_CLIENT_ID` and `NOTION_CLIENT_SECRET`. A connection has one webhook subscription: create it for `https://<worker>/notion/events` and set its token as `NOTION_EVENTS_VERIFICATION_TOKEN`, in the same order as for `/notion` (see Configuration).

## Retesting a source repository's delivery

On the settings page, an admin of both repositories maps a source repository to a target repository, with Plus installed on both. A source has one target; saving another replaces it, and several sources may share a target. Where an event of a repository goes is decided per repository:

1. To the target of the retest mapping saved in the event's own installation. A mapping saved in another installation is never used.
2. Without one, to `RETEST_TARGET` when the repository is listed in `RETEST_SOURCES` (the operator's repositories, until their mappings are saved).
3. Otherwise nowhere (`retest-unmapped`).

Deleting a mapping, or removing its repository or installation, stops the notice; a repository listed in `RETEST_SOURCES` then goes by the variables again.

Each source repository has one trigger, chosen by the `.nibfin.json` on its default branch:

| Source repository | Trigger | `client_payload` |
|---|---|---|
| Has a verification line: `verify` is present and `waitForCi` is not `true` | A `status` event with context `Nibfin · verify` and state `success`, on a commit of the default branch | `{"repository": "<owner/repo>", "sha": "<commit>"}` |
| Has none: `waitForCi: true`, no `verify`, no `.nibfin.json`, or a file that does not parse | An Issue labelled `delivered` is closed | `{"repository": "<owner/repo>", "issue": <number>}` |

- For either event the Worker answers 202, then reads the installation's settings. When they name a target, it reads `.nibfin.json` with a token limited to the source repository. It reads both anew for each event, so a change applies at once. If the settings cannot be read, the event is dropped (`retest-settings-unreadable`) and the variables are not used.
- Before a dispatch through a saved mapping, the Worker checks that whoever saved it is still admin of both repositories. If not, nothing is sent (`retest-mapping-inactive`).
- When the event is the repository's trigger, the Worker sends `repository_dispatch` with `event_type: issue-delivered` and the payload above to the target, with a token of the target's installation (`retest-dispatched`). Otherwise it sends nothing (`retest-left-to-other-trigger`), so one change never triggers twice.
- Other states (`pending`, `failure`, `error`), other contexts and other branches are ignored without a GitHub call, and an unmapped, unlisted repository causes none. GitHub names at most 10 branches in a `status` event: a success on a commit whose list omits the default branch is ignored.
- When `.nibfin.json` cannot be read (any failure other than 404), the event is logged with step `config` and dropped, because the mode is unknown.
- A GitHub call that still fails is logged with its step and status, and the event is dropped.
- Log lines carry the repository and the Issue number or `sha`; a dispatch through a saved mapping also names the target.
- The background work makes one settings read and up to six GitHub calls, at most 23 subrequests. In an outage where every attempt times out, it can exceed the 30 seconds Cloudflare gives it, and is then cancelled without a log line. Redelivering the webhook from the App's settings sends the event again; redelivering one that was already dispatched dispatches again.

The App needs a subscription to the Status event with read access to Commit statuses, and read access to Contents on the source repositories (included in the Contents write that the dispatch needs).

## Filing an e2e run's requests

nibfin-e2e decides what to file and Plus writes it (Proposal R13.4, R8.20). The run's jobs upload requests files as the artifacts `requests` (job `report`) and `requests-<os>` (job `run (<os>)`). A durable job (the `FilingJob` Durable Object, one per repository, run and attempt) lists the run's artifacts and the jobs of its latest attempt, downloads and validates the files, and files the leg files in name order, then the final file, then the `Job failed` requests. The rules are in [src/filing/README.md](src/filing/README.md). A new request is assigned to the `assignee` its entry names, or to the repository owner when it names none or that login cannot be assigned (the `filing-decision` line then names it in `notAssignable`); a reused request keeps its assignees.

- With `PLUS_FILING` set to `log`, nothing is written to GitHub: the log names each artifact's state, each job not filed and each request that would be filed. With `write`, the requests are filed and each decision is logged. Unset or any other value ignores `workflow_run` events.
- Of several artifacts with one name, the newest counts, and only when it was created no earlier than its job's latest start. A job a re-run did not run again keeps its start, so its earlier upload still counts; an upload left from an earlier execution of a job that ran again is stale.
- An unusable artifact, or a missing or stale `requests` when `report` was not skipped, files one `Job failed: <job>` request that says why. A missing or stale leg artifact is not reported.
- Such a job is not filed when a newer delivery interrupted it (Proposal R8.28): its conclusion is `cancelled`, the run name starts with `e2e · retest `, and another retest run was created after this attempt started. A cancelled job that is filed names the condition that was missing.
- An event for an attempt that a newer attempt has replaced files nothing (`filing-superseded`).
- The job advances one persisted step per invocation (a Durable Object alarm), so that no single invocation has to do all the work: read the run (token, artifact and job lists, the superseded check), read each artifact (one download each, validated), decide the `Job failed` requests, file each non-empty batch (each leg file in name order, then `requests`, then the `Job failed` requests), and finish. After every step it persists what was read, the finished batches, the record of writes that later batches count (`carry`) and the decisions so far. A step gets a new installation token; no token is stored. A step that fails, or is cut off, runs again from the persisted state, at most 5 times.
- Log lines, one JSON line each with fixed reasons, statuses and identifiers: `filing-job-accepted` (with what the job found: `new`, `running`, `given-up`, `busy`, `finished` or `restarted`), `filing-step-done`, `filing-step-retried`, `filing-finished`, `filing-superseded`, `filing-batch-restarted` (with its cause, `format` or `mismatch`), and `filing-given-up`, which names the run, the step and the last status of a step that kept failing. The route logs `filing-job-unreachable` when it cannot hand a run over. The artifact, decision and other filing lines carry the run's identifiers as before.
- Resuming: redelivering the run's `workflow_run` event continues a job that stalled or gave up from its persisted step. A job that finished files nothing again; one that finished in another mode (for example `log`, then `write`) starts over. If the job's state is gone, filing starts over and recognizes its earlier writes by the run markers. A given-up job keeps its state until then.
- The job needs no resource beyond the Durable Object class that `wrangler deploy` creates from `wrangler.jsonc` (a SQLite-backed class declared by a migration). A finished job keeps only a small record; the parsed requests are deleted when it finishes.
- A batch is filed in steps too, so that no step's GitHub calls grow with the run's subjects or with the repository's request history. A step makes at most one token (two calls) and `MAX_STEP_CALLS` (8) other calls, each counted at its four attempts: at most 40 subrequests, under the 50 of a Workers Free invocation. What the subjects of a run share is read once for the run and stored: the open requests, this run's Issues and their comments, and, at the first covering lookup, the earlier requests by title. Later batches reuse it, and still count what earlier batches wrote through the persisted `carry`. Each subject is filed by its own steps. Within a subject, every GitHub call is recorded in a journal and replayed in the next step, which then goes on with at most `MAX_STEP_CALLS` new calls; so the covering lookup keeps its rules, order and bounds (4 links, 40 timelines) and simply continues across steps. A create or comment is saved as pending before it is sent, gets 30 seconds to be answered, and is sent again only after GitHub refused it with a 4xx status and a read did not find it; when its outcome is unknown it is never sent again. Only the fields filing uses are stored.
- After a deploy that changes the format of that stored state (`STATE_FORMAT`), a batch in progress starts over: it reads the run's Issues again and recognizes its earlier writes by the run and leg markers (`filing-batch-restarted`, cause `format`). A journal that does not fit the rules (cause `mismatch`) also starts the batch over and fails the step, so that it is retried from fresh state; if that keeps happening the job gives up (`filing-given-up`) and a redelivery starts again.

The GitHub App needs read access to Actions, write access to Issues, and a subscription to the Workflow run event. Its installation must include `FILING_REPOSITORY` and every repository of the owner whose Issues may cover a request. The token for filing reaches the installation's repositories, with only `issues: write` and `actions: read`.

## Configuration

| Name | Kind | Value |
|---|---|---|
| `RETEST_SOURCES` | variable in `wrangler.jsonc` | Comma-separated `owner/repo` names whose verified commits or delivered Issues trigger a retest while they have no saved mapping. |
| `RETEST_TARGET` | variable in `wrangler.jsonc` | The `owner/repo` that receives the dispatch for those names. |
| `NOTION_PAGE_ID` | variable in `wrangler.jsonc` | The id of the Notion page whose updates are filed. |
| `PROPOSAL_REPOSITORY` | variable in `wrangler.jsonc` | The `owner/repo` the "Spec updated" request of that page is filed in. |
| `PROPOSAL_ASSIGNEE` | variable in `wrangler.jsonc` | The login assigned to a new request of that page. |
| `NOTION_VERIFICATION_TOKEN` | secret | The token of the operator's Notion webhook subscription (see below). |
| `NOTION_CLIENT_ID` | secret | The public Notion connection's client id. |
| `NOTION_CLIENT_SECRET` | secret | The public Notion connection's client secret. |
| `NOTION_EVENTS_VERIFICATION_TOKEN` | secret | The token of the public connection's webhook subscription. |
| `SENTRY_PROJECT_SLUG` | variable in `wrangler.jsonc` | The Sentry project whose new errors are filed. |
| `SENTRY_TARGET` | variable in `wrangler.jsonc` | The `owner/repo` the "Website error" requests are filed in. |
| `SENTRY_CLIENT_SECRET` | secret | The Sentry internal integration's client secret. |
| `SENTRY_API_TOKEN` | secret | A Sentry API token that reads the project's events. Without it every request is unverified. |
| `FILING_REPOSITORY` | variable in `wrangler.jsonc` | The `owner/repo` whose `e2e.yml` runs are filed. |
| `PLUS_FILING` | variable in `wrangler.jsonc` | `log` or `write`. |
| `GITHUB_WEBHOOK_SECRET` | secret | The App's webhook secret. |
| `GITHUB_APP_ID` | secret | The App ID. |
| `GITHUB_APP_PRIVATE_KEY` | secret | The App private key, in PKCS#8 form. |
| `GITHUB_APP_CLIENT_ID` | secret | The App's client id, for sign-in. |
| `GITHUB_APP_CLIENT_SECRET` | secret | The App's client secret. It also derives the cookie keys. |

In `SENTRY_TARGET`, the App needs Issues read and write to file, and Actions read and Contents read to verify; without the last two, every request is unverified. `taco3064` must be assignable there. The webhook URL of the integration set in these variables is `https://<worker>/sentry`; a connection saved on the settings page has its own, shown there.

Set each secret with `wrangler secret put <NAME>`. The private key GitHub lets you download is PKCS#1, which the Worker rejects; convert it first:

```sh
openssl pkcs8 -topk8 -nocrypt -in downloaded.pem -out pkcs8.pem
```

Notion sends the verification token only to the endpoint, so set it up in this order:

1. Run `wrangler tail`.
2. Create the Notion webhook subscription for `https://<worker host>/notion`.
3. Read `verification_token` from the `notion-verification-token` log line.
4. Run `wrangler secret put NOTION_VERIFICATION_TOKEN` with it, and confirm the subscription in Notion with the same token.

Persisted Workers Logs are turned off in `wrangler.jsonc`, so that line is only seen live.

The Worker relies on Wrangler's default build conditions, which include `browser`, to bundle the WebCrypto builds of its GitHub packages. Do not set `WRANGLER_BUILD_CONDITIONS` to a list without `browser`.

## Local development

Requires Node 24 or later. Install the locked dependencies with `npm ci`.

| Command | What it does |
|---|---|
| `npm run build` | Bundles the Worker into `dist/` with a Wrangler dry run; nothing is uploaded. |
| `npm run typecheck` | Type-checks the sources and tests. |
| `npm run lint` | Checks code and formatting with ESLint. |
| `npm test` | Runs the tests with Node's test runner and requires full coverage of the source files they load. |

## Deployment

Deployment is by workflow, never from a local machine. The workflow is added separately.
