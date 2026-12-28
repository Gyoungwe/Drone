import { describe, expect, it } from "vitest";
import { isAllowedMobileRpc } from "./policy";

const COMPUTER_USE_RPC_METHODS = [
	"settings.getComputerUseStatus",
	"settings.setComputerUseEnabled",
	"settings.installComputerUseBinary",
	"settings.cancelComputerUseDownload",
	"settings.openComputerUsePermissionSettings",
	"settings.testComputerUse",
] as const;

describe("Mobile Gateway Computer Use RPC blocklist", () => {
	it("blocks all 6 Computer Use RPC methods in both readonly and collaborate modes", () => {
		for (const method of COMPUTER_USE_RPC_METHODS) {
			expect(isAllowedMobileRpc("readonly", method)).toBe(false);
			expect(isAllowedMobileRpc("collaborate", method)).toBe(false);
			expect(isAllowedMobileRpc("collaborate", method.toUpperCase())).toBe(false);
		}
	});
});
