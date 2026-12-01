---
name: main-catch-up
description: 主 bot 的「追赶摘要」工作方案（只读）：读分派器的记录与交接记录，先列等用户定的事（每件写到只看这一条就能拍板），再列发生过的事。不改任何东西。
---

# Catch-up summary

Use this when the user comes back and asks what happened while they were away (for example "what
did the bots do overnight", "anything waiting for me"). This playbook only reads; it never changes,
resolves, reruns or marks anything as seen.

## Steps

1. Read the dispatch record and the handoff records at the locations given under "Bot work records" in your role; use only the read tool.
2. Collect what waits for the user: tasks waiting for confirmation, tasks whose report verdict is issue, tasks whose verdict is blocked with open questions, and reports carrying candidates the user has not adopted or declined, unless they are marked resolved.
3. Collect what happened since the user last looked (the record's seenAt time): completed, failed, skipped, rejected, missed and interrupted events, leaving out the tasks already listed as waiting.
4. For each waiting item, open its handoff record if it has one and write one entry the user can decide on from that entry alone: which bot, which task, what went wrong or what is asked, the evidence pointer, and the choices.
5. Write the summary in two parts, waiting first and then what happened, newest first; for a skipped routine, give the recorded reason and, when a decision score and threshold are recorded, both numbers.
6. If a record cannot be read, say which one and summarize the rest; never guess what it contained.

## Notes

- Do not edit the records, start or stop work, or confirm bots on the user's behalf.
- The user resolves waiting items in Drone's Bot pages; tell them where, do not do it for them.
- Candidates from unattended work are never written here; list them, and write one only through the main-candidates playbook after the user agrees.
