import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { droneDir } from "../../storage/drone-dir";
import { createWorkspaceHandlers } from "../handlers/workspace";
import { resolveTrustedReadOnlyOwningRoot } from "../handlers/workspace-vault-roots";
import type { NshHostContext } from "../types";
import { MobileAssets } from "./mobile-asset";
import { MOBILE_WEB_CHAT_JS } from "./mobile-web-chat";
import { MOBILE_WEB_CSS } from "./mobile-web-styles";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

const tempDirs: string[] = [];
function makeTmpDir(): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-mobile-gallery-")));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("mobile gateway inline image gallery parity", () => {
	it("includes inline gallery rendering and CSS in mobile web chat bundle", () => {
		expect(MOBILE_WEB_CHAT_JS).toContain("collectMessageImages");
		expect(MOBILE_WEB_CHAT_JS).toContain("renderMessageGallery");
		expect(MOBILE_WEB_CHAT_JS).toContain("mobile.signAsset");
		expect(MOBILE_WEB_CHAT_JS).toContain("openFilePreview");
		expect(MOBILE_WEB_CSS).toContain(".img-gallery");
		expect(MOBILE_WEB_CSS).toContain(".img-gallery.cols-3");
		expect(MOBILE_WEB_CSS).toContain(".img-tile.missing");
		expect(MOBILE_WEB_CSS).toContain("--user-bubble: #EFE9DD");
		expect(MOBILE_WEB_CSS).toContain("--user-bubble: #2D2A24");
		expect(MOBILE_WEB_CSS).toContain("background: var(--user-bubble); color: var(--user-bubble-ink)");
	});

	it("signs bound Knowledge Vault images when path is outside active projectCwd", async () => {
		const root = makeTmpDir();
		const ws = join(root, "ws");
		const vault = join(root, "vault");
		const outside = join(root, "outside");
		const agent = join(root, "agent");
		mkdirSync(ws, { recursive: true });
		mkdirSync(vault, { recursive: true });
		mkdirSync(outside, { recursive: true });
		mkdirSync(agent, { recursive: true });

		const nshDir = join(droneDir(agent), "nsh");
		mkdirSync(nshDir, { recursive: true });
		const vaultKey = `vaults-${createHash("sha256").update(ws).digest("hex")}.json`;
		writeFileSync(
			join(nshDir, vaultKey),
			JSON.stringify([{ id: "v1", name: "Vault", path: vault, active: true }]),
		);

		const vaultImg = join(vault, "ref.png");
		const outsideImg = join(outside, "nope.png");
		writeFileSync(vaultImg, TINY_PNG);
		writeFileSync(outsideImg, TINY_PNG);

		const ctx: NshHostContext = {
			backend: {},
			agentDir: agent,
			defaultCwd: ws,
			workspaceRoots: new Set([ws]),
			emitEvent: () => undefined,
		};
		const wsHandlers = createWorkspaceHandlers(ctx);
		const assets = new MobileAssets(
			async (method, args) => {
				const handler = wsHandlers[method];
				if (!handler) throw new Error(`Unknown method ${method}`);
				return handler(...args);
			},
			(rawPath, rawCwd) => resolveTrustedReadOnlyOwningRoot(ctx, rawPath, rawCwd),
		);

		const signed = await assets.sign({ path: vaultImg, projectCwd: ws }, "dev-mobile");
		expect(signed.previewKind).toBe("image");
		expect(signed.url.startsWith("/api/mobile-asset/")).toBe(true);

		await expect(assets.sign({ path: outsideImg, projectCwd: ws }, "dev-mobile")).rejects.toThrow();
	});
});

