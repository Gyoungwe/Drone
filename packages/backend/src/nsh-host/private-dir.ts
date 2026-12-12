import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export function windowsShellPath(root: string | undefined) {
	if (root?.toLowerCase() !== "c:\\windows") throw new Error("Unexpected Windows system root");
	return "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
}

export function windowsPowerShell(
	script: string,
	env: NodeJS.ProcessEnv,
	timeout: number,
	maxBuffer = 65536,
) {
	const exe = windowsShellPath(process.env.SystemRoot);
	const command = Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, "utf16le").toString("base64");
	return promisify(execFile)(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", command], {
		env: { ...process.env, ...env },
		timeout,
		maxBuffer,
		windowsHide: true,
		encoding: "buffer",
	});
}

// Windows PowerShell 5.1 uses .NET Framework. Supply the protected DACL at
// creation so there is no interval with inherited access to an empty directory.
const inspect = `
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$user = $identity.User
$dir = [IO.DirectoryInfo]::new($env:DRONE_STAGE)
if ($env:DRONE_CREATE -eq '1') {
    if ($dir.Exists) { throw 'Stage already exists' }
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetOwner($user)
    $security.SetAccessRuleProtection($true, $false)
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $user, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    $dir.Create($security)
}
function ReadSecurity($item) {
    $item.Refresh()
    if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid stage' }
    $acl = $item.GetAccessControl()
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $dacl = $raw.DiscretionaryAcl
    if ($null -eq $dacl -or $dacl.Count -ne 1) { throw 'Invalid DACL' }
    $ace = $dacl[0]
    return @{
        count = $dacl.Count
        owner = $raw.Owner.Value
        protected = $acl.AreAccessRulesProtected
        sid = $ace.SecurityIdentifier.Value
        type = [int]$ace.AceType
        flags = [int]$ace.AceFlags
        mask = $ace.AccessMask
    }
}
$files = @(foreach ($name in ($env:DRONE_FILES -split ',')) {
    if ($name) { ReadSecurity ([IO.FileInfo]::new([IO.Path]::Combine($dir.FullName, $name))) }
})
@{user = $user.Value; defaultOwner = $identity.Owner.Value; directory = (ReadSecurity $dir); files = $files} | ConvertTo-Json -Compress -Depth 4
`;

async function windowsAcl(dir: string, create: boolean, files: string[]): Promise<unknown> {
	const { stdout } = await windowsPowerShell(
		inspect,
		{
			DRONE_STAGE: dir,
			DRONE_CREATE: create ? "1" : "0",
			DRONE_FILES: files.join(","),
		},
		10000,
	);
	return JSON.parse(stdout.toString());
}

type SingleAce = {
	count: number;
	owner: string;
	protected: boolean;
	sid: string;
	type: number;
	flags: number;
	mask: number;
};

function stageNames(pages: readonly number[]) {
	if (!pages.every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid PDF page");
	return pages.map((n) => `page-${n}.png`);
}

export async function verifyWindowsStage(
	dir: string,
	create: boolean,
	pages: readonly number[],
	readAcl = windowsAcl,
) {
	const names = stageNames(pages);
	const { user, defaultOwner, directory, files } = (await readAcl(dir, create, names)) as {
		user: string;
		defaultOwner?: string;
		directory: SingleAce;
		files: SingleAce[];
	};
	// ACCESS_ALLOWED_ACE, FILE_ALL_ACCESS. The directory must propagate to
	// children (OI|CI). A file must grant the same SID access directly,
	// whether Windows marked that single grant as inherited or explicit.
	const privateAcl = (ace: SingleAce, folder: boolean) =>
		ace.count === 1 &&
		(ace.owner === user ||
			(!folder && ace.flags === 16 && defaultOwner === "S-1-5-32-544" && ace.owner === defaultOwner)) &&
		ace.sid === user &&
		ace.type === 0 &&
		ace.mask === 0x1f01ff &&
		ace.protected === folder &&
		(folder ? ace.flags === 3 : ace.flags === 16 || ace.flags === 0);
	if (
		typeof user !== "string" ||
		!/^S-1-\d+(-\d+)+$/.test(user) ||
		!privateAcl(directory, true) ||
		!Array.isArray(files) ||
		files.length !== names.length ||
		!files.every((file) => privateAcl(file, false))
	)
		throw new Error("Invalid PDF staging ACL");
}

export async function privatePdfStage() {
	const root = await realpath(tmpdir());
	const windows = process.platform === "win32";
	const dir = windows ? join(root, `drone-pdf-${randomUUID()}`) : await mkdtemp(join(root, "drone-pdf-"));
	const invalid = new Error("Invalid PDF output directory");
	const inspectDir = async () => {
		const info = await lstat(dir, { bigint: true });
		if (!info.isDirectory() || (windows && info.ino === 0n) || (!windows && (info.mode & 0o777n) !== 0o700n))
			throw invalid;
		return info;
	};
	try {
		if (windows) await verifyWindowsStage(dir, true, []);
		const original = await inspectDir();
		async function checkIdentity() {
			const current = await inspectDir();
			if (current.ino !== original.ino || current.dev !== original.dev) throw invalid;
		}
		return {
			dir,
			async verify(pages: readonly number[]) {
				await checkIdentity();
				if (!windows) return [];
				const files = await Promise.all(
					stageNames(pages).map((name) => lstat(join(dir, name), { bigint: true })),
				);
				if (files.some((info) => !info.isFile() || info.ino === 0n)) throw invalid;
				await verifyWindowsStage(dir, false, pages);
				await checkIdentity();
				return files;
			},
			async remove() {
				if (windows) await checkIdentity();
				await rm(dir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		// Never recursively remove a Windows path whose identity was not established.
		if (windows) await rmdir(dir).catch(() => undefined);
		else await rm(dir, { recursive: true, force: true });
		throw error;
	}
}
