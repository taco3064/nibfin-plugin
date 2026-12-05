# GitHub

This directory is for the code that talks to GitHub. Route handlers belong in `src/routes/`.

- `webhook.ts` checks a webhook's `sha256=` signature header against the sender's secret, for GitHub's webhooks and Notion's.
- `app.ts` is the GitHub App client: it mints the App JWT, gets an installation token limited to one repository, and sends `repository_dispatch`. Each REST call is attempted up to four times (three retries), each attempt with a time limit. A call that still fails is returned as a fixed reason with the step and last status, without any response body. A caller whose write creates something can pass `applied`, a read that runs before each resend, so that a write that already took effect is not sent again.

Signing and signature checks come from `universal-github-app-jwt` and `@octokit/webhooks-methods`.
