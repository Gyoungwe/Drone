import type {
	DeliverableReviewFinding,
	DeliverableReviewSnapshot,
	ReviewerProviderSelection,
} from "@gyoungwe/plugin-api/knowledge";
import { describe, expect, it, vi } from "vitest";
import {
	type BackgroundReviewerFactory,
	DeliverableReviewerService,
	isDeliverableWriter,
} from "./deliverable-reviewer";

const waitForReview = () => new Promise((resolve) => setTimeout(resolve, 30));

const syntheticReviewerFactory: BackgroundReviewerFactory = (options) => {
	const findingsBySession = new Map<string, DeliverableReviewFinding[]>();
	let disposed = false;
	return {
		schedule(request) {
			if (disposed) return;
			void (async () => {
				let findings: DeliverableReviewFinding[] = [];
				if (await options.useModel?.()) {
					const providers = (await options.getProviders?.()) ?? [];
					const chosen = providers.find((item) => item.provider !== request.mainProvider) ?? providers[0];
					if (chosen && options.modelReview) {
						const selection: ReviewerProviderSelection = {
							provider: chosen.provider,
							model: chosen.model,
							independent: chosen.provider !== request.mainProvider,
						};
						findings = [...(await options.modelReview(request.snapshot, selection))];
					}
				}
				if (disposed) return;
				findingsBySession.set(request.sessionId, findings);
				options.onResult?.(request.sessionId, { contentHash: "synthetic-hash", findings }, request.trigger);
			})();
		},
		getCached: () => undefined,
		getFindings: (sessionId) => findingsBySession.get(sessionId) ?? [],
		clearSession: (sessionId) => {
			findingsBySession.delete(sessionId);
		},
		dispose: () => {
			disposed = true;
			findingsBySession.clear();
		},
	};
};

function toolEvent(type: "tool_execution_start" | "tool_execution_end", toolName: string) {
	return type === "tool_execution_start"
		? ({ type, toolName, toolCallId: `${toolName}-1`, args: { path: "out.md" } } as never)
		: ({
				type,
				toolName,
				toolCallId: `${toolName}-1`,
				isError: false,
				result: { path: "out.md" },
			} as never);
}

describe("DeliverableReviewerService", () => {
	it("cancels a deferred review when its session is replaced", async () => {
		const getCwd = vi.fn(() => undefined);
		const onResult = vi.fn();
		const service = new DeliverableReviewerService({
			reviewerFactory: syntheticReviewerFactory,
			getCwd,
			onResult,
		});
		service.schedule({ sessionId: "old", snapshot: { body: "old" }, trigger: "publication-projection" });
		service.clearSession("old");
		await waitForReview();
		expect(getCwd).not.toHaveBeenCalled();
		expect(onResult).not.toHaveBeenCalled();
		service.dispose();
	});

	it("只对白名单写入工具触发，归档/下载类工具不触发", () => {
		const scheduled: unknown[] = [];
		const service = new DeliverableReviewerService({
			reviewerFactory: syntheticReviewerFactory,
			getCwd: () => undefined,
			onSchedule: (request) => scheduled.push(request),
			onResult: () => {},
		});

		service.observe("s1", toolEvent("tool_execution_start", "research_archive_source"));
		service.observe("s1", toolEvent("tool_execution_end", "research_archive_source"));
		service.observe("s1", toolEvent("tool_execution_start", "write"));
		service.observe("s1", toolEvent("tool_execution_end", "write"));

		expect(scheduled).toHaveLength(1);
		expect((scheduled[0] as { trigger: string }).trigger).toBe("deliverable-write");
		expect(isDeliverableWriter("research_archive_source")).toBe(false);
		expect(isDeliverableWriter("write")).toBe(true);
		service.dispose();
	});

	it("开启模型审稿时选择不同 provider，关闭时不调用模型", async () => {
		const modelReview = vi.fn(
			(
				_snapshot: DeliverableReviewSnapshot,
				_selection: ReviewerProviderSelection,
			): DeliverableReviewFinding[] => [],
		);
		const enabled = new DeliverableReviewerService({
			reviewerFactory: syntheticReviewerFactory,
			getCwd: () => undefined,
			getProviders: () => [{ provider: "reviewer", model: "review-model" }],
			getMainProvider: () => "main",
			useModel: () => true,
			modelReview,
			onResult: () => {},
		});
		enabled.schedule({
			sessionId: "s-enabled",
			snapshot: { body: "报告" },
			trigger: "publication-projection",
		});
		await waitForReview();
		expect(modelReview).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ provider: "reviewer", independent: true }),
		);
		enabled.dispose();

		const disabledModelReview = vi.fn(
			(
				_snapshot: DeliverableReviewSnapshot,
				_selection: ReviewerProviderSelection,
			): DeliverableReviewFinding[] => [],
		);
		const disabled = new DeliverableReviewerService({
			reviewerFactory: syntheticReviewerFactory,
			getCwd: () => undefined,
			getProviders: () => [{ provider: "reviewer", model: "review-model" }],
			getMainProvider: () => "main",
			useModel: () => false,
			modelReview: disabledModelReview,
			onResult: () => {},
		});
		disabled.schedule({
			sessionId: "s-disabled",
			snapshot: { body: "报告" },
			trigger: "publication-projection",
		});
		await waitForReview();
		expect(disabledModelReview).not.toHaveBeenCalled();
		disabled.dispose();
	});
});
