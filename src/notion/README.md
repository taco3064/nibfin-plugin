# Spec sync

This directory keeps a repository in step with a Notion page (Proposal R13.5, R13.10). An admin of at least one repository of an installation connects their own Notion with OAuth, and an admin of a repository maps to it one page their connection can read. When the page changes, the filing job opens or updates the repository's "Spec updated" `request` (see `src/proposal/`), assigned to the admin who set the mapping.

The routes are `src/routes/notion-oauth.ts` (connect), `src/routes/settings.ts` (save, delete, revoke) and `src/routes/notion-events.ts` (the public connection's webhook).

- Only the user who made a connection can revoke it. Revoking deletes it, the mappings that use it and their index entries. Any admin of a repository can delete its mapping, whoever set it; the connection stays.
- A connection removed inside Notion is deleted when it is next used: a 401 followed by a refused token refresh.
- A page is read only with the connection of the admin who set that mapping. When that admin is no longer admin of the repository, nothing is filed and the mapping stays.

## Keys

| Key | Object | Value |
|---|---|---|
| `notion-auth:<workspaceId>:<botId>:<githubUserId>` | the installation's `PlusInstallation` | workspace, bot, tokens, `authorizedBy`, `authorizedAt` |
| `repo:<repositoryId>`, `sections.notion` | the installation's `PlusInstallation` | `workspaceId`, `botId`, `pageId`, `setBy`, `setAt` |
| `page:<pageId>:<installationId>:<repositoryId>` | the workspace's `NotionWorkspace` | the two ids |
| `pending:<eventId>` | the workspace's `NotionWorkspace` | ids and times of an event not yet handed to every mapping |

## Filing

The same job also files a Worker Proposal version, handed to it by the GitHub webhook (`src/routes/github.ts`), one job for each repository, project and version. Its `read` step takes at most 2 object calls and 2 GitHub calls: it checks that Worker Proposal sync is on for the repository (`proposal-sync-off`) and that its owner is still admin of it (`proposal-sync-inactive`, which also records a pause; a passing check ends one). The new request is assigned to the owner. Its `file` step is the same.

For a page event:

The workspace object hands an event to one `SpecSyncJob` for each entry of its page, at most 40 in one alarm. A job runs one persisted step per alarm, at most 5 tries a step:

1. `read`: `notion-target` checks that the repository's section still names the workspace and page and that its setter owns the connection; the setter's admin permission is checked; the changed blocks are read, with at most 6 Notion calls. A block that cannot be read is listed by its id.
2. `file`: the request is written through a journaled client, in as many steps as its GitHub calls need.

A job that ends or gives up (`spec-sync-given-up`) keeps nothing. A stale index entry files nothing and costs one object call per event.

## The index invariant

A section that names a page has that page's entry. A job never drops an entry outside a revocation, since a missing section may be a save that is not finished. Two rules keep the invariant when requests run at the same time:

- A save writes its entry, then its section, then its entry again. The section is written only while the setter's connection exists.
- Every path that drops an entry (deleting a mapping, replacing a page, revoking) then reads the sections of the repositories concerned and writes back each dropped entry a section still names.

Removal does not read again: a section of a removed repository or installation cannot file, and a redelivery deletes it. One window remains: a dropping path that crashes between its drop and its read, while the same repository and page are being saved, can leave a mapping without an entry. Its events are then not filed until it is saved again.

## Subrequest budget

A Workers Free invocation may make 50 subrequests. A GitHub call counts as four, a Notion or Durable Object call as one.

| Invocation | Worst case |
|---|---|
| `POST /notion/events` | 1 |
| Workspace alarm | 40 |
| Job `read` step | 20 |
| Job `file` step | 36 |
| `POST /settings/notion` | 43 |
| `POST /settings/notion/delete` | 36 |
| `POST /settings/notion/revoke` | 38 |
| Connect callback | 34 |
