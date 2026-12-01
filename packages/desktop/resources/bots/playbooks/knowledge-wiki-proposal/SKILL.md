---
name: knowledge-wiki-proposal
description: 知识 bot 的「Wiki 修改建议」工作方案（只读）：读现有 Wiki 与证据，写出逐条修改建议作为候选交回；主会话经用户同意后提交进待审。步骤由宿主原样列进首条消息。
---

# Wiki change proposal

The host lists the steps below, word for word, in your first message. You only read; each change goes
back as a wiki-update candidate in handoff_report, never written by you.

## Steps

1. Name the Wiki page or topic from the task brief and read its current text.
2. Check research_wiki_review_status so that you do not propose a change that is already waiting for review.
3. Search and read the stored evidence the change would rest on (research_search_knowledge, research_read_knowledge).
4. Write each change as one wiki-update candidate: the page as its target, the replacement or added text as its content, and the evidence it rests on as its sources.
5. Leave out any change you cannot support with stored evidence, and say why in the summary.
6. Call handoff_report with the verdict, the evidence, the candidates, and go through these steps by number saying whether each was done.

## Notes

- A wiki-update candidate becomes a pending proposal only after the user agrees in the main session; it is never applied directly.
