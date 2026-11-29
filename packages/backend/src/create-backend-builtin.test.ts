import { describe, expect, it } from "vitest";
import { createBackend } from "./create-backend";

describe("createBackend built-in package policy", () => {
	it("passes the composition root's built-in package policy to package changes", async () => {
		const services = createBackend({
			projectTrust: false,
			permissionGates: false,
			isBuiltinPackage: (name) => name === "@acme/shipped-core",
		});
		await expect(services.packages.removePackage("npm:@acme/shipped-core", "user")).resolves.toMatchObject({
			error: { code: "builtin" },
		});
		await services.dispose();
	});
});
