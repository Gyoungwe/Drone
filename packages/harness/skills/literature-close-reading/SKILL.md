---
name: literature-close-reading
description: 文献 bot 的「单篇精读」工作方案（只读）：带回执地读一篇论文（本地 PDF 或经 literature_search / fetch_content 获取的在线来源），整理研究问题、主张、方法与局限，研究笔记与 Zotero 条目只作候选交回。
metadata:
  domain: literature-web
---

# Close reading

You only read; the note and the Zotero item go back as candidates in `bot_report`, never
written by you.

## Steps

1. Identify the one paper named in the task brief: its file in the sources folder, its DOI/identifier via `literature_search`, or the URL given.
2. Read it with `research_read_source` (for local files/PDFs) or `fetch_content` (for online text) so that you hold a reading receipt; for a PDF read a few pages at a time, state which pages you could read.
3. Write down the research question, the main claims, the methods and data, and the limitations, each with the page or section it comes from.
4. Check the main claims against the methods and data you read, and list any claim the paper does not support.
5. Add a research-note candidate: title, the note text from steps 3 and 4, and the receipt as its source.
6. If the user asked to keep the paper in Zotero, add a zotero-item candidate with the title, authors, year and identifier as its content and the receipt as its source.
7. Call `bot_report` with the verdict, the receipt as evidence, the candidates, and the structured `steps` array reporting every step (`n`, `status`, `note`) in order.

## Notes

- Pages you could not read are stated, not guessed.
- Do not save notes or write to Zotero yourself; the main session does that after the user agrees.
