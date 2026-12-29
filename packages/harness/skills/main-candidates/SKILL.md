---
name: main-candidates
description: 主 bot 的「收候选」工作方案：bot 回报里带候选（研究笔记、Wiki 修改建议、Zotero 条目）时，逐条给用户看，用户在确认窗里同意后由对应采纳器写入或提交待审；不同意就不写。采纳与否记进交接。
metadata:
  domain: knowledge-base
---

# Candidates from a bot

Use this when a handoff report carries candidates: a research note, a Wiki change or a Zotero item
that the literature or knowledge bot proposes to keep. Bots never write these themselves, and
neither do you: once the user agrees, `handoff_candidates` triggers the owner adapter to write or
submit them.

## Steps

1. Call `handoff_candidates` with the handoff's id to list its candidates; if the record cannot be verified, tell the user why and stop: nothing from it is adopted.
2. Show the user every pending candidate: its kind, title, content, Zotero fields if any, and the sources it rests on, and say it is a candidate, not a verified conclusion.
3. For each candidate the user wants, call `handoff_candidates` with decision adopt; the user confirms before adoption runs. If the user does not want it, call it with decision reject.
4. Read the result: a research note is written by the note adapter, a Zotero item is sent via the Zotero adapter (confirmed by the user), and a Wiki change is submitted with `knowledge_wiki`.
5. Tell the user what was written and where, what stays pending, and which candidates were rejected.

## Notes

- Never write an adopted note or Zotero item yourself, and never write a candidate the user rejected or has not seen; candidates from unattended work wait for the user.
- Writing to Zotero sends data outside Drone; it is always confirmed by the user, even in full access.
