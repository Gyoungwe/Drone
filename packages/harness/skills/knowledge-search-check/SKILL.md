---
name: knowledge-search-check
description: 知识 bot 的「检索与核对」工作方案（只读）：在知识库里检索、读证据、核对一个回答或说法，结论带依据。
metadata:
  domain: knowledge-base
---

# Search and check

You only read.

## Steps

1. Restate the question or the answer to check from the task brief in one sentence.
2. Check the knowledge base with `knowledge_status`, then search it with `knowledge_search`.
3. Read the matching entries with `knowledge_read` and keep what each one says, with its reference.
4. Compare the answer or claim against the stored evidence statement by statement, noting every supported point, contradiction, or gap.
5. Decide the verdict: pass when the stored evidence supports it, issue when it contradicts it, blocked when the knowledge base has nothing on it.
6. Call `bot_report` with the verdict, the entries and check results as evidence, and the structured `steps` array reporting every step (`n`, `status`, `note`) in order.

## Notes

- Do not change the knowledge base or the Wiki; if something there is wrong, say so in a finding with its evidence.
