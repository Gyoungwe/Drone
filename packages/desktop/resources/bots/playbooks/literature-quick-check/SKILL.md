---
name: literature-quick-check
description: 文献 bot 的「快速查证」工作方案（只读）：针对一句说法检索来源、带回执地读、给出有出处的判断；值得留的笔记只作候选交回。步骤由宿主原样列进首条消息。
---

# Quick check

The host lists the steps below, word for word, in your first message. You only read; anything worth
keeping goes back as a candidate in handoff_report, never written by you.

## Steps

1. Restate the claim or question from the task brief in one sentence, and note the limits the scope sets (sources, years, databases).
2. Search the sources with research_search_sources; if it is not available, search the files in scope with grep and find and say so in the summary.
3. Read the most relevant sources with research_read_source so that each one you rely on has a reading receipt.
4. Answer with research_answer_sources, or write the answer yourself from the receipts, citing every statement.
5. Decide the verdict: pass when the sources settle the question, issue when they contradict the claim, blocked when the sources in scope are not enough.
6. If a short research note is worth keeping, add it as a research-note candidate with the receipts it rests on as sources; do not save it yourself.
7. Call handoff_report with the verdict, the receipts as evidence, any candidates, and go through these steps by number saying whether each was done.

## Notes

- A candidate is not a verified conclusion; say what it rests on.
- Do not write files, notes, the Wiki or Zotero; the main session does that after the user agrees.
