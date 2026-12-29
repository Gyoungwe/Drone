---
name: knowledge-wiki-proposal
description: 知识 bot 的「Wiki 修改建议」工作方案（只读）：读现有 Wiki 与证据，写出逐条修改建议作为候选交回；主会话经用户同意后提交进待审。
metadata:
  domain: knowledge-base
---

# Wiki change proposal

You only read; each change goes back as a wiki-update candidate in `bot_report`, never written
by you.

## Steps

1. Name the Wiki page or topic from the task brief and read its current text with `knowledge_read`.
2. Check current vault/wiki status with `knowledge_status` and `knowledge_search` so that you do not duplicate an existing entry or pending change.
3. Search and read the stored evidence the change would rest on (`knowledge_search`, `knowledge_read`).
4. Write each change as one wiki-update candidate: the page as its target, the replacement or added text as its content, and the evidence it rests on as its sources.
5. Leave out any change you cannot support with stored evidence, and say why in the summary.
6. Call `bot_report` with the verdict, the evidence, the candidates, and the structured `steps` array reporting every step (`n`, `status`, `note`) in order.

## Notes

- A wiki-update candidate becomes a pending proposal only after the user agrees in the main session; it is never applied directly.
