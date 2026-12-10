import type { SubagentRunData } from "./subagent";
import {
	asRecord,
	briefProjection,
	nonEmpty,
	type RecordValue,
	redactText,
	reviewFiles,
	stringArray,
} from "./subagent-activity-values";
import { projectSubagentRun } from "./subagent-run-projection";

export type { SubagentActivityEvent } from "./subagent-activity-values";

export interface SubagentLaunchInput {
	agent: string;
	task?: string;
	brief?: Record<string, unknown>;
	reviewFiles?: string[];
	playbook?: string;
	cwd?: string;
	required_tools?: string[];
}

function agentOf(record: RecordValue): string | undefined {
	return nonEmpty(record.bot) ?? nonEmpty(record.agent);
}

function pushRun(runs: SubagentRunData[], value: unknown, fallbackAgent?: string, root?: RecordValue): void {
	const run = projectSubagentRun(value, fallbackAgent, root);
	if (run) runs.push(run);
}

export function normalizeSubagentLaunchInputs(args: unknown): SubagentLaunchInput[] {
	const raw = asRecord(args);
	if (!raw || raw.action != null) return [];
	const candidates: SubagentLaunchInput[] = [];
	const append = (value: unknown) => {
		const item = asRecord(value);
		if (!item) return;
		const agent = agentOf(item);
		if (!agent) return;
		const brief = briefProjection(item.brief ?? raw.brief);
		const task =
			nonEmpty(item.task) ??
			nonEmpty(asRecord(item.brief)?.goal) ??
			nonEmpty(item.playbook) ??
			nonEmpty(raw.task);
		const requiredTools = stringArray(item.required_tools ?? raw.required_tools);
		candidates.push({
			agent,
			...(task ? { task } : {}),
			...(brief ? { brief } : {}),
			...(reviewFiles(item.review_files ?? item.reviewFiles ?? raw.review_files)
				? { reviewFiles: reviewFiles(item.review_files ?? item.reviewFiles ?? raw.review_files) }
				: {}),
			...(nonEmpty(item.playbook) ? { playbook: nonEmpty(item.playbook) } : {}),
			...(nonEmpty(item.cwd ?? raw.cwd) ? { cwd: nonEmpty(item.cwd ?? raw.cwd) } : {}),
			...(requiredTools ? { required_tools: requiredTools } : {}),
		});
	};
	if (agentOf(raw)) append(raw);
	for (const entry of [raw.tasks, raw.chain]) {
		if (Array.isArray(entry)) entry.forEach(append);
	}
	return candidates;
}

function resultText(value: RecordValue): string | undefined {
	const direct = nonEmpty(value.text);
	if (direct) return redactText(direct);
	if (!Array.isArray(value.content)) return undefined;
	const text = value.content
		.flatMap((item) => {
			const block = asRecord(item);
			return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
		})
		.join("\n");
	return nonEmpty(redactText(text));
}

function summaryForRun(text: string, run: SubagentRunData): string | undefined {
	const line = text
		.split(/\r?\n/u)
		.find(
			(entry) =>
				entry.includes(run.runId ?? "\u0000") || (entry.includes(run.agent) && /^\s*\[/u.test(entry)),
		);
	if (!line) return undefined;
	return nonEmpty(line.replace(/^\s*\[[^\]]+\]\s*/u, ""));
}

export function extractSubagentRuns(details: unknown): SubagentRunData[] | null {
	const wrapper = asRecord(details);
	if (!wrapper) return null;
	const root = asRecord(wrapper.details) ?? wrapper;
	const outerText = wrapper.details ? resultText(wrapper) : undefined;
	const runs: SubagentRunData[] = [];
	const artifacts = asRecord(root.artifacts);
	const rootArtifactsDir = nonEmpty(artifacts?.dir);
	for (const key of ["runs", "results"]) {
		const list = root[key];
		if (Array.isArray(list))
			list.forEach((item) => {
				pushRun(runs, item, undefined, root);
			});
	}
	if (Array.isArray(root.completions)) {
		for (const completion of root.completions) {
			const record = asRecord(completion);
			if (Array.isArray(record?.results)) {
				record.results.forEach((item) => {
					pushRun(runs, item, nonEmpty(record?.agent), root);
				});
			}
		}
	}
	if (
		runs.length === 0 &&
		(nonEmpty(root.runId) || nonEmpty(root.to) || agentOf(root) || root.activity || root.currentAction)
	)
		pushRun(runs, root, undefined, root);
	if (rootArtifactsDir)
		runs.forEach((run) => {
			run.artifactsDir ??= rootArtifactsDir;
		});
	const unique = new Map<string, SubagentRunData>();
	for (const [index, run] of runs.entries()) {
		const key = run.runId ? `run:${run.runId}` : `position:${index}:${run.agent}:${run.task ?? ""}`;
		const previous = unique.get(key);
		unique.set(key, previous ? { ...previous, ...run } : run);
	}
	const output = [...unique.values()];
	if (outerText) {
		if (output.length === 1 && output[0] && !output[0].summary) {
			output[0] = { ...output[0], summary: summaryForRun(outerText, output[0]) ?? outerText };
		} else {
			for (let index = 0; index < output.length; index += 1) {
				const run = output[index];
				const summary = run && !run.summary ? summaryForRun(outerText, run) : undefined;
				if (run && summary) output[index] = { ...run, summary };
			}
		}
	}
	return output.length ? output : null;
}
