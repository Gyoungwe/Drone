import type { ResourceLoader } from "@earendil-works/pi-coding-agent";
import type { ToolManifest } from "../tools/manifest";

/** Per-session host state the services share: the tool manifest and the user's skill switches. */
export interface SessionTools {
	readonly manifest: ToolManifest;
	readonly skills: SkillToggles;
}

/**
 * Skills the user switched off for one session (settings › skills, not persisted). This is the user's
 * visibility decision, so it stays in the host: the harness only narrows what is left per turn, and Pi's
 * own `skills` setting patterns are global and written to disk.
 */
export class SkillToggles {
	private readonly disabledNames = new Set<string>();
	set(names: Iterable<string>, enabled: boolean): void {
		for (const name of names) {
			if (enabled) this.disabledNames.delete(name);
			else this.disabledNames.add(name);
		}
	}
	isDisabled(name: string): boolean {
		return this.disabledNames.has(name);
	}
	disabled(): string[] {
		return [...this.disabledNames].sort();
	}
}

/** The session's loader view: switched-off skills leave the model's list; the inventory keeps them. */
export class SkillToggleLoader implements ResourceLoader {
	constructor(
		private readonly inner: ResourceLoader,
		private readonly toggles: SkillToggles,
	) {}
	/** Full inventory for the settings surface; switched-off skills remain listed there. */
	getAllSkillsIncludingDisabled(): ReturnType<ResourceLoader["getSkills"]> {
		return this.inner.getSkills();
	}
	getSkills(): ReturnType<ResourceLoader["getSkills"]> {
		const result = this.inner.getSkills();
		return { ...result, skills: result.skills.filter((skill) => !this.toggles.isDisabled(skill.name)) };
	}
	getExtensions(): ReturnType<ResourceLoader["getExtensions"]> {
		return this.inner.getExtensions();
	}
	getPrompts(): ReturnType<ResourceLoader["getPrompts"]> {
		return this.inner.getPrompts();
	}
	getThemes(): ReturnType<ResourceLoader["getThemes"]> {
		return this.inner.getThemes();
	}
	getAgentsFiles(): ReturnType<ResourceLoader["getAgentsFiles"]> {
		return this.inner.getAgentsFiles();
	}
	getSystemPrompt(): ReturnType<ResourceLoader["getSystemPrompt"]> {
		return this.inner.getSystemPrompt();
	}
	getSystemPromptSource(): ReturnType<ResourceLoader["getSystemPromptSource"]> {
		return this.inner.getSystemPromptSource();
	}
	getAppendSystemPrompt(): ReturnType<ResourceLoader["getAppendSystemPrompt"]> {
		return this.inner.getAppendSystemPrompt();
	}
	getAppendSystemPromptSources(): ReturnType<ResourceLoader["getAppendSystemPromptSources"]> {
		return this.inner.getAppendSystemPromptSources();
	}
	extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
		this.inner.extendResources(paths);
	}
	async reload(options?: Parameters<ResourceLoader["reload"]>[0]): Promise<void> {
		await this.inner.reload(options);
	}
}
