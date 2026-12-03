// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { institutionForm } from "./InstitutionalPanel";
import { zoteroInput } from "./ZoteroCredentialPanel";

describe("connector configuration panels", () => {
	it("sends only the Zotero fields the user filled in, and nothing when all are empty", () => {
		const empty = { apiKey: " ", libraryType: "user" as const, libraryId: "", localApiKey: "" };
		expect(zoteroInput(empty)).toBeNull();
		expect(zoteroInput({ ...empty, apiKey: " k ", libraryId: "42", libraryType: "group" })).toEqual({
			apiKey: "k",
			libraryId: "42",
			libraryType: "group",
		});
		expect(zoteroInput({ ...empty, localApiKey: "local" })).toEqual({ localApiKey: "local" });
	});

	it("edits the saved institutional configuration with empty strings for missing fields", () => {
		const status = {
			config: { version: 1 as const, autoDownloadEnabled: true, perTaskLimit: 5, institutionName: "Lab" },
			session: { cookiesCount: 0, hasSessionCookies: false, partition: "persist:inst" },
			loggedIn: false,
			electronAvailable: true,
		};
		expect(institutionForm(status)).toEqual({
			institutionName: "Lab",
			ezproxyTemplate: "",
			openUrlResolver: "",
			autoDownloadEnabled: true,
			perTaskLimit: 5,
		});
	});
});
