import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DirectJobs } from "./direct-job";
import type { DirectReply } from "./direct-remote";

it("emits a single terminal transition when logs and status finish concurrently", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-state-"));
	const publish = vi.fn();
	const remote = vi.fn(
		async (): Promise<DirectReply> => ({ state: "succeeded", exitCode: 0, text: "token=private-fixture" }),
	);
	remote.mockResolvedValueOnce({ state: "running" });
	const jobs = new DirectJobs(root, publish, remote);
	try {
		const draft = jobs.prepare(
			{ host: "host.invalid", alias: "host" },
			{
				root: "/work",
				cwd: "/work",
				command: "printf text; token=private-fixture",
				resources: "",
				result: "",
			},
		);
		const job = await jobs.approve(draft.id, "default", "session-a");
		expect(job).toMatchObject({
			sessionId: "session-a",
			cwd: "/work",
			command: "printf text; token=[REDACTED]",
		});
		expect((await jobs.list())[0]?.command).toBe(job.command);
		const [, log] = await Promise.all([jobs.action(job.id, "status"), jobs.action(job.id, "log")]);
		expect(log.text).not.toContain("private-fixture");
		expect(publish).toHaveBeenCalledTimes(2);
		expect(await jobs.list()).toMatchObject([{ state: "succeeded", exitCode: 0 }]);
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("binds a single approval, restores running jobs and cancels only their own group", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-"));
	const remote = vi.fn(async () => ({ state: "running" as const }));
	const host = { alias: "test", host: "lab.invalid" };
	const jobs = new DirectJobs(root, vi.fn(), remote);
	try {
		const input = {
			command: "true",
			root: "/tmp/work",
			cwd: "/tmp/work",
			resources: "1 CPU",
			result: "out.txt",
		};
		expect(() => jobs.prepare(host, { ...input, cwd: "/tmp/work2" })).toThrow();
		expect(() => jobs.prepare(host, { ...input, result: "../x" })).toThrow();
		const draft = jobs.prepare(host, input);
		await expect(jobs.approve("wrong")).rejects.toThrow();
		expect(remote).not.toHaveBeenCalled();
		const job = await jobs.approve(draft.id);
		await expect(jobs.approve(draft.id)).rejects.toThrow();
		const restarted = new DirectJobs(root, vi.fn(), remote);
		expect(await restarted.list()).toMatchObject([{ id: job.id, state: "running" }]);
		await expect(restarted.action("direct-other", "cancel")).rejects.toThrow();
		await restarted.action(job.id, "cancel");
		restarted.close();
		expect(remote).toHaveBeenLastCalledWith(host, "cancel", expect.objectContaining({ id: job.id }), root);
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("isolates one-time approval drafts per scope and rejects traversal or multiline paths", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-scope-"));
	const remote = vi.fn(async () => ({ state: "running" as const }));
	const host = { alias: "test", host: "lab.invalid" };
	const jobs = new DirectJobs(root, vi.fn(), remote);
	try {
		const base = {
			command: "true",
			root: "/tmp/work",
			cwd: "/tmp/work",
			resources: "1 CPU",
			result: "out.txt",
		};
		expect(() => jobs.prepare(host, { ...base, root: "/tmp/work/sub/.." }, "session:a")).toThrow();
		expect(() => jobs.prepare(host, { ...base, cwd: "/tmp/work/sub/.." }, "session:a")).toThrow();
		expect(() => jobs.prepare(host, { ...base, result: "sub/../out.txt" }, "session:a")).toThrow();
		expect(() => jobs.prepare(host, { ...base, resources: "1 CPU\nspoofed" }, "session:a")).toThrow();
		const draft = jobs.prepare(host, base, "session:a");
		// Another session or UI scope cannot consume or discard session:a's one-time draft.
		await expect(jobs.approve(draft.id, "session:b")).rejects.toThrow(/scope/u);
		await expect(jobs.approve(draft.id, "ops-ui")).rejects.toThrow(/scope/u);
		jobs.discard(draft.id, "session:b");
		expect(remote).not.toHaveBeenCalled();
		// Original owner can still consume it exactly once.
		await jobs.approve(draft.id, "session:a");
		await expect(jobs.approve(draft.id, "session:a")).rejects.toThrow(/expired/u);
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("redacts secrets in both log and result previews and bounds result preview to 32 KiB tail", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-redact-"));
	const host = { alias: "test", host: "lab.invalid" };
	const secretPayload = [
		"A".repeat(40_000),
		"TAIL_MARKER",
		"AWS_SECRET_ACCESS_KEY=secret-aws-fixture",
		"SSH_PRIVATE_KEY=secret-ssh-fixture",
		"Authorization: Bearer bearer-secret-fixture",
		"sk-1234567890abcdef1234567890",
		"-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----",
	].join("\n");
	const remote = vi.fn(async (_h: unknown, op: string): Promise<DirectReply> => {
		if (op === "start") return { state: "running" };
		return { state: "succeeded", exitCode: 0, text: secretPayload };
	});
	const jobs = new DirectJobs(root, vi.fn(), remote);
	try {
		const draft = jobs.prepare(host, {
			command: "true",
			root: "/tmp/work",
			cwd: "/tmp/work",
			resources: "",
			result: "out.txt",
		});
		const job = await jobs.approve(draft.id);
		const result = await jobs.action(job.id, "result");
		expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(32_768);
		expect(result.text).toContain("TAIL_MARKER");
		expect(result.text).not.toContain("secret-aws-fixture");
		expect(result.text).not.toContain("secret-ssh-fixture");
		expect(result.text).not.toContain("bearer-secret-fixture");
		expect(result.text).not.toContain("sk-1234567890abcdef1234567890");
		expect(result.text).not.toContain("b3BlbnNzaC1rZXktdjE=");
		const log = await jobs.action(job.id, "log");
		expect(log.text).not.toContain("secret-aws-fixture");
		expect(log.text).not.toContain("b3BlbnNzaC1rZXktdjE=");
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
}, 15_000);

it("runs local background commands in isolated process groups and pages redacted output", async () => {
	if (process.platform === "win32") return;
	const root = await mkdtemp(join(tmpdir(), "direct-local-"));
	const host = { alias: "local", host: "local" };
	const jobs = new DirectJobs(root, vi.fn());
	try {
		const d1 = jobs.prepare(host, {
			command: "printf 'job1-start\\n'; sleep 30",
			root,
			cwd: root,
			resources: "",
			result: "",
		});
		const d2 = jobs.prepare(host, {
			command: "sleep 1; printf 'job2-done token=local-secret-fixture\\n'",
			root,
			cwd: root,
			resources: "",
			result: "",
		});
		const job1 = await jobs.approve(d1.id, "default", "sess-local");
		const job2 = await jobs.approve(d2.id, "default", "sess-local");
		await jobs.action(job1.id, "cancel");
		let state1 = "running";
		let state2 = "running";
		for (let i = 0; i < 20 && (state1 === "running" || state2 === "running"); i++) {
			await new Promise((r) => setTimeout(r, 250));
			state1 = (await jobs.action(job1.id, "status")).job.state;
			state2 = (await jobs.action(job2.id, "status")).job.state;
		}
		expect(state1).toBe("cancelled");
		expect(state2).toBe("succeeded");
		const page = await jobs.page(job2.id);
		expect(page.text).toContain("job2-done");
		expect(page.text).not.toContain("local-secret-fixture");
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("preserves full 32 KiB page tail without 8 KiB truncation while redacting secrets and URL credentials", async () => {
	if (process.platform === "win32") return;
	const root = await mkdtemp(join(tmpdir(), "direct-page-full-"));
	const host = { alias: "local", host: "local" };
	const jobs = new DirectJobs(root, vi.fn());
	try {
		const cmd =
			"python3 -c \"print('HEAD_PAGE_MARKER'); print('L' * 20000); print('MID_PAGE_MARKER https://alice:topsecret@repo.invalid/data?sig=rawsig token=page-secret-fixture'); print('T' * 20000); print('TAIL_PAGE_MARKER')\"";
		const draft = jobs.prepare(host, {
			command: cmd,
			root,
			cwd: root,
			resources: "",
			result: "",
		});
		const job = await jobs.approve(draft.id, "default", "sess-page");
		let state = "running";
		for (let i = 0; i < 20 && state === "running"; i++) {
			await new Promise((r) => setTimeout(r, 150));
			state = (await jobs.action(job.id, "status")).job.state;
		}
		expect(state).toBe("succeeded");
		const firstPage = await jobs.page(job.id);
		expect(firstPage.text).toContain("TAIL_PAGE_MARKER");
		expect(firstPage.text).toContain("MID_PAGE_MARKER");
		expect(firstPage.text).not.toContain("topsecret");
		expect(firstPage.text).not.toContain("rawsig");
		expect(firstPage.text).not.toContain("page-secret-fixture");
		expect(firstPage.cursor).toBeTruthy();
		const earlierPage = await jobs.page(job.id, firstPage.cursor);
		expect(earlierPage.text).toContain("HEAD_PAGE_MARKER");
		expect(earlierPage.cursor).toBeUndefined();
		const combined = `${earlierPage.text}${firstPage.text}`;
		expect(combined).toContain("HEAD_PAGE_MARKER");
		expect(combined).toContain("MID_PAGE_MARKER");
		expect(combined).toContain("TAIL_PAGE_MARKER");
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});
