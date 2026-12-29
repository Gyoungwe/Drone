import { type TSchema, Type } from "typebox";

/**
 * Single source of truth for Citations Viewer & Curated Dataset Viewer tool schemas.
 * Consumed by both Pi session tools (`session-tools.ts`) and MCP JSON-RPC manifests (`viewer-mcp.ts`)
 * so Antigravity disk-path calls and legacy inline calls never drift.
 */

export const EMPTY_VIEWER_PARAMS_SCHEMA = Type.Object({}, { additionalProperties: false });

const CITATION_CLAIM_SCHEMA = Type.Object(
	{
		id: Type.Optional(Type.String({ maxLength: 128, description: "Stable claim ID (e.g. claim-1)" })),
		claimText: Type.String({ maxLength: 4_000, description: "Manuscript claim statement being audited" }),
		verdict: Type.Union([
			Type.Literal("supported"),
			Type.Literal("partial"),
			Type.Literal("contradicted"),
			Type.Literal("unverified"),
		]),
		citationKey: Type.Optional(
			Type.String({ maxLength: 256, description: "Reference key or DOI identifier" }),
		),
		sourceTitle: Type.Optional(Type.String({ maxLength: 512 })),
		locator: Type.Optional(
			Type.String({ maxLength: 256, description: "Section, figure, or page locator (e.g. p.14)" }),
		),
		page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
		evidenceQuote: Type.Optional(
			Type.String({ maxLength: 4_000, description: "Direct supporting or contradicting quote" }),
		),
		notes: Type.Optional(Type.String({ maxLength: 2_000 })),
	},
	{ additionalProperties: false },
);

const CITATION_REF_SCHEMA = Type.Object(
	{
		key: Type.Optional(Type.String({ maxLength: 256 })),
		title: Type.String({ maxLength: 512 }),
		authors: Type.Optional(Type.String({ maxLength: 1_000 })),
		year: Type.Optional(Type.String({ maxLength: 32 })),
		doi: Type.Optional(Type.String({ maxLength: 256 })),
		status: Type.Optional(
			Type.Union([
				Type.Literal("verified"),
				Type.Literal("mismatch"),
				Type.Literal("missing"),
				Type.Literal("unverified"),
			]),
		),
		discrepancies: Type.Optional(Type.Array(Type.String({ maxLength: 512 }), { maxItems: 64 })),
	},
	{ additionalProperties: false },
);

const CITATION_PAGE_SCHEMA = Type.Object(
	{
		page: Type.Integer({ minimum: 1, maximum: 100_000, description: "1-based manuscript page number" }),
		text: Type.String({ maxLength: 65_536, description: "Extracted plain text of the page" }),
	},
	{ additionalProperties: false },
);

export const CITATIONS_LOAD_AUDIT_SCHEMA = Type.Object(
	{
		extractionPath: Type.Optional(
			Type.String({ maxLength: 1_024, description: "Relative path to extraction.json on disk" }),
		),
		verificationPath: Type.Optional(
			Type.String({ maxLength: 1_024, description: "Relative path to verification.json on disk" }),
		),
		factCheckPath: Type.Optional(
			Type.String({ maxLength: 1_024, description: "Relative path to fact_check.json on disk" }),
		),
		manuscriptPath: Type.Optional(
			Type.String({ maxLength: 1_024, description: "Relative path to manuscript (.pdf/.md/.txt)" }),
		),
		referencesPaths: Type.Optional(
			Type.Record(Type.String({ maxLength: 128 }), Type.String({ maxLength: 1_024 }), {
				maxProperties: 500,
				description: "Map of reference ID to relative PDF/text path",
			}),
		),
		tab: Type.Optional(
			Type.Union([Type.Literal("BIBLIOGRAPHY"), Type.Literal("CLAIMS")], {
				description: "Initial active tab in the Citations Viewer",
			}),
		),
		artifactDir: Type.Optional(
			Type.String({ maxLength: 1_024, description: "Optional project-confined artifact directory" }),
		),
		title: Type.Optional(Type.String({ maxLength: 256, description: "Audit report title" })),
		manuscriptName: Type.Optional(Type.String({ maxLength: 256 })),
		manuscriptTitle: Type.Optional(
			Type.String({ maxLength: 256, description: "Display title of the audited manuscript" }),
		),
		artifactId: Type.Optional(Type.String({ maxLength: 256 })),
		claims: Type.Optional(
			Type.Array(CITATION_CLAIM_SCHEMA, {
				maxItems: 500,
				description: "Audited claims with verdicts and locators",
			}),
		),
		references: Type.Optional(Type.Array(CITATION_REF_SCHEMA, { maxItems: 500 })),
		pages: Type.Optional(
			Type.Array(CITATION_PAGE_SCHEMA, {
				maxItems: 200,
				description: "Optional manuscript page text for right-pane page locator & highlight",
			}),
		),
	},
	{ additionalProperties: false },
);

const DATASET_CELL_VALUE = Type.Union([
	Type.String({ maxLength: 2_000 }),
	Type.Number(),
	Type.Boolean(),
	Type.Null(),
]);

const DATASET_ROW_SCHEMA = Type.Object(
	{
		id: Type.Optional(Type.String({ maxLength: 128 })),
		values: Type.Record(Type.String({ maxLength: 128 }), DATASET_CELL_VALUE, {
			description: "Column-to-value map",
		}),
		evidenceQuote: Type.Optional(Type.String({ maxLength: 2_000 })),
		sourceLink: Type.Optional(Type.String({ maxLength: 512 })),
		locator: Type.Optional(Type.String({ maxLength: 256 })),
		flags: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 16 })),
	},
	{ additionalProperties: false },
);

