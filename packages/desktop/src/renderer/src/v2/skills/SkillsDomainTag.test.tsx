// @vitest-environment jsdom
import type { LoadedSkill } from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore, useT } from "../../i18n";
import { CapabilityRow, type RowEnv } from "./CapabilityRow";
import { buildInstalled, type CapSources } from "./capability-items";
import { SkillPreviewPane } from "./SkillPreviewPane";

vi.mock("../../api", () => ({
	getPi: () => ({
		previewFile: vi.fn().mockResolvedValue({ text: "# ATAC Peak QC\nRun QC." }),
		openResourceExternal: vi.fn(),
		fileAction: vi.fn(),
	}),
}));

const EMPTY_ENV: RowEnv = {
	rows: [],
	ctx: { skillNames: ["atac-peak-qc", "plain-skill"], extensionNames: [], mcpNames: [] },
	cwd: "/work/project",
	onConfig: vi.fn(),
	onChanged: vi.fn(),
	onSelect: vi.fn(),
	selectedId: null,
};

function Harness({ skills }: { skills: LoadedSkill[] }) {
	const t = useT();
	const sources: CapSources = {
		skills,
		repositories: [],
		mcpConfig: null,
		mcpStatus: null,
		zotero: null,
		institutional: null,
		configured: [],
		pluginSources: [],
	};
	const items = buildInstalled(sources, t, "zh");
	return (
		<div>
			{items.map((item) => (
				<div key={item.id}>
					<CapabilityRow item={item} env={EMPTY_ENV} />
					<SkillPreviewPane item={item} env={EMPTY_ENV} />
				</div>
			))}
		</div>
	);
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
});

afterEach(() => {
	cleanup();
});

describe("Skills domain tag & classification source", () => {
	it("renders MetaTag domain in skill row and domain source in drawer & preview, omitting empty shells", () => {
		render(
			<Harness
				skills={[
					{
						name: "atac-peak-qc",
						description: "ATAC-seq peak QC workflow",
						scope: "project",
						source: "project",
						path: "/work/project/.pi/skills/atac-peak-qc/SKILL.md",
						disableModelInvocation: false,
						domain: "genomics",
						domainLabel: "基因组与序列进化",
						domainSource: "laya-local",
					},
					{
						name: "plain-skill",
						description: "Unclassified skill",
						scope: "user",
						source: "user",
						path: "/Users/test/.pi/agent/skills/plain-skill/SKILL.md",
						disableModelInvocation: false,
					},
				]}
			/>,
		);

		expect(screen.getByTestId("v2-cap-domain-skill:atac-peak-qc").textContent).toBe("基因组与序列进化");
		expect(screen.queryByTestId("v2-cap-domain-skill:plain-skill")).toBeNull();

		expect(screen.getByTestId("v2-skill-preview-domain").textContent).toContain("基因组与序列进化");
		expect(screen.getByTestId("v2-skill-preview-domain-source").textContent).toContain("Laya 自动归类");

		const manageButtons = screen.getAllByRole("button", { name: "管理" });
		fireEvent.click(manageButtons[0] as HTMLElement);
		expect(screen.getByTestId("v2-cap-domain-detail-skill:atac-peak-qc").textContent).toContain(
			"Laya 自动归类",
		);
	});
});
