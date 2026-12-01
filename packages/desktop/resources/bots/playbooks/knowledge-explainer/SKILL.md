---
name: knowledge-explainer
description: 知识 bot 的「生成讲解」工作方案（只读）：按知识库里的证据写一份讲解草稿，作为候选交回；不保存、不发布。步骤由宿主原样列进首条消息。
---

# Explainer draft

The host lists the steps below, word for word, in your first message. You only read; the draft goes
back as a candidate in handoff_report and is not saved by you.

## Steps

1. Restate the topic and the audience from the task brief.
2. Look for existing explainers with research_search_explainers, and say if one already covers the topic.
3. Search and read the stored evidence for the topic (research_search_knowledge, research_read_knowledge).
4. Write the explainer draft from that evidence only, citing the entry behind each point.
5. Add the draft as a research-note candidate titled "Explainer draft: <topic>", with the entries it uses as its sources.
6. Call handoff_report with the verdict, the evidence, the candidate, and go through these steps by number saying whether each was done.

## Notes

- The draft is not published; the main session keeps it only if the user agrees.
