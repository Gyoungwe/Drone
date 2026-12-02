import { afterEach, describe, expect, it, vi } from "vitest";

const piMock = vi.hoisted(() => ({
	ensureProjectTrust: vi.fn(async () => false),
	moveSessionToProject: vi.fn(async () => ({ sessionFile: "/sessions/moved.jsonl" })),
}));

vi.mock("../api", () => ({
	getPi: () => piMock,
}));

import { moveSessionTo } from "./project-actions";

afterEach(() => {
	vi.clearAllMocks();
});

describe("moveSessionTo trust boundary", () => {
	it("aborts move when ensureProjectTrust returns false (user declined trust)", async () => {
		piMock.ensureProjectTrust.mockResolvedValueOnce(false);
		await moveSessionTo(
			{
				sessionId: "s-1",
				sessionFile: "/sessions/s-1.jsonl",
				cwd: "/work/a",
				active: true,
				createdAt: 1,
				messageCount: 1,
			},
			{ cwd: "/work/untrusted", label: "Untrusted" },
		);
		expect(piMock.ensureProjectTrust).toHaveBeenCalledWith("/work/untrusted");
		expect(piMock.moveSessionToProject).not.toHaveBeenCalled();
	});
});
