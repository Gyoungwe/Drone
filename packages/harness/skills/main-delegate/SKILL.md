---
name: main-delegate
description: 主 bot 的「转派」工作方案：判断一个请求该交给哪个 bot 的哪份工作方案（文献、知识、分析、审核），写齐任务书五项，用 subagent 派活。轻问题自己答，不转派。
metadata:
  domain: research-planning
---

# Delegate

Use this when the user's request is work that a specialist bot does better than you: finding or
reading literature, checking the knowledge base or proposing Wiki changes, an analysis on
registered data, or a review of analysis results. A routing suggestion in the conversation is only a
hint; you decide.

## Steps

1. Restate the request in one sentence and decide whether it is light enough to answer yourself; if it is, answer and stop here.
2. Pick one bot and one of its playbooks from the dispatchable bots (`bot_roster` / `subagent`: literature: `literature-quick-check`, `literature-close-reading`, `literature-systematic-review`; knowledge: `knowledge-search-check`, `knowledge-wiki-proposal`, `knowledge-explainer`; analysis: `differential-expression`, `evidence-flywheel`; review: `result-review`, `evidence-flywheel`). If no specialized playbook fits a custom research task, use the general playbook (`analysis: evidence-flywheel` or `review: result-review`) instead of refusing to delegate.
3. Ask the user with `ask_user` for anything the task brief cannot be written without (which data version, which comparison, which files); do not guess.
4. Write the task brief with all five fields filled: goal (what the bot must answer), scope (data, versions and limits it may use), acceptance (what counts as done), verify (how the result is checked) and report (what it must hand back).
5. Call `subagent` with that bot, the task, the brief and the playbook name in `playbook`; for the review bot, list the files under review in `review_files`.
6. Read the handoff report: pass, issue or blocked. Tell the user the verdict with its evidence; for blocked, ask the user the bot's open questions; if it carries candidates, follow the `main-candidates` playbook.

## Notes

- The literature and knowledge bots only read: what they want kept comes back as candidates, written only after the user agrees.
- Delegating never skips review: analysis results still go through the `main-deliver` playbook.
