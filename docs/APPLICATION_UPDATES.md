# 应用内更新

Android 手机和平板共用一个安装包，大屏版按架构独立检查。macOS 和 Windows 按架构使用 Tauri 签名更新。iOS、鸿蒙和 Linux 检查对应安装包，有更新时打开官网下载。

## 版本与构建

所有平台共用基础版本号。应用以 `0.4.0.1` 显示版本，最后一段是对应平台及架构的构建号。官网下载页显示基础版本号 `0.4.0`。新版本从构建 1 开始，单平台补丁只增加该平台及架构的构建号。客户端先比较 SemVer，同版本再比较构建号。旧清单缺少 `build` 时按构建 0 处理，因此 0.3.7 仍能识别 0.4.0。已有的 0.4.0 测试客户端需要先覆盖安装带构建号检查的正式包。

本机构建通过 `BILIMUSIC_BUILD_NUMBER` 指定构建号，默认 1，正式构建允许 1–50。例如 `BILIMUSIC_BUILD_NUMBER=2 npm run android:local -- build --ci` 只增加 Android 手机和平板的构建号。Android 和鸿蒙的系统安装序号随构建号增加，iOS 和 macOS 使用独立的 Apple 构建号。应用标识与 Android 签名沿用之前的版本。桌面 CI 可选择安装目标与构建号。

发布时，`build-info.json` 为每个安装包记录 `build`。单平台补丁的 `platforms` 仅列出本次生成的包，准备脚本从当前发布清单和 `--previous-updater` 复制其他平台记录，校验构建号递增，并生成新文件名。发布同一版本的回退包时同样使用更高的构建号。

应用打开 10 秒后检查，运行期间每 12 小时复查。失败后最早 15 分钟重试。发现新版本时，「我的」或大屏设置入口出现圆点。点击「下载更新」先查看本机版本至目标版本之间的更新内容，确认后开始下载。需要从官网安装的平台在确认后打开官网。下载完成后由用户确认安装，退出或重启前保存本地播放队列和进度。

## 下载与安装

- 官网不可达或返回备案拦截页时，读取 Gitee、GitHub 的 main 分支清单。安装包也支持双源回退。
- Android 下载后校验清单中的大小和 SHA-256，再由系统确认包名、签名与版本。手机版与大屏版不能相互覆盖。首次安装更新可能需要允许“安装未知应用”，授权返回后再次点安装。
- 桌面端校验 Tauri 更新签名，更新包与普通 DMG／NSIS 安装包分别发布。macOS 使用 `.app.tar.gz`，Windows 使用 NSIS `.exe`。
- 后端生成一次性更新计划，前端只提交计划 ID，不能指定下载安装地址。下载／安装串行，离开设置不会重复开始下载。
- 更新包只保留在应用缓存中，不混入音乐下载目录。Android 新下载会清理旧 APK 缓存。

没有安装能力或签名更新包时保留官网入口。

## 生成发布说明

每项改动在 [`docs/changes/`](changes/) 记录一次。[CHANGELOG.md](../CHANGELOG.md) 提供待发布预览和已发布日志的入口。`prepare_release.py` 默认从各端已经发布的 `sourceCommit` 到本次实际构建的 `source` 生成说明。GitHub 和 Gitee 的说明保留技术条目及 PR 链接，官网补充简短的改动摘要，客户端从发布清单的 `updateNotes` 读取适用于本次更新的记录。未发布的平台继续使用原有记录。相同构建号的安装包替换保留已有应用内更新记录，官网和发布页仍可补充本次改动。

准备本地候选时沿用 `--build-dir`、`--output`、`--revision` 和 `--previous-manifest`，平台补丁仍需 `--previous-updater`。新平台或旧清单缺少来源时，用 `--changelog-base <完整提交号>` 指定缺失平台的基线。本机需要相应的 Git 提交。保留 `--notes` 与 `--patch-change` 用于手动历史发布。

## 桌面签名与构建

仓库仅包含 `src-tauri/update-public-key.txt` 公钥；私钥不能提交。开发机私钥默认读取 `~/.config/BiliMusic/keys/updater.key`，应离线备份，勿在新发布时重新生成。

