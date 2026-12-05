/**
 * Per-unit harness switch resolution. Kept SDK-free and filesystem-free so
 * shared/backend options can resolve `DRONE_HARNESS_DISABLE` cleanly.
 */

export type HarnessUnit = "context" | "recall" | "guard" | "delivery" | "familyPrompt";

export const HARNESS_UNITS = [
	"context",
	"recall",
	"guard",
	"delivery",
	"familyPrompt",
] as const satisfies readonly HarnessUnit[];

export type HarnessUnitState = Record<HarnessUnit, boolean>;

export interface ResolvedHarnessUnits {
	units: HarnessUnitState;
	ignored: string[];
}

const HARNESS_UNIT_BY_KEY: Record<string, HarnessUnit> = {
	context: "context",
	recall: "recall",
	guard: "guard",
	delivery: "delivery",
	familyprompt: "familyPrompt",
};

/** Resolve the backwards-compatible and per-unit harness switches. */
export function resolveHarnessUnits(
	input: {
		harnessContext?: boolean;
		harness?: Partial<Record<HarnessUnit, boolean>>;
	},
	env = "",
): ResolvedHarnessUnits {
	const legacyDisabled = input.harnessContext === false;
	const units = Object.fromEntries(HARNESS_UNITS.map((unit) => [unit, !legacyDisabled])) as HarnessUnitState;
	if (!legacyDisabled) {
		for (const unit of HARNESS_UNITS) {
			const value = input.harness?.[unit];
			if (typeof value === "boolean") units[unit] = value;
		}
	}
	const ignored = new Set<string>();
	const disabled = env
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean)
		.map((value) => value.replaceAll(/\s+/gu, "").toLowerCase());
	const disableAll = disabled.includes("all");
	if (!legacyDisabled && disableAll) for (const unit of HARNESS_UNITS) units[unit] = false;
	for (const key of disabled) {
		if (key === "all") continue;
		const unit = HARNESS_UNIT_BY_KEY[key];
		if (unit) {
			if (!legacyDisabled) units[unit] = false;
		} else {
			ignored.add(key);
		}
	}
	return { units, ignored: [...ignored] };
}
