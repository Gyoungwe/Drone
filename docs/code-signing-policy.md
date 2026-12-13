# Drone Code Signing Policy

> Free open-source Windows code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## 1. Scope & Build Provenance

- **Project**: `Gyoungwe/Drone` + native shell companion `Gyoungwe/drone-nsh` (open-source repositories under the MIT License).
- **Distribution Shell**: Drone Desktop ships as a **Drone NSH** native shell application:
  - **macOS (`arm64`)**: Ad-hoc signed `Drone.app` packaged inside `drone-mac-arm64.dmg` and published with a single-architecture Homebrew Cask (`Casks/drone.rb`, including `xattr -cr /Applications/Drone.app` Gatekeeper caveats).
  - **Windows (`x64`)**: Portable `drone-windows-x64.zip` containing `Drone.exe`, bundled Node.js runtime (`resources/runtime/node.exe`), and verified host bundle (`resources/host/`). When SignPath Foundation secrets are configured, `Drone.exe` is Authenticode-signed and repackaged into `drone-windows-x64.zip`; when secrets are absent, the unsigned portable archive is still published cleanly without blocking releases.
  - **Integrity & Pre-Spawn Hardening (Item #410)**: Every release publishes a canonical `SHA256SUMS` manifest (verified both before and after upload to GitHub Releases). At runtime, the native Rust launcher (`drone-host-nshm`) verifies the SHA-256 digest of the bundled `nsh-host.mjs` entry against its compile-time pinned digest (`DRONE_NSH_HOST_SHA256`) before spawning Node.js.
- **Build Provenance**: Every release artifact and binary submitted for code signing is built exclusively from committed source code in `https://github.com/Gyoungwe/Drone` and `https://github.com/Gyoungwe/drone-nsh` by automated GitHub Actions workflows (`.github/workflows/release.yml` and `.github/workflows/windows-signpath.yml`). Upstream `nsh` binaries are pinned by exact version and SHA-256 checksum before extraction. Local developer builds are never signed with the SignPath Foundation certificate.
- **Verification**:
  - macOS bundles are verified with `codesign --verify --deep --strict` and `scripts/check-nsh-release-artifacts.mjs --platform macos`.
  - Windows portable archives are verified with `scripts/check-nsh-release-artifacts.mjs --platform windows` (including Zip-Slip and symlink rejection), and SignPath-signed `Drone.exe` binaries are verified with `scripts/check-release-signing.mjs --verify --platform windows` prior to publication on GitHub Releases.

## 2. Team Roles

| Role | GitHub Account | Responsibility |
| --- | --- | --- |
| Committers | `@Gyoungwe` (and merged PR contributors) | Author code changes via pull requests to `Gyoungwe/Drone` |
| Reviewers | `@Gyoungwe` | Review pull requests, security boundaries, and release readiness |
| Approvers | `@Gyoungwe` | Approve official release tags and SignPath Foundation signing requests |

## 3. Privacy Policy

Drone is a **local-first scientific research workbench**:

- **No telemetry or hidden data collection**: Drone does not send usage analytics, crash dumps, or user documents to any author-operated server.
- **Local storage**: Sessions, notes, knowledge indexes, and local configuration remain on the user's machine (`~/.pi/agent/` and user-chosen workspaces).
- **Explicit external requests only**: Network requests are sent only to model providers, scientific literature/MCP services, or remote compute hosts explicitly configured and authorized by the user.
- **Credentials**: Provider API keys and credentials are stored locally via OS-native secure storage or restricted-permission (`0600`) local credential files and are never transmitted to the project maintainers.

---

## 中文摘要

- **开源免商业证书与 SignPath 签名路线**：
  - **macOS (`arm64`)**：采用开源 ad-hoc 签名 `Drone.app` + `drone-mac-arm64.dmg` + 单架构 Homebrew Cask（附 `xattr -cr /Applications/Drone.app` 首次启动提示）+ `SHA256SUMS`。
  - **Windows (`x64`)**：发布便携压缩包 `drone-windows-x64.zip` + `SHA256SUMS`；配置 [SignPath.io](https://signpath.io/) / [SignPath Foundation](https://signpath.org/) 免费开源证书后，自动对 `Drone.exe` 进行 Authenticode 签名并回传刷新 `SHA256SUMS`（未配置密钥时优雅跳过，不阻断正式发版）。
  - **运行时完整性校验（Item #410）**：原生 Rust 启动器在拉起 Node.js 之前强制校验 `nsh-host.mjs` 的 SHA-256 与编译期钉死值一致。
- **构建溯源**：所有正式产物与送签二进制均由 `Gyoungwe/Drone` 与 `Gyoungwe/drone-nsh` 的 GitHub Actions 自动化构建产生，上游 `nsh` 工具链下载强制校验 SHA-256，绝不对本机手工产物签名。
- **隐私承诺**：Drone 坚持本地优先，不收集遥测，除用户主动配置的模型/科研接口与显式授权外，绝不向第三方回传用户文件、Vault 正文或凭据。

---

## Maintainer 1-Step Activation Checklist（负责人激活清单）

All zero-cost distribution workflows are pre-wired and safely no-op until their optional secrets are added:

1. **Windows SignPath Foundation** (`.github/workflows/windows-signpath.yml`):
   - Apply for the free OSS plan at [signpath.org/projects](https://signpath.org/projects/) referencing this policy (`docs/code-signing-policy.md`).
   - Add repository secrets `SIGNPATH_API_TOKEN` and `SIGNPATH_ORGANIZATION_ID` (and optional variables `SIGNPATH_PROJECT_SLUG`, `SIGNPATH_SIGNING_POLICY_SLUG`, `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG`).
2. **macOS Homebrew Cask Tap** (`.github/workflows/release.yml` › `homebrew-cask`):
   - Create public repository `Gyoungwe/homebrew-drone`.
   - Add repository secret `HOMEBREW_TAP_TOKEN` (fine-grained PAT with `contents: write` on `Gyoungwe/homebrew-drone`).
3. **Android Release APK Keystore** (`.github/workflows/android-apk.yml`, optional):
   - Without secrets, releases still publish a self-signed debug APK (`drone-android.apk`, Obtainium-compatible).
   - For stable release signing, add secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD` (mapped to `DRONE_ANDROID_*` Gradle env vars in CI).
4. **Companion Repository Access (`Gyoungwe/drone-nsh`, optional)**:
   - When `Gyoungwe/drone-nsh` is public, `release.yml` checks it out directly using the default `github.token`.
   - While `Gyoungwe/drone-nsh` is private, add a read-only secret `DRONE_NSH_TOKEN` (fine-grained PAT with `Contents: Read-only` on `Gyoungwe/drone-nsh`).
