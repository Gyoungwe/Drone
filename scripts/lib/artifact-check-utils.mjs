import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function getCliArg(args, name) {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
}

export async function exists(path) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

export async function listRelativeFiles(root, prefix = "") {
	if (!(await exists(root))) return [];
	const entries = await readdir(root, { withFileTypes: true });
	const files = [];
	for (const entry of entries) {
		const rel = join(prefix, entry.name);
		if (entry.isDirectory()) files.push(...(await listRelativeFiles(join(root, entry.name), rel)));
		else if (entry.isFile()) files.push(rel);
	}
	return files;
}

export async function hashDirectoryFiles(root) {
	const files = (await listRelativeFiles(root)).sort();
	const hash = createHash("sha256");
	for (const file of files) {
		const bytes = await readFile(join(root, file));
		hash.update(file).update("\0").update(bytes);
	}
	return { files, sha256: hash.digest("hex") };
}

export async function findFile(root, fileName) {
	if (!(await exists(root))) return undefined;
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.name === fileName) return path;
		if (entry.isDirectory()) {
			const nested = await findFile(path, fileName);
			if (nested) return nested;
		}
	}
	return undefined;
}

export function createCheckRecorder(checks, { failThrows = false } = {}) {
	return function addCheck(id, status, detail, evidence = {}) {
		const normalized = status === "PASS" || status === "NOT_RUN" ? status : "FAIL";
		const entry = { id, status: normalized, detail, ...evidence };
		checks.push(entry);
		if (failThrows && normalized === "FAIL") throw new Error(`${id}: ${detail}`);
		return entry;
	};
}

export async function execFileChecked(command, commandArgs, options = {}) {
	try {
		return await execFileAsync(command, commandArgs, {
			maxBuffer: 32 * 1024 * 1024,
			...options,
		});
	} catch (error) {
		const detail = [error.message, error.stdout, error.stderr].filter(Boolean).join("\n");
		throw new Error(`${command} ${commandArgs.join(" ")} failed:\n${detail}`);
	}
}
