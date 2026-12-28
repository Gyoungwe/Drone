export type ComponentKind = "skill" | "mcp" | "view";
export type ComponentKey = `${ComponentKind}:${string}`;

export interface ComponentOwnershipRecord {
	readonly key: ComponentKey;
	readonly kind: ComponentKind;
	readonly componentId: string;
	readonly owners: readonly string[];
	/** False when the component pre-existed outside Drone plugin management; uninstall never deletes it. */
	readonly managedByDrone: boolean;
}

export type ComponentOwnersTable = Readonly<Record<string, ComponentOwnershipRecord>>;

export function makeComponentKey(kind: ComponentKind, componentId: string): ComponentKey {
	return `${kind}:${componentId}`;
}

export function parseComponentKey(key: ComponentKey): {
	readonly kind: ComponentKind;
	readonly componentId: string;
} {
	const idx = key.indexOf(":");
	const kind = (idx >= 0 ? key.slice(0, idx) : "skill") as ComponentKind;
	const componentId = idx >= 0 ? key.slice(idx + 1) : key;
	return { kind, componentId };
}

export function addComponentOwners(
	table: ComponentOwnersTable,
	installId: string,
	keys: readonly ComponentKey[],
	preExistingUserKeys?: ReadonlySet<ComponentKey>,
): ComponentOwnersTable {
	const next: Record<string, ComponentOwnershipRecord> = { ...table };
	for (const key of keys) {
		const existing = next[key];
		const { kind, componentId } = parseComponentKey(key);
		if (existing) {
			const ownerSet = new Set(existing.owners);
			ownerSet.add(installId);
			next[key] = {
				...existing,
				owners: [...ownerSet].sort(),
			};
		} else {
			next[key] = {
				key,
				kind,
				componentId,
				owners: [installId],
				managedByDrone: !preExistingUserKeys?.has(key),
			};
		}
	}
	return next;
}

export interface ComponentRemovalPlan {
	readonly nextTable: ComponentOwnersTable;
	readonly removableKeys: readonly ComponentKey[];
	readonly retainedSharedKeys: readonly ComponentKey[];
	readonly retainedUserKeys: readonly ComponentKey[];
}

/**
 * Computes which components may be removed when uninstalling `installId`.
 * A component is removable ONLY when it is managed by Drone AND `installId` was its last owner.
 */
export function planComponentRemoval(table: ComponentOwnersTable, installId: string): ComponentRemovalPlan {
	const next: Record<string, ComponentOwnershipRecord> = {};
	const removableKeys: ComponentKey[] = [];
	const retainedSharedKeys: ComponentKey[] = [];
	const retainedUserKeys: ComponentKey[] = [];

	for (const [rawKey, record] of Object.entries(table)) {
		const key = rawKey as ComponentKey;
		if (!record.owners.includes(installId)) {
			next[key] = record;
			continue;
		}
		const remainingOwners = record.owners.filter((id) => id !== installId);
		if (remainingOwners.length > 0) {
			next[key] = { ...record, owners: remainingOwners };
			retainedSharedKeys.push(key);
			continue;
		}
		if (!record.managedByDrone) {
			next[key] = { ...record, owners: [] };
			retainedUserKeys.push(key);
			continue;
		}
		removableKeys.push(key);
	}

	return {
		nextTable: next,
		removableKeys: removableKeys.sort(),
		retainedSharedKeys: retainedSharedKeys.sort(),
		retainedUserKeys: retainedUserKeys.sort(),
	};
}

export function getComponentOwnerCount(table: ComponentOwnersTable, key: ComponentKey): number {
	return table[key]?.owners.length ?? 0;
}
