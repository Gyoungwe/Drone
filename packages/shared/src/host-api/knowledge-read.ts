import { type Static, Type } from "typebox";
import { defineDomain } from "./define";

/**
 * V2 知识与记忆页 reads the Vault through pi-knowledge's `pi-knowledge:read` topic. The host only
 * forwards: the query names below are the extension's read-only queries (README "Events"), the
 * input and the result are the extension's own; writes (review / tidy) are not routed here.
 */
export const KnowledgeReadQuerySchema = Type.Union([
	Type.Literal("binding"),
	Type.Literal("overview"),
	Type.Literal("search"),
	Type.Literal("readNote"),
	Type.Literal("links"),
	Type.Literal("graph"),
	Type.Literal("jobs"),
	Type.Literal("recentByCategory"),
	Type.Literal("reviews"),
	Type.Literal("previewReview"),
	Type.Literal("reviewHistory"),
]);
export type KnowledgeReadQuery = Static<typeof KnowledgeReadQuerySchema>;

export const KnowledgeReadRequestSchema = Type.Object(
	{
		query: KnowledgeReadQuerySchema,
		input: Type.Optional(Type.Unknown()),
		/** Current project directory; absent reads stay in the shared Vault. */
		cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	},
	{ additionalProperties: false },
);
export type KnowledgeReadRequest = Static<typeof KnowledgeReadRequestSchema>;

export const KnowledgeReadContract = defineDomain("knowledgeRead", {
	methods: {
		query: { args: Type.Tuple([KnowledgeReadRequestSchema]), result: Type.Unknown() },
	},
});

/**
 * UI projections of the extension's view models: only the fields the V2 page renders. The
 * extension stays the owner of the full schema (its library export `dist/lib.d.ts`).
 */
export interface VaultNoteView {
	path: string;
	title: string;
	kind: string;
	updatedAt?: number;
}

export interface VaultOverviewView {
	state: "unconfigured" | "bound";
	binding: { vaultId: string; revision: number; label: string } | null;
	project: string | null;
	index: { coverage: string; noteCount: number } | null;
	recentNotes: VaultNoteView[];
}

export interface VaultGraphView {
	nodes: Array<{ path: string; title: string; kind: string; degree: number }>;
	edges: Array<{ source: string; target: string }>;
	totalNotes: number;
}

export interface VaultRecentView {
	groups: Record<string, VaultNoteView[]>;
}

export type VaultNoteReadView =
	| { path: string; missing: true }
	| {
			path: string;
			missing: false;
			title: string;
			kind: string;
			text: string;
			startLine: number;
			endLine: number;
			totalLines: number;
			truncated: boolean;
	  };

export interface KnowledgeReadApi {
	knowledgeRead(request: KnowledgeReadRequest): Promise<unknown>;
}