```sh
npm run build:updater
```

也支持 `TAURI_SIGNING_PRIVATE_KEY`（私钥内容或路径）与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。GitHub Actions 配置同名 Secrets 后自动产出签名更新包；没有配置时仍可构建普通测试安装包。私钥密码为空时不必配置密码 Secret。分发前确认签名公钥与客户端内置公钥一致。

收集构建产物时，将 macOS `.app.tar.gz` 及同名 `.sig`、Windows原始 `.exe` 及同名 `.sig` 一起放入 `build-info.json` 所在构建目录。现有 `prepare_release.py` 会生成带版本／修订号的 OTA 资产和 `updater.json`；`validate_bundle` 检查大小、哈希、签名文本与公钥 ID。客户端在安装前完成密码学校验。签名或归档缺失不能伪装成支持桌面 OTA。

发布流程先上传并校验安装包、归档、签名，再激活 `updater.json`，同步到官网、Gitee 与 GitHub。不得把本地测试包写入线上清单。普通安装包的 `releases.json` 和现有回滚流程保持不变。

## 上传前检查 Gitee 附件空间

正式发布仍使用 `uv run scripts/publish_release.py --bundle <发布目录> --ssh-host <发布主机>`。脚本在传包到发布主机前预检 Gitee 容量，拿到服务器发布锁后再核对一次，随后由两个工作线程分别创建发行版、上传和校验附件。中断后使用同一候选继续，已有附件通过校验后会复用。日志记录暂存、来源校验、双站上传、下载检查及激活阶段的耗时。

