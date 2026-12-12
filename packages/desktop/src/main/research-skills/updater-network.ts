import { createHash } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import {
	getOfficialResearchSkillSource,
	type OfficialResearchSkillSourceId,
} from "@gyoungwe/drone-contracts";
import { COMMIT_RE } from "./store.ts";

export const MAX_ARCHIVE_BYTES = 350 * 1024 * 1024;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export async function fetchLatestCommit(
	id: OfficialResearchSkillSourceId,
	fetchImpl: FetchLike,
): Promise<string> {
	const entry = getOfficialResearchSkillSource(id);
	const response = await fetchImpl(`https://api.github.com/repos/${entry.repository}/commits/main`, {
		headers: { Accept: "application/vnd.github+json", "User-Agent": "Drone-research-skills/2" },
		signal: AbortSignal.timeout(30_000),
	});
	if (response.ok) {
		const value = (await response.json()) as { sha?: unknown };
		if (typeof value.sha !== "string" || !COMMIT_RE.test(value.sha)) {
			throw new Error(`${id}: invalid upstream commit`);
		}
		return value.sha;
	}
	if (response.status !== 403 && response.status !== 429) {
		throw new Error(`${id}: GitHub check failed (${response.status})`);
	}
	const feed = await fetchImpl(`https://github.com/${entry.repository}/commits/main.atom`, {
		headers: { Accept: "application/atom+xml", "User-Agent": "Drone-research-skills/2" },
		signal: AbortSignal.timeout(30_000),
	});
	if (!feed.ok) throw new Error(`${id}: GitHub check failed (${response.status}/${feed.status})`);
	const match = /Commit\/([0-9a-f]{40})/iu.exec(await feed.text())?.[1];
	if (!match) throw new Error(`${id}: invalid upstream commit feed`);
	return match.toLowerCase();
}

export async function downloadArchive(
	id: OfficialResearchSkillSourceId,
	commit: string,
	targetPath: string,
	fetchImpl: FetchLike,
	onProgress: (percent: number) => void,
): Promise<{ sha256: string; bytes: number }> {
	const entry = getOfficialResearchSkillSource(id);
	const response = await fetchImpl(`https://codeload.github.com/${entry.repository}/tar.gz/${commit}`, {
		headers: { "User-Agent": "Drone-research-skills/2" },
		signal: AbortSignal.timeout(10 * 60_000),
	});
	if (!response.ok || !response.body) throw new Error(`${id}: archive download failed (${response.status})`);
	const total = Number(response.headers.get("content-length") ?? 0);
	const hash = createHash("sha256");
	let bytes = 0;
	await fs.mkdir(dirname(targetPath), { recursive: true });
	const output = createWriteStream(targetPath, { flags: "wx" });
	try {
		for await (const chunk of Readable.fromWeb(response.body as never)) {
			const block = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			bytes += block.length;
			if (bytes > MAX_ARCHIVE_BYTES) throw new Error(`${id}: archive exceeds size limit`);
			hash.update(block);
			if (!output.write(block)) await new Promise<void>((resolve) => output.once("drain", resolve));
			if (total > 0) onProgress(Math.min(95, Math.round((bytes / total) * 95)));
		}
		await new Promise<void>((resolve, reject) =>
			output.end((error?: Error | null) => (error ? reject(error) : resolve())),
		);
	} catch (error) {
		output.destroy();
		throw error;
	}
	return { sha256: hash.digest("hex"), bytes };
}
