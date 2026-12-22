import { containerSandboxPort } from "./compute/container-sandbox/port";
import { makeComputeRerunTool } from "./extensions/compute-rerun-tool";
import { makeSandboxRunTool } from "./extensions/sandbox-run-tool";
import { canonicalProjectId } from "./project-id";
import type { ComputeService } from "./services/compute";
import type { ComputeHostAdapter } from "./services/compute-adapter";
import { computeInquiryMetadata, type InquiryLocalExecutionEvent } from "./services/inquiry-events";
import { LocalExecutionRecorder } from "./services/local-execution";
import type { SessionService } from "./session-service";

interface InquiryHostCompositionOptions {
	readonly computeAgentDir?: string;
	readonly inquiryProjectId?: string;
	readonly defaultCwd?: string;
}

type InquiryHostSessionSource = Pick<SessionService, "onEvent" | "registry" | "harness">;

export function attachInquiryHostComposition(
	sessions: InquiryHostSessionSource,
	compute: ComputeService,
	computeAdapter: ComputeHostAdapter,
	options: InquiryHostCompositionOptions,
	defaultProjectId: string,
): () => void {
	const detachHostEvents = attachInquiryHostEvents(sessions, compute, options, defaultProjectId);
	sessions.harness.setTools([
		makeComputeRerunTool(compute, computeAdapter),
		makeSandboxRunTool(containerSandboxPort()),
	]);
	return () => {
		sessions.harness.setTools([]);
		detachHostEvents();
	};
}

function attachInquiryHostEvents(
	sessions: InquiryHostSessionSource,
	compute: ComputeService,
	options: InquiryHostCompositionOptions,
	_defaultProjectId: string,
): () => void {
	let detached = false;
	const detachCompute = compute.onEvent((event) => {
		if (event.type === "cleanup") return;
		const inquiryEvent = { ...event, type: event.type };
		void compute
			.getJob(event.jobId)
			.then((job) => {
				if (detached) return;
				const sessionId =
					(job && "sessionId" in job && typeof job.sessionId === "string" ? job.sessionId : undefined) ??
					("sessionId" in event && typeof event.sessionId === "string" ? event.sessionId : undefined);
				const rawProject =
					(typeof job?.spec.workDir === "string" && job.spec.workDir.trim() ? job.spec.workDir : undefined) ??
					(sessionId ? sessions.registry.get(sessionId)?.cwd : undefined) ??
					(options.inquiryProjectId?.trim() ? options.inquiryProjectId : undefined);
				const projectId = rawProject ? canonicalProjectId(rawProject) : "";
				sessions.harness.hostEvents.publish("inquiry.compute", {
					...inquiryEvent,
					projectId,
					...(job ? computeInquiryMetadata(job) : {}),
				});
			})
			.catch(() => {
				if (detached) return;
				const sessionId =
					"sessionId" in event && typeof event.sessionId === "string" ? event.sessionId : undefined;
				const rawProject =
					(sessionId ? sessions.registry.get(sessionId)?.cwd : undefined) ??
					(options.inquiryProjectId?.trim() ? options.inquiryProjectId : undefined);
				sessions.harness.hostEvents.publish("inquiry.compute", {
					...inquiryEvent,
					projectId: rawProject ? canonicalProjectId(rawProject) : "",
				});
			});
	});
	const detachTask = sessions.onEvent((sessionId, event) => {
		const value = event as unknown as { type?: string; willRetry?: boolean };
		if (value.type !== "agent_end") return;
		sessions.harness.hostEvents.publish("inquiry.task-terminal", {
			id: `session:${sessionId}:${Date.now()}`,
			taskId: sessionId,
			status: value.willRetry ? "partial" : "succeeded",
			at: Date.now(),
			projectId: canonicalProjectId(
				sessions.registry.get(sessionId)?.cwd ??
					options.inquiryProjectId ??
					options.defaultCwd ??
					process.cwd(),
			),
			sessionId,
		});
	});
	return () => {
		detached = true;
		detachCompute();
		detachTask();
	};
}

export function attachLocalExecutionRecorder(
	sessions: Pick<SessionService, "onEvent" | "registry">,
	options: InquiryHostCompositionOptions,
	publish: (event: InquiryLocalExecutionEvent) => void,
	registerDisposable: (dispose: () => void) => void,
): LocalExecutionRecorder {
	const recorder = new LocalExecutionRecorder({
		getCwd: (sessionId) => sessions.registry.get(sessionId)?.cwd,
		getProjectId: (sessionId) =>
			canonicalProjectId(
				sessions.registry.get(sessionId)?.cwd ??
					options.inquiryProjectId ??
					options.defaultCwd ??
					process.cwd(),
			),
		publish,
	});
	registerDisposable(sessions.onEvent((sessionId, event) => recorder.observe(sessionId, event)));
	return recorder;
}
