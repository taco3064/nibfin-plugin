# Spec updates

This directory keeps the single open "Spec updated" `request` of a repository for changes of the Notion page mapped to it (Proposal R13.5, R8.13). `src/routes/notion.ts` (the operator's connection) and the filing job in `src/notion/` (saved mappings) call it. The rules come from `src/gate/proposal.ts` in taco3064/nibfin-e2e at commit `39f3cdde49963f1ac0fcad879abe02b66c21686f`, written through `src/filing/`.

- Without an open request, a new one titled "Spec updated" is filed with the `request` label and the assignee. Its body records the earliest and latest event times, and as the previous handled update the latest event time of the most recently updated closed request, or `none recorded`.
- A request titled "Proposal updated", the title used before, counts as well. With an open one under either title (the lowest number), each event adds one comment and widens the earliest and latest times in the body. The title and the rest of the body are kept. A new request is filed if it was closed meanwhile.
- Each event lists what changed: the rule ids (`R<section>.<number>`) that changed blocks start with, otherwise the headings of their sections, and the blocks that gave neither. The page id and changed block ids follow. The operator's route lists only the ids. Text from Notion is only ever inside a code fence, and cannot open an HTML comment.
- Each event's writes carry the hidden marker `<!-- nibfin-plus:notion-event <event id> -->`, so a second delivery of the same event adds no comment or Issue.
- The hidden state markers are the ones nibfin-e2e reads, so their text does not change.
- Every write is read back. A wrong title or state, or a missing label or assignee, is `failed`.

Two events handled at the same time with no open request can each file one.
