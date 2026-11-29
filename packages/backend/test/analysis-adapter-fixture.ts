import { createHash } from "node:crypto";
import type { AnalysisContext, AnalysisReadiness } from "@drone/shared";
import type {
	AnalysisAdapter,
	AnalysisAdapterContract,
	AnalysisAdapterPlan,
	AnalysisAdapterRegistryPort,
	AnalysisArtifactEvidence,
	AnalysisComputePlanInput,
	AnalysisIdentity,
	AnalysisReviewCheck,
} from "@gyoungwe/plugin-api";

function sha256(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function outputPaths(spec: AnalysisComputePlanInput): string[] {
	return (spec.outputs ?? []).map((item) => (typeof item === "string" ? item : item.path));
}

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

export class SyntheticAssemblyAdapter implements AnalysisAdapter {
	readonly identity: AnalysisIdentity;
	readonly contract: AnalysisAdapterContract;
	readonly reviewInstructions = "Verify assembly contigs, metrics, BUSCO counts and contamination.";

	constructor(version = "1.0.0") {
		this.identity = { id: "assembly", version };
		this.contract = {
			schemaVersion: 1,
			assay: "assembly",
			domain: "genomics",
			researchStages: ["readiness", "execution", "review"],
			inputs: [{ name: "reads", type: "file", required: true }],
			outputs: [{ name: "contigs", type: "file", required: true }],
			capabilities: ["analysis", "files"],
			sideEffects: ["compute"],
			evidenceTypes: ["qc-metrics"],
		};
	}

	supports(assay: string): boolean {
		return assay === "assembly";
	}

	buildPlan(
		_context: AnalysisContext,
		spec: AnalysisComputePlanInput,
		evidence: unknown,
	): AnalysisAdapterPlan {
		const record = (evidence && typeof evidence === "object" ? evidence : {}) as {
			method?: AnalysisIdentity;
		};
		const method = record.method ?? { id: "spades", version: "4.0.0" };
		const assessment: AnalysisReadiness = {
			ok: true,
			inferentialClaimsAllowed: false,
			gates: [],
			warnings: [],
		};
		return {
			method,
			requiredOutputs: outputPaths(spec),
			assessment,
			adapterSnapshotSha256: sha256({ identity: this.identity, contract: this.contract }),
		};
	}

	reviewResults(
		_context: AnalysisContext,
		artifacts: readonly AnalysisArtifactEvidence[],
	): AnalysisReviewCheck[] {
		const byPath = new Map(artifacts.map((item) => [item.path, item.text]));
		const contigs = byPath.get("assembly/contigs.fasta") ?? "";
		const contigsOk = contigs.startsWith(">") && /[ACGT]{4,}/i.test(contigs.replace(/^>.*$/gm, ""));
		const metrics = parseJson(byPath.get("assembly/assembly-metrics.json"));
		const metricsOk =
			typeof metrics?.totalLength === "number" &&
			metrics.totalLength > 0 &&
			typeof metrics.contigs === "number" &&
			typeof metrics.n50 === "number";
		const busco = parseJson(byPath.get("assembly/busco.json"));
		const counts = busco?.counts as Record<string, unknown> | undefined;
		const buscoOk =
			Boolean(busco?.tool) &&
			Boolean(busco?.lineage) &&
			typeof counts?.total === "number" &&
			counts.total > 0;
		const contam = parseJson(byPath.get("assembly/contamination.json"));
		const contamOk = typeof contam?.contaminationRate === "number" && contam.contaminationRate <= 0.1;
		return [
			{ id: "assembly-contigs", passed: contigsOk, detail: contigsOk ? "valid FASTA" : "invalid FASTA" },
			{ id: "assembly-metrics", passed: metricsOk, detail: metricsOk ? "metrics ok" : "missing metrics" },
			{ id: "assembly-busco", passed: buscoOk, detail: buscoOk ? "BUSCO counts ok" : "missing BUSCO counts" },
			{
				id: "assembly-contamination",
				passed: contamOk,
				detail: contamOk ? "contamination ok" : "contamination too high",
			},
		];
	}
}

export class SyntheticBulkRnaseqAdapter implements AnalysisAdapter {
	readonly identity: AnalysisIdentity = { id: "bulk-rnaseq", version: "1.0.0" };
	readonly contract: AnalysisAdapterContract = {
		schemaVersion: 1,
		assay: "bulk-rnaseq",
		domain: "transcriptomics",
		researchStages: ["readiness", "execution", "review"],
		inputs: [{ name: "counts", type: "file", required: true }],
		outputs: [{ name: "summary", type: "file", required: true }],
		capabilities: ["analysis", "files"],
		sideEffects: ["compute"],
		evidenceTypes: ["differential-expression"],
	};
	readonly reviewInstructions = "Verify bulk RNA-seq summary outputs and replicate limitations.";

	supports(assay: string): boolean {
		return assay === "bulk-rnaseq";
	}

	buildPlan(
		context: AnalysisContext,
		spec: AnalysisComputePlanInput,
		evidence: unknown,
	): AnalysisAdapterPlan {
		const record = (evidence && typeof evidence === "object" ? evidence : {}) as {
			method?: AnalysisIdentity;
			groupColumn?: string;
			biologicalUnitColumn?: string;
		};
		const groupCol = record.groupColumn ?? "condition";
		const unitCol = record.biologicalUnitColumn ?? "biologicalUnit";
		const groups = new Map<string, Set<string>>();
		for (const row of spec.dataDesign?.rows ?? []) {
			const group = String(row[groupCol] ?? "default");
			const unit = String(row[unitCol] ?? row.sample ?? "");
			const set = groups.get(group) ?? new Set<string>();
			set.add(unit);
			groups.set(group, set);
		}
		const minReplicates = groups.size > 0 ? Math.min(...[...groups.values()].map((s) => s.size)) : 0;
		const lowReplication = minReplicates < 2;
		const blocking = lowReplication && context.mode === "inferential";
		const assessment: AnalysisReadiness = {
			ok: !blocking,
			inferentialClaimsAllowed: !lowReplication,
			gates: blocking
				? [
						{
							code: "missing-biological-replicates",
							message: "Inferential analysis requires n>=2 biological replicates",
						},
					]
				: [],
			warnings: lowReplication ? [`Only n=${minReplicates} biological replicate per group`] : [],
		};
		return {
			method: record.method ?? { id: "DESeq2", version: "1.48.2" },
			requiredOutputs: outputPaths(spec),
			assessment,
			adapterSnapshotSha256: sha256({ identity: this.identity, contract: this.contract }),
		};
	}

	reviewResults(
		_context: AnalysisContext,
		artifacts: readonly AnalysisArtifactEvidence[],
	): AnalysisReviewCheck[] {
		const hasSummary = artifacts.some((item) => item.path === "deseq2/summary.md" && Boolean(item.text));
		return [
			{ id: "deseq2-summary", passed: hasSummary, detail: hasSummary ? "summary ok" : "missing summary" },
		];
	}
}

export class SyntheticAnalysisAdapterRegistry implements AnalysisAdapterRegistryPort {
	private readonly adapters: readonly AnalysisAdapter[];

	constructor(adapters: readonly AnalysisAdapter[]) {
		for (const adapter of adapters) {
			const names = adapter.contract.inputs.map((field) => field.name);
			if (new Set(names).size !== names.length) {
				throw new Error(`Adapter ${adapter.identity.id} has duplicate input fields`);
			}
		}
		this.adapters = [...adapters];
	}

	list(): readonly AnalysisAdapter[] {
		return this.adapters;
	}

	find(identity: AnalysisIdentity): AnalysisAdapter | undefined {
		return this.adapters.find(
			(item) => item.identity.id === identity.id && item.identity.version === identity.version,
		);
	}

	findByAssay(assay: string): readonly AnalysisAdapter[] {
		return this.adapters.filter((item) => item.supports(assay));
	}

	resolve(assay: string, identity?: AnalysisIdentity): AnalysisAdapter {
		if (identity) {
			const exact = this.find(identity);
			if (!exact) throw new Error(`Unknown analysis adapter: ${identity.id}@${identity.version}`);
			return exact;
		}
		const matches = this.findByAssay(assay);
		if (matches.length !== 1) throw new Error(`Cannot uniquely resolve analysis adapter for assay: ${assay}`);
		const [adapter] = matches;
		if (!adapter) throw new Error(`Unknown analysis adapter for assay: ${assay}`);
		return adapter;
	}
}

export function createSyntheticAnalysisAdapterRegistry(): AnalysisAdapterRegistryPort {
	return new SyntheticAnalysisAdapterRegistry([
		new SyntheticAssemblyAdapter(),
		new SyntheticBulkRnaseqAdapter(),
	]);
}
