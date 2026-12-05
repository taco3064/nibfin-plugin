# nibfin-plugin

Nibfin Plus is an optional GitHub App and the Cloudflare Worker (`nibfin-plus`) behind it, for integrations run by the operator. It is separate from the Nibfin product: it is not part of the image, the `gh-nibfin` executable or `init`, and it puts no files in users' repositories.

The Worker serves:

- `GET /health`: a liveness check.
- `POST /github`: the GitHub App webhook. A request whose `X-Hub-Signature-256` does not match its body gets 401. When an Issue labelled `delivered` is closed in a repository listed in `RETEST_SOURCES`, the Worker answers 202 and then sends `repository_dispatch` with `event_type: issue-delivered` and `client_payload: {"repository": "<owner/repo>", "issue": <number>}` to `RETEST_TARGET`. Other signed events are ignored. A GitHub call that still fails after 3 retries is logged with a fixed reason and the status, and the event is dropped.
- `POST /notion`: the Notion webhook for the Nibfin Proposal page. While `NOTION_VERIFICATION_TOKEN` is unset, only Notion's verification request is accepted, and its token is logged. Afterwards a request whose `X-Notion-Signature` does not match its body gets 401, and one without the expected fields gets 400. A `page.content_updated` or `page.properties_updated` event of the page in `NOTION_PAGE_ID` is answered with 200 and then opens or updates the single open "Proposal updated" `request` in `PROPOSAL_REPOSITORY` (see `src/proposal/README.md`). Other signed events are ignored. Because the event is acknowledged before the work, Notion does not send it again: an event whose GitHub calls still fail after 3 retries, or whose work is cut short, is dropped and not redelivered, with a log line for a failure the Worker can report (Proposal R13.7). The App needs read and write access to Issues on its installation in `PROPOSAL_REPOSITORY`.

## Configuration

| Name | Kind | Value |
|---|---|---|
| `RETEST_SOURCES` | variable in `wrangler.jsonc` | Comma-separated `owner/repo` names whose delivered Issues trigger a retest. |
| `RETEST_TARGET` | variable in `wrangler.jsonc` | The `owner/repo` that receives the dispatch. |
| `NOTION_PAGE_ID` | variable in `wrangler.jsonc` | The id of the Notion page whose updates are filed. |
| `PROPOSAL_REPOSITORY` | variable in `wrangler.jsonc` | The `owner/repo` the "Proposal updated" request is filed in. |
| `PROPOSAL_ASSIGNEE` | variable in `wrangler.jsonc` | The login assigned to a new "Proposal updated" request. |
| `NOTION_VERIFICATION_TOKEN` | secret | The token of the Notion webhook subscription (see below). |
| `GITHUB_WEBHOOK_SECRET` | secret | The App's webhook secret. |
| `GITHUB_APP_ID` | secret | The App ID. |
| `GITHUB_APP_PRIVATE_KEY` | secret | The App private key, in PKCS#8 form. |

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
