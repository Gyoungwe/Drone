import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({ userDataDir: "/tmp" }));
vi.mock("electron", () => ({ app: { getPath: () => mockState.userDataDir } }));

const { loadUiState, normalizeUiState, saveUiState } = await import("./ui-state");

describe("ui-state language", () => {
	it("keeps a valid UI language so the backend reply rule survives restarts", () => {
		expect(normalizeUiState({ language: "zh" }).language).toBe("zh");
		expect(normalizeUiState({ language: "en" }).language).toBe("en");
	});

	it("drops unknown values instead of persisting them", () => {
		expect(normalizeUiState({ language: "fr" as never })).not.toHaveProperty("language");
		expect(normalizeUiState({})).not.toHaveProperty("language");
	});

	it("a language-only patch merged onto older state keeps the other fields", () => {
		const merged = normalizeUiState({
			...normalizeUiState({ theme: "dark" }),
			...{ language: "zh" as const },
		});
		expect(merged).toMatchObject({ theme: "dark", language: "zh", thinkingLevel: "medium" });
	});
});

describe("ui-state desktop preferences persistence", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		mockState.userDataDir = "/tmp";
		for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
	});

	it("normalizes and preserves parsed.desktop while dropping non-object values", () => {
		const normalized = normalizeUiState({
			desktop: {
				notifyInBackground: false,
				completionSound: true,
				openAtLogin: true,
				menuBarIcon: true,
				downloadDir: "/tmp/downloads",
				autoRestartCoreUpdate: false,
			},
		});
		expect(normalized.desktop).toEqual({
			notifyInBackground: false,
			completionSound: true,
			openAtLogin: true,
			menuBarIcon: true,
			downloadDir: "/tmp/downloads",
			autoRestartCoreUpdate: false,
		});

		const partial = normalizeUiState({
			desktop: { completionSound: true, openAtLogin: "yes", downloadDir: "  " } as never,
		});
		expect(partial.desktop).toEqual({
			notifyInBackground: true,
			completionSound: true,
			openAtLogin: false,
			menuBarIcon: false,
			downloadDir: null,
			autoRestartCoreUpdate: true,
		});

		expect(normalizeUiState({ desktop: "invalid" as never })).not.toHaveProperty("desktop");
		expect(normalizeUiState({})).not.toHaveProperty("desktop");
	});

	it("round-trips desktop preferences across saveUiState patches and loadUiState restarts", async () => {
		const dir = await mkdtemp(join(tmpdir(), "drone-ui-state-"));
		tempDirs.push(dir);
		mockState.userDataDir = dir;

		await saveUiState({
			theme: "dark",
			desktop: {
				notifyInBackground: false,
				completionSound: true,
				openAtLogin: false,
				menuBarIcon: true,
				downloadDir: "/Users/test/Downloads",
				autoRestartCoreUpdate: false,
			},
		});
		await saveUiState({ language: "zh" });

		const loaded = await loadUiState();
		expect(loaded).toMatchObject({
			theme: "dark",
			language: "zh",
			desktop: {
				notifyInBackground: false,
				completionSound: true,
				openAtLogin: false,
				menuBarIcon: true,
				downloadDir: "/Users/test/Downloads",
				autoRestartCoreUpdate: false,
			},
		});
	});
});
