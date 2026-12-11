# BiliMusic 网站

功能介绍、互动功能示意、macOS / Windows / Android / iOS 自签版及 HarmonyOS NEXT 未签名测试版双源下载、声明确认及应用内反馈服务端。国内优先推荐 Gitee，同时提供 GitHub；Android 直接提供原签名 APK。页面没有第三方字体、追踪脚本或媒体资源。后端 `/api/v1/releases` 从 `releases.json` 提供版本、架构、体积、SHA-256 与双源地址。

## 本地开发

Node.js 20.9+（建议 22+）：

```sh
cd website
npm ci
npm start
npm test
```

打开 `http://localhost:3180`。未设置数据库时可预览页面，应用内反馈接口返回服务暂不可用。

配置参考 `.env.example`；Node 22 可用 `node --env-file=.env server.mjs`，其他环境通过进程管理器注入。数据库账号应只拥有独立的 `bilimusic_web` 数据库，不能使用管理员账号。首次启动自动创建所需表。数据库连接密码和限流密钥仅配置在服务器，禁止提交 Git。

### PostgreSQL 音乐词库导入

设置 `DATABASE_URL`，使用启用了 `pg_trgm` 且字符分类支持中文的 UTF-8 PostgreSQL 数据库。以下命令从仓库根目录执行。

```sh
node website/scripts/import-music-lexicon.mjs
node website/scripts/import-music-lexicon.mjs --musicbrainz-csv /path/to/canonical_musicbrainz_data.tar.zst
node website/scripts/import-music-lexicon.mjs --expand-cn-top200
```