const DATASET_STATUS_SCHEMA = Type.Union([
	Type.Literal("idle"),
	Type.Literal("running"),
	Type.Literal("ready"),
	Type.Literal("error"),
	Type.Literal("completed"),
	Type.Literal("failed"),
]);

const DATASET_COLUMN_SCHEMA = Type.Union([
	Type.String({ maxLength: 128 }),
	Type.Object(
		{
			key: Type.String({ maxLength: 128 }),
			label: Type.Optional(Type.String({ maxLength: 128 })),
		},
		{ additionalProperties: false },
	),
]);

const NULLABLE_PATH = Type.Union([Type.String({ maxLength: 1_024 }), Type.Null()]);
const NULLABLE_PATH_LIST = Type.Union([
	Type.Array(Type.String({ maxLength: 1_024 }), { maxItems: 64 }),
	Type.Null(),
]);

export const DATASET_OPEN_RUN_SCHEMA = Type.Object(
	{
		dataFile: Type.Optional(Type.String({ maxLength: 1_024, description: "Relative path to data.json" })),
		dataFiles: Type.Optional(
			Type.Array(Type.String({ maxLength: 1_024 }), {
				maxItems: 64,
				description: "Relative paths to multiple dataset JSON files",
			}),
		),
		inputsFile: Type.Optional(
			Type.String({ maxLength: 1_024, description: "Relative path to inputs.txt / paper IDs file" }),
		),
		schemaFile: Type.Optional(
			Type.String({ maxLength: 1_024, description: "Relative path to JSON schema file" }),
		),
		artifactDir: Type.Optional(Type.String({ maxLength: 1_024 })),
		status: Type.Optional(DATASET_STATUS_SCHEMA),
		message: Type.Optional(Type.String({ maxLength: 512 })),
		runId: Type.Optional(Type.String({ maxLength: 128 })),
		title: Type.Optional(Type.String({ maxLength: 256 })),
		columns: Type.Optional(Type.Array(DATASET_COLUMN_SCHEMA, { maxItems: 128 })),
		columnLabels: Type.Optional(
			Type.Record(Type.String({ maxLength: 128 }), Type.String({ maxLength: 128 }), {
				maxProperties: 128,
				description: "Optional human-readable display labels for column keys",
			}),
		),
		rows: Type.Optional(Type.Array(DATASET_ROW_SCHEMA, { maxItems: 2_000 })),
		total: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
		completed: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
	},
	{ additionalProperties: false },
);

export const DATASET_UPDATE_RUN_SCHEMA = Type.Object(
	{
		expectedRevision: Type.Optional(
			Type.Integer({ minimum: 0, description: "Optional expected dataset revision for CAS concurrency" }),
		),
		revision: Type.Optional(Type.Integer({ minimum: 0, description: "Alias of expectedRevision" })),
		dataFile: Type.Optional(NULLABLE_PATH),
		dataFiles: Type.Optional(NULLABLE_PATH_LIST),
		inputsFile: Type.Optional(NULLABLE_PATH),
		schemaFile: Type.Optional(NULLABLE_PATH),
		activeDataFile: Type.Optional(Type.String({ maxLength: 1_024 })),
		reload: Type.Optional(Type.Boolean({ description: "Force reload dataset files from disk" })),
		status: Type.Optional(DATASET_STATUS_SCHEMA),
		completed: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
		total: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
		message: Type.Optional(Type.Union([Type.String({ maxLength: 512 }), Type.Null()])),
		upsertRows: Type.Optional(Type.Array(DATASET_ROW_SCHEMA, { maxItems: 2_000 })),
		removeRowIds: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 2_000 })),
	},
	{ additionalProperties: false },
);

const DATASET_SORT_SPEC_SCHEMA = Type.Object(
	{
		id: Type.String({ maxLength: 128 }),
		desc: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const DATASET_COLUMN_FILTER_VALUE_SCHEMA = Type.Union([
	Type.String({ maxLength: 256 }),
	Type.Array(Type.String({ maxLength: 256 }), { maxItems: 64 }),
	Type.Array(Type.Union([Type.Number(), Type.Null()]), { minItems: 2, maxItems: 2 }),
]);

const DATASET_COLUMN_FILTER_SCHEMA = Type.Object(
	{
		id: Type.String({ maxLength: 128 }),
		value: DATASET_COLUMN_FILTER_VALUE_SCHEMA,
	},
	{ additionalProperties: false },
);

export const DATASET_SET_VIEW_SCHEMA = Type.Object(
	{
		search: Type.Optional(Type.String({ maxLength: 256 })),
		sorting: Type.Optional(Type.Array(DATASET_SORT_SPEC_SCHEMA, { maxItems: 16 })),
		columnFilters: Type.Optional(Type.Array(DATASET_COLUMN_FILTER_SCHEMA, { maxItems: 64 })),
		hiddenColumns: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 128 })),
		columnOrder: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 128 })),
		pageSize: Type.Optional(
			Type.Union([Type.Literal(50), Type.Literal(100), Type.Literal(250), Type.Literal("all")]),
		),
		sortBy: Type.Optional(Type.String({ maxLength: 128 })),
		sortDir: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),
		visibleColumns: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 128 })),
		filters: Type.Optional(Type.Record(Type.String({ maxLength: 128 }), Type.String({ maxLength: 256 }))),
	},
	{ additionalProperties: false },
);

export const VIEWER_TOOL_SCHEMAS = {
	empty: EMPTY_VIEWER_PARAMS_SCHEMA,
	citationsLoadAudit: CITATIONS_LOAD_AUDIT_SCHEMA,
	datasetOpenRun: DATASET_OPEN_RUN_SCHEMA,
	datasetUpdateRun: DATASET_UPDATE_RUN_SCHEMA,
	datasetSetView: DATASET_SET_VIEW_SCHEMA,
} as const satisfies Record<string, TSchema>;