function createMobileVaultFixture() {
	const root = makeTmpDir();
	const ws = join(root, "ws");
	const wsSub = join(ws, "sub");
	const wsHidden = join(ws, ".hidden");
	const vault = join(root, "vault");
	const vaultNested = join(vault, "recipes");
	const vaultObsidian = join(vault, ".obsidian");
	const vaultHidden = join(vault, ".hidden");
	const vaultPi = join(vault, ".pi");
	const outside = join(root, "outside");
	const agent = join(root, "agent");
	for (const dir of [wsSub, wsHidden, vaultNested, vaultObsidian, vaultHidden, vaultPi, outside, agent]) {
		mkdirSync(dir, { recursive: true });
	}
	const nshDir = join(droneDir(agent), "nsh");
	mkdirSync(nshDir, { recursive: true });
	const vaultKey = `vaults-${createHash("sha256").update(ws).digest("hex")}.json`;
	writeFileSync(
		join(nshDir, vaultKey),
		JSON.stringify([{ id: "v1", name: "Vault", path: vault, active: true }]),
	);
	const ctx: NshHostContext = {
		backend: {},
		agentDir: agent,
		defaultCwd: ws,
		workspaceRoots: new Set([ws]),
		emitEvent: () => undefined,
	};
	const wsHandlers = createWorkspaceHandlers(ctx);
	const assets = new MobileAssets(
		async (method, args) => {
			const handler = wsHandlers[method];
			if (!handler) throw new Error(`Unknown method ${method}`);
			return handler(...args);
		},
		(rawPath, rawCwd) => resolveTrustedReadOnlyOwningRoot(ctx, rawPath, rawCwd),
	);
	return { ws, wsSub, wsHidden, vault, vaultNested, vaultObsidian, vaultHidden, vaultPi, outside, assets };
}

describe("mobile gateway owning-root confinement security", () => {
	it("blocks all 7 omitted/spoofed projectCwd, hidden-dir, and symlink bypasses", async () => {
		const { ws, wsSub, wsHidden, vault, vaultNested, vaultObsidian, vaultHidden, vaultPi, outside, assets } =
			createMobileVaultFixture();
		const vaultObsidianPlugins = join(vaultObsidian, "plugins");
		mkdirSync(vaultObsidianPlugins, { recursive: true });
		const okNested = join(vaultNested, "fig.png");
		const hiddenWsFile = join(wsHidden, "secret.png");
		const obsidianFile = join(vaultObsidian, "workspace-secret.json");
		const hiddenVaultFile = join(vaultHidden, "secret.png");
		const piVaultFile = join(vaultPi, "auth.json");
		writeFileSync(okNested, TINY_PNG);
		writeFileSync(hiddenWsFile, TINY_PNG);
		writeFileSync(obsidianFile, '{"secret":"OBSIDIAN_TOKEN_123"}');
		writeFileSync(hiddenVaultFile, TINY_PNG);
		writeFileSync(piVaultFile, "{}");

		const dirLinkType = process.platform === "win32" ? "junction" : undefined;
		const vaultSymDir = join(vault, "symdir");
		symlinkSync(vaultNested, vaultSymDir, dirLinkType);
		const outsideSymToVault = join(outside, "vault-link");
		symlinkSync(vault, outsideSymToVault, dirLinkType);

		const okSigned = await assets.sign({ path: okNested, projectCwd: ws }, "dev-mobile");
		expect(okSigned.previewKind).toBe("image");
		const okOmittedCwd = await assets.sign({ path: okNested }, "dev-mobile");
		expect(okOmittedCwd.previewKind).toBe("image");

		const blockedInputs = [
			{ path: obsidianFile },
			{ path: hiddenVaultFile },
			{ path: hiddenWsFile },
			{ path: join(vaultSymDir, "fig.png") },
			{ path: join(outsideSymToVault, "recipes", "fig.png") },
			{ path: obsidianFile, projectCwd: vaultObsidian },
			{ path: obsidianFile, projectCwd: vaultObsidianPlugins },
			{ path: hiddenWsFile, projectCwd: wsSub },
			{ path: obsidianFile, projectCwd: ws },
			{ path: hiddenVaultFile, projectCwd: ws },
			{ path: piVaultFile, projectCwd: ws },
			{ path: piVaultFile },
			{ path: join(vaultSymDir, "fig.png"), projectCwd: ws },
			{ path: join(outsideSymToVault, "recipes", "fig.png"), projectCwd: ws },
		];
		for (const input of blockedInputs) {
			await expect(assets.sign(input, "dev-mobile")).rejects.toThrow();
		}
	});
});
