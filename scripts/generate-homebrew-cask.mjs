#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function parseArgs(argv) {
	const opts = {
		version: "",
		arm64Sha256: "",
		x64Sha256: "",
		distDir: "",
		out: "",
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = argv[i + 1] ?? "";
		if (arg === "--version") {
			opts.version = next.replace(/^v/, "");
			i += 1;
		} else if (arg === "--arm64-sha256") {
			opts.arm64Sha256 = next;
			i += 1;
		} else if (arg === "--x64-sha256") {
			opts.x64Sha256 = next;
			i += 1;
		} else if (arg === "--dist-dir") {
			opts.distDir = next;
			i += 1;
		} else if (arg === "--out") {
			opts.out = next;
			i += 1;
		}
	}
	return opts;
}

export async function sha256File(filePath) {
	return new Promise((resolveHash, rejectHash) => {
		const hash = createHash("sha256");
		const stream = createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", rejectHash);
		stream.on("end", () => resolveHash(hash.digest("hex")));
	});
}

export function renderHomebrewCask({ version, arm64Sha256, x64Sha256 }) {
	const cleanVersion = String(version ?? "")
		.trim()
		.replace(/^v/, "");
	if (!VERSION_RE.test(cleanVersion)) {
		throw new Error(`Invalid cask version: "${version}"`);
	}
	const arm = String(arm64Sha256 ?? "")
		.trim()
		.toLowerCase();
	const intel = String(x64Sha256 ?? "")
		.trim()
		.toLowerCase();
	if (!SHA256_RE.test(arm)) throw new Error(`Invalid arm64 SHA-256: "${arm64Sha256}"`);
	if (!SHA256_RE.test(intel)) throw new Error(`Invalid x64 SHA-256: "${x64Sha256}"`);

	return `cask "drone" do
  arch arm: "arm64", intel: "x64"

  version "${cleanVersion}"
  sha256 arm:   "${arm}",
         intel: "${intel}"

  url "https://github.com/Gyoungwe/Drone/releases/download/v#{version}/drone-mac-#{arch}.dmg"
  name "Drone"
  desc "Local-first scientific research workbench built on the Pi coding agent"
  homepage "https://github.com/Gyoungwe/Drone"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :ventura"

  app "Drone.app"

  zap trash: [
    "~/Library/Application Support/Drone",
    "~/Library/Caches/ai.drone.desktop",
    "~/Library/Preferences/ai.drone.desktop.plist",
    "~/Library/Saved Application State/ai.drone.desktop.savedState",
  ]

  caveats <<~EOS
    Drone is distributed as an open-source ad-hoc signed macOS application.
    If macOS Gatekeeper blocks the first launch, clear the quarantine flag:
      xattr -cr /Applications/Drone.app
  EOS
end
`;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	let arm64Sha256 = opts.arm64Sha256;
	let x64Sha256 = opts.x64Sha256;
	if (opts.distDir) {
		const dir = resolve(opts.distDir);
		if (!arm64Sha256) arm64Sha256 = await sha256File(join(dir, "drone-mac-arm64.dmg"));
		if (!x64Sha256) x64Sha256 = await sha256File(join(dir, "drone-mac-x64.dmg"));
	}
	const ruby = renderHomebrewCask({
		version: opts.version,
		arm64Sha256,
		x64Sha256,
	});
	if (opts.out) {
		const outPath = resolve(opts.out);
		await mkdir(dirname(outPath), { recursive: true });
		await writeFile(outPath, ruby, "utf8");
		console.log(`Generated Homebrew cask at ${outPath}`);
	} else {
		process.stdout.write(ruby);
	}
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
