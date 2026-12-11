# Spec updates

This directory keeps the single open "Spec updated" `request` of a repository for changes of its spec, from the Notion page mapped to it or from the Worker Proposal (Proposal R13.5, R8.13). Both sources share the request. `src/routes/notion.ts` (the operator's connection) and the filing job in `src/notion/` (saved mappings and Worker versions) call it. `payload.ts` checks the payload of a Worker version. The rules come from `src/gate/proposal.ts` in taco3064/nibfin-e2e at commit `39f3cdde49963f1ac0fcad879abe02b66c21686f`, written through `src/filing/`.

- Without an open request, a new one titled "Spec updated" is filed with the `request` label and the assignee. Its body records the earliest and latest event times, and as the previous handled update the latest event time of the most recently updated closed request, or `none recorded`.
- A request titled "Proposal updated", the title used before, counts as well. With an open one under either title (the lowest number), each event adds one comment and widens the earliest and latest times in the body. The title and the rest of the body are kept. A new request is filed if it was closed meanwhile.
- Each Notion event lists what changed: the rule ids (`R<section>.<number>`) that changed blocks start with, otherwise the headings of their sections, and the blocks that gave neither. The page id and changed block ids follow. The operator's route lists only the ids. Text from Notion is only ever inside a code fence, and cannot open an HTML comment.
- Each Worker version lists the project name and id, the previous and new version, the added, changed and deleted rule ids, and points to the Nibfin MCP version diff between the two versions. Ids that are not rule ids are only counted. It says when content without rule ids changed and when the lists were cut. A new request's introduction points to that diff, not to Notion's history. Text from the payload is only ever inside a code fence, and cannot open an HTML comment.
- Each event's writes carry a hidden marker, `<!-- nibfin-plus:notion-event <event id> -->` or `<!-- nibfin-plus:proposal-version <project id> <version> -->`, so a second delivery of the same event adds no comment or Issue.
- The event time of a Worker version is when it was received. A second delivery keeps the time the first write recorded, so it does not widen the times.
- The hidden state markers are the ones nibfin-e2e reads, so their text does not change.
- Every write is read back. A wrong title or state, or a missing label or assignee, is `failed`.

Two events handled at the same time with no open request can each file one.
