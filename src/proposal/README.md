# Proposal updates

This directory keeps the single open "Proposal updated" `request` for changes of the Nibfin Proposal page (Proposal R8.13, R13.5). The route in `src/routes/notion.ts` decides which Notion events reach it. The rules are those of `src/gate/proposal.ts` in taco3064/nibfin-e2e at commit `39f3cdde49963f1ac0fcad879abe02b66c21686f`, written through `src/filing/`.

- Without an open request with the title, a new one is filed with the `request` label and the assignee. Its body records the earliest and latest event times, and as the previous handled update the latest event time of the most recently updated closed "Proposal updated" request, or `none recorded`.
- With an open one (the lowest number), each event adds one comment and widens the earliest and latest times in the body. The rest of the body is kept. A new request is filed if it was closed meanwhile.
- Each event's writes carry the hidden marker `<!-- nibfin-plus:notion-event <event id> -->`, so a second delivery of the same event adds no comment or Issue.
- The hidden state markers and the title are the ones nibfin-e2e uses, so requests either side wrote are read and updated alike.
- Every write is read back. A wrong title or state, or a missing label or assignee, is `failed`.

Two events handled at the same time with no open request can each file one.
