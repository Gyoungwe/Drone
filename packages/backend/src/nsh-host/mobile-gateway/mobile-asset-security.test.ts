import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const openHooks: {
	beforeOpen?: () => void;
	afterOpen?: (handle: FileHandle) => void;
	closedCount: number;
} = { closedCount: 0 };

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		async open(...args: Parameters<typeof actual.open>): Promise<FileHandle> {
			openHooks.beforeOpen?.();
			const handle = await actual.open(...args);
			const rawClose = handle.close.bind(handle);
			handle.close = async () => {
				openHooks.closedCount += 1;
				return rawClose();
			};
			openHooks.afterOpen?.(handle);
			return handle;
		},
	};
});

import { buildContentDisposition, MobileAssets } from "./mobile-asset";

afterEach(() => {
	openHooks.beforeOpen = undefined;
	openHooks.afterOpen = undefined;
	openHooks.closedCount = 0;
});

function createHiddenParentFixture() {
	const baseTmp = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-hidden-")));
	const proj = join(baseTmp, ".orca-hidden-parent", "proj");
	mkdirSync(join(proj, ".git"), { recursive: true });
	mkdirSync(join(proj, ".hidden"), { recursive: true });
	writeFileSync(join(proj, "report.md"), "# Hidden parent ok\n");
	writeFileSync(join(proj, ".git", "config"), '[remote "origin"]\n');
	writeFileSync(join(proj, ".env"), "SECRET_TOKEN=1\n");
	writeFileSync(join(proj, ".hidden", "note.md"), "private\n");
	return { baseTmp, proj };
}

async function readServedAsset(assets: MobileAssets, signedUrl: string, device: string): Promise<string> {
	const server = createServer((req, res) => {
		void assets.serve(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), device);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const port = (server.address() as AddressInfo).port;
		const response = await fetch(`http://127.0.0.1:${port}${signedUrl}`);
		expect(response.status).toBe(200);
		return await response.text();
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

describe("MobileAssets hidden-parent projects", () => {
	it("allows legitimate projects under benign hidden parent directories while blocking secrets", async () => {
		const { baseTmp, proj } = createHiddenParentFixture();
		try {
			const assets = new MobileAssets(async () => [
				{ name: "report.md", kind: "file" },
				{ name: "config", kind: "file" },
				{ name: ".env", kind: "file" },
				{ name: "note.md", kind: "file" },
			]);
			const canonicalProj = (realpathSync.native ?? realpathSync)(proj);

			const relSigned = await assets.sign({ projectCwd: proj, path: "report.md" }, "dev-1");
			expect(relSigned.previewKind).toBe("markdown");
			expect(relSigned.fileName).toBe("report.md");
			expect(await readServedAsset(assets, relSigned.url, "dev-1")).toBe("# Hidden parent ok\n");

			const absSigned = await assets.sign({ projectCwd: proj, path: join(proj, "report.md") }, "dev-1");
			expect(absSigned.previewKind).toBe("markdown");
			expect(await readServedAsset(assets, absSigned.url, "dev-1")).toBe("# Hidden parent ok\n");

			const canonSigned = await assets.sign(
				{ projectCwd: proj, path: join(canonicalProj, "report.md") },
				"dev-1",
			);
			expect(canonSigned.previewKind).toBe("markdown");
			expect((await assets.sign({ path: join(proj, "report.md") }, "dev-1")).previewKind).toBe("markdown");

			const blockedInputs = [
				{ projectCwd: proj, path: ".git/config" },
				{ projectCwd: proj, path: join(proj, ".git", "config") },
				{ path: join(proj, ".git", "config") },
				{ projectCwd: join(proj, ".git"), path: "config" },
				{ projectCwd: proj, path: ".env" },
				{ path: join(proj, ".env") },
				{ projectCwd: proj, path: ".hidden/note.md" },
				{ projectCwd: proj, path: join(proj, ".hidden", "note.md") },
			];
			for (const input of blockedInputs) {
				await expect(assets.sign(input, "dev-1")).rejects.toThrow();
			}
		} finally {
			rmSync(baseTmp, { recursive: true, force: true });
		}
	});
});

describe("MobileAssets sensitive ancestor guards", () => {
	it("rejects sensitive ancestor directories, root paths, and encoded traversal in projectCwd", async () => {
		const baseTmp = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-ancestor-")));
		try {
			const assets = new MobileAssets(async () => [{ name: "report.md", kind: "file" }]);
			for (const badDir of [".ssh", ".gnupg", ".aws", ".kube", ".docker", ".npm", ".env.prod"]) {
				const dir = join(baseTmp, badDir, "proj");
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "report.md"), "blocked\n");
				await expect(assets.sign({ projectCwd: dir, path: "report.md" }, "dev-1")).rejects.toThrow();
			}
			await expect(assets.sign({ projectCwd: "/", path: "etc/hosts" }, "dev-1")).rejects.toThrow();
			await expect(
				assets.sign({ projectCwd: join(baseTmp, "%2e%2e"), path: "report.md" }, "dev-1"),
			).rejects.toThrow();
		} finally {
			rmSync(baseTmp, { recursive: true, force: true });
		}
	});
});

