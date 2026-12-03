import { type BackendServices, createProjectSpaceService, type ProjectSpaceService } from "@drone/backend";
import { ProjectSpaceContract } from "@drone/shared";
import { bindContract } from "./bind-contract";

/** 课题元数据（项目 .pi/project-space.json）：信任看项目信任现状，默认主机须在主机名册里。 */
export function registerProjectSpaceIpc(
	services: Pick<BackendServices, "sessions" | "computeAdapter">,
	space: ProjectSpaceService = createProjectSpaceService({
		isTrusted: (root) => services.sessions.getProjectTrust(root).trusted,
		listHostIds: async () => (await services.computeAdapter.listHosts()).map((host) => host.id),
		storage: services.sessions.getStorageRegistry(),
	}),
): void {
	bindContract(ProjectSpaceContract, {
		getProjectMeta: (cwd) => space.get(cwd),
		setProjectMeta: (cwd, patch) => space.set(cwd, patch),
	});
}
