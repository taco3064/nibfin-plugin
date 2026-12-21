# Settings

This directory holds what Plus keeps for each App installation and the rules around it (Proposal R13.9 to R13.11). The routes are in `src/routes/` (`login.ts`, `settings.ts`, `alerts-settings.ts`, and the removal events in `github.ts`); sign-in and its cookies are in `src/session/`.

- `store.ts` is the `PlusInstallation` Durable Object, one per installation, and the typed commands sent to it. A command addresses only the installation it is given; no code lists installations.
- `index.ts` has `repositorySettings`: the saved sections and mappings of repositories. A function has no other source of settings.
- `mapping.ts` is the same-admin rule: `checkMapping` when a mapping is saved, `mappingActive` (or `sideActive`, one side at a time) before a function acts on one. Retest (`src/routes/github.ts`) is the first function that acts on stored mappings. Run filing keeps its setting in the repository's `filing` section (`workflow`, `mode`, `format`, `setBy`, `setAt`) and checks the setter with `stillAdmin` before filing. `setterAdminToken` is the same check of one repository, which guards a Sentry connection.
- A repository's `proposal` section (`setBy`, `setAt`) turns on Worker Proposal sync: the repository files the Worker's versions (see [`src/proposal/`](../proposal/README.md)), and the filing job checks the setter before filing.
- A repository's `codeql` section (`setBy`, `setAt`) turns on CodeQL alert requests (see [`src/alerts/`](../alerts/README.md)). Turning it off deletes the section and its alert records.
- A repository's `dependabot` section (`setBy`, `setAt`) does the same for Dependency vulnerabilities requests.
- `reach.ts` reads the installations and repositories the signed-in user reaches.
- `removal.ts` deletes what an uninstall or a repository removal leaves behind.
- `budget.ts` bounds the calls of one request.
- `log.ts` writes the log lines.

Only settings, mappings (the authorizations), users' Notion connections and, the de-duplication records of the alert functions are stored. A repository's `sentry` section holds the credentials of its Sentry connection (see [`src/sentry/`](../sentry/README.md)); disconnecting deletes the section. GitHub user tokens are never stored.

## Keys

| Key | In the object of | Value |
|---|---|---|
| `repo:<repositoryId>` | the repository's installation | `{ fullName, sections: { retest?, filing?, notion?, proposal?, sentry?, codeql?, dependabot? } }` |
| `alert:<function>:<repositoryId>:<alert number>` | the repository's installation | a waiting alert with its fields, version (commit or `none`) and time; a filed one with its version; or `dismissed` |
| `alert-request:<function>:<repositoryId>` | the repository's installation | the number of the request last written |
| `mapping:<function>:<sourceRepositoryId>` | the source's installation | `function`, `source`, `target`, `setBy`, `setAt` |
| `link:<targetRepositoryId>:<function>:<sourceInstallationId>:<sourceRepositoryId>` | the target's installation, when it differs from the source's | the source's ids |

Keys use repository ids, so a rename keeps the setting. The Notion connections, the `notion` section and the page index are described in [`src/notion/`](../notion/README.md).

## Links are claims

A link points back to a mapping so that removing the target can find it. It is written before the mapping, but it can outlive it: the mapping may have been deleted, or re-targeted while the old link's delete was lost. A removal therefore deletes a mapping elsewhere only while its stored target is still the one the link was written for, compared and deleted within one object call. A mapping that moved on is kept (`kept` in the log), and the stale link goes with the removal that read it.

## Removal

A removal deletes the alert records of the removed repositories, also of one whose entry is kept for its Notion section. It first reads what it has to delete in other installations and in Notion workspaces' page indexes, then deletes it there, and deletes the installation's own data last. A mapping or link whose other half could not be deleted stays, so that redelivering the event continues from there. When an object call fails, or more than 40 other installations and workspaces together are involved, the webhook answers 500 and logs `installation-data-delete-failed` or `installation-data-delete-partial`.

## Request budget

A Workers Free invocation may make 50 subrequests. A page or save request makes at most 10 GitHub calls, each counted at four attempts, and 5 object calls: at most 45. A save sets two of the GitHub calls aside for the check after writing. A removal makes no GitHub or Notion call and at most 42 object calls. The page also lists the installation's Notion connections, with one more object call. The Notion routes have their own budget (see `src/notion/README.md`). A list the budget cuts short grants nothing beyond what was read, and the page says so.
