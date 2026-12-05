#!/usr/bin/env node
/**
 * Dual-engine lifecycle hook (Antigravity `.agents/hooks.json` + Claude Code `.claude/settings.json`)
 * for GoogleChrome/modern-web-guidance:
 *   1. SessionStart: throttled (12h) version check & auto-update of CLI + global skills.
 *   2. PreToolUse / PostToolUse / Stop: enforces consulting `modern-web-guidance` (search + retrieve)
 *      before editing renderer UI files (`packages/desktop/src/renderer/**`) and verifies edits before stop.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../../scripts/is-main-module.mjs";
import {
	canonicalizeNearest,
	dispatchHookMain,
	emitDecision,
	extractMwgInvocations,
	extractToolPath,
	hookEnv,
	listChangedRepoFiles,
	maybeAutoUpdate,
	readJsonSafe,
	resolveWorktreeContext,
	runLegacyScan,
	stateRoot,
	TWELVE_HOURS_MS,
	writeJsonSafe,
} from "./modern-web-guidance-support.mjs";

const REPO_FALLBACK = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const UI_PREFIX = "packages/desktop/src/renderer/";
const UI_EXT_RE = /\.(?:tsx|jsx|css|html)$/;
const UI_SKIP_RE = /(?:^|\/)(?:__tests__|i18n)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function receiptPath(root) {
	const digest = createHash("sha256").update(canonicalizeNearest(root)).digest("hex").slice(0, 16);
	return join(stateRoot(), "receipts", `${digest}.json`);
}

function loadReceipt(ctx) {
	const saved = readJsonSafe(receiptPath(ctx.root));
	const sameBranch = !saved?.branch || !ctx.branch || saved.branch === ctx.branch;
	if (saved && sameBranch && Date.now() - Number(saved.updatedAt) < TWELVE_HOURS_MS) {
		return saved;
	}
	return {
		worktreeRoot: ctx.root,
		branch: ctx.branch,
		headSha: ctx.headSha,
		updatedAt: Date.now(),
		searches: [],
		retrieves: [],
		guidesRead: [],
		trivialAck: null,
	};
}

function saveReceipt(ctx, receipt) {
	const next = {
		...receipt,
		worktreeRoot: ctx.root,
		branch: ctx.branch,
		headSha: ctx.headSha,
		updatedAt: Date.now(),
	};
	writeJsonSafe(receiptPath(ctx.root), next);
	return next;
}

function isConfirmed(receipt) {
	return receipt.retrieves.length > 0 || receipt.guidesRead.length > 0 || Boolean(receipt.trivialAck);
}

export function isUiTargetFile(relPath) {
	const norm = relPath.replaceAll("\\", "/");
	return norm.startsWith(UI_PREFIX) && UI_EXT_RE.test(norm) && !UI_SKIP_RE.test(norm);
}

function toRepoRelPath(root, rawPath, baseDir = root) {
	if (!rawPath || typeof rawPath !== "string") return "";
	return relative(canonicalizeNearest(root), canonicalizeNearest(resolve(baseDir, rawPath))).replaceAll(
		"\\",
		"/",
	);
}

function uniquePush(list, value) {
	if (value && !list.includes(value)) list.push(value);
}

function recordToolObservation(ctx, commandLine, filePath) {
	const receipt = loadReceipt(ctx);
	let touched = false;
	for (const hit of extractMwgInvocations(commandLine)) {
		if (hit.sub === "retrieve") uniquePush(receipt.retrieves, hit.arg);
		else uniquePush(receipt.searches, hit.arg);
		touched = true;
	}
	const normRead = (filePath ?? "").replaceAll("\\", "/");
	const guideMatch = normRead.match(/modern-web-guidance\/.*guides\/(.+\.md)$/);
	if (guideMatch) {
		uniquePush(receipt.guidesRead, guideMatch[1]);
		touched = true;
	}
	if (touched) saveReceipt(ctx, receipt);
}

function buildMissingGuidanceMessage(relPath, receipt) {
	if (receipt.searches.length > 0) {
		return `[UI Modern-Web-Guidance Gate] 已检测到 search 记录（${receipt.searches.join(", ")}），但尚未读取具体指南。请先执行：\n  DISABLE_TELEMETRY=1 modern-web-guidance retrieve "<guide-id>"\n阅读方案后再修改 ${relPath}（目标内核 Electron 43 / Chromium 150）。`;
	}
	return `[UI Modern-Web-Guidance Gate] 修改前端 UI 文件（${relPath}）前，必须先通过 modern-web-guidance 检索现代 Web 平台原生方案：\n  1) DISABLE_TELEMETRY=1 modern-web-guidance search "<2-5 word English query>"\n  2) DISABLE_TELEMETRY=1 modern-web-guidance retrieve "<guide-id>"\n（目标内核 Electron 43 / Chromium 150，优先使用原生 <dialog> / Popover / Anchor Positioning / @container / CSS.highlights / field-sizing，不写旧浏览器兼容兜底；若仅改纯文案或重命名，执行 node .claude/hooks/modern-web-guidance-hook.mjs --ack-trivial "<原因>" 确认后继续。）`;
}

function listChangedUiFiles(root) {
	return listChangedRepoFiles(root).filter((f) => isUiTargetFile(f));
}

function runStopUiVerification(root, uiFiles) {
	if (process.env.DRONE_MWG_SKIP_STOP_VERIFY === "1") return [];
	const env = hookEnv();
	const failures = [...runLegacyScan(root, uiFiles, env)];
	if (process.env.DRONE_MWG_SKIP_REPO_CHECKS === "1") return failures;
	const checks = [
		["npx", ["biome", "check", "--no-errors-on-unmatched", ...uiFiles]],
		["node", ["scripts/check-structure.mjs"]],
		["npm", ["run", "typecheck", "-w", "packages/desktop"]],
	];
	for (const [cmd, args] of checks) {
		const res = spawnSync(cmd, args, { cwd: root, env, encoding: "utf8", timeout: 55000 });
		if (res.status !== 0) {
			const errLine = res.error ? `${res.error.message}\n` : "";
			failures.push(
				`$ ${cmd} ${args.join(" ")}\n${errLine}${res.stdout ?? ""}${res.stderr ?? ""}`.slice(-3000),
			);
		}
	}
	return failures;
}

function isToolError(payload) {
	if (payload.error || payload.is_error) return true;
	const resp = payload.tool_response;
	if (resp && typeof resp === "object") {
		if (resp.is_error) return true;
		if (typeof resp.exit_code === "number" && resp.exit_code !== 0) return true;
	}
	return false;
}

function handlePreToolUse(engine, ctx, payload) {
	const baseDir = payload.cwd ? resolve(payload.cwd) : ctx.root;
	const relPath = toRepoRelPath(ctx.root, extractToolPath(payload), baseDir);
	if (!isUiTargetFile(relPath)) return emitDecision(engine, "PreToolUse", { block: false });
	const receipt = loadReceipt(ctx);
	if (isConfirmed(receipt)) return emitDecision(engine, "PreToolUse", { block: false });
	return emitDecision(engine, "PreToolUse", {
		block: true,
		reason: buildMissingGuidanceMessage(relPath, receipt),
	});
}

function handleStop(engine, ctx, payload) {
	if (
		payload.continuationActive ||
		payload.stop_hook_active ||
		payload.error ||
		(payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL")
	) {
		return emitDecision(engine, "Stop", { block: false });
	}
	const uiFiles = listChangedUiFiles(ctx.root);
	if (uiFiles.length === 0) return emitDecision(engine, "Stop", { block: false });
	const receipt = loadReceipt(ctx);
	if (!isConfirmed(receipt)) {
		return emitDecision(engine, "Stop", {
			block: true,
			reason: `${buildMissingGuidanceMessage(uiFiles[0], receipt)}\n请检索并对照指南核验本次 UI 改动后再结束本轮。`,
		});
	}
	const failures = runStopUiVerification(ctx.root, uiFiles);
	if (failures.length > 0) {
		return emitDecision(engine, "Stop", {
			block: true,
			reason: `[UI Stop Verification Failed] UI 改动尚未通过静态/类型验证，请对照已检索的 modern-web-guidance 指南修复后再结束：\n\n${failures.join("\n\n")}`,
		});
	}
	return emitDecision(engine, "Stop", { block: false });
}

function handleHookInvocation(engine, event, payload) {
	const ctx = resolveWorktreeContext(payload.cwd, REPO_FALLBACK);
	if (event === "SessionStart") {
		const up = maybeAutoUpdate(false);
		const notice = up.updated
			? `[modern-web-guidance] 已自动更新 ${up.from ?? "uninstalled"} -> v${up.to}（UI 开发先 search + retrieve 原生方案，改完验证）。`
			: "";
		return emitDecision(engine, event, { block: false, notice });
	}
	if (event === "PostToolUse") {
		if (!isToolError(payload)) {
			const cmd = payload.toolCall?.args?.CommandLine ?? payload.tool_input?.command ?? "";
			recordToolObservation(ctx, cmd, extractToolPath(payload));
		}
		return emitDecision(engine, event, { block: false });
	}
	if (event === "PreToolUse") return handlePreToolUse(engine, ctx, payload);
	if (event === "Stop") return handleStop(engine, ctx, payload);
	return emitDecision(engine, event, { block: false });
}

function runCliCommand(values) {
	const ctx = resolveWorktreeContext(
		typeof values.cwd === "string" ? values.cwd : process.cwd(),
		REPO_FALLBACK,
	);
	if (values["auto-update"]) {
		console.log(JSON.stringify(maybeAutoUpdate(Boolean(values.force))));
		return true;
	}
	if (values["ack-trivial"] !== undefined) {
		const reason = typeof values["ack-trivial"] === "string" ? values["ack-trivial"].trim() : "";
		const receipt = loadReceipt(ctx);
		receipt.trivialAck = reason || "trivial-ui-edit";
		console.log(JSON.stringify(saveReceipt(ctx, receipt)));
		return true;
	}
	if (typeof values.record === "string" && values.record.trim()) {
		const receipt = loadReceipt(ctx);
		uniquePush(receipt.retrieves, values.record.trim());
		console.log(JSON.stringify(saveReceipt(ctx, receipt)));
		return true;
	}
	if (values.status) {
		const update = readJsonSafe(join(stateRoot(), "update-state.json"));
		console.log(JSON.stringify({ receipt: loadReceipt(ctx), update }));
		return true;
	}
	return false;
}

if (isMainModule(import.meta.url)) {
	dispatchHookMain(
		{ "ack-trivial": { type: "string" }, record: { type: "string" } },
		runCliCommand,
		handleHookInvocation,
	);
}
