import { randomUUID } from "node:crypto";
import type { PermissionGate } from "../permissions/gate";
import type { ComputeServicePort } from "../services/compute";
import type { DirectJobs } from "./direct-job";
import { runRemote } from "./direct-remote";

async function respond(
	gate: PermissionGate,
	raw: Record<string, unknown>,
	compute: Pick<ComputeServicePort, "getHost">,
	jobs: DirectJobs,
	resolveSessionCwd?: (sessionId: string) => Promise<string | undefined> | string | undefined,
) {
	const signal = raw.signal instanceof AbortSignal ? raw.signal : undefined;
	if (signal?.aborted) throw Error("Rejected");
	const sessionId = gate.getSessionId();
	const projectDir =
		sessionId && resolveSessionCwd
			? await Promise.resolve(resolveSessionCwd(sessionId)).catch(() => undefined)
			: undefined;
	const scope = `session:${sessionId || "unbound"}:${randomUUID()}`;
	const meta = {
		...(sessionId ? { sessionId } : {}),
		...(projectDir ? { projectDir } : {}),
	};
	if (raw.host === "local") {
		if (raw.action === "probe") return { direct: process.platform !== "win32" };
		if (raw.action !== "submit" || !sessionId || process.platform === "win32") throw Error("Unavailable");
		const draft = jobs.prepare({ host: "local", alias: "local" }, { ...raw, ...meta }, scope);
		return jobs.approve(draft.id, scope, sessionId, projectDir);
	}
	const host = await compute.getHost(String(raw.host));
	if (!host || host.host === "local") throw Error("Unknown host");
	const confirm = (title: string, details: string) =>
		gate.confirm(title, details, { kind: "command", explicit: true }, signal);
	const label = `${host.alias} · ${host.username ?? ""}@${host.host}:${host.port ?? 22}`;
	let probe = await runRemote(host, "probe", {}, jobs.agentDir);
	if ("fingerprint" in probe) {
		if (!(await confirm("确认主机指纹 / Trust host key", label + "\n" + probe.fingerprint)))
			throw Error("Rejected");
		probe = await runRemote(host, "probe", {}, jobs.agentDir, probe.fingerprint);
	}
	if ("changed" in probe) throw Error("Host key changed");
	if (raw.action === "probe") return probe;
	if (raw.action !== "submit" || !("direct" in probe) || !probe.direct) throw Error("Unavailable");
	const draft = jobs.prepare(host, { ...raw, ...meta }, scope);
	try {
		const details = [
			label,
			"根目录 / Root: " + draft.root,
			"工作目录 / Working directory: " + draft.cwd,
			"资源说明（不限制） / Resources (not enforced): " + draft.resources,
			"结果 / Result: " + draft.result,
			"该主机无调度器，任务将以你的账户直接在后台运行，可访问根目录以外的文件。",
			"No scheduler. Runs under your account and can access files outside the root.",
			draft.command,
		].join("\n");
		if (!(await confirm("直接后台任务 / Direct background job", details)) || signal?.aborted)
			throw Error("Rejected");
		return await jobs.approve(draft.id, scope, sessionId, projectDir);
	} finally {
		jobs.discard(draft.id, scope);
	}
}
export function answerDirectJob(
	gate: PermissionGate,
	event: unknown,
	compute: Pick<ComputeServicePort, "getHost">,
	jobs: DirectJobs,
	resolveSessionCwd?: (sessionId: string) => Promise<string | undefined> | string | undefined,
) {
	if (!event || typeof event !== "object" || !("reply" in event) || typeof event.reply !== "function") return;
	const reply = event.reply;
	if ("claim" in event && typeof event.claim === "function") event.claim();
	void respond(gate, event as Record<string, unknown>, compute, jobs, resolveSessionCwd).then(
		(value) => reply({ ok: true, value }),
		() => reply({ ok: false }),
	);
}
