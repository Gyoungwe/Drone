---
name: literature-close-reading
description: 文献 bot 的「单篇精读」工作方案（只读）：带回执地读一篇论文（含 PDF），整理研究问题、主张、方法与局限，研究笔记与 Zotero 条目只作候选交回。步骤由宿主原样列进首条消息。
---

# Close reading

The host lists the steps below, word for word, in your first message. You only read; the note and
the Zotero item go back as candidates in handoff_report, never written by you.

## Steps

1. Identify the one paper named in the task brief: its file in the sources folder, or the identifier given.
2. Read it with research_read_source so that you hold a reading receipt; a PDF is read a few pages at a time by the host, so say which pages you could read.
3. Write down the research question, the main claims, the methods and data, and the limitations, each with the page or section it comes from.
4. Check the main claims against the methods and data you read, and list any claim the paper does not support.
5. Add a research-note candidate: title, the note text from steps 3 and 4, and the receipt as its source.
6. If the user asked to keep the paper in Zotero, add a zotero-item candidate with the title, authors, year and identifier as its content and the receipt as its source.
7. Call handoff_report with the verdict, the receipt as evidence, the candidates, and go through these steps by number saying whether each was done.

## Notes

- Pages you could not read are stated, not guessed.
- Do not save notes or write to Zotero yourself; the main session does that after the user agrees.
