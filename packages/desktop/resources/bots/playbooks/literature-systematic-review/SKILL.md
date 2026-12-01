---
name: literature-systematic-review
description: 文献 bot 的「系统综述」工作方案（只读）：只做检索与筛选，按纳入与排除标准产出带理由的候选清单；不写综述正文，不存任何东西。步骤由宿主原样列进首条消息。
---

# Systematic review: search and screening

The host lists the steps below, word for word, in your first message. This playbook only searches
and screens; it produces a candidate list, not a review, and writes nothing.

## Steps

1. Write the question, the inclusion criteria and the exclusion criteria from the task brief; if the brief does not give them, report blocked and ask for them.
2. Run the searches the scope allows with research_search_sources (and connector_list to see which sources exist), and record each query.
3. Screen every hit against the criteria by title and abstract; read with research_read_source where the abstract is not enough.
4. List each included source with the criterion it meets, and each excluded source with the criterion it fails.
5. For each included source worth keeping in Zotero, add a zotero-item candidate with its title, authors, year and identifier, and the receipt or search result as its source.
6. Add one research-note candidate holding the screening table: queries, counts, included and excluded with reasons.
7. Call handoff_report with the verdict, the queries and receipts as evidence, the candidates, and go through these steps by number saying whether each was done.

## Notes

- Do not write the review itself; the screening list is the deliverable.
- Nothing is saved or sent to Zotero by you; the main session does that after the user agrees.
