---
name: main-candidates
description: 主 bot 的「收候选」工作方案：bot 回报里带候选（研究笔记、Wiki 修改建议、Zotero 条目）时，逐条给用户看，用户同意才在主会话里写，走现有的确认与写入保护；不同意就不写。采纳与否记进交接。
---

# Candidates from a bot

Use this when a handoff report carries candidates: a research note, a Wiki change or a Zotero item that
the literature or knowledge bot proposes to keep. Bots never write these themselves; you write them here,
and only after the user agrees.

## Steps

1. Call handoff_candidates with the handoff's run id to list its candidates; if the host says the record cannot be verified, tell the user why and stop: nothing from it is adopted.
2. Show the user every pending candidate: its kind, title, content and the sources it rests on, and say it is a candidate, not a verified conclusion.
3. For each candidate the user wants, call handoff_candidates with decision adopt; the host asks the user to confirm. If the user does not want it, call it with decision decline.
4. Only for an adopted candidate, write it with the tool the host names in its answer: a research note with research_deposit_research_note after reading its sources again, or as a Markdown file with write when that tool is missing; a Wiki change with research_propose_wiki_update; a Zotero item with research_zotero_save.
5. Tell the user what was written and where, and which candidates were declined.

## Notes

- Never write a candidate the user declined or has not seen; candidates from unattended work wait for the user.
- Writing to Zotero sends data outside Drone; it is always confirmed by the user, even in full access.
