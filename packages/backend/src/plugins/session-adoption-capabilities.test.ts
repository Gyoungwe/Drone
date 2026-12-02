import { describe, expect, it, vi } from "vitest";
import type { SessionDirectory } from "../session/registry";
import type { SessionRecordStore } from "../session-engine/session-records";
import type { PluginCapabilityContext } from "./runtime-capabilities";
import { sessionAdoptionCapabilityHandlers } from "./session-adoption-capabilities";

// T727 row 31: adopting a plugin's own declared legacy checkpoint into session records no longer opens a host
// dialog (approval "own"). What still guards it: a live, writable, trusted session and the installed declaration.

const DECLARATIONS = { "notes/v2": { legacyType: "notes", fromVersions: ["1.0.0"] } };

function setup(session: { readOnly?: boolean; trusted?: boolean } = {}) {
	const entry = {
		cwd: "/work",
		readOnly: session.readOnly ?? false,
		session: { sessionId: "s1", settingsManager: { isProjectTrusted: () => session.trusted ?? true } },
	};
	const registry = {
		get: (id: string) => (id === "s1" ? entry : undefined),
		signalFor: () => new AbortController().signal,
	} as unknown as SessionDirectory;
	const store = {
		inspectAdoption: vi.fn(async () => ({ state: "absent" })),
		commitAdoption: vi.fn(async () => ({ state: "adopted" })),
	};
	const handlers = sessionAdoptionCapabilityHandlers(
		registry,
		store as unknown as SessionRecordStore,
		DECLARATIONS as never,
	);
	const context = {
		pluginId: "p",
		applicationId: "a",
		scope: { kind: "session", workspaceId: "w", workspaceDirectory: "/work", sessionId: "s1" },
		callerIdentity: undefined,
		sessionIdentity: entry,
		signal: new AbortController().signal,
		bootstrap: false,
	} as unknown as PluginCapabilityContext;
	return { handlers, store, context };
}

const commit = { type: "notes/v2", legacyId: "x", legacyHash: "a".repeat(64), data: null };

describe("legacy checkpoint adoption (T727)", () => {
	it("is the plugin's own bookkeeping: no host dialog, no dialog text", () => {
		const { handlers } = setup();
		for (const name of ["session.records.adoption.inspect", "session.records.adoption.commit"] as const) {
			expect(handlers[name].approval).toBe("own");
			expect(handlers[name].approvalDetail).toBeUndefined();
		}
	});

	it("runs in a writable trusted session for a declared type", async () => {
		const { handlers, store, context } = setup();
		await handlers["session.records.adoption.commit"].execute(commit, context);
		expect(store.commitAdoption).toHaveBeenCalledOnce();
	});

	it.each([
		["read-only session", { readOnly: true }],
		["untrusted project", { trusted: false }],
	])("still refuses a %s", async (_name, session) => {
		const { handlers, store, context } = setup(session);
		await expect(handlers["session.records.adoption.commit"].execute(commit, context)).rejects.toThrow(
			"writable trusted session",
		);
		await expect(
			handlers["session.records.adoption.inspect"].execute({ type: "notes/v2" }, context),
		).rejects.toThrow("writable trusted session");
		expect(store.commitAdoption).not.toHaveBeenCalled();
	});

	it("still refuses an undeclared type", async () => {
		const { handlers, store, context } = setup();
		await expect(
			handlers["session.records.adoption.commit"].execute({ ...commit, type: "other/v1" }, context),
		).rejects.toThrow("Undeclared legacy checkpoint adoption");
		expect(store.commitAdoption).not.toHaveBeenCalled();
	});
});
