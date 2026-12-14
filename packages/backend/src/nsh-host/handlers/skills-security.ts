import {
	assertSafeBundleRelativePath as baseAssertSafeBundleRelativePath,
	assertUniqueBundlePaths as baseAssertUniqueBundlePaths,
	SkillBundlePathError,
} from "@gyoungwe/drone-contracts";
import { NshHostError } from "../types";

export {
	buildDroneSourceLock,
	buildScriptsReview,
	DRONE_SOURCE_LOCK_FILENAME,
	hasControlChars,
	hasShebangHeader,
	isAllowedSkillBundlePath,
	isExecutableScriptPath,
	isTextBuffer,
	isValidSkillSlug,
	MAX_BUNDLE_DEPTH,
	MAX_BUNDLE_FILE_BYTES,
	MAX_BUNDLE_FILES,
	MAX_BUNDLE_TOTAL_BYTES,
	type ScannableBundleFile,
	scanBundleSecurity,
	scanTextSecurity,
	sha256Hex,
} from "@gyoungwe/drone-contracts";

function rethrowAsNshHostError(error: unknown): never {
	if (error instanceof SkillBundlePathError) {
		throw new NshHostError(error.code, error.message);
	}
	throw error;
}

export function assertSafeBundleRelativePath(relativePath: string): string {
	try {
		return baseAssertSafeBundleRelativePath(relativePath);
	} catch (error) {
		rethrowAsNshHostError(error);
	}
}

export function assertUniqueBundlePaths(relativePaths: readonly string[]): void {
	try {
		baseAssertUniqueBundlePaths(relativePaths);
	} catch (error) {
		rethrowAsNshHostError(error);
	}
}
