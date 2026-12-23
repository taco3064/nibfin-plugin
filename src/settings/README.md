# Settings

This directory holds what Plus keeps for each App installation and the rules around it (Proposal R13.9 to R13.11). The routes are in `src/routes/` (`login.ts`, `settings.ts`, `alerts-settings.ts`, `installation-events.ts`, and the removal events in `github.ts`); sign-in and its cookies are in `src/session/`.

- `store.ts` is the `PlusInstallation` Durable Object, one per installation, and the typed commands sent to it. A command addresses only the installation it is given; no code lists installations.
- `index.ts` has `repositorySettings`: the saved sections and mappings of repositories, and the state of each function that is on by default. A function has no other source of settings.
- `mapping.ts` is the same-admin rule: `checkMapping` when a mapping is saved, `sideActive` (one side at a time) before a function acts on one. Retest (`src/routes/github.ts`) is the first function that acts on stored mappings. Run filing keeps its setting in the repository's `filing` section (`workflow`, `mode`, `format`, `setBy`, `setAt`) and checks the setter with `stillAdmin` before filing. `setterAdminToken` is the same check of one repository, which guards a Sentry connection.
- `defaults.ts` decides whether Worker Proposal sync, the alert functions and Language security updates, which are on by default, are on for a repository, and who owns them (see [The state of a default function](#the-state-of-a-default-function)).
- A repository's `proposal`, `codeql`, `dependabot` and `language` sections hold an admin's choice: `{ setBy, setAt }` is on, `{ off: true, setBy, setAt }` is off. Worker Proposal sync files the Worker's versions (see [`src/proposal/`](../proposal/README.md)); `codeql` and `dependabot` file alert requests (see [`src/alerts/`](../alerts/README.md)). The `language` section stores the switch and owner; Language security updates files its requests from the version files (see [`src/languages/`](../languages/README.md)) and keeps its de-duplication records in the `language:*`, `language-request:*`, `language-owner:*`, `language-ended:*` and `language-owner-request:*` keys. Turning it off deletes those records, then writes the off section. Turning an alert function off deletes its alert records and its read record, then writes the off section. Saving an alert function on, a paused one resuming, and the install, repository added and `new_permissions_accepted` events write `start` for the read of the open alerts and set the installation object's alarm, which wakes the repositories' alert jobs (at most 40 each time); a pause gives a read in progress a new stamp, so that it writes nothing more. The job's existence check releases a read record (`release-alert-scan`) when GitHub says the repository or installation is gone. The filing jobs check the owner before filing.
- `updates.ts` is the model of Dependency updates, which is opt-in (see [Dependency updates](#dependency-updates)).
- `reach.ts` reads the installations and repositories the signed-in user reaches.
- `sentry-auth.ts` keeps the Sentry organizations connected through the public integration: their tokens, renewed when needed, and the project choices that use them.
- `removal.ts` deletes what an uninstall or a repository removal leaves behind.
- `budget.ts` bounds the calls of one request.
- `log.ts` writes the log lines.

Only settings, mappings (the authorizations), users' Notion and Sentry connections, the ids and logins of owners, pauses and the de-duplication records of the alert functions are stored. A repository's `sentry` section holds either the credentials of an internal integration or the names of a connected Sentry installation and project (see [`src/sentry/`](../sentry/README.md)); disconnecting deletes the section. GitHub user tokens are never stored.

## Keys

| Key | In the object of | Value |
|---|---|---|
| `repo:<repositoryId>` | the repository's installation | `{ fullName, sections: { retest?, filing?, notion?, proposal?, sentry?, codeql?, dependabot?, language?, 'language-upgrade'?, updates? } }` |
| `alert:<function>:<repositoryId>:<alert number>` | the repository's installation | a waiting alert with its fields, version (commit or `none`), time and, for one found by the read of the open alerts, `origin: 'read'`; a filed one with its version; or `dismissed` |
| `alert-request:<function>:<repositoryId>` | the repository's installation | the number of the request last written |
| `alert-scan:<function>:<repositoryId>` | the repository's installation | the read of the alerts already open: `start` (due now), `pending` (stamp and time of the last try, due again after an hour), `filing` or `done`; none means due. Deleted with the alert records on turn-off, repository removal and uninstall |
| `language:<repositoryId>:<language>:<release version>` | the repository's installation | `{ at }`: a security release raised for the repository, so that it is never raised twice |
| `language-request:<repositoryId>` | the repository's installation | the number of the Language security updates request last written |
| `language-owner:<repositoryId>:<language>:<release version>` | the repository's installation | `{ at }`: a security release raised in the owner action request, kept apart because the same release may need to appear in both requests |
| `language-ended:<repositoryId>:<language>:<line>` | the repository's installation | `{ at }`: an ended version line raised in the owner action request, once per line |
| `upgrade-raised:<repositoryId>:<language>:<target line>` | the repository's installation | `{ at, request, ends }`: a target raised for Language version upgrades, the number of its request, and the declared lines already ended then; it is raised again only for a declared line that ends later. Turning the function off and a removal delete these records |
| `language-owner-request:<repositoryId>` | the repository's installation | the number of the `Language security updates: owner action` request last written |
| `updates-filed:<repositoryId>` | the repository's installation | `{ at, number }`: when and as which Issue Plus last filed the Dependency updates request there |
| `sentry-auth:<Sentry installation id>` | the installation | organization slug, token, expiry, `connectedBy { id, login }`, time |
| `sentry-left:<Sentry installation id>` | the installation | a marker without credentials, only while its index entry could not be deleted |
| `installer` | the installation | `{ id, login }` of who installed the App |
| `owner:<repositoryId>` | the repository's installation | `{ id, login }` of who added the repository |
| `paused:<function>:<repositoryId>` | the repository's installation | the id of the owner found not to be admin; the function is one that is on by default, or `updates` |
| `mapping:<function>:<sourceRepositoryId>` | the source's installation | `function`, `source`, `target`, `setBy`, `setAt` |
| `link:<targetRepositoryId>:<function>:<sourceInstallationId>:<sourceRepositoryId>` | the target's installation, when it differs from the source's | the source's ids |

Keys use repository ids, so a rename keeps the setting. The Notion connections, the `notion` section and the page index are described in [`src/notion/`](../notion/README.md).

## Dependency updates

The `updates` section is the opt-in function's choice: `{ setBy, setAt }` is on and `{ off: true, setBy, setAt }` is off; no section is off. `gateLost: { missing, at }` may be added while on, to record that the test gate was found gone; the next save replaces the whole section, so it clears the field and the pause. `repositorySettings` reports `updates: { state, owner, choice, paused, gateLost }`: the owner is the admin who turned it on, and it is paused while `paused:updates:<repositoryId>` names that owner. The filing job (see [`src/updates/`](../updates/README.md)) writes the pause (`set-pause`) and `gateLost` (`updates-gate`, only while the section is on and its `setAt` is the one the job read, so that an admin's newer choice is never overwritten; `missing: null` removes the field), and the request record (`record-updates`, refused while the function is off). `updates-filed:<repositoryId>` is kept when the function is turned off, so that turning it off and on does not restart the 30 days; removing the repository or the installation deletes it.

Turning it on (`POST /settings/updates`) needs `added=yes` and checks the gate once, at that moment: the page budget cannot read `.nibfin/settings.json` for every listed repository. It makes at most 10 GitHub calls, of which 8 are the list calls of the admin check, one is the installation token (contents read, one repository) and one reads the settings file, and 2 object calls (read the `filing` section, write the section). Turning it off writes the off choice and needs neither the tick nor the gate.

The `'language-upgrade'` section is `{ setBy, setAt }` for notify and `{ off: true, setBy, setAt }` for off. Choosing automatic upgrades (`POST /settings/upgrades/auto`) writes `{ setBy, setAt, auto: true }` after the same tick and gate checks as above (the gate code is shared), and queues an upgrade check. `resolveState` ignores `auto`, so an automatic choice is on with owner `setBy`; saving notify writes a section without `auto`.

## The state of a default function

The first row that applies decides, for `proposal`, `codeql`, `dependabot`, `language` and `language-upgrade` (Language version upgrades, which has the same owner rules as Language security updates; see [`src/upgrades/`](../upgrades/README.md)):

| Known | State | Owner |
|---|---|---|
| Section `{ off: true, setBy, setAt }` | off | that admin's choice; no owner |
| Section `{ setBy, setAt }` | on | that admin |
| `owner:<repositoryId>` | on | that person |
| `installer` | on | that person |
| The repository belongs to a personal account | on | the account owner |
| None of these | waits for confirmation | none |

The personal account comes from `repository.owner` of a signed event, or from `account` in the signed-in user's installation list; no extra call is made. Only a user is recorded or taken as an owner, never a bot or an organization.

A recorded owner gives no access: it names the Assignee, and its admin permission is checked before each filing. An owner who is not admin, or whose permission read answers 404, gets a pause record. The page shows the pause while it names the current owner. It ends when an admin saves the function, or when the check passes at a later event.

## Links are claims

A link points back to a mapping so that removing the target can find it. It is written before the mapping, but it can outlive it: the mapping may have been deleted, or re-targeted while the old link's delete was lost. A removal therefore deletes a mapping elsewhere only while its stored target is still the one the link was written for, compared and deleted within one object call. A mapping that moved on is kept (`kept` in the log), and the stale link goes with the removal that read it.

## Removal

A removal deletes the owner and pause records of the removed repositories, and of a whole installation also `installer`. Removing a whole installation also deletes its Sentry index entries and then its Sentry connections; a connection whose entry could not be deleted goes anyway and leaves a `sentry-left` marker, which a redelivery continues from. Removing one repository deletes its section only. It deletes the alert records and the Language security updates records of the removed repositories, and asks the installation's language check job and upgrade check job to drop their queued checks (the job first asks the shared matching object to delete its pending entries and take them out of a running match; a job or matching object that cannot be reached fails the removal, to be redelivered), also of one whose entry is kept for its Notion section. It first reads what it has to delete in other installations and in Notion workspaces' page indexes, then deletes it there, and deletes the installation's own data last. A mapping or link whose other half could not be deleted stays, so that redelivering the event continues from there. When an object call fails, or more than 40 other installations, workspaces and Sentry installations together are involved, the webhook answers 500 and logs `installation-data-delete-failed` or `installation-data-delete-partial`.

## Request budget

A Workers Free invocation may make 50 subrequests. A page or save request makes at most 10 GitHub calls, each counted at four attempts, and 5 object calls: at most 45. A save sets two of the GitHub calls aside for the check after writing. A removal makes no GitHub or Notion call and at most 42 object calls. The page also lists the installation's Notion connections, with one more object call. With Sentry's public integration configured, the page lists the Sentry connections with one more object call. The routes that connect it make at most 8 GitHub calls, 4 object calls and 5 Sentry calls: at most 41. A token renewal runs in the object's own invocation. The Notion routes have their own budget (see `src/notion/README.md`). A list the budget cuts short grants nothing beyond what was read, and the page says so.
