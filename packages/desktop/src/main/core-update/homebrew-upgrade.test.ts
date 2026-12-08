import { describe, expect, it, vi } from "vitest";
import {
	type ExecFileRunner,
	HOMEBREW_RELEASE_URL,
	sanitizeHomebrewError,
	upgradeHomebrewShell,
} from "./homebrew-upgrade";

describe("upgradeHomebrewShell", () => {
	it("rejects non-macOS platforms without invoking brew", async () => {
		const execFile = vi.fn<ExecFileRunner>();
		const result = await upgradeHomebrewShell({ platform: "linux", execFile });
		expect(result).toEqual({
			ok: false,
			updated: false,
			needsRestart: false,
			message: "Homebrew 壳体升级仅支持 macOS",
		});
		expect(execFile).not.toHaveBeenCalled();
	});

	it("returns releaseUrl fallback when Homebrew is not installed", async () => {
		const execFile = vi.fn<ExecFileRunner>(async () => {
			throw new Error("ENOENT");
		});
		const result = await upgradeHomebrewShell({ platform: "darwin", execFile });
		expect(result).toEqual({
			ok: false,
			updated: false,
			needsRestart: false,
			message: "未检测到 Homebrew，请先安装 Homebrew 或前往 GitHub Release 下载安装包",
			releaseUrl: HOMEBREW_RELEASE_URL,
		});
		expect(execFile.mock.calls.map((c) => c[0])).toEqual([
			"/opt/homebrew/bin/brew",
			"/usr/local/bin/brew",
			"brew",
		]);
	});
});

describe("upgradeHomebrewShell upgrade and install flows", () => {
	it("upgrades installed cask and sets needsRestart when brew upgrades the app", async () => {
		const calls: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
		const execFile = vi.fn<ExecFileRunner>(async (file, args, options) => {
			calls.push({ file, args, env: options.env });
			if (args[0] === "--version") return { stdout: "Homebrew 4.4.0\n", stderr: "" };
			if (args[0] === "tap") return { stdout: "", stderr: "" };
			if (args[0] === "list") return { stdout: "drone\n", stderr: "" };
			if (args[0] === "upgrade") {
				return {
					stdout: "==> Upgrading drone\n==> Moving App 'Drone.app'\n🍺 drone was successfully upgraded!",
					stderr: "",
				};
			}
			throw new Error(`unexpected args: ${args.join(" ")}`);
		});

		const result = await upgradeHomebrewShell({ platform: "darwin", env: { PATH: "/usr/bin" }, execFile });
		expect(result).toEqual({
			ok: true,
			updated: true,
			needsRestart: true,
			message: "壳体已通过 Homebrew 升级完成，重启应用即可生效",
		});
		expect(calls.map((c) => [c.file, ...c.args])).toEqual([
			["/opt/homebrew/bin/brew", "--version"],
			["/opt/homebrew/bin/brew", "tap", "Gyoungwe/drone"],
			["/opt/homebrew/bin/brew", "list", "--cask", "drone"],
			["/opt/homebrew/bin/brew", "upgrade", "--cask", "Gyoungwe/drone/drone"],
		]);
		for (const call of calls) {
			expect(call.env.NONINTERACTIVE).toBe("1");
			expect(call.env.HOMEBREW_NO_ENV_HINTS).toBe("1");
		}
	});

	it("reports up-to-date when brew upgrade indicates no newer cask version", async () => {
		const execFile = vi.fn<ExecFileRunner>(async (_file, args) => {
			if (args[0] === "--version") return { stdout: "Homebrew 4.4.0\n", stderr: "" };
			if (args[0] === "tap") return { stdout: "", stderr: "" };
			if (args[0] === "list") return { stdout: "drone\n", stderr: "" };
			if (args[0] === "upgrade") {
				return {
					stdout: "",
					stderr: "Warning: Not upgrading drone, the latest version is already installed",
				};
			}
			throw new Error("unexpected");
		});

		const result = await upgradeHomebrewShell({ platform: "darwin", execFile });
		expect(result).toEqual({
			ok: true,
			updated: false,
			needsRestart: false,
			message: "当前壳体已是 Homebrew 最新版本",
		});
	});
});

