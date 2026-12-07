import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type RegisteredSession, SessionRegistry } from "../session/registry";
import { SessionLifecycleService } from "./session-lifecycle";

function entry(sessionId: string): RegisteredSession {
	const dispose = vi.fn();
	return {
		session: {
			sessionId,
			dispose,
		} as unknown as RegisteredSession["session"],
		unsubscribe: vi.fn(),
		cwd: "/tmp/project",
	};
}

describe("SessionLifecycleService", () => {
	it("keeps close ordering around SDK disposal and registry removal", async () => {
		const registry = new SessionRegistry();
		const first = entry("session-1");
		registry.add(first);
		const order: string[] = [];
		const engine = { dispose: vi.fn(() => order.push("engine")) } as never;
		const service = new SessionLifecycleService(registry, engine);

		const closed = await service.close("session-1", {
			beforeDispose: () => {
				order.push("before");
			},
			afterDispose: () => {
				order.push(`after:${registry.has("session-1")}`);
			},
		});

		expect(closed).toBe(true);
		expect(order).toEqual(["before", "engine", "after:false"]);
		expect(first.unsubscribe).toHaveBeenCalledOnce();
	});

	it("is idempotent for unknown sessions", async () => {
		const registry = new SessionRegistry();
		const dispose = vi.fn();
		const engine = { dispose } as never;
		const service = new SessionLifecycleService(registry, engine);
		expect(await service.close("missing")).toBe(false);
		expect(dispose).not.toHaveBeenCalled();
	});

	it("canonicalizes symlinked session cwd in list and listAll", async () => {
		const base = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-session-lifecycle-")));
		try {
			const realProj = join(base, "project-demo");
			const linkProj = join(base, "link-demo");
			mkdirSync(realProj);
			symlinkSync(realProj, linkProj);
			const now = new Date();
			const info = {
				id: "s-sym",
				path: join(base, "s-sym.jsonl"),
				cwd: linkProj,
				name: "Demo",
				messageCount: 1,
				created: now,
				modified: now,
			};
			const engine = {
				list: vi.fn(async () => [info]),
				listAll: vi.fn(async () => [info]),
			} as never;
			const service = new SessionLifecycleService(new SessionRegistry(), engine);
			expect((await service.listAll())[0]?.cwd).toBe(realProj);
			expect((await service.list(linkProj))[0]?.cwd).toBe(realProj);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});