只查容量时运行 `uv run scripts/publish_release.py --bundle <发布目录> --preflight-only`。预检统计 Gitee API 可枚举的所有发行版附件，按实际上传的压缩文档包和新增文件计算空间，续跑时扣除已有附件。按普通仓库单文件 100 MB、总附件 1 GB 检查。平台的总配额还包括其他仓库附件，仓库总用量以 Gitee 后台为准。 [Gitee 发行版附件限制](https://help.gitee.com/repository/release/create)

正式发布预计超出 Gitee 容量时，脚本在发布锁内从最旧的发行版开始清理无引用的附件，并重新核对容量。线上与候选下载清单和更新清单引用的文件，以及线上和候选版本的整个 Release 均受保护。Dry run 和 `--preflight-only` 只报告 `reclaimableBytes`、`wouldPruneReleases` 和清理后是否能容纳候选包。

## 云端一键发布（GitHub Actions）

在 [Publish BiliMusic release](https://github.com/licpp/BiliMusic-Desktop/actions/workflows/release-publish.yml) 点击 **Run workflow**，选择 **main**。`targets` 支持 `car`、`android-phone`、`android-all`、`windows`、`linux`、`mac`（ARM64）、`mac-intel`、`ios`、`ohos`、`cloud-all` 和 `all`。`cloud-all` 和 `all` 均在云端构建全部 9 个目标，对应 11 个下载条目。同版本补丁的 `auto` 取所选条目线上最大构建号加一，也可指定高于这些条目且不超过 50 的整数。iOS 在 Apple Silicon runner 上打包为自签用 IPA，校验真机架构、Bundle ID、版本、构建号及编译后的桥接权限。

`car` 构建一个 `BiliMusic_<version>_<rev>_Android_LargeScreen_universal.apk`，包含 ARM64 和 ARMv7，包名为 `app.bilimusic.large`。`android-all` 同时构建手机／平板 APK 和车机通用 APK。车机的 `android-large` 与 `android-large-armv7` 更新条目共享附件、构建号、SHA-256 和字节数，官网显示一个「车机 / TV · ARM64 / ARMv7」入口。构建号必须高于两个车机条目现有的构建号，签名沿用生产证书，旧通用包和分架构包都可覆盖更新。

发布校验要求车机通用 APK 小于 60 MiB，单架构 APK 小于 40 MiB。两个 ABI 分别核验 ELF 架构、符号剥离和插件恢复公钥，包体仍受 Gitee 单文件 100 MB 上限约束。

首次运行保留默认勾选的 **dry_run**。云端并行构建并核验正式签名安装包，生成候选清单与更新日志，连通发布服务器并检查 Gitee 附件容量。查看运行页的 **Summary** 和候选清单 Artifact。正式发布时重新运行同一工作流并取消勾选 **dry_run**，确认实际候选构建号和目标。

```bash
gh workflow run release-publish.yml --ref main -f targets=car -f build_number=auto -f dry_run=true
gh workflow run release-publish.yml --ref main -f targets=car -f build_number=auto -f dry_run=false
```

正式运行上传安装包并校验公开下载，更新官网及两处镜像 `main` 的下载与更新清单。三处复核通过后，清理当前 Gitee Release 中已经失去下载清单和 updater 引用的旧安装包。GitHub 保留安装包历史。填入可追踪的 `feedback_id` 时，发布核验通过后从服务器本机读取数据库配置，追加中文回复并标记已解决。dry run 只检查连接和反馈可回复状态，并显示回复预览。

发布工作流仅允许手动从 `main` 运行，签名和部署凭据放在限定为 `main` 的 `release-production` 环境。Android 使用 `BILIMUSIC_ANDROID_RELEASE_KEY_DER`（Base64 编码 PKCS#8 DER）与 `BILIMUSIC_ANDROID_RELEASE_CERT_PEM`，macOS／Windows 使用 `TAURI_SIGNING_PRIVATE_KEY`（仅密钥有密码时配置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）。发布使用 `GITEE_TOKEN` 和 `RELEASE_SSH_PRIVATE_KEY`、`RELEASE_SSH_HOST`、`RELEASE_SSH_USER`、`RELEASE_SSH_KNOWN_HOSTS`、`RELEASE_SITE_ROOT`。

正式发布可在 `release-production` 中配置 `RELEASE_GH_TOKEN`，使用对发布仓库具有 `Contents: Read and write` 权限的细粒度个人访问令牌。未配置时使用工作流内置的 `github.token`。GitHub 镜像 `main` 的分支规则需允许所用令牌写入。

### 全端发布新基础版本

项目版本高于线上版本时，第一次发布选择 `all` 或 `cloud-all`，并使用 `build_number=auto` 或 `1`。车机两条架构记录共用同一个 APK。候选自动生成新版发布历史、应用内更新说明和 4 个桌面签名更新条目。正式发布按新版 tag 创建 GitHub 和 Gitee Release。若 Gitee 还没有候选源码提交，发布脚本会同步 Gitee `main` 并等待提交 API 确认。若 Gitee 分支仅有独有的下载或更新清单提交，脚本会保留历史后合并。Gitee 分支规则需允许发布账号推送。

```bash
gh workflow run release-publish.yml --ref main -f targets=all -f build_number=auto -f dry_run=true
gh workflow run release-publish.yml --ref main -f targets=ohos -f build_number=auto -f dry_run=true
```

### 鸿蒙工具链与预构建覆盖

鸿蒙在 Apple Silicon `macos-15` 上构建 API 26 ARM64 未签名 HAP。官方 DevEco CLI 归档包含 ARM64 原生编译工具和 sysroot、ArkTS 与资源打包组件、Hvigor、ohpm 和 DevEco 自带的 Node。Previewer 只保留组件元数据和资源编译依赖的动态库。云端使用 Temurin 17 和完整的 Node/npm 安装，供 Hvigor 首次安装 pnpm。

Actions 优先恢复用 `RELEASE_SSH_PRIVATE_KEY` 派生密钥加密的归档。缓存未命中时，runner 使用 `release-production` 中的 `OHOS_TOOLCHAIN_GITHUB_TOKEN` 从私有仓库 `licpp/bilimusic-ci-toolchains` 的 `ohos-<sdkVersion>` Release 下载。令牌需有该仓库的 Contents 读取权限，可用变量 `OHOS_TOOLCHAIN_REPO` 指定其他私有仓库。

令牌未配置或 GitHub 请求出现网络或 HTTP 错误时，runner 使用发布 SSH 凭据，经并发 SFTP 从阿里云发布服务器的 `/opt/bilimusic-ci-toolchains/ohos/` 分段取包。两级工具链目录权限为 `0700`，归档权限为 `0600`。下载和缓存恢复都按 `platforms/ohos/cli-toolchain-pin.json` 校验整包字节数和 SHA-256，再解压到 runner 的临时目录。未配置 SSH 私钥时跳过缓存的恢复与写入。更换 SDK 时先在隔离环境验包，再将新归档上传到私有 Release 和 SFTP 目录，并提交对应 pin。

如需使用预构建 HAP，可在干净的候选源码提交上执行以下命令，构建号与工作流计划一致。

```bash
uv run scripts/release_patch.py --build-target ohos --build 1 --output artifacts/patch-ohos
uv run scripts/release_patch.py --package-target ohos --build 1 --output artifacts/patch-ohos
uv run scripts/release_patch.py --upload-staged-target ohos --staged-dir artifacts/patch-ohos
```

上传复用发布 SSH 配置。发布 SSH 用户需能写入 `/opt/bilimusic-release-staging`。如果该用户无法在 `/opt` 创建目录，由服务器管理员预建暂存根目录并交给发布用户，权限设为 `0700`。上传完成后，产物位于 `/opt/bilimusic-release-staging/<version>/<sha>/patch-ohos/`。发布端按提交和版本取包，核对构建号、SHA-256、依赖清单和 HAP 本身，再合并云端产物。

在包含 `ohos` 的工作流中，可选填 `prebuilt_ohos` 为暂存包的完整 40 位提交 SHA，或填 `head` 解析为此次工作流的源码 SHA。已暂存的目录可供 dry run 和正式发布共用。正式发布完成后清理对应暂存目录。

## 本地极速一键补丁发布

从与当前基础版本一致的干净 Git 提交运行。准备对应平台的工具链与生产插件恢复公钥。本地构建支持显式目标，例如 `mac`（macOS ARM64）、`ios`、`ohos`、`android-large`。车机发布目标需要 `aarch64-linux-android` 和 `armv7-linux-androideabi` 两个 Rust target。Linux 的 `linux-x64` 同时构建 AppImage 和 DEB。Linux ARM64 停止构建。当前 0.5.1 的同版本补丁保留线上已有的 ARM64 下载，例如从 0.5.1 全量发布到 0.5.2 时，候选下载清单会自动移除这两条记录，发布历史仍可引用原有平台 ID。可用逗号组合目标，也可使用上面的预设。iOS 和鸿蒙仍沿用各自的不签名设备安装包交付方式。

```bash
npm run release:patch -- --targets mac,ios,ohos --build auto --dry-run
npm run release:patch -- --targets mac,ios,ohos --build auto
```

脚本读取 `~/.config/BiliMusic/plugin-signing/deploy.json` 中的 `websiteSsh` 和 `websiteRoot`，支持 `RELEASE_SSH_HOST`、`RELEASE_SSH_USER`、`RELEASE_SITE_ROOT` 覆盖。默认使用已登录的 `gh`、`gitee` 与 SSH 配置，也可从环境变量提供凭据。Android 默认读取 `~/.config/BiliMusic/signing/` 中经生产指纹核验的证书和密钥。macOS 和 Windows 沿用本机 Tauri 密钥。候选目录写到 `artifacts/release-patch/`。

已有安装包可用 `--prebuilt-dir <目录>` 跳过构建。该目录可包含合并的 `build-info.json` 和对应包，也可包含云端的 `patch-<目标>` Artifact 目录。脚本核对目标集合、源码、构建号、包大小、SHA-256 和适用签名。已经生成候选且发布中断时，可使用 `npm run release:patch -- --resume-bundle <候选目录>` 使用同一计划续跑。关联反馈时添加 `--feedback <UUID>`。

### 下载核验与清理

本轮变更包从 Gitee 公开链接和官网实际提供的 APK 直链完整下载并核验 SHA-256。官网 APK 通过 HTTPS 并发读取 2 MiB 分片，核对各片位置、总字节数和整包摘要。服务器忽略 Range 时使用流式下载，并在中断后尝试续传。GitHub 使用 Release API 的官方摘要和大小，并检查公开链接 HTTP HEAD 或 Range。未变更包默认只做 HEAD 存活和大小校验，GitHub 仍核对官方摘要。按需加 `--verify-all-unchanged` 全量复核旧包，或加 `--strict-github-full-download` 下载并散列 GitHub 上的所有包。传统 `--full-download-audit` 仍可一次启用两类下载校验。

使用底层 `publish_release.py` 时，可显式加 `--prune-gitee-stale` 清理已无引用的 Gitee 安装包。此操作要求三处验证全部通过。Gitee 容量预检在任何上传之前执行，按发布前可用容量计算。

## 官网与统计

网站新增：

- `GET /api/v1/updater`：返回桌面签名清单，没有可安装更新时返回 204。
- `POST /api/v1/update-download`：客户端完成一次下载后，提交版本、平台和 `source=ota`，累加已有主页下载统计。不发送设备或账号标识。检查更新、下载失败、重复点安装都不计数。

计数失败或官网备案拦截不会阻止安装，不循环补报。此统计是下载次数，不代表安装成功或独立用户数。

**Publish BiliMusic release** 在准备和核验候选发布前运行官网部署检查，复用 `release-production` 现有 SSH 配置。`dry_run=true` 会同时对官网做只读预检。正式发布在官网代码指纹变化时先更新镜像并通过本机与公网健康检查，随后继续发布安装包和激活清单。官网切换失败时恢复旧容器并终止本次发布。

官网代码推送到 `main` 也触发部署。发布清单更新由发布工作流负责。官网部署和清单激活共用服务器上的发布锁，通过运行目录的只读挂载读取原子替换后的清单。独立工作流与首次部署行为见 [官网自动部署](../website/README.md#自动部署)。

## 验证边界

自动测试覆盖清单平台隔离、旧清单回退、损坏／截断安装包、过期计划、并发点击、晚到进度、安装权限重试、安装包身份校验和发布资产映射。常规发布核对安装包版本、构建号、签名和更新清单。复用同一安装包的测试结果，安装器、签名或启动流程有变更时验证受影响的平台。

## 交付收尾清单

### 合并或推送

- [ ] 核对实际提交范围和影响平台，保留外部 PR 的作者提交。在同一批代码中补齐 [更新日志条目](changes/)，包括内部维护，运行 `python3 scripts/release_changelog.py --check`。有相关 Issue 时，记下可回溯的修复提交或发布版本。
- [ ] 核对远端目标分支已收到预期提交。同步本地工作区时先保护未提交的修改。

### 构建交付

- [ ] 记录实际构建源码、完整版本、目标平台和架构。用本地工作区构建时注明是否包含未提交改动。核对最终安装包的标识、适用签名及覆盖安装条件，交付可用的安装包路径。线上清单只收录正式发布并验证过的产物。
- [ ] 合并或构建收尾时检查 GitHub 临时分支。先取回所需 CI 产物，确认源码有主分支、发布标签或其他保留引用。按任务授权清理已合入或明确废弃的临时分支。保留长期维护分支和仍有开放 PR、运行中的 CI、发布流程或工作区依赖的分支。

### 正式发布

- [ ] 按各发布目标自上次正式发布以来的源码范围检查更新日志，包含其他工作区或协作者已合入的改动。核对本次目标的版本、构建号、下载链接与更新说明，并保留其他平台的当前条目。
- [ ] 先上传并校验两处镜像的安装包与所需签名，再切换官网和镜像 `main` 的下载清单及适用的 `updater.json`。按 [官网发布说明](../website/README.md#发布安装包) 核对官网、GitHub 和 Gitee 的下载与更新地址，使用客户端实际读取的地址验证。完成后同步本地 `main`，保存发布报告和回退资料。
- [ ] 三处复核通过后执行常规清理。上传前遇到 Gitee 容量不足时，脚本可提前清理旧发行版中已无引用的附件。保留 GitHub 发布历史、源码标签、最新安装包、签名材料、当前发布缓存和回退所需的文件。