- 默认导入随站点部署的种子词库。也可传入种子目录。版本更新会追加或更新种子记录，保留库中已有的扩展歌曲和别名。
- MusicBrainz 模式读取 MetaBrainz CC0 canonical metadata，支持 CSV、CSV.gz、Zstandard 压缩的 CSV 和 tar 归档。直接读取 Zstandard 需要 Node.js 22.15+。传入 `-` 可读取标准输入。默认每批最多 5,000 首，按输入顺序处理前 100 万首不同的歌手与歌曲组合，可通过 `--batch-size` 和 `--max-songs` 调整。已提交的批次会保留，失败后可重跑同一个文件。[数据说明与下载](https://musicbrainz.org/doc/Canonical_MusicBrainz_data)
- 热歌扩展按 QQ 音乐华语歌手榜和网易云音乐热门歌手榜匹配库中已有歌手，每个平台每位歌手读取最多 200 首热歌。单个来源请求失败时会报告并返回非零退出码，其他已提交批次可继续使用。

## 部署

推荐 Docker + Caddy，单独容器运行，反馈 PostgreSQL 使用独立数据库与角色。示例：

```sh
docker build -t bilimusic-site .
docker run -d --name bilimusic-site --restart unless-stopped \
  --env-file /path/to/website.env \
  -p 127.0.0.1:3180:3180 \
  -v "$(pwd)/apk-downloads:/site/apk-downloads:ro" \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --memory 192m --log-opt max-size=10m --log-opt max-file=3 \
  bilimusic-site
```

容器环境 `HOST=0.0.0.0`。`PUBLIC_ORIGIN` 为访客实际使用的完整来源（协议和主机及可选端口），用于校验网站下载等同源请求。只有应用端口限制在本机并置于自己的反向代理后时，才设置 `TRUST_PROXY=true`。数据库地址应从容器内可达，可通过私有容器网络连接 PostgreSQL。

### 自动部署

推送官网代码到 `main` 后，**Deploy BiliMusic website** 会测试并部署。单独更新 README 或发布清单的推送会跳过此工作流。**Publish BiliMusic release** 在切换线上清单前也会检查官网代码指纹，仅在代码变化时部署。

可在 Actions 手动运行官网工作流。默认 `dry_run=true`，核对归档、SSH 主机指纹、Docker、当前挂载、线上指纹和关键端点。首次未记录指纹时会报告需要部署，正式运行通过全部检查后才写入基线。需要重建相同代码时可选 `force=true`。

本地独立预检使用 `uv run scripts/deploy_website.py --dry-run --if-changed`。正式部署移除 `--dry-run`。脚本从 Git HEAD 读取受跟踪的代码和资源，通过现有发布 SSH 配置和固定的 `known_hosts` 连接。

自动部署将原运行目录只读挂载到 `/runtime`。新镜像的 `/site` 提供代码，并通过链接读取该目录中的版本清单、更新清单、APK 和插件目录。替换沿用现有 PostgreSQL 配置及容器安全参数。脚本在本机和公网验证主页、插件页、清单与插件统计及目录。检查失败时恢复原容器并再次验证，返回失败让发布流程停止。成功后更新指纹并保留一个回滚镜像。

Caddy 站点块示例：

```caddyfile
example.com {
    reverse_proxy 127.0.0.1:3180
}
www.example.com {
    redir https://example.com{uri} permanent
}
```

将域名的 DNS 记录指向部署服务器，设置 `PUBLIC_ORIGIN=https://example.com`。Caddy 可自动管理 HTTPS 证书。更换域名时同步更新 DNS、代理配置、Origin 与公开链接。

### 部署布局参考

- 单独部署网站源码和依赖，以只读方式挂载下载和发布目录。
- 在仓库外保存运行配置，权限设为 `0600`，通过环境变量注入数据库连接和限流密钥。
- 网站在独立容器中运行，按部署资源设置内存限制和日志轮转。
- 使用专用 PostgreSQL 数据库及最小权限角色，由反向代理提供 HTTPS。

### 查看、处理反馈

后台入口为 `https://bilimusic.cn/admin/feedback`。在服务器配置 `FEEDBACK_ADMIN_USERNAME` 和 `FEEDBACK_ADMIN_PASSWORD_HASH` 后即可登录。使用单独的管理员账号和密码。在服务器终端执行以下命令，输入密码后将生成的摘要行保存到部署环境文件，再用更新后的环境重建容器：

```sh
node scripts/feedback-admin-password.mjs
```

工作台显示各状态的反馈数量，支持按分类和平台筛选、按提交时间或最近更新排序。可复制反馈编号或详情链接，登录后可直接打开链接。编辑标题、描述、分类和状态时会保留原始提交；同事已保存更新时，页面会提示刷新并保留当前草稿。

内部备注带署名和时间，按提交顺序追加，仅登录管理员可见。可查询反馈的「回复反馈人」独立保存，只有持有查询凭据的反馈人可在应用内查看。将可查询反馈设为「已关闭」时需写明原因，关闭和回复同时保存。已完成或已关闭的反馈可通过状态选择重新设为处理中，原有回复和备注会保留。反馈人在应用内选择「未解决」时，同一条反馈回到处理中，后台详情保留已确认轮次的完成日期、确认结果和补充说明。删除反馈时一并删除回复、备注、确认记录、诊断和附件。会话有效期为 8 小时，退出或容器重启后需要重新登录。本地开发可用环回地址，公网后台使用 HTTPS。

服务器维护也可继续通过 SSH 操作：

```sh
docker exec bilimusic-site node scripts/feedback.mjs
docker exec bilimusic-site node scripts/feedback.mjs status <反馈UUID> in_progress
docker exec bilimusic-site node scripts/feedback.mjs status <反馈UUID> resolved
```

默认显示最近 30 条，包含联系方式。输出仅供维护者处理，不应发布到 GitHub 或日志平台。状态支持 `new`、`in_progress`、`resolved`、`closed`。可查询反馈的关闭原因必须经工作台提交。版权反馈优先人工处理，不自动转发 GitHub Issue。更正与删除请求需人工核验提交信息，由管理员按反馈 UUID 操作数据库。

应用内反馈支持选传最多 3 张 JPEG、PNG 或 WebP，每张限 2 MiB、1000 万像素，接受常见的 8 位静态图片。服务器校验并重新编码为 WebP，清除图片元数据。反馈与附件写入同一个数据库事务，删除反馈时级联删除图片。附件只通过管理员会话访问，原有纯文字反馈兼容。

客户端通过 HTTPS 向 `/api/v1/app/feedback` 提交，请求不带 Origin。客户端要求先登录 B 站，反馈服务不接收 B 站登录凭据。应用内的问题反馈默认附带设备环境，可在提交前取消。明确匿名提交（`anonymous: true`）不附带 UID 或查询摘要。选择可查询（`anonymous: false`）需主动同意共享 UID，并发送查询密钥的 SHA-256 摘要。同一 UID 使用同一摘要重试会返回原反馈编号。版权反馈可提供回复邮箱（`email`）或其他联系方式（`contact`）。原网站反馈地址 `/api/feedback` 和 `/api/v1/feedback` 返回 404。历史网页反馈仍可在管理后台处理。

原生客户端通过 `POST /api/v1/app/feedback/status` 提交本机查询密钥。密钥为 32 字节随机值的无填充 base64url 编码，SHA-256 摘要计算使用该编码文本，按小写十六进制提交。状态响应包含处理状态、相关时间、最近 20 条给反馈人的回复和最近 20 条完成确认。有完成轮次时，原生客户端可使用同一密钥和该轮次 `completionRevision`，通过 `POST /api/v1/app/feedback/resolution` 记录 `resolved` 或 `unresolved`。同轮相同答案重试返回当前状态，过期轮次或冲突答案返回 409。「未解决」支持填写 500 字以内的说明。管理员可在详情查看联系方式、UID、设备环境和用户选传的诊断记录，用 `uid:123` 或完整邮箱精确查找反馈。

`POST /api/v1/app/feedback/updates` 接收 `trackingKeys` 数组，每批最多 50 个查询密钥。返回有公开状态变更或开发者回复的反馈编号和 `updateRevision`，由客户端保存已读版本。状态接口返回相同的版本值。后台修改描述、添加内部备注和用户自行补充都不会产生该版本的变化。

待处理、处理中或已有开发者回复的可查询反馈允许通过 `POST /api/v1/app/feedback/follow-up` 补充说明、图片或诊断。使用原反馈的查询密钥和本次补充的随机 `requestId`，支持 JSON 及原有 multipart 字段。说明限 2000 个 UTF-16 单元，图片及诊断遵循首次提交的校验。原样重试返回最新反馈状态，同一 `requestId` 提交不同内容返回 409。客户端状态包含最近 20 条补充的文字和附件数量，管理员可在反馈对话查看原附件。

每个网络标识每小时最多提交 5 条反馈，每 24 小时最多提交 12 条。服务器在读取请求内容前另外计入尝试次数，每小时最多 10 次，每 24 小时最多 24 次。反馈校验失败只占用尝试次数。状态查询、批量更新检查和完成确认分别为每网络每小时 120 次、240 次和 30 次。补充每网络每小时可尝试 20 次，每条反馈每小时可写入 8 次。达到上限时响应 HTTP 429，`Retry-After` 为再次操作所需的等待秒数。数据库使用 HMAC 地址标识限流，定期清理过期标识。原始 IP 不写入反馈记录。启动及每小时清理过期普通反馈。已完成或已关闭的反馈从最后一次状态变化、开发者回复或用户补充起保留 180 天，处理中与权利争议反馈按需保留。

### 发布安装包

正式安装包发布到 GitHub Releases 和 Gitee，支持 macOS Apple Silicon / Intel、Windows x64 / ARM64、Android 手机 / 平板及车机 / TV、需自行签名的 iOS IPA 与鸿蒙 HAP，以及 Linux x64 / ARM64 测试包。Gitee 单附件上限100MB，Android 使用精简的 Release APK，两个来源均可直接下载安装。用户选择平台及来源后打开声明；确认后 `POST /api/v1/download` 检查同源请求、当前声明版本和显式同意，再从服务端清单返回下载 URL。服务器只允许本项目的 GitHub / Gitee 发行版地址，不接受客户端指定跳转 URL，也不记录个人下载同意数据。

更新版本时先在两处上传相同安装包与校验清单。许可和独立签名在 GitHub 逐份提供，在 Gitee 收录于可重现的 `RELEASE_DOCUMENTS.tar.xz`，避免重复文本耗尽仓库附件配额；安装器所需的内联签名仍在独立 `updater.json` 中。验证下载后更新 `releases.json` 并重启网站；镜像未完成时地址设为 null，界面显示准备中并禁用该来源。`releases.json` 是唯一下载配置，按钮及确认 API 共用，避免平台和地址错配。当前 macOS 使用临时签名但未 Apple 公证，Windows 未发布者签名，页面已说明架构、限制及 macOS 按应用单独允许打开的方法。直接文件 URL 仍可被转发，不能把网页勾选当作版权授权或访问控制。

发布脚本在切换清单前将已验证的 APK 链接到站点的 `apk-downloads/` 目录。官网的 Gitee APK 入口使用该目录中的原始安装包并返回 `application/vnd.android.package-archive`，公共清单继续提供 GitHub 和 Gitee 的原始地址供客户端更新。部署需要让站点容器可以读取该目录。

发布结束前，还必须将同一份 `website/releases.json` 同步到 GitHub 和 Gitee 仓库的 **main 分支**。应用内更新检查在官网请求失败或超过 5 秒时，会读取这两个分支上的备用清单；仅更新官网、Release 或发布分支会使旧客户端读到旧版本。只同步已正式发布并验证的安装包信息，本地验收包不进入更新清单。

从仓库根目录执行 `node scripts/verify-release-sources.mjs`，确认官网、Gitee、GitHub 三个公共地址的版本、下载地址、校验值及历史全部一致。检查使用旧客户端实际访问的不带缓存参数的 URL，若 CDN 尚未刷新，应等待缓存过期后再验收。仅发布清单及文档的提交可以使用 `[skip ci]`，避免重新构建安装包。

macOS 发布时不仅要校验 DMG 校验和，还必须挂载最终 DMG，对其中 `.app` 执行 `codesign --verify --deep --strict` 并检查 `_CodeSignature/CodeResources`。该检查仅验证封装完整性，不意味着获得 Developer ID 认证、Apple 公证或 Gatekeeper 自动放行。

### 发布插件市场

`/plugins` 展示插件目录。`/plugin-registry/` 返回当前 v4 索引，与 `/plugin-registry/index-v4.json` 相同。静态产物由 `PLUGIN_REGISTRY_PATH` 指定，默认读取 `website/public/plugin-registry`。线上挂载含版本目录的父目录并设为只读。目录签名、Gitee 镜像和线上验收见 [插件发布](../docs/PLUGINS.md#维护与发布)。

### 声明同步

网站 `/api/policy` 来自 `policy.mjs`；仓库根目录 `DISCLAIMER.md` 使用同一正文。变更正文时同时更新版本日期及 Markdown，避免声明分叉。许可文本本身不因免责声明被替换。

### 未来扩展

当前前端使用 `/api/v1/*`，后端兼容原 `/api/*` 路径。子域名职责、独立同步服务、用户数据范围、坚果云/WebDAV 提供商及显式授权边界见 [扩展约定](../docs/CLOUD_SYNC_DESIGN.md)。未来 API 和下载子域名仅预留名称，尚未解析，不提供未完成的账号或同步接口。

### 下载统计

下载卡片的小字分别显示 Android、iOS、macOS、Windows 各平台累计下载量，下方显示全部平台总量；各平台计数跨安装包版本累积。`GET /api/v1/download-stats` 返回 PostgreSQL 聚合计数；通过当前声明验证的 `POST /api/v1/download` 在返回下载链接前执行原子累加。版本由服务端发行清单确定，切换版本不会丢失旧版本记录。仅统计官网发起次数，不代表文件下载完成或独立用户数，也不包含直接从 GitHub/Gitee 发起的下载；上线前数据不补计。只保存每个版本/平台/渠道一行计数和统计起始时间，不保存访问者记录。数据库不可用时统计显示不可用，下载链接照常返回。

### 插件市场统计

官网与客户端使用 `GET /api/v1/plugin-download-stats` 获取每个插件的累计下载量、平均评分和评分人数。客户端在插件下载校验并保存成功后提交随机下载回执，安装和更新都会计入对应插件。`POST /api/v1/plugin-downloads` 每批接收最多 20 条回执，重复提交同一回执仅计一次。统计不计网页查看次数，也不等同于独立用户数。

`POST /api/v1/plugin-ratings` 接收 1 到 5 星评分。客户端只为已安装插件提供评分入口。同一插件的同一评分凭据修改原评分，不增加评分人数。服务端保存随机下载回执和评分凭据的 SHA-256 摘要，统计请求不包含 B 站 UID、设备标识或原始 IP。用于限流的网络摘要仅保留在当前分钟的内存窗口。统计数据库不可用时，官网隐藏计数，插件下载和安装照常进行。

统计写入只接受已发布目录里的插件及版本。官网服务读取同一只读发布目录内的 `index.json` 和签名信封，检查展示索引与已校验的发布内容一致。旧版本的回执可在重新联网后补报。数据库表在网站启动时自动建立。

### 鸿蒙测试包

鸿蒙下载入口使用 `ohos` 平台标识，提供 ARM64 未签名 HAP，并单独保存版本、源码提交及实验状态。下载卡片、确认弹窗与 `/harmony.html` 均说明真机需要自行签名，不能直接安装。只发布已校验 ZIP、包名、版本、原生运行库、ArkTS 字节码和共享图标的产物；发布时同时提供独立的鸿蒙校验清单、构建信息和许可附件，保留原四端发行附件。

## 应用内更新

Android／大屏版及桌面客户端支持应用内下载安装；桌面签名清单由 `/api/v1/updater` 和两处仓库镜像提供。完成的 OTA 下载通过 `/api/v1/update-download` 合入现有下载计数，数据库故障不阻塞安装。部署与签名步骤见 [应用内更新](../docs/APPLICATION_UPDATES.md)。发布目录应整体只读挂载，更新清单路径指向挂载目录内的 `updater.json`，以支持发布时原子替换。
