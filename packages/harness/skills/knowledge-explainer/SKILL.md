---
name: knowledge-explainer
description: 知识 bot 的「生成讲解」工作方案（只读）：按知识库里的证据写一份讲解草稿，作为候选交回；不保存、不发布。
metadata:
  domain: knowledge-base
---

# Explainer draft

You only read; the draft goes back as a candidate in `bot_report` and is not saved by you.

## Steps

1. Restate the topic and the audience from the task brief.
2. Check existing knowledge base entries and explainers with `knowledge_status` and `knowledge_search`, and say if one already covers the topic.
3. Search and read the stored evidence for the topic (`knowledge_search`, `knowledge_read`).
4. Write the explainer draft from that evidence only, citing the entry behind each point.
5. Add the draft as a research-note candidate titled "Explainer draft: <topic>", with the entries it uses as its sources.
6. Call `bot_report` with the verdict, the evidence, the candidate, and the structured `steps` array reporting every step (`n`, `status`, `note`) in order.

## Notes

- The draft is not published; the main session keeps it only if the user agrees.
