/**
 * Per-unit harness switches (aligned with `@drone/shared`'s `resolveHarnessUnits`
 * plus the package-level units migrated into `@gyoungwe/drone-harness`).
 */

export type HarnessPackageUnit =
	| "router"
	| "context"
	| "recall"
	| "guard"
	| "delivery"
	| "familyPrompt"
	| "evap"
	| "channel"
	| "cloudflare"
	| "deliverFiles"
	| "capabilityAcquire";

export const HARNESS_PACKAGE_UNITS = [
	"router",
	"context",
	"recall",
	"guard",
	"delivery",
	"familyPrompt",
	"evap",
	"channel",
	"cloudflare",
	"deliverFiles",
	"capabilityAcquire",
] as const satisfies readonly HarnessPackageUnit[];

export type HarnessPackageUnitState = Record<HarnessPackageUnit, boolean>;

export interface ResolvedHarnessPackageUnits {
	units: HarnessPackageUnitState;
	ignored: string[];
}

const UNIT_BY_KEY: Record<string, HarnessPackageUnit> = {
	router: "router",
	context: "context",
	prompt: "context",
	recall: "recall",
	guard: "guard",
	guards: "guard",
	delivery: "delivery",
	familyprompt: "familyPrompt",
	evap: "evap",
	evaporation: "evap",
	channel: "channel",
	channelwatch: "channel",
	"channel-watch": "channel",
	cloudflare: "cloudflare",
	deliverfiles: "deliverFiles",
	"deliver-files": "deliverFiles",
	capabilityacquire: "capabilityAcquire",
	"capability-acquire": "capabilityAcquire",
};

/** Resolve `DRONE_HARNESS_DISABLE` and optional per-unit overrides. */
export function resolvePackageHarnessUnits(
	overrides?: Partial<Record<HarnessPackageUnit, boolean>>,
	env: string = process.env.DRONE_HARNESS_DISABLE ?? "",
): ResolvedHarnessPackageUnits {
	const units = Object.fromEntries(
		HARNESS_PACKAGE_UNITS.map((unit) => [unit, true]),
	) as HarnessPackageUnitState;
	if (overrides) {
		for (const unit of HARNESS_PACKAGE_UNITS) {
			const value = overrides[unit];
			if (typeof value === "boolean") units[unit] = value;
		}
	}
	const ignored = new Set<string>();
	const disabled = env
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean)
		.map((value) => value.replaceAll(/\s+/gu, "").toLowerCase());
	if (disabled.includes("all")) {
		for (const unit of HARNESS_PACKAGE_UNITS) units[unit] = false;
	}
	for (const key of disabled) {
		if (key === "all") continue;
		const unit = UNIT_BY_KEY[key];
		if (unit) units[unit] = false;
		else ignored.add(key);
	}
	return { units, ignored: [...ignored] };
}