describe("upgradeHomebrewShell fresh cask install", () => {
	it("installs with --force when cask is not yet managed by Homebrew", async () => {
		const calls: Array<readonly string[]> = [];
		const execFile = vi.fn<ExecFileRunner>(async (file, args) => {
			if (file === "/opt/homebrew/bin/brew") throw new Error("ENOENT");
			calls.push([file, ...args]);
			if (args[0] === "--version") return { stdout: "Homebrew 4.4.0\n", stderr: "" };
			if (args[0] === "tap") return { stdout: "", stderr: "" };
			if (args[0] === "list") throw new Error("Error: Cask 'drone' is not installed.");
			if (args[0] === "install") return { stdout: "🍺 drone was successfully installed!", stderr: "" };
			throw new Error("unexpected");
		});

		const result = await upgradeHomebrewShell({ platform: "darwin", execFile });
		expect(result).toEqual({
			ok: true,
			updated: true,
			needsRestart: true,
			message: "已通过 Homebrew 安装最新壳体，重启应用即可生效",
		});
		expect(calls).toEqual([
			["/usr/local/bin/brew", "--version"],
			["/usr/local/bin/brew", "tap", "Gyoungwe/drone"],
			["/usr/local/bin/brew", "list", "--cask", "drone"],
			["/usr/local/bin/brew", "install", "--cask", "--force", "Gyoungwe/drone/drone"],
		]);
	});
});

describe("upgradeHomebrewShell concurrency and redaction", () => {
	it("coalesces concurrent calls into a single in-flight brew execution", async () => {
		let releaseUpgrade: (() => void) | undefined;
		const upgradeBlocker = new Promise<void>((resolve) => {
			releaseUpgrade = resolve;
		});
		const execFile = vi.fn<ExecFileRunner>(async (_file, args) => {
			if (args[0] === "--version") return { stdout: "Homebrew 4.4.0\n", stderr: "" };
			if (args[0] === "tap") return { stdout: "", stderr: "" };
			if (args[0] === "list") return { stdout: "drone\n", stderr: "" };
			if (args[0] === "upgrade") {
				await upgradeBlocker;
				return { stdout: "", stderr: "" };
			}
			throw new Error("unexpected");
		});

		const first = upgradeHomebrewShell({ platform: "darwin", execFile });
		const second = upgradeHomebrewShell({ platform: "darwin", execFile });
		expect(first).toBe(second);

		releaseUpgrade?.();
		const [r1, r2] = await Promise.all([first, second]);
		expect(r1).toEqual(r2);
		expect(execFile).toHaveBeenCalledTimes(4);
	});

	it("redacts secrets and truncates error output to <= 240 chars", async () => {
		const secretLine =
			"fatal: could not access https://alice:s3cr3t@github.com/Gyoungwe/homebrew-drone.git " +
			"Bearer eyJhbGciOiJIUzI1NiJ9.abc.def ghp_1234567890abcdef token=mySecretToken " +
			"x".repeat(300);
		const execFile = vi.fn<ExecFileRunner>(async (_file, args) => {
			if (args[0] === "--version") return { stdout: "Homebrew 4.4.0\n", stderr: "" };
			throw Object.assign(new Error("Command failed"), { stderr: secretLine });
		});

		const result = await upgradeHomebrewShell({ platform: "darwin", execFile });
		expect(result.ok).toBe(false);
		expect(result.updated).toBe(false);
		expect(result.needsRestart).toBe(false);
		expect(result.releaseUrl).toBe(HOMEBREW_RELEASE_URL);
		expect(result.message.length).toBeLessThanOrEqual(240);
		expect(result.message).not.toContain("s3cr3t");
		expect(result.message).not.toContain("eyJhbGciOiJIUzI1NiJ9");
		expect(result.message).not.toContain("ghp_1234567890abcdef");
		expect(result.message).not.toContain("mySecretToken");
		expect(sanitizeHomebrewError({ message: "sk-abcdefgh123456" })).not.toContain("sk-abcdefgh123456");
	});
});
