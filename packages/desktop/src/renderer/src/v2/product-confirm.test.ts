// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
	installUpdate: vi.fn(async () => undefined),
	restartForResearchSkills: vi.fn(async () => undefined),
	fileAction: vi.fn(async () => null),
}));
vi.mock("../api", () => ({ getPi: () => pi }));

import { buildFileMenu } from "../components/ui/file-menu";
import { translate } from "../i18n";
import { installUpdateWithGuard } from "../lib/install-update-app";
import { restartForResearchSkillsWithGuard } from "../lib/restart-research-skills";
import { useTranscriptStore } from "../stores/transcript";
import { useConfirmStore } from "./confirm-store";
import { askRestartConfirm, askTrashConfirm } from "./product-confirms";

// T727: the three window.confirm calls V2 can reach (install update, restart for research skills, move a file
// to the trash) now go through the product dialog. The question itself stays: declining still does nothing.

const t = ((key: string, params?: Record<string, string | number>) =>
	translate("zh", key as never, params)) as unknown as Parameters<typeof buildFileMenu>[1];

async function answer(ok: boolean) {
	await vi.waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
	useConfirmStore.getState().settle(ok);
}

describe("V2 confirmations use the product dialog (T727)", () => {
	const nativeConfirm = vi.fn(() => true);
	beforeEach(() => {
		vi.stubGlobal("confirm", nativeConfirm);
		useTranscriptStore.setState({ bySession: { s1: { agentActive: true } } } as never);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.clearAllMocks();
		useConfirmStore.setState({ pending: null });
	});

	it.each([
		["install update", () => installUpdateWithGuard(askRestartConfirm), pi.installUpdate],
		[
			"restart for skills",
			() => restartForResearchSkillsWithGuard(askRestartConfirm),
			pi.restartForResearchSkills,
		],
	])(
		"%s asks in the product dialog while a turn runs; Cancel does not restart",
		async (_name, run, install) => {
			const declined = run();
			await answer(false);
			expect(await declined).toBe(false);
			expect(install).not.toHaveBeenCalled();
			const accepted = run();
			await answer(true);
			expect(await accepted).toBe(true);
			expect(install).toHaveBeenCalledOnce();
			expect(nativeConfirm).not.toHaveBeenCalled();
		},
	);

	it("moving a file to the trash asks in the product dialog; Cancel keeps the file", async () => {
		const remove = () =>
			buildFileMenu({ path: "/work/a.txt", cwd: "/work" }, t, askTrashConfirm)
				.flat()
				.find((item) => item.id === "delete")
				?.onSelect?.();
		remove();
		await answer(false);
		await Promise.resolve();
		expect(pi.fileAction).not.toHaveBeenCalled();
		remove();
		expect(useConfirmStore.getState().pending).toMatchObject({
			danger: true,
			title: expect.stringContaining("a.txt"),
		});
		await answer(true);
		await vi.waitFor(() => expect(pi.fileAction).toHaveBeenCalledWith("trash", "/work/a.txt", "/work", null));
		expect(nativeConfirm).not.toHaveBeenCalled();
	});
});
