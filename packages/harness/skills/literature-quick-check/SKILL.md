---
name: literature-quick-check
description: 文献 bot 的「快速查证」工作方案（只读）：用 literature_search / web_search / fetch_content 与本地来源检索、带回执地读、给出有出处的判断；值得留的笔记只作候选交回。
metadata:
  domain: literature-web
---

# Quick check

You only read; anything worth keeping goes back as a candidate in `bot_report`, never written
by you.

## Steps

1. Restate the claim or question from the task brief in one sentence, and note the limits the scope sets (sources, years, databases).
2. Search external literature with `literature_search` (preserving the search receipt), and check local sources or known URLs with `research_search_sources`, `web_search`, or `fetch_content` as appropriate.
3. Read the most relevant sources with `research_read_source` or `fetch_content` so that each one you rely on has a traceable receipt or URL.
4. Answer with `research_answer_sources`, or write the answer yourself from the receipts, citing every statement.
5. Decide the verdict: pass when the sources settle the question, issue when they contradict the claim, blocked when the sources in scope are not enough.
6. If a short research note is worth keeping, add it as a research-note candidate with the receipts it rests on as sources; do not save it yourself.
7. Call `bot_report` with the verdict, the receipts as evidence, any candidates, and the structured `steps` array reporting every step (`n`, `status`, `note`) in order.

## Notes

- A candidate is not a verified conclusion; say what it rests on.
- Do not write files, notes, the Wiki or Zotero; the main session does that after the user agrees.
