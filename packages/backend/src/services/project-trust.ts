import type { TrustAnswer, TrustRequest } from "@drone/shared";
import {
	askTrustAndSave,
	type ProjectTrustReading,
	readProjectTrust,
	TrustGate,
	type TrustOptionInternal,
} from "../project/trust";
import { getAgentDir, ProjectTrustStore } from "../session-engine/engine";
import { SettingsManager } from "../session-engine/sdk";

/**
 * Host-owned project trust boundary.
 *
 * The store and the interactive gate share one lifecycle because both are
 * required by project resource loading. Keeping them here lets hosts consume
 * project trust without constructing a second gate (which would duplicate
 * pending prompts or write to a different trust store).
 */
export class ProjectTrustService {
	readonly store: ProjectTrustStore;
	private readonly gate: TrustGate;
	private readonly agentDir: string;

	constructor(options: { agentDir?: string; onRequest: (request: TrustRequest) => void }) {
		this.agentDir = options.agentDir ?? getAgentDir();
		this.store = new ProjectTrustStore(this.agentDir);
		this.gate = new TrustGate(options.onRequest);
	}

	ask(cwd: string, options: TrustOptionInternal[]): Promise<number | undefined> {
		return this.gate.ask(cwd, options);
	}

	/** 只读：不弹窗、不写盘 */
	read(cwd: string): ProjectTrustReading {
		const settings = SettingsManager.create(cwd, this.agentDir, { projectTrusted: false });
		return readProjectTrust({
			cwd,
			trustStore: this.store,
			defaultProjectTrust: settings.getDefaultProjectTrust(),
		});
	}

	/**
	 * 重新询问（补救入口：信任 / 取消信任都走这里）：已有决定也照样弹信任窗，按用户的选择落盘。
	 * 返回用户选的结果；关闭窗口返回 undefined，信任不变。
	 */
	review(cwd: string): Promise<boolean | undefined> {
		return askTrustAndSave(cwd, this.store, (dir, options) => this.gate.ask(dir, options));
	}

	respond(requestId: string, answer: TrustAnswer): void {
		this.gate.respond(requestId, answer);
	}

	listPending(): TrustRequest[] {
		return this.gate.listPending();
	}

	dispose(): void {
		this.gate.dispose();
	}
}
