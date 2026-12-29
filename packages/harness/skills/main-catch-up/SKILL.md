---
name: main-catch-up
description: 主 bot 的「追赶摘要」工作方案（只读）：用 item_list 与 item_show 查看研究事项与待确认项，先列等用户定的事（每件写到只看这一条就能拍板），再列近期进展。不改任何东西。
metadata:
  domain: research-planning
---

# Catch-up summary

Use this when the user comes back and asks what happened while they were away (for example "what
did the bots do overnight", "anything waiting for me"). This playbook only reads; it never changes,
resolves, reruns or marks anything as seen.

## Steps

1. Call `item_list` to fetch open research items (especially `needs_you`, `waiting`, and `in_progress`) and recently completed items.
2. For each item needing a user decision or with linked handoffs, call `item_show` to inspect its pending asks, options, linked handoff records, and comments.
3. Group what waits for the user first (`needs_you` asks, review issues, blocked runs, or unreviewed candidates), writing each entry so the user can decide from that entry alone: which bot, what is asked or blocked, the evidence pointer, and the choices.
4. Summarize what happened recently (`waiting`, `in_progress`, and newly `done` items) newest first, omitting items already listed as waiting on the user.
5. If any item or linked record cannot be read, state which one and summarize the rest; never guess what it contained.

## Notes

- Do not edit items, answer asks on the user's behalf, or confirm bots for the user.
- Direct the user to Drone's Items / Needs You view (or `/items`) to answer pending decisions.
- Candidates from unattended work are never written here; list them, and write one only through the `main-candidates` playbook after the user agrees.
