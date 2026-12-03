import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { type Static, Type } from "typebox";
import { hostText } from "../reply-language";
import type { ToolDefinition } from "../session-engine/sdk";

export type SandboxLanguage = "python" | "r";
export type SandboxClassification = "public" | "internal" | "controlled" | "restricted";

export interface SandboxRunInput {
	readonly requestId: string;
	readonly language: SandboxLanguage;
	readonly code: string;
	/** Absolute, verified `<project>/runs/<…>` directory. */
	readonly runDirectory: string;
	readonly image: string;
	readonly timeoutMs: number;
	readonly maxOutputBytes: number;
	readonly dataClassification: SandboxClassification;
}

export interface SandboxRunOutcome {
	readonly exitCode: number;
	readonly outputs: readonly { text: string; contentKind: string; classification: SandboxClassification }[];
	readonly durationMs: number;
	readonly producedBytes: number;
}

/** The host's bounded container executor (no network, the run directory as the only writable mount). */
export interface SandboxRunPort {
	run(projectRoot: string, input: SandboxRunInput, signal?: AbortSignal): Promise<SandboxRunOutcome>;
}

const classification = Type.Union([
	Type.Literal("public"),
	Type.Literal("internal"),
	Type.Literal("controlled"),
	Type.Literal("restricted"),
]);
const parameters = Type.Object(
	{
		v: Type.Literal(1),
		requestId: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9._:-]+$" }),
		language: Type.Union([Type.Literal("python"), Type.Literal("r")]),
		code: Type.String({ minLength: 1, maxLength: 1_000_000 }),
		runDirectory: Type.String({ minLength: 6, maxLength: 4096 }),
		image: Type.String({ minLength: 1, maxLength: 512 }),
		timeoutMs: Type.Integer({ minimum: 1, maximum: 120_000 }),
		maxOutputBytes: Type.Integer({ minimum: 1, maximum: 1_000_000 }),
		dataClassification: classification,
	},
	{ additionalProperties: false },
);

const FORBIDDEN = /[",\p{Cc}]/u;

/**
 * `runDirectory` is `runs/<relative path>` inside the session's trusted project. Commas, quotes and
 * control characters are refused (they would break the container mount argument), and the real
 * path must stay inside `<project>/runs` after symlinks resolve.
 */
export async function verifyRunDirectory(projectRoot: string, runDirectory: string): Promise<string> {
	if (FORBIDDEN.test(runDirectory) || FORBIDDEN.test(projectRoot))
		throw new Error("runDirectory contains a comma, quote or control character");
	if (isAbsolute(runDirectory) || !runDirectory.startsWith("runs/"))
		throw new Error("runDirectory must be a project-relative path under runs/");
	const project = await realpath(projectRoot);
	const runs = resolve(project, "runs");
	const target = resolve(project, runDirectory);
	const part = relative(runs, target);
	if (!part || isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`))
		throw new Error("runDirectory escapes the project's runs/ directory");
	let existing = target;
	for (;;) {
		const stat = await lstat(existing).catch(() => undefined);
		if (stat) break;
		const parent = resolve(existing, "..");
		if (parent === existing) break;
		existing = parent;
	}
	const real = await realpath(existing);
	const realRuns = await realpath(runs).catch(() => runs);
	const inside = relative(realRuns, real);
	if (real !== project && (isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)))
		throw new Error("runDirectory escapes the project's runs/ directory through a symbolic link");
	return target;
}

/** `compute_sandbox_run` (pi-discovery README "Remote execution"); main sessions only. */
export function makeSandboxRunTool(port: SandboxRunPort): ToolDefinition {
	return {
		name: "compute_sandbox_run",
		label: "Compute · sandbox run",
		description:
			"Run approved Python or R code in the host's bounded container (network disabled, writes only to the run directory). Called by pi-discovery.",
		parameters,
		execute: async (_id, raw, signal, _update, ctx) => {
			const input = raw as Static<typeof parameters>;
			if (!ctx.isProjectTrusted()) throw new Error("compute_sandbox_run needs a trusted project");
			const runDirectory = await verifyRunDirectory(ctx.cwd, input.runDirectory);
			const approved = await ctx.ui.confirm(
				hostText("受限容器执行", "Bounded container execution"),
				[
					`${hostText("目录", "Directory")}: ${input.runDirectory}`,
					`${hostText("镜像", "Image")}: ${input.image}`,
					`${hostText("语言", "Language")}: ${input.language}`,
					`${hostText("数据分类", "Data classification")}: ${input.dataClassification}`,
					hostText(
						"禁用网络；只写这个 runs 子目录。",
						"Network disabled; writes only to this runs directory.",
					),
				].join("\n"),
				{ signal },
			);
			if (!approved) throw new Error("The user declined the container run");
			const { v: _v, ...request } = input;
			const outcome = await port.run(ctx.cwd, { ...request, runDirectory }, signal);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({ exitCode: outcome.exitCode, durationMs: outcome.durationMs }),
					},
				],
				details: { v: 1, ...outcome },
			};
		},
	} as ToolDefinition;
}
