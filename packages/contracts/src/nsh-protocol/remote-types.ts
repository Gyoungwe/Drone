import type { ProjectSpace } from "./client-types.ts";

export type ComputeHostAuthType = "key" | "password" | "ssh-config";

export interface ComputeHost {
	id: string;
	label: string;
	address: string;
	scheduler: "slurm" | "ssh";
	online: boolean;
	cpuUsage: number;
	memUsage: number;
	hostname?: string;
	port?: number;
	username?: string;
	authType?: ComputeHostAuthType;
	identityFile?: string;
	passwordSet?: boolean;
	passphraseSet?: boolean;
	defaultRemoteDir?: string;
}

export interface ComputeHostAddInput {
	readonly label: string;
	readonly address?: string;
	readonly scheduler?: "slurm" | "ssh";
	readonly alias?: string;
	readonly hostname?: string;
	readonly port?: number;
	readonly username?: string;
	readonly authType?: ComputeHostAuthType;
	readonly identityFile?: string;
	readonly password?: string;
	readonly clearPassword?: boolean;
	readonly passphrase?: string;
	readonly clearPassphrase?: boolean;
	readonly defaultRemoteDir?: string;
}

export interface ComputeHostUpdateInput {
	readonly label?: string;
	readonly address?: string;
	readonly scheduler?: "slurm" | "ssh";
	readonly alias?: string;
	readonly hostname?: string;
	readonly port?: number;
	readonly username?: string;
	readonly authType?: ComputeHostAuthType;
	readonly identityFile?: string;
	readonly password?: string;
	readonly clearPassword?: boolean;
	readonly passphrase?: string;
	readonly clearPassphrase?: boolean;
	readonly defaultRemoteDir?: string;
}

export interface ProjectRemoteBinding {
	readonly hostId: string;
	readonly remoteDir: string;
	readonly source?: "auto" | "manual";
}

export interface SetProjectRemoteBindingInput {
	readonly hostId: string;
	readonly remoteDir: string;
	readonly createDir?: boolean;
}

export interface LocalSshConfigHost {
	readonly alias: string;
	readonly hostname?: string;
	readonly port?: number;
	readonly user?: string;
	readonly identityFiles: readonly string[];
	readonly proxyJump?: string;
}

export interface LocalSshKeyInfo {
	readonly name: string;
	readonly path: string;
	readonly hasPublicKey: boolean;
}

export interface LocalSshDiscovery {
	readonly hosts: readonly LocalSshConfigHost[];
	readonly keys: readonly LocalSshKeyInfo[];
}

export interface RemoteFsEntry {
	readonly name: string;
	readonly path: string;
	readonly kind: "file" | "dir" | "symlink" | "other";
	readonly size?: number;
	readonly mtimeMs?: number;
}

export interface RemoteDirListing {
	readonly hostId: string;
	readonly path: string;
	readonly exists: boolean;
	readonly entries: readonly RemoteFsEntry[];
	readonly truncated: boolean;
}

export interface RemoteFilePreview {
	readonly hostId: string;
	readonly path: string;
	readonly content: string;
	readonly dataUrl?: string;
	readonly bytes: number;
	readonly totalBytes: number;
	readonly truncated: boolean;
	readonly binary: boolean;
}

export interface RemoteDirListInput {
	readonly hostId: string;
	readonly path?: string;
	readonly projectDir?: string;
}

export interface RemoteFileReadInput {
	readonly hostId: string;
	readonly path: string;
	readonly maxBytes?: number;
	readonly projectDir?: string;
}

export interface RemoteFilePullInput {
	readonly hostId: string;
	readonly remotePath: string;
	readonly projectDir: string;
	readonly localRelPath?: string;
}

export interface RemoteFilePullResult {
	readonly localPath: string;
	readonly bytes: number;
}

export interface RemoteMkdirInput {
	readonly hostId: string;
	readonly path: string;
}

export interface RemoteMkdirResult {
	readonly created: boolean;
	readonly path: string;
}

export type RemoteBindingUpdatedEvent = {
	readonly type: "remote_binding_updated";
	readonly projectId: string;
	readonly projectDir: string;
	readonly remoteBinding: ProjectRemoteBinding | null;
};

export interface NshRemoteRpcMethods {
	"compute.discoverLocalSsh": () => Promise<LocalSshDiscovery>;
	"ops.setProjectRemoteBinding": (
		projectId: string,
		binding: SetProjectRemoteBindingInput | null,
	) => Promise<ProjectSpace>;
	"compute.listRemoteDir": (input: RemoteDirListInput) => Promise<RemoteDirListing>;
	"compute.readRemoteFile": (input: RemoteFileReadInput) => Promise<RemoteFilePreview>;
	"compute.pullRemoteFile": (input: RemoteFilePullInput) => Promise<RemoteFilePullResult>;
	"compute.mkdirRemote": (input: RemoteMkdirInput) => Promise<RemoteMkdirResult>;
}