describe("MobileAssets TOCTOU symlink guards", () => {
	it("rejects intermediate directory symlink swap during workspace.listFiles RPC", async () => {
		const baseTmp = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-toctou-rpc-")));
		try {
			const proj = join(baseTmp, "proj");
			const sub = join(proj, "nested");
			const outside = join(baseTmp, "outside");
			mkdirSync(sub, { recursive: true });
			mkdirSync(outside, { recursive: true });
			writeFileSync(join(sub, "report.md"), "legit\n");
			writeFileSync(join(outside, "report.md"), "swapped\n");

			const assets = new MobileAssets(async () => {
				rmSync(sub, { recursive: true, force: true });
				symlinkSync(outside, sub);
				return [{ name: "report.md", kind: "file" }];
			});
			await expect(assets.sign({ projectCwd: proj, path: "nested/report.md" }, "dev-1")).rejects.toThrow();
		} finally {
			rmSync(baseTmp, { recursive: true, force: true });
		}
	});

	it("rejects intermediate dir symlink swap after open and closes fd without leaking", async () => {
		const baseTmp = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-toctou-dir-")));
		try {
			const proj = join(baseTmp, "proj");
			const sub = join(proj, "nested");
			const alt = join(baseTmp, "alt");
			mkdirSync(sub, { recursive: true });
			mkdirSync(alt, { recursive: true });
			writeFileSync(join(sub, "report.md"), "original\n");
			writeFileSync(join(alt, "report.md"), "alt\n");

			openHooks.afterOpen = () => {
				rmSync(sub, { recursive: true, force: true });
				symlinkSync(alt, sub);
			};

			const assets = new MobileAssets(async () => [{ name: "report.md", kind: "file" }]);
			await expect(assets.sign({ projectCwd: proj, path: "nested/report.md" }, "dev-1")).rejects.toThrow();
			expect(openHooks.closedCount).toBe(1);
		} finally {
			rmSync(baseTmp, { recursive: true, force: true });
		}
	});
});

describe("MobileAssets TOCTOU dev/ino consistency guards", () => {
	it("rejects inode swap before open and closes fd without leaking", async () => {
		const baseTmp = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-toctou-before-")));
		try {
			const proj = join(baseTmp, "proj");
			mkdirSync(proj, { recursive: true });
			const target = join(proj, "report.md");
			const replacement = join(baseTmp, "replacement.md");
			writeFileSync(target, "original\n");
			writeFileSync(replacement, "replaced-before-open\n");

			openHooks.beforeOpen = () => {
				renameSync(replacement, target);
			};

			const assets = new MobileAssets(async () => [{ name: "report.md", kind: "file" }]);
			await expect(assets.sign({ projectCwd: proj, path: "report.md" }, "dev-1")).rejects.toThrow();
			expect(openHooks.closedCount).toBe(1);
		} finally {
			rmSync(baseTmp, { recursive: true, force: true });
		}
	});

	const swaps = process.platform === "win32" ? ["stat"] : ["stat", "rename"];
	it.each(swaps)("rejects inode swap after open (%s) and closes fd without leaking", async (swap) => {
		const baseTmp = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-toctou-after-")));
		try {
			const proj = join(baseTmp, "proj");
			mkdirSync(proj, { recursive: true });
			const target = join(proj, "report.md");
			const replacement = join(baseTmp, "replacement.md");
			writeFileSync(target, "original\n");
			writeFileSync(replacement, "replaced-after-open\n");

			openHooks.afterOpen = (handle) => {
				if (swap === "rename") {
					renameSync(replacement, target);
					return;
				}
				const rawStat = handle.stat.bind(handle);
				handle.stat = (async () => {
					const stats = await rawStat({ bigint: true });
					stats.ino += 1n;
					return stats;
				}) as FileHandle["stat"];
			};

			const assets = new MobileAssets(async () => [{ name: "report.md", kind: "file" }]);
			await expect(assets.sign({ projectCwd: proj, path: "report.md" }, "dev-1")).rejects.toThrow();
			expect(openHooks.closedCount).toBe(1);
		} finally {
			rmSync(baseTmp, { recursive: true, force: true });
		}
	});
});

describe("buildContentDisposition", () => {
	it("sanitizes quotes, newlines, and control characters without relying on filesystem filenames", () => {
		const quoted = buildContentDisposition('evil"name(1);.html', true);
		expect(quoted).toBe(
			"attachment; filename=\"evil_name_1__.html\"; filename*=UTF-8''evil%22name%281%29%3B.html",
		);

		const injected = buildContentDisposition("bad\r\nX-Inject: 1\0.txt", false);
		expect(injected).not.toMatch(/[\r\n\0]/);
		expect(injected).toBe(
			"inline; filename=\"bad__X-Inject_ 1_.txt\"; filename*=UTF-8''bad__X-Inject%3A%201_.txt",
		);
	});
});
