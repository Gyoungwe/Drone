# Drone Code Signing Policy

> Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## 1. Scope & Build Provenance

- **Project**: `Gyoungwe/Drone` (public open-source repository under the MIT License).
- **Signed Artifacts**: Official Windows installers (`.exe` / NSIS packages) produced for tagged releases of Drone Desktop.
- **Build Provenance**: Every binary submitted for code signing is built exclusively from committed source code in `https://github.com/Gyoungwe/Drone` by automated GitHub Actions workflows (`.github/workflows/windows-signpath.yml`). Local developer builds are never signed with the SignPath Foundation certificate.
- **Verification**: Signed installers are verified with `scripts/check-release-signing.mjs --verify --platform windows` prior to publication on GitHub Releases.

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
- **Credentials**: Provider API keys and credentials are stored locally via OS-native secure storage (`safeStorage`) or user environment variables and are never transmitted to the project maintainers.

---

## 中文摘要

- **免费开源签名声明**：Windows 正式安装包的代码签名由 [SignPath.io](https://signpath.io/) 提供，证书由 [SignPath Foundation](https://signpath.org/) 签发。
- **构建溯源**：所有送签产物仅来源于 `Gyoungwe/Drone` 公开仓库的 GitHub Actions 自动化构建，绝不对本机手工产物签名。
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
