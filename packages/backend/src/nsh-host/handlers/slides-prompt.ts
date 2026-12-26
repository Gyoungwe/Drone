import { resolve } from "node:path";
import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";
import { isWithinDirectory } from "./settings-guards";
import { readManifestFile } from "./slides-history-store";
import { normalizeTemplateId } from "./slides-store";

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

export function sanitizePromptField(raw: string, maxLen = 200): string {
	return raw
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(/\p{Cc}/gu, "")
		.trim()
		.slice(0, maxLen);
}

function resolveSafeTemplateRoot(templatesDir: string, rawTemplateId: string | undefined): string | null {
	const id = normalizeTemplateId(rawTemplateId);
	if (!id) return null;
	const target = resolve(templatesDir, `${id}.pptx`);
	if (!isWithinDirectory(target, templatesDir) || target === templatesDir) {
		fail("INVALID_ARGS", "Template path escapes templates directory");
	}
	return target;
}

export function buildInitialDeckPrompt(
	deck: proto.SlideDeckRecord,
	pythonEnv: string,
	templatesDir: string,
	input: proto.CreateSlideDeckInput,
): string {
	const lines = [
		`[Slide Studio] 请使用 ppt-master 技能为演示《${sanitizePromptField(deck.title, 120)}》开展创作。`,
		`- deck_dir: ${sanitizePromptField(deck.deckDir, 512)}`,
		`- binding_mode: ${deck.bindingMode}`,
		`- aspect_ratio: ${deck.aspectRatio}`,
		`- mode: ${deck.generationMode}`,
		`- python_env: ${sanitizePromptField(pythonEnv, 512)}`,
	];
	const tplRoot = resolveSafeTemplateRoot(templatesDir, deck.templateId);
	if (tplRoot) lines.push(`- explicit template root: ${tplRoot}`);
	if (input.assets && input.assets.length > 0) {
		lines.push("- source_assets:");
		for (const asset of input.assets.slice(0, 12)) {
			const kind = sanitizePromptField(String(asset.kind ?? ""), 32);
			const label = sanitizePromptField(String(asset.label ?? ""), 120);
			const ref = sanitizePromptField(String(asset.pathOrId ?? ""), 320);
			lines.push(`  * [${kind}] ${label}: ${ref}`);
		}
	}
	if (input.prompt?.trim()) lines.push(`- user_request: ${sanitizePromptField(input.prompt, 1000)}`);
	lines.push(
		deck.generationMode === "guided"
			? "请先给出完整大纲、页数规划与风格配色供确认，待确认后再逐页生成 SVG 与演讲备注。"
			: "请直接规划结构并在 deck_dir 下完成全部 SVG 页面、演讲备注与可编辑 .pptx 输出。",
	);
	return lines.join("\n");
}

function formatUserEditedSlidesLine(
	guards: Readonly<Record<string, proto.SlideUserEditGuard>>,
): string | null {
	const entries = Object.entries(guards);
	if (entries.length === 0) return null;
	const parts = entries.slice(0, 12).map(([slideId, guard]) => {
		const safeId = sanitizePromptField(slideId, 80);
		const safeSummary = sanitizePromptField(guard.summary || "用户手动修改", 80);
		if (guard.lockedByUser) {
			return `${safeId}（已锁定，禁止覆写；${safeSummary}）`;
		}
		const elems = guard.touchedElements.length
			? `，元素: ${guard.touchedElements
					.slice(0, 6)
					.map((e) => sanitizePromptField(e, 40))
					.join("/")}`
			: "";
		return `${safeId}（rev ${sanitizePromptField(guard.lastUserRevId, 20)}${elems}；${safeSummary}）`;
	});
	return `- user_edited_slides: ${parts.join("；")}。请尊重用户手改与锁定状态，优先使用 slide_inspect / slide_edit 结构化工具按需局部修改，切勿直接覆写非目标页面。`;
}

export async function buildStructuredActionPrompt(
	deck: proto.SlideDeckRecord,
	pythonEnv: string,
	templatesDir: string,
	action: proto.SlideActionKind,
	slideIndex?: number,
	templateId?: string,
): Promise<string> {
	const header = [
		`[Slide Studio] 请使用 ppt-master 技能在演示目录中执行操作（${action}）。`,
		`- deck_dir: ${sanitizePromptField(deck.deckDir, 512)}`,
		`- binding_mode: ${deck.bindingMode}`,
		`- python_env: ${sanitizePromptField(pythonEnv, 512)}`,
	];
	const tplRoot = resolveSafeTemplateRoot(
		templatesDir,
		templateId !== undefined ? templateId : deck.templateId,
	);
	if (tplRoot) header.push(`- explicit template root: ${tplRoot}`);
	const manifest = await readManifestFile(deck.deckDir).catch(() => null);
	const guardLine = manifest ? formatUserEditedSlidesLine(manifest.userEditGuards) : null;
	if (guardLine) header.push(guardLine);

	if (action === "export_pptx") {
		header.push("请基于当前最新幻灯片产物导出或更新原生可编辑 .pptx 文件到 deck_dir。");
	} else if (action === "visual_review") {
		header.push("请对当前演示进行视觉审阅并更新 review/ 审阅图与改进建议。");
	} else if (action === "apply_template") {
		header.push("请按上述 explicit template root 统一套用母版风格并更新页面与备注。");
	} else if (action === "regenerate_slide") {
		header.push(
			slideIndex
				? `请重新设计与生成第 ${slideIndex} 页幻灯片及其对应演讲备注，保持与其他页面风格一致。`
				: "请重新优化当前页面布局与视觉层级，保持整套演示风格一致。",
		);
	}
	return header.join("\n");
}
