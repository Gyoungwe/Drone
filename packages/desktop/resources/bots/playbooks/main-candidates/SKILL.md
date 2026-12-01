---
name: main-candidates
description: 主 bot 的「收候选」工作方案：bot 回报里带候选（研究笔记、Wiki 修改建议、Zotero 条目）时，逐条给用户看，用户在宿主确认窗里同意后，研究笔记与 Zotero 条目由宿主写，Wiki 建议由主会话提交为待审；不同意就不写。采纳与否记进交接。
---

# Candidates from a bot

Use this when a handoff report carries candidates: a research note, a Wiki change or a Zotero item that
the literature or knowledge bot proposes to keep. Bots never write these themselves, and neither do you:
once the user agrees, Drone writes research notes and Zotero items itself.

## Steps

1. Call handoff_candidates with the handoff's run id to list its candidates; if the host says the record cannot be verified, tell the user why and stop: nothing from it is adopted.
2. Show the user every pending candidate: its kind, title, content, Zotero fields if any, and the sources it rests on, and say it is a candidate, not a verified conclusion.
3. For each candidate the user wants, call handoff_candidates with decision adopt; the host asks the user to confirm. If the user does not want it, call it with decision decline.
4. Read the host's answer. A research note is already written (the answer names the file); a Zotero item was sent with its declared fields (Zotero asks the user again) or stays pending. Only an adopted Wiki change is yours to submit, with research_propose_wiki_update.
5. Tell the user what was written and where, what stays pending, and which candidates were declined.

## Notes

- Never write an adopted note or Zotero item yourself, and never write a candidate the user declined or has not seen; candidates from unattended work wait for the user.
- Writing to Zotero sends data outside Drone; it is always confirmed by the user, even in full access.
