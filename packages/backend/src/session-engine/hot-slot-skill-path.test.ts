import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import { isCollapseSystemMessagesModel } from "../services/tool-search-eviction-policy";
import {
	ensureHotSlotCurrentAlias,
	parseHotSlotPath,
	stabilizeHotSlotSkillPath,
} from "./hot-slot-skill-path";
import {
	buildMcpTailUpdateContext,
	createFrozenMcpPromptState,
	MCP_SERVERS_SECTION_KEY,
	mergeLazyBeforeAgentStart,
} from "./mcp-lazy-matching";
import type { ExtensionAPI, ExtensionContext } from "./sdk";

const realpathNative = realpathSync.native ?? realpathSync;

function makeTempSlotTree() {
	const root = realpathNative(mkdtempSync(join(tmpdir(), "drone-hotslot-sec-")));
	const hotSlotsDir = join(root, "hot-slots");
	const slotDir = join(hotSlotsDir, "slots", "0.46.0-seq10-aa");
	const siblingSlotDir = join(hotSlotsDir, "slots", "0.46.0-seq10-aa-evil");
	mkdirSync(join(slotDir, "ext", "skills", "good"), { recursive: true });
	mkdirSync(join(siblingSlotDir, "ext", "skills", "bad"), { recursive: true });
	writeFileSync(join(slotDir, "ext", "skills", "good", "SKILL.md"), "# good\n");
	writeFileSync(join(siblingSlotDir, "ext", "skills", "bad", "SKILL.md"), "# evil sibling\n");
	writeFileSync(join(root, "secret.txt"), "top-secret");
	writeFileSync(join(hotSlotsDir, "secret.txt"), "hot-slots-secret");
	return { root, hotSlotsDir, slotDir, siblingSlotDir };
}

