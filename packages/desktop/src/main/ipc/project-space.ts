import {
	type BackendServices,
	createProjectAgentsService,
	createProjectRoster,
	createProjectSpaceService,
	type ProjectAgentsService,
	type ProjectRoster,
	type ProjectSpaceService,
} from "@drone/backend";
import { ProjectSpaceContract } from "@drone/shared";
import { bindContract } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

/** 项目名册（agentDir/drone/drone-projects.json）、课题元数据（项目 .pi/project-space.json）与项目 AGENTS.md：只写已登记、已信任的项目。 */
export function registerProjectSpaceIpc(
	services: Pick<BackendServices, "sessions" | "computeAdapter">,
	roster: ProjectRoster = createProjectRoster({
		listSessionCwds: async () => (await services.sessions.listAllSessions()).map((session) => session.cwd),
	}),
	space: ProjectSpaceService = createProjectSpaceService({
		isTrusted: (root) => services.sessions.getProjectTrust(root).trusted,
		isRegistered: (root) => roster.isRegistered(root),
		listHostIds: async () => (await services.computeAdapter.listHosts()).map((host) => host.id),
		storage: services.sessions.getStorageRegistry(),
	}),
	agents: ProjectAgentsService = createProjectAgentsService({
		isTrusted: (root) => services.sessions.getProjectTrust(root).trusted,
		isRegistered: (root) => roster.isRegistered(root),
		storage: services.sessions.getStorageRegistry(),
	}),
): void {
	bindContract(
		ProjectSpaceContract,
		{
			listProjects: () => roster.list(),
			addProject: (cwd) => roster.add(cwd),
			removeProject: (cwd) => roster.remove(cwd),
			importLegacyProjects: (cwds) => roster.importLegacy(cwds),
			getProjectMeta: (cwd) => space.get(cwd),
			setProjectMeta: (cwd, patch) => space.set(cwd, patch),
			readProjectAgents: (cwd) => agents.read(cwd),
			writeProjectAgents: (cwd, text) => agents.write(cwd, text),
		},
		{
			beforeInvoke: (event, _contract, method) => assertMainFrame(event, "Project space", method),
		},
	);
}
