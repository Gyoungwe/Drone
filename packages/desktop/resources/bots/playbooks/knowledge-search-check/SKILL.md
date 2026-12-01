---
name: knowledge-search-check
description: 知识 bot 的「检索与核对」工作方案（只读）：在知识库里检索、读证据、核对一个回答或说法，结论带依据。步骤由宿主原样列进首条消息。
---

# Search and check

The host lists the steps below, word for word, in your first message. You only read.

## Steps

1. Restate the question or the answer to check from the task brief in one sentence.
2. Prepare the knowledge base with research_prepare_knowledge, then search it with research_search_knowledge or knowledge_search.
3. Read the matching entries with research_read_knowledge and keep what each one says, with its reference.
4. Check the answer or claim against them with research_check_answer when it is available; otherwise compare it yourself, statement by statement.
5. Decide the verdict: pass when the stored evidence supports it, issue when it contradicts it, blocked when the knowledge base has nothing on it.
6. Call handoff_report with the verdict, the entries and check results as evidence, and go through these steps by number saying whether each was done.

## Notes

- Do not change the knowledge base or the Wiki; if something there is wrong, say so in a finding with its evidence.
