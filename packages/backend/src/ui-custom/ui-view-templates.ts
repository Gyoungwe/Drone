import type { UiSpecV1 } from "@gyoungwe/drone-contracts";

/**
 * 3 built-in declarative bioinformatics research templates (strictly conformant to UiSpecV1).
 * Users can inspect, clone, customize, or export any template as a `.drone-view.json` bundle.
 */
export const BUILTIN_UI_VIEW_TEMPLATES: readonly UiSpecV1[] = [
	{
		schemaVersion: 1,
		id: "deg-summary",
		title: "差异表达结果卡 (DEG Summary)",
		description: "RNA-seq 差异表达基因统计、阈值核验与一键复跑 DESeq2 面板",
		mounts: ["inline", "inspector", "dock"],
		root: "root_stack",
		state: { padjMax: 0.05, log2FcMin: 1.0, showUpOnly: false },
		elements: {
			root_stack: {
				type: "Stack",
				props: { direction: "column", gap: "md" },
				children: ["kpi_grid", "top_deg_table", "qc_bar", "action_row"],
			},
			kpi_grid: {
				type: "Grid",
				props: { columns: 3, gap: "sm" },
				children: ["m_total", "m_up", "m_down"],
			},
			m_total: {
				type: "Metric",
				props: { label: "显著差异基因", value: "1,284", unit: "padj <= 0.05", tone: "ok" },
			},
			m_up: { type: "Metric", props: { label: "显著上调", value: "712", delta: "+55.5%", tone: "ok" } },
			m_down: { type: "Metric", props: { label: "显著下调", value: "572", delta: "-44.5%", tone: "warn" } },
			top_deg_table: {
				type: "Table",
				props: {
					caption: "Top 差异表达基因摘要",
					compact: true,
					columns: [
						{ key: "gene", label: "Gene" },
						{ key: "log2fc", label: "log2FC", align: "right", numeric: true },
						{ key: "padj", label: "padj", align: "right", numeric: true },
					],
					rows: [
						{ gene: "ISG15", log2fc: 3.42, padj: "1.2e-18" },
						{ gene: "IFIT1", log2fc: 2.91, padj: "4.8e-15" },
						{ gene: "COL1A1", log2fc: -2.14, padj: "8.1e-11" },
					],
				},
			},
			qc_bar: {
				type: "BarRow",
				props: {
					label: "样本 PCA 分离度 (PC1 解释方差)",
					value: 78,
					max: 100,
					displayValue: "78%",
					tone: "ok",
				},
			},
			action_row: {
				type: "Stack",
				props: { direction: "row", gap: "sm", wrap: true },
				children: ["btn_rerun", "btn_open_csv", "btn_toggle_up"],
			},
			btn_rerun: {
				type: "Button",
				props: { label: "按当前阈值重跑富集", variant: "primary", size: "sm", actionId: "rerun_enrichment" },
			},
			btn_open_csv: {
				type: "Button",
				props: { label: "打开 DEG 表", variant: "secondary", size: "sm", actionId: "open_deg_csv" },
			},
			btn_toggle_up: {
				type: "Button",
				props: { label: "仅看上调基因", variant: "ghost", size: "sm", actionId: "toggle_up_only" },
			},
		},
		actions: {
			rerun_enrichment: {
				kind: "send_prompt",
				prompt:
					"请按 padj <= {{state.padjMax}} 且 |log2FC| >= {{state.log2FcMin}} 重新执行 GO/KEGG 富集分析并更新结果摘要。",
			},
			open_deg_csv: { kind: "open_file", path: "results/deg_results.tsv" },
			toggle_up_only: { kind: "toggle_state", key: "showUpOnly" },
		},
		metadata: { author: "Drone Built-in", tags: ["rnaseq", "deg", "bioinfo"], templateId: "deg-summary" },
	},
	{
		schemaVersion: 1,
		id: "literature-audit",
		title: "文献核查进度板 (Literature Audit)",
		description: "追踪引用元数据核验、DOI 交叉校验与证据链覆盖率",
		mounts: ["inspector", "dock", "home"],
		root: "audit_root",
		state: { activeTab: "overview" },
		elements: {
			audit_root: {
				type: "Stack",
				props: { direction: "column", gap: "md" },
				children: ["status_row", "audit_tabs", "audit_actions"],
			},
			status_row: {
				type: "Stack",
				props: { direction: "row", gap: "sm", align: "center", justify: "between" },
				children: ["audit_title", "audit_badge"],
			},
			audit_title: { type: "Text", props: { content: "参考文献交叉核验与主张对齐", variant: "subheading" } },
			audit_badge: { type: "Badge", props: { label: "核验中 · 92%", tone: "working" } },
			audit_tabs: {
				type: "Tabs",
				props: {
					bindStateKey: "activeTab",
					defaultTab: "overview",
					tabs: [
						{ id: "overview", label: "进度总览", elementId: "tab_overview" },
						{ id: "issues", label: "待复核条目", elementId: "tab_issues" },
					],
				},
			},
			tab_overview: {
				type: "Card",
				props: { title: "核验指标", density: "compact" },
				children: ["bar_verified", "kv_sources", "link_crossref"],
			},
			bar_verified: {
				type: "BarRow",
				props: { label: "DOI / 元数据已核实", value: 46, max: 50, displayValue: "46 / 50", tone: "ok" },
			},
			kv_sources: {
				type: "KeyValue",
				props: {
					layout: "horizontal",
					items: [
						{ key: "CrossRef / OpenAlex 一致", value: "46 篇", tone: "ok" },
						{ key: "卷期/年份偏差", value: "3 篇", tone: "warn" },
						{ key: "待人工补证", value: "1 篇", tone: "err" },
					],
				},
			},
			link_crossref: {
				type: "Link",
				props: { label: "查看 OpenAlex 数据源说明", href: "https://openalex.org/", external: true },
			},
			tab_issues: {
				type: "EmptyState",
				props: {
					title: "点击下方按钮拉取最新核验清单",
					hint: "自动比对 PMID、DOI 与正文引用主张一致性",
					actionId: "run_audit",
					actionLabel: "重新核验全部引用",
				},
			},
			audit_actions: {
				type: "Stack",
				props: { direction: "row", gap: "sm" },
				children: ["btn_run_audit", "btn_open_lit"],
			},
			btn_run_audit: {
				type: "Button",
				props: { label: "运行引用复核", variant: "primary", size: "sm", actionId: "run_audit" },
			},
			btn_open_lit: {
				type: "Button",
				props: { label: "前往文献库", variant: "secondary", size: "sm", actionId: "goto_literature" },
			},
		},
		actions: {
			run_audit: {
				kind: "send_prompt",
				prompt: "请核查当前稿件的全部参考文献元数据与正文主张一致性，并列出异常条目。",
			},
			goto_literature: { kind: "open_route", route: "literature" },
		},
		metadata: {
			author: "Drone Built-in",
			tags: ["literature", "citations", "audit"],
			templateId: "literature-audit",
		},
	},
	{
		schemaVersion: 1,
		id: "bioinfo-pipeline",
		title: "生信流程监控卡 (Bioinfo Pipeline)",
		description: "监控 FastQC / STAR / FeatureCounts 阶段进度、命令模板与日志入口",
		mounts: ["inline", "inspector", "dock", "home"],
		root: "pipe_root",
		state: { threads: 16, dryRun: true },
		elements: {
			pipe_root: {
				type: "Stack",
				props: { direction: "column", gap: "md" },
				children: ["pipe_metrics", "pipe_divider", "stage_fastqc", "stage_star", "cmd_preview", "pipe_btns"],
			},
			pipe_metrics: {
				type: "Grid",
				props: { columns: 2, gap: "sm" },
				children: ["pm_samples", "pm_pass"],
			},
			pm_samples: {
				type: "Metric",
				props: { label: "队列样本", value: "12", unit: "paired-end", tone: "neutral" },
			},
			pm_pass: { type: "Metric", props: { label: "质控通过率", value: "91.7%", delta: "11/12", tone: "ok" } },
			pipe_divider: { type: "Divider", props: { label: "流水线阶段" } },
			stage_fastqc: {
				type: "BarRow",
				props: { label: "1. FastQC & MultiQC", value: 100, max: 100, displayValue: "完成", tone: "ok" },
			},
			stage_star: {
				type: "BarRow",
				props: { label: "2. STAR 比对与定量", value: 65, max: 100, displayValue: "65%", tone: "warn" },
			},
			cmd_preview: {
				type: "CodeBlock",
				props: {
					caption: "只读 Dry-Run 预览命令",
					language: "bash",
					copyable: true,
					code: "nextflow run nf-core/rnaseq -profile docker --input samplesheet.csv --outdir results -stub-run",
				},
			},
			pipe_btns: {
				type: "Stack",
				props: { direction: "row", gap: "sm", wrap: true },
				children: ["btn_check_qc", "btn_copy_cmd", "btn_open_multiqc"],
			},
			btn_check_qc: {
				type: "Button",
				props: { label: "运行质控复检技能", variant: "primary", size: "sm", actionId: "run_qc_skill" },
			},
			btn_copy_cmd: {
				type: "Button",
				props: { label: "复制 Dry-Run 命令", variant: "secondary", size: "sm", actionId: "copy_nf_cmd" },
			},
			btn_open_multiqc: {
				type: "Button",
				props: { label: "打开 MultiQC 报告", variant: "ghost", size: "sm", actionId: "open_multiqc" },
			},
		},
		actions: {
			run_qc_skill: { kind: "run_skill", skillSlug: "bio-qc", args: "results/multiqc_data" },
			copy_nf_cmd: {
				kind: "copy_text",
				text: "nextflow run nf-core/rnaseq -profile docker --input samplesheet.csv --outdir results -stub-run",
			},
			open_multiqc: { kind: "open_file", path: "results/multiqc_report.html" },
		},
		metadata: {
			author: "Drone Built-in",
			tags: ["pipeline", "rnaseq", "qc"],
			requiredSkills: ["bio-qc"],
			templateId: "bioinfo-pipeline",
		},
	},
];

export function cloneBuiltinUiViewTemplates(): UiSpecV1[] {
	return structuredClone([...BUILTIN_UI_VIEW_TEMPLATES]);
}

export function getBuiltinUiViewTemplate(id: string): UiSpecV1 | null {
	const found = BUILTIN_UI_VIEW_TEMPLATES.find((tpl) => tpl.id === id);
	return found ? structuredClone(found) : null;
}
