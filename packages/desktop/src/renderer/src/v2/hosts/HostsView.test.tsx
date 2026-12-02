// @vitest-environment jsdom
import type { ComputeHost, HostEnvironment } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useComputeStore } from "../../stores/compute";
import { useConfirmStore } from "../confirm-store";
import { HostsView } from "./HostsView";

vi.stubGlobal("React", React);

const env: HostEnvironment = {
	os: "macOS",
	kernel: "Darwin",
	arch: "arm64",
	hostname: "lab-mbp",
	cpu: { model: "M1 Pro", cores: 10, loadPercent: 26 },
	memory: { totalBytes: 100, freeBytes: 56 },
	disk: { path: "/Users/me", totalBytes: 100, freeBytes: 42 },
	tools: [{ id: "R", label: "R", version: "4.5.1" }],
	pythonPackages: null,
	npmPackages: null,
	probedAt: "2026-12-02T00:00:00Z",
};

const gpu: ComputeHost = {
	id: "gpu",
	alias: "gpu",
	displayName: "lab-gpu-01",
	kind: "ssh",
	endpoint: "lab-gpu-01.bio.edu",
	user: "researcher",
	authState: "ready",
	managed: true,
	health: { status: "healthy", latencyMs: 14 },
	capabilities: [{ name: "PyTorch", version: "2.5", available: true }],
	resources: { cpuCores: 96, gpuCount: 8 },
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
};

const removeHost = vi.fn(async () => undefined);

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", { hostEnvironment: vi.fn(async () => env), listSshConfig: vi.fn(async () => []) });
	useComputeStore.setState({ hosts: [gpu], jobs: [], removeHost });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("V2 hosts page", () => {
	it("lists this machine and remote hosts, with live local load first", async () => {
		render(<HostsView />);
		const items = await screen.findAllByTestId("v2-host-item");
		expect(items.map((item) => item.textContent)).toEqual([
			expect.stringContaining("lab-mbp"),
			expect.stringContaining("lab-gpu-01"),
		]);
		await waitFor(() => expect(screen.getAllByTestId("v2-host-gauge")).toHaveLength(3));
		expect(screen.getByText("44%")).toBeTruthy();
	});

	it("shows a remote host's endpoint and probed specs, and removes it only after confirming", async () => {
		render(<HostsView />);
		fireEvent.click(await screen.findByText("lab-gpu-01"));
		const detail = within(screen.getByTestId("v2-host-detail"));
		expect(detail.getByText("researcher@lab-gpu-01.bio.edu · 14ms")).toBeTruthy();
		expect(detail.getByText("96 CPU · 8 GPU")).toBeTruthy();
		fireEvent.click(detail.getByRole("button", { name: "移除主机" }));
		await waitFor(() => expect(useConfirmStore.getState().pending?.danger).toBe(true));
		expect(removeHost).not.toHaveBeenCalled();
		useConfirmStore.getState().settle(true);
		await waitFor(() => expect(removeHost).toHaveBeenCalledWith("gpu"));
	});
});
