import { stat } from "node:fs/promises";
import { DELIVER_TOOL, MAX_DELIVERED_FILES } from "@drone/shared";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DeliveryGate } from "../handoffs/delivery-gate";
import { resolveShowImagePath } from "./show-image";

export const deliverFilesParams = Type.Object({
	files: Type.Array(
		Type.Object({
			path: Type.String({
				minLength: 1,
				description: "File path: absolute, relative to the working directory, or ~",
			}),
			title: Type.Optional(
				Type.String({ maxLength: 120, description: "Short title shown on the delivery card" }),
			),
			description: Type.Optional(
				Type.String({ maxLength: 400, description: "One-sentence summary of the file" }),
			),
		}),
		{ minItems: 1, maxItems: MAX_DELIVERED_FILES },
	),
});

export interface DeliverFilesDetails {
	files: Array<{
		path: string;
		title: string;
		description?: string;
		bytes: number;
		/** 分析结果：经审核 bot 复核通过才交付；independent = 审核方与请求方不是同一提供方。 */
		review?: { independent: boolean };
	}>;
}

/**
 * P17：交付工具。只校验文件存在并回传元数据（不读内容），UI 据此渲染横向交付卡，点击在右栏 PreviewHost 打开。
 * 有交付闸门时（bot 模式宿主），分析结果必须经审核 bot 复核通过，否则整次拒绝（T664）。
 */
export function makeDeliverFilesTool(gate?: DeliveryGate): ToolDefinition<typeof deliverFilesParams> {
	return {
		name: DELIVER_TOOL,
		label: "Deliver Files",
		description:
			"Hand finished deliverables (reports, figures, tables, notebooks) to the user as cards they can open. Call once at the end of a task with the final files only — not intermediate or scratch files.",
		promptSnippet: "deliver_files({files:[{path,title,description}]})",
		parameters: deliverFilesParams,
		execute: async (
			toolCallId,
			params,
			_signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<DeliverFilesDetails>> => {
			const files: DeliverFilesDetails["files"] = [];
			const missing: string[] = [];
			for (const f of params.files) {
				const path = resolveShowImagePath(f.path, ctx.cwd);
				const info = await stat(path).catch(() => null);
				if (!info?.isFile()) {
					missing.push(f.path);
					continue;
				}
				files.push({
					path,
					title: f.title?.trim() || (path.split(/[\\/]/).pop() ?? path),
					...(f.description ? { description: f.description } : {}),
					bytes: info.size,
				});
			}
			if (missing.length) throw new Error(`deliver_files: not found or not a file: ${missing.join(", ")}`);
			const reviewed = await gate?.check(
				files.map((file) => file.path),
				`deliver:${toolCallId}`,
				ctx.cwd,
			);
			for (const file of files) {
				const review = reviewed?.get(file.path);
				if (review) file.review = review;
			}
			return {
				content: [
					{
						type: "text",
						text: `Delivered ${files.length} file(s) to the user: ${files.map((f) => f.title).join(", ")}`,
					},
				],
				details: { files },
			};
		},
	};
}
