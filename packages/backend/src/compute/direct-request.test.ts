import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { PermissionGate } from "../permissions/gate";
import { DirectJobs } from "./direct-job";
import { type DirectReply, runRemote } from "./direct-remote";
import { answerDirectJob } from "./direct-request";

vi.mock("./direct-remote", () => ({ runRemote: vi.fn(async () => ({ direct: true })) }));

it("shows the exact command for an explicit one-time decision, and never starts after denial", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-denied-"));
	const jobs = new DirectJobs(root, vi.fn());
	const gate = new PermissionGate(() => undefined);
	const confirm = vi.spyOn(gate, "confirm").mockResolvedValue(false);
	const host = { host: "host.invalid", alias: "lab" };
	const command = "printf 'test'";
	try {
		const result = await new Promise((resolve) =>
			answerDirectJob(
				gate,
				{
					host: "lab",
					root: "/work",
					cwd: "/work/test",
					command,
					result: "",
					resources: "",
					action: "submit",
					reply: resolve,
				},
				{ getHost: async () => host },
				jobs,
			),
		);
		expect(result).toEqual({ ok: false });
		expect(confirm).toHaveBeenCalledWith(
			expect.any(String),
			expect.stringContaining(command),
			{ kind: "command", explicit: true },
			undefined,
		);
		expect(runRemote).toHaveBeenCalledExactlyOnceWith(host, "probe", {}, root);
		expect(await jobs.list()).toEqual([]);
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("never remembers explicit direct-job approvals even after allowAlways and blocks cross-scope draft hijacking", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-explicit-"));
	const remote = vi.mocked(runRemote);
	remote.mockReset();
	remote.mockImplementation(
		async (_h, op) => (op === "probe" ? { direct: true } : { state: "running" }) as DirectReply,
	);
	const jobs = new DirectJobs(root, vi.fn(), remote);
	const requests: Array<{ id: string; explicit?: boolean }> = [];
	const gate = new PermissionGate((req) => requests.push({ id: req.id, explicit: req.explicit }));
	gate.bindSession("sess-a");
	const host = { host: "host.invalid", alias: "lab" };
	const prepareSpy = vi.spyOn(jobs, "prepare");
	try {
		const submitOnce = () =>
			new Promise((resolve) =>
				answerDirectJob(
					gate,
					{
						host: "lab",
						root: "/work",
						cwd: "/work/test",
						command: "true",
						result: "",
						resources: "",
						action: "submit",
						reply: resolve,
					},
					{ getHost: async () => host },
					jobs,
				),
			);
		const first = submitOnce();
		await vi.waitFor(() => expect(requests.length).toBe(1));
		expect(requests[0]?.explicit).toBe(true);
		// While pending, another scope cannot hijack the in-flight draft ID.
		const draftId = prepareSpy.mock.results[0]?.value.id as string;
		await expect(jobs.approve(draftId, "ops-ui")).rejects.toThrow(/scope/u);
		await expect(jobs.approve(draftId, "session:sess-b")).rejects.toThrow(/scope/u);
		// Even answering allowAlways must NOT remember the approval for a second call.
		const firstId = requests[0]?.id;
		if (!firstId) throw Error("Expected first permission request");
		gate.respond(firstId, "allowAlways");
		expect(await first).toMatchObject({ ok: true });

		const second = submitOnce();
		await vi.waitFor(() => expect(requests.length).toBe(2));
		const secondId = requests[1]?.id;
		if (!secondId) throw Error("Expected second permission request");
		gate.respond(secondId, "deny");
		expect(await second).toEqual({ ok: false });
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});
