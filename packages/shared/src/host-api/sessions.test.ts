import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { SessionsContract } from "./sessions";

const methodNames = [
	"createSession",
	"listSessions",
	"listAllSessions",
	"listSubagentSessions",
	"openSubagentSession",
	"sendSubagentMessage",
	"stopSubagentSession",
	"openSession",
	"closeSession",
	"deleteSession",
	"moveSessionToProject",
	"prompt",
	"command",
	"abort",
	"retry",
	"setModel",
	"setThinkingLevel",
	"compact",
	"getContextUsage",
	"getContextBreakdown",
	"getContextSegment",
	"clearQueue",
	"getFollowUpMessages",
	"getPendingQueue",
	"queueAction",
	"listSlashCommands",
	"listSlashCommandsForCwd",
	"setSessionName",
	"exportSession",
	"forkSession",
	"recallMessage",
	"getLoadedResources",
	"getSessionMessages",
	"peekSubagentMessages",
	"steerSubagent",
	"replySubagentSupervisor",
	"getTodos",
	"listModels",
	"listProjectFiles",
	"ensureProjectTrust",
	"archiveSession",
	"unarchiveSession",
	"listArchivedSessionIds",
] as const;

describe("SessionsContract", () => {
	it("covers every session IPC method with the stable backend method name", () => {
		expect(Object.keys(SessionsContract.methods).sort()).toEqual([...methodNames].sort());
	});

	it("enforces tuple arity and primitive argument constraints", () => {
		expect(Check(SessionsContract.methods.createSession.args, [{ cwd: "/tmp/project" }])).toBe(true);
		expect(Check(SessionsContract.methods.createSession.args, [{ cwd: "" }])).toBe(false);
		expect(Check(SessionsContract.methods.listSessions.args, [])).toBe(true);
		expect(Check(SessionsContract.methods.listSessions.args, ["/tmp/project"])).toBe(true);
		expect(Check(SessionsContract.methods.listSessions.args, ["/tmp/project", "extra"])).toBe(false);
		expect(Check(SessionsContract.methods.listSubagentSessions.args, [])).toBe(true);
		expect(Check(SessionsContract.methods.listSubagentSessions.args, ["parent-1"])).toBe(true);
		expect(
			Check(SessionsContract.methods.sendSubagentMessage.args, ["child-1", "parent-1", "continue", "steer"]),
		).toBe(true);
		expect(
			Check(SessionsContract.methods.sendSubagentMessage.args, ["child-1", "other", "continue", "invalid"]),
		).toBe(false);
		expect(Check(SessionsContract.methods.stopSubagentSession.args, ["child-1", "parent-1"])).toBe(true);
		expect(Check(SessionsContract.methods.deleteSession.args, ["session-1"])).toBe(true);
		expect(Check(SessionsContract.methods.deleteSession.args, ["session-1", "/tmp/session.jsonl"])).toBe(
			true,
		);
		expect(Check(SessionsContract.methods.deleteSession.args, ["session-1", ""])).toBe(false);
		expect(
			Check(SessionsContract.methods.moveSessionToProject.args, [
				"session-1",
				"/tmp/s.jsonl",
				"/tmp/project",
			]),
		).toBe(true);
		expect(Check(SessionsContract.methods.moveSessionToProject.args, ["session-1", "/tmp/s.jsonl", ""])).toBe(
			false,
		);
		expect(Check(SessionsContract.methods.retry.args, ["session-1", "request-1", 42])).toBe(true);
		expect(Check(SessionsContract.methods.retry.args, ["session-1", "request-1", "42"])).toBe(false);
		expect(Check(SessionsContract.methods.exportSession.args, ["session-1", "html"])).toBe(true);
		expect(Check(SessionsContract.methods.exportSession.args, ["session-1", "markdown"])).toBe(false);
		expect(Check(SessionsContract.methods.steerSubagent.args, ["session-1", "continue"])).toBe(true);
		expect(Check(SessionsContract.methods.steerSubagent.args, ["session-1", "continue", "followUp"])).toBe(
			true,
		);
		expect(Check(SessionsContract.methods.steerSubagent.args, ["session-1", "continue", "invalid"])).toBe(
			false,
		);
		expect(Check(SessionsContract.methods.prompt.args, ["session-1", "hello"])).toBe(true);
		expect(Check(SessionsContract.methods.prompt.args, ["session-1", "hello", []])).toBe(true);
		expect(Check(SessionsContract.methods.prompt.args, ["session-1", "hello", undefined])).toBe(false);
	});
});

it("validates optimistic prompt receipts and queue actions", () => {
	// P14 Optimistic：客户端 id 第四参
	const ids = { clientMessageId: "u-1", assistantMessageId: "a-1" };
	expect(Check(SessionsContract.methods.prompt.args, ["session-1", "hello", [], ids])).toBe(true);
	expect(
		Check(SessionsContract.methods.prompt.args, ["session-1", "hello", [], { clientMessageId: "" }]),
	).toBe(false);
	expect(Check(SessionsContract.methods.prompt.result, { kind: "agent", ...ids })).toBe(true);
	expect(Check(SessionsContract.methods.getPendingQueue.args, ["session-1"])).toBe(true);
	expect(
		Check(SessionsContract.methods.queueAction.args, [
			{ sessionId: "session-1", itemId: "q-1", action: "steer" },
		]),
	).toBe(true);
	expect(
		Check(SessionsContract.methods.queueAction.args, [
			{ sessionId: "session-1", itemId: "q-1", action: "invalid" },
		]),
	).toBe(false);
});

it("validates explicit command names separately from model prompt text", () => {
	expect(Check(SessionsContract.methods.command.args, ["session", "task-action", "encoded"])).toBe(true);
	expect(Check(SessionsContract.methods.command.args, ["session", "/task-action"])).toBe(false);
	expect(Check(SessionsContract.methods.command.args, ["session", "task action"])).toBe(false);
});

it("validates slash command results with and without optional LoadedSkill metadata", () => {
	const basic = { name: "compact", description: "Compress", source: "builtin", supported: true };
	const withSkill = {
		name: "skill:archify",
		description: "Diagrams",
		source: "skill",
		supported: true,
		skill: {
			name: "archify",
			description: "Diagrams",
			scope: "user",
			source: "auto",
			path: "/home/u/.agents/skills/archify/SKILL.md",
			repository: "https://github.com/tt-a1i/archify",
			repositoryPath: "archify/SKILL.md",
			disableModelInvocation: false,
		},
	};
	expect(Check(SessionsContract.methods.listSlashCommands.result, [basic, withSkill])).toBe(true);
	expect(Check(SessionsContract.methods.listSlashCommandsForCwd.result, [withSkill])).toBe(true);
	expect(
		Check(SessionsContract.methods.listSlashCommandsForCwd.result, [
			{ ...withSkill, skill: { ...withSkill.skill, scope: "invalid" } },
		]),
	).toBe(false);
});