describe("hot-slot-skill-path traversal and symlink escapes", () => {
	it("rejects path traversal (..), empty segments, drive-letter injection, and NUL bytes", () => {
		const { root, hotSlotsDir } = makeTempSlotTree();
		try {
			const traversal = join(hotSlotsDir, "slots", "0.46.0-seq10-aa", "..", "..", "secret.txt");
			expect(parseHotSlotPath(traversal)).toBeUndefined();
			expect(stabilizeHotSlotSkillPath(traversal)).toBe(traversal);

			const deepTraversal = `${hotSlotsDir}/slots/0.46.0-seq10-aa/ext/../../../secret.txt`;
			expect(parseHotSlotPath(deepTraversal)).toBeUndefined();
			expect(stabilizeHotSlotSkillPath(deepTraversal)).toBe(deepTraversal);

			const doubleSlash = `${hotSlotsDir}/slots/0.46.0-seq10-aa//etc/passwd`;
			expect(parseHotSlotPath(doubleSlash)).toBeUndefined();
			expect(stabilizeHotSlotSkillPath(doubleSlash)).toBe(doubleSlash);

			const winDriveInjection = `${hotSlotsDir}/slots/0.46.0-seq10-aa/C:/Windows/win.ini`;
			expect(parseHotSlotPath(winDriveInjection)).toBeUndefined();
			expect(parseHotSlotPath(`${hotSlotsDir}/slots/0.46.0-seq10-aa/a\0b`)).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("blocks symlink escape to outside files, sibling-prefix directories, multi-hop, dangling, and loop symlinks", () => {
		const { root, hotSlotsDir, slotDir, siblingSlotDir } = makeTempSlotTree();
		try {
			const outsideLink = join(slotDir, "ext", "escape.md");
			symlinkSync(join(root, "secret.txt"), outsideLink);
			expect(stabilizeHotSlotSkillPath(outsideLink)).toBe(outsideLink);

			const siblingLink = join(slotDir, "ext", "sibling-escape.md");
			symlinkSync(join(siblingSlotDir, "ext", "skills", "bad", "SKILL.md"), siblingLink);
			expect(stabilizeHotSlotSkillPath(siblingLink)).toBe(siblingLink);

			const hop1 = join(slotDir, "ext", "hop1.md");
			symlinkSync(outsideLink, hop1);
			expect(stabilizeHotSlotSkillPath(hop1)).toBe(hop1);

			const dangling = join(slotDir, "ext", "dangling.md");
			symlinkSync(join(slotDir, "ext", "does-not-exist.md"), dangling);
			expect(stabilizeHotSlotSkillPath(dangling)).toBe(dangling);

			const loopA = join(slotDir, "ext", "loop-a");
			const loopB = join(slotDir, "ext", "loop-b");
			symlinkSync(loopB, loopA);
			symlinkSync(loopA, loopB);
			expect(stabilizeHotSlotSkillPath(loopA)).toBe(loopA);

			const goodSkill = join(slotDir, "ext", "skills", "good", "SKILL.md");
			const stabilized = stabilizeHotSlotSkillPath(goodSkill);
			expect(stabilized).toBe(join(hotSlotsDir, "current", "ext", "skills", "good", "SKILL.md"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

it("never treats backslashes as path separators on POSIX (prevents rewriting into backslash filenames)", () => {
	const { root, hotSlotsDir } = makeTempSlotTree();
	try {
		const backslashPath = `${hotSlotsDir}\\slots\\0.46.0-seq10-aa\\ext\\skills\\good\\SKILL.md`;
		const mixedSlotPath = `${hotSlotsDir}/slots/0.46.0-seq10-aa\\ext\\skills\\good\\SKILL.md`;
		const mixedRestPath = `${hotSlotsDir}/slots/0.46.0-seq10-aa/ext\\skills/good/SKILL.md`;
		for (const platform of ["darwin", "linux"] as const) {
			expect(parseHotSlotPath(backslashPath, platform)).toBeUndefined();
			expect(parseHotSlotPath(mixedSlotPath, platform)).toBeUndefined();
			expect(parseHotSlotPath(mixedRestPath, platform)).toBeUndefined();
			expect(stabilizeHotSlotSkillPath(backslashPath, { platform })).toBe(backslashPath);
			expect(stabilizeHotSlotSkillPath(mixedSlotPath, { platform })).toBe(mixedSlotPath);
			expect(stabilizeHotSlotSkillPath(mixedRestPath, { platform })).toBe(mixedRestPath);
		}
		// Windows still parses native backslash hot-slot paths properly.
		const winParsed = parseHotSlotPath(
			"C:\\Users\\me\\hot-slots\\slots\\0.46.0-seq10-aa\\skills\\SKILL.md",
			"win32",
		);
		expect(winParsed?.separator).toBe("\\");
		expect(winParsed?.slotId).toBe("0.46.0-seq10-aa");
		expect(winParsed?.relativeRest).toBe("skills\\SKILL.md");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("hot-slot-skill-path Windows, concurrency, and MCP failed transition", () => {
	it("refuses alias creation when <hotSlotsDir>/slots itself is a symlink", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-hotslot-symlink-slots-"));
		try {
			const externalSlots = join(root, "external-slots");
			mkdirSync(join(externalSlots, "0.46.0-seq99-zz"), { recursive: true });
			const hotSlotsDir = join(root, "hot-slots");
			mkdirSync(hotSlotsDir, { recursive: true });
			symlinkSync(externalSlots, join(hotSlotsDir, "slots"));

			expect(ensureHotSlotCurrentAlias(hotSlotsDir, "0.46.0-seq99-zz")).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("handles Windows junction absolute target, concurrent EEXIST race, and provider eviction matching", () => {
		const { root, hotSlotsDir, slotDir } = makeTempSlotTree();
		try {
			let capturedTarget = "";
			const aliasDir = ensureHotSlotCurrentAlias(hotSlotsDir, "0.46.0-seq10-aa", {
				platform: "win32",
				createSymlink: (target, linkPath, type) => {
					capturedTarget = target;
					expect(type).toBe("junction");
					expect(isAbsolute(target)).toBe(true);
					// Simulate concurrent creator winning first and throwing EEXIST to this caller
					symlinkSync(target, linkPath, "dir");
					throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
				},
			});
			expect(aliasDir).toBe(join(hotSlotsDir, "current"));
			expect(realpathNative(capturedTarget)).toBe(realpathNative(slotDir));

			// Verify case-insensitive / whitespace / amazon-bedrock matching without affecting Anthropic/OpenAI
			expect(isCollapseSystemMessagesModel({ api: " GOOGLE-INTERACTIONS " })).toBe(true);
			expect(isCollapseSystemMessagesModel({ provider: "Amazon-Bedrock" })).toBe(true);
			expect(isCollapseSystemMessagesModel({ api: "openai-responses", provider: "openai" })).toBe(false);
			expect(isCollapseSystemMessagesModel({ api: "anthropic-messages", provider: "anthropic" })).toBe(false);
			expect(isCollapseSystemMessagesModel({ api: "", provider: "" })).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not emit false Newly ready MCP notice when a connecting server transitions to failed", async () => {
		const frozen = createFrozenMcpPromptState();
		const pi = {
			events: { emit: () => undefined },
			getActiveTools: () => [],
			getAllTools: () => [],
		} as unknown as ExtensionAPI;
		const ctx = { sessionManager: { getSessionId: () => "sess-failed-mcp" } } as unknown as ExtensionContext;

		const turn1 = {
			systemPromptOptions: {
				sections: {
					codemode:
						"- mcp__broken (connecting: its tools are not listed yet; a call to one by name waits for it): Broken",
				} as Record<string, string | undefined>,
			},
		};
		await mergeLazyBeforeAgentStart(pi, [], new Map(), turn1, ctx, frozen);
		expect(turn1.systemPromptOptions.sections.codemode).toBe("- mcp__broken: Broken");

		// Server fails to connect: drops out of codemode connecting and falls back into mcp_servers
		const turn2 = {
			systemPromptOptions: {
				sections: {
					[MCP_SERVERS_SECTION_KEY]:
						"MCP servers whose tools are not declared to you.\n- mcp__broken (codemode): Broken",
				} as Record<string, string | undefined>,
			},
		};
		await mergeLazyBeforeAgentStart(pi, [], new Map(), turn2, ctx, frozen);
		expect(turn2.systemPromptOptions.sections.codemode).toBe("- mcp__broken: Broken");
		expect(turn2.systemPromptOptions.sections[MCP_SERVERS_SECTION_KEY]).toBeUndefined();
		expect(buildMcpTailUpdateContext(frozen, [])).toBeUndefined();
	});
});
