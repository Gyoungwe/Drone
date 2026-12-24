import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { droneDir } from "../../storage/drone-dir";
import { createWorkspaceHandlers } from "../handlers/workspace";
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
	const dir = mkdtempSync(join(tmpdir(), "drone-mobile-gallery-"));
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
		const assets = new MobileAssets(async (method, args) => {
			const handler = wsHandlers[method];
			if (!handler) throw new Error(`Unknown method ${method}`);
			return handler(...args);
		});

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
	const assets = new MobileAssets(async (method, args) => {
		const handler = wsHandlers[method];
		if (!handler) throw new Error(`Unknown method ${method}`);
		return handler(...args);
	});
	return { ws, wsSub, wsHidden, vault, vaultNested, vaultObsidian, vaultHidden, vaultPi, outside, assets };
}

describe("mobile gateway outside-root fallback security", () => {
	it("blocks hidden dirs, .pi, symlinks, and spoofed projectCwd subdir bypasses on outside-root fallback", async () => {
		const { ws, wsSub, wsHidden, vault, vaultNested, vaultObsidian, vaultHidden, vaultPi, outside, assets } =
			createMobileVaultFixture();
		const okNested = join(vaultNested, "fig.png");
		const hiddenWsFile = join(wsHidden, "secret.png");
		const obsidianFile = join(vaultObsidian, "app.json");
		const hiddenVaultFile = join(vaultHidden, "secret.png");
		const piVaultFile = join(vaultPi, "auth.json");
		writeFileSync(okNested, TINY_PNG);
		writeFileSync(hiddenWsFile, TINY_PNG);
		writeFileSync(obsidianFile, "{}");
		writeFileSync(hiddenVaultFile, TINY_PNG);
		writeFileSync(piVaultFile, "{}");

		const vaultSymDir = join(vault, "symdir");
		symlinkSync(vaultNested, vaultSymDir);
		const outsideSymToVault = join(outside, "vault-link");
		symlinkSync(vault, outsideSymToVault);

		const okSigned = await assets.sign({ path: okNested, projectCwd: ws }, "dev-mobile");
		expect(okSigned.previewKind).toBe("image");

		await expect(assets.sign({ path: hiddenWsFile, projectCwd: wsSub }, "dev-mobile")).rejects.toThrow();
		await expect(assets.sign({ path: obsidianFile, projectCwd: ws }, "dev-mobile")).rejects.toThrow();
		await expect(assets.sign({ path: hiddenVaultFile, projectCwd: ws }, "dev-mobile")).rejects.toThrow();
		await expect(assets.sign({ path: piVaultFile, projectCwd: ws }, "dev-mobile")).rejects.toThrow();
		await expect(assets.sign({ path: piVaultFile }, "dev-mobile")).rejects.toThrow();
		await expect(
			assets.sign({ path: join(vaultSymDir, "fig.png"), projectCwd: ws }, "dev-mobile"),
		).rejects.toThrow();
		await expect(
			assets.sign({ path: join(outsideSymToVault, "recipes", "fig.png"), projectCwd: ws }, "dev-mobile"),
		).rejects.toThrow();
	});
});
