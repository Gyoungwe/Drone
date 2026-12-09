/**
 * Thin UI projection types for Vault dynamic categories owned by pi-knowledge.
 * Normalization, collision detection, and registry persistence stay inside the extension.
 */
export type VaultCategoryOrigin = "builtin" | "user" | "ai" | "discovered";

export interface VaultCategoryView {
	id: string;
	label: string;
	aliases: string[];
	folder?: string;
	builtIn: boolean;
	origin: VaultCategoryOrigin;
	count: number;
	pinned?: boolean;
}

export interface VaultCategoriesResultView {
	revision: number;
	bindingRevision: number;
	registryRevision: number;
	project: string | null;
	categories: VaultCategoryView[];
	discovered: VaultCategoryView[];
	counts: Record<string, number>;
	warnings?: string[];
	rewritten?: number;
	skipped?: number;
}

interface VaultCategoryWriteBase {
	revision?: number;
	expectedRevision: number;
}

export interface VaultCategoryCreateInput extends VaultCategoryWriteBase {
	id?: string;
	label: string;
	aliases?: string[];
	folder?: string;
	pinned?: boolean;
}

export interface VaultCategoryRenameInput extends VaultCategoryWriteBase {
	id: string;
	label?: string;
	aliases?: string[];
	folder?: string;
	pinned?: boolean;
}

export interface VaultCategoryMergeInput extends VaultCategoryWriteBase {
	sourceId: string;
	targetId: string;
	rewriteNotes?: boolean;
}

export interface VaultCategoryDeleteInput extends VaultCategoryWriteBase {
	id: string;
}

export interface VaultCategoryPromoteInput extends VaultCategoryWriteBase {
	id: string;
	label?: string;
	aliases?: string[];
	folder?: string;
	pinned?: boolean;
}
