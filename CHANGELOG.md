<a name="readme-top"></a>

# Changelog

## [Version 1.3.18](https://github.com/chaaak6/Masterino/compare/v1.3.17...v1.3.18)

<sup>Released on **2026-12-14**</sup>

- 开放任务入口，支持创建、运行、停止和查看任务进度，减少重复启动。
- 优化长会话翻页、工具执行后的续答和桌面端重载恢复，修复历史消息较多时的卡顿与分支错位。
- 改进上下文压缩、容量不足提示和模型切换，保留发送失败时的草稿。
- 管理员可以统一配置压缩、记忆分析、画像写入、跟进建议、输入建议和提示词改写模型，并为账号单独指定部分功能。

[查看完整变更](https://github.com/chaaak6/Masterino/pull/182)

## [Version 1.3.17](https://github.com/chaaak6/Masterino/compare/v1.3.16...v1.3.17)

<sup>Released on **2026-12-03**</sup>

#### ✨ Features

- **misc**: 集成桌面会话恢复、群组协作、工作区预览和模型下架.
- **misc**: manage Aihub model retirement in admin.

#### 🐛 Bug Fixes

- **misc**: address Aihub model retirement review.
- **chat**: address conversation recovery review.
- **chat**: recover interrupted desktop answer streams.
- **desktop**: resume local tool results after renderer reload.
- **chat**: reconcile tool result status and writeback failures.
- **misc**: ignore gateway token refresh after replacing connection.
- **misc**: run desktop groups locally and recover chat state.

#### 💄 Styles

- **test**: align tool approval assertion.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: 集成桌面会话恢复、群组协作、工作区预览和模型下架, closes [#177](https://github.com/chaaak6/Masterino/issues/177) ([4f11997](https://github.com/chaaak6/Masterino/commit/4f11997))
- **misc**: manage Aihub model retirement in admin ([8ba308c](https://github.com/chaaak6/Masterino/commit/8ba308c))

#### What's fixed

- **misc**: address Aihub model retirement review ([01ec326](https://github.com/chaaak6/Masterino/commit/01ec326))
- **chat**: address conversation recovery review ([e500f62](https://github.com/chaaak6/Masterino/commit/e500f62))
- **chat**: recover interrupted desktop answer streams ([6d380ee](https://github.com/chaaak6/Masterino/commit/6d380ee))
- **desktop**: resume local tool results after renderer reload ([1fe220d](https://github.com/chaaak6/Masterino/commit/1fe220d))
- **chat**: reconcile tool result status and writeback failures ([c4661c0](https://github.com/chaaak6/Masterino/commit/c4661c0))
- **misc**: ignore gateway token refresh after replacing connection ([e1fb3bc](https://github.com/chaaak6/Masterino/commit/e1fb3bc))
- **misc**: run desktop groups locally and recover chat state ([59425c4](https://github.com/chaaak6/Masterino/commit/59425c4))

#### Styles

- **test**: align tool approval assertion ([7c92cf4](https://github.com/chaaak6/Masterino/commit/7c92cf4))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.3.16](https://github.com/chaaak6/Masterino/compare/v1.3.15...v1.3.16)

<sup>Released on **2026-11-23**</sup>

#### 🐛 Bug Fixes

- **mcp**: connect local STDIO tools through the desktop.
- **misc**: restore desktop downloads in web and WeCom.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **mcp**: connect local STDIO tools through the desktop ([9ecca3e](https://github.com/chaaak6/Masterino/commit/9ecca3e))
- **misc**: restore desktop downloads in web and WeCom ([f6cdea2](https://github.com/chaaak6/Masterino/commit/f6cdea2))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.3.14](https://github.com/chaaak6/Masterino/compare/v1.3.13...v1.3.14)

<sup>Released on **2026-11-12**</sup>

#### 🐛 Bug Fixes

- **misc**: retain document fallback for legacy attachments.
- **misc**: recover home input and preserve attachment and category behavior.
- **misc**: support DeepSeek Flash input completion and settings navigation.
- **misc**: preserve legal search intent and case pagination boundaries.
- **misc**: require both meaningful terms in short legal queries.
- **misc**: keep legal search and case pagination results precise.
- **misc**: exclude weak partial matches from legal search.
- **misc**: localize rejected submissions and record real acceptance.
- **misc**: retain category confirmations and refresh installed skill cache.
- **misc**: preserve skill review suggestions and complete desktop installation.
- **misc**: keep category confirmations aligned with submissions.
- **misc**: preserve category review and refresh contracts.

#### ✨ Features

- **misc**: add offline cross-law and case search.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: retain document fallback for legacy attachments ([570404e](https://github.com/chaaak6/Masterino/commit/570404e))
- **misc**: recover home input and preserve attachment and category behavior ([33a5f47](https://github.com/chaaak6/Masterino/commit/33a5f47))
- **misc**: support DeepSeek Flash input completion and settings navigation ([20dce81](https://github.com/chaaak6/Masterino/commit/20dce81))
- **misc**: preserve legal search intent and case pagination boundaries ([c570c9b](https://github.com/chaaak6/Masterino/commit/c570c9b))
- **misc**: require both meaningful terms in short legal queries ([8e286a4](https://github.com/chaaak6/Masterino/commit/8e286a4))
- **misc**: keep legal search and case pagination results precise ([ac32765](https://github.com/chaaak6/Masterino/commit/ac32765))
- **misc**: exclude weak partial matches from legal search ([d7b609a](https://github.com/chaaak6/Masterino/commit/d7b609a))
- **misc**: localize rejected submissions and record real acceptance ([9c263d9](https://github.com/chaaak6/Masterino/commit/9c263d9))
- **misc**: retain category confirmations and refresh installed skill cache ([b5b01c8](https://github.com/chaaak6/Masterino/commit/b5b01c8))
- **misc**: preserve skill review suggestions and complete desktop installation ([d4af173](https://github.com/chaaak6/Masterino/commit/d4af173))
- **misc**: keep category confirmations aligned with submissions ([e773f0a](https://github.com/chaaak6/Masterino/commit/e773f0a))
- **misc**: preserve category review and refresh contracts ([3603be9](https://github.com/chaaak6/Masterino/commit/3603be9))

#### What's improved

- **misc**: add offline cross-law and case search ([b6eb4e1](https://github.com/chaaak6/Masterino/commit/b6eb4e1))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.3.13](https://github.com/chaaak6/Masterino/compare/v1.3.12...v1.3.13)

<sup>Released on **2026-11-10**</sup>

#### 🐛 Bug Fixes

- **misc**: 修复发布模型容量与 Kimi K3.1 Pro 参数兼容.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: 修复发布模型容量与 Kimi K3.1 Pro 参数兼容, closes [#161](https://github.com/chaaak6/Masterino/issues/161) ([d01541b](https://github.com/chaaak6/Masterino/commit/d01541b))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.3.12](https://github.com/chaaak6/Masterino/compare/v1.3.11...v1.3.12)

<sup>Released on **2026-11-04**</sup>

#### ✨ Features

- **misc**: integrate skill publishing, memory validation and new-file consent.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: integrate skill publishing, memory validation and new-file consent, closes [#151](https://github.com/chaaak6/Masterino/issues/151) ([707821c](https://github.com/chaaak6/Masterino/commit/707821c))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.3.11](https://github.com/chaaak6/Masterino/compare/v1.3.10...v1.3.11)

<sup>Released on **2026-10-27**</sup>

#### 🐛 Bug Fixes

- **misc**: keep model drafts aligned after catalog rollback.
- **misc**: preserve catalog kind and cancel pending refresh.
- **misc**: address model catalog review findings.
- **misc**: keep model catalog descriptions separate from runtime abilities.
- **misc**: complete Vietnamese model panel translations.

#### ✨ Features

- **misc**: refresh model catalog when opening chat panel.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: keep model drafts aligned after catalog rollback ([81c8677](https://github.com/chaaak6/Masterino/commit/81c8677))
- **misc**: preserve catalog kind and cancel pending refresh ([cc1ad8b](https://github.com/chaaak6/Masterino/commit/cc1ad8b))
- **misc**: address model catalog review findings ([efcacce](https://github.com/chaaak6/Masterino/commit/efcacce))
- **misc**: keep model catalog descriptions separate from runtime abilities ([ebd4a03](https://github.com/chaaak6/Masterino/commit/ebd4a03))
- **misc**: complete Vietnamese model panel translations ([d9a33c8](https://github.com/chaaak6/Masterino/commit/d9a33c8))

#### What's improved

- **misc**: refresh model catalog when opening chat panel ([617f90b](https://github.com/chaaak6/Masterino/commit/617f90b))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.3.10](https://github.com/chaaak6/Masterino/compare/v1.3.9...v1.3.10)

<sup>Released on **2026-10-16**</sup>

#### 🐛 Bug Fixes

- **misc**: retain workspace ownership when memory retries are exhausted.
- **misc**: carry verified attachment and memory worker corrections into integration.
- **misc**: preserve successful MCP installation status.
- **misc**: finish native macOS quit after document cleanup.
- **misc**: create standard aspect ratio presentations.
- **misc**: improve document analysis guidance and desktop previews.
- **misc**: stabilize memory worker extraction.
- **misc**: declare PDF worker module for desktop type checks.
- **misc**: isolate document capabilities and await shutdown.

#### 👷 Build System

- **misc**: retry transient service dependency downloads.
- **misc**: skip unrelated install hooks in service images.

#### ✨ Features

- **misc**: add bounded local document processing.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: retain workspace ownership when memory retries are exhausted ([05b4921](https://github.com/chaaak6/Masterino/commit/05b4921))
- **misc**: carry verified attachment and memory worker corrections into integration ([58dd39f](https://github.com/chaaak6/Masterino/commit/58dd39f))
- **misc**: preserve successful MCP installation status ([014725b](https://github.com/chaaak6/Masterino/commit/014725b))
- **misc**: finish native macOS quit after document cleanup ([e2393be](https://github.com/chaaak6/Masterino/commit/e2393be))
- **misc**: create standard aspect ratio presentations ([fe72330](https://github.com/chaaak6/Masterino/commit/fe72330))
- **misc**: improve document analysis guidance and desktop previews ([e4a0ce8](https://github.com/chaaak6/Masterino/commit/e4a0ce8))
- **misc**: stabilize memory worker extraction ([86216e5](https://github.com/chaaak6/Masterino/commit/86216e5))
- **misc**: declare PDF worker module for desktop type checks ([49367d4](https://github.com/chaaak6/Masterino/commit/49367d4))
- **misc**: isolate document capabilities and await shutdown ([b3a3b48](https://github.com/chaaak6/Masterino/commit/b3a3b48))

#### Build System

- **misc**: retry transient service dependency downloads ([aaa2610](https://github.com/chaaak6/Masterino/commit/aaa2610))
- **misc**: skip unrelated install hooks in service images ([5dde58f](https://github.com/chaaak6/Masterino/commit/5dde58f))

#### What's improved

- **misc**: add bounded local document processing ([b15ddba](https://github.com/chaaak6/Masterino/commit/b15ddba))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.3.8](https://github.com/chaaak6/Masterino/compare/v1.3.7...v1.3.8)

<sup>Released on **2026-10-06**</sup>

#### ✨ Features

- **misc**: bundle local PPT tools and a general Python runtime.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: bundle local PPT tools and a general Python runtime, closes [#134](https://github.com/chaaak6/Masterino/issues/134) ([7e8937e](https://github.com/chaaak6/Masterino/commit/7e8937e))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.3.7](https://github.com/chaaak6/Masterino/compare/v1.3.6...v1.3.7)

<sup>Released on **2026-10-06**</sup>

#### ✨ Features

- **i18n**: 完善中文、英文和越南语界面支持.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **i18n**: 完善中文、英文和越南语界面支持, closes [#135](https://github.com/chaaak6/Masterino/issues/135) ([56b0d0f](https://github.com/chaaak6/Masterino/commit/56b0d0f))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.3.6](https://github.com/chaaak6/Masterino/compare/v1.3.5...v1.3.6)

<sup>Released on **2026-09-18**</sup>

#### 🐛 Bug Fixes

- **misc**: keep cloud sandbox topics visible across devices.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: keep cloud sandbox topics visible across devices ([0489235](https://github.com/chaaak6/Masterino/commit/0489235))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.3.5](https://github.com/chaaak6/Masterino/compare/v1.3.4...v1.3.5)

<sup>Released on **2026-09-18**</sup>

#### 🐛 Bug Fixes

- **workspace**: preserve Windows UNC roots.
- **misc**: align workspace and topic creation types.
- **infra**: 固化服务端内网链路配置.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **workspace**: preserve Windows UNC roots ([81eeacb](https://github.com/chaaak6/Masterino/commit/81eeacb))
- **misc**: align workspace and topic creation types ([be88faa](https://github.com/chaaak6/Masterino/commit/be88faa))
- **infra**: 固化服务端内网链路配置 ([07e27dd](https://github.com/chaaak6/Masterino/commit/07e27dd))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.3.4](https://github.com/chaaak6/Masterino/compare/v1.3.3...v1.3.4)

<sup>Released on **2026-09-14**</sup>

#### 🐛 Bug Fixes

- **aihub**: decouple readiness from wallet quota.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **aihub**: decouple readiness from wallet quota, closes [#126](https://github.com/chaaak6/Masterino/issues/126) ([64332cf](https://github.com/chaaak6/Masterino/commit/64332cf))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.3.3](https://github.com/chaaak6/Masterino/compare/v1.3.2...v1.3.3)

<sup>Released on **2026-09-10**</sup>

#### 🐛 Bug Fixes

- **misc**: recover local file authorization safely.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: recover local file authorization safely, closes [#125](https://github.com/chaaak6/Masterino/issues/125) ([161b789](https://github.com/chaaak6/Masterino/commit/161b789))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.3.2](https://github.com/chaaak6/Masterino/compare/v1.3.1...v1.3.2)

<sup>Released on **2026-09-10**</sup>

#### 🐛 Bug Fixes

- **chat**: hydrate grants before snapshotless resume.
- **market**: stabilize onboarding catalog contract.
- **market**: exclude personal forks from onboarding templates.
- **chat**: hydrate topic grants before local execution.
- **chat**: retain topic grants when resuming tools.
- **chat**: preserve runtime context across intervention resume.
- **topic**: restore desktop selector guard.

#### ✨ Features

- **market**: serve versioned assistant avatar artwork.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **chat**: hydrate grants before snapshotless resume ([be35743](https://github.com/chaaak6/Masterino/commit/be35743))
- **market**: stabilize onboarding catalog contract ([6d1603c](https://github.com/chaaak6/Masterino/commit/6d1603c))
- **market**: exclude personal forks from onboarding templates ([931f7a5](https://github.com/chaaak6/Masterino/commit/931f7a5))
- **chat**: hydrate topic grants before local execution ([ccc9988](https://github.com/chaaak6/Masterino/commit/ccc9988))
- **chat**: retain topic grants when resuming tools ([4bc75d5](https://github.com/chaaak6/Masterino/commit/4bc75d5))
- **chat**: preserve runtime context across intervention resume ([fd2f2ea](https://github.com/chaaak6/Masterino/commit/fd2f2ea))
- **topic**: restore desktop selector guard ([a857baf](https://github.com/chaaak6/Masterino/commit/a857baf))

#### What's improved

- **market**: serve versioned assistant avatar artwork ([5bfaea7](https://github.com/chaaak6/Masterino/commit/5bfaea7))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.3.1](https://github.com/chaaak6/Masterino/compare/v1.3.0...v1.3.1)

<sup>Released on **2026-09-09**</sup>

#### 🐛 Bug Fixes

- **misc**: wait for desktop identity before showing empty topics.
- **misc**: refresh device topic views and preserve rejected drafts.
- **misc**: complete desktop project filtering and legacy ownership guards.
- **misc**: isolate desktop projects by device identity.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: wait for desktop identity before showing empty topics ([8c58cd3](https://github.com/chaaak6/Masterino/commit/8c58cd3))
- **misc**: refresh device topic views and preserve rejected drafts ([6c31940](https://github.com/chaaak6/Masterino/commit/6c31940))
- **misc**: complete desktop project filtering and legacy ownership guards ([99c0c35](https://github.com/chaaak6/Masterino/commit/99c0c35))
- **misc**: isolate desktop projects by device identity ([3ee7fa3](https://github.com/chaaak6/Masterino/commit/3ee7fa3))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.2.8](https://github.com/chaaak6/Masterino/compare/v1.2.7...v1.2.8)

<sup>Released on **2026-09-09**</sup>

#### ✨ Features

- **misc**: 开放 Web 最新客户端下载入口.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: 开放 Web 最新客户端下载入口, closes [#121](https://github.com/chaaak6/Masterino/issues/121) ([be53c11](https://github.com/chaaak6/Masterino/commit/be53c11))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.2.7](https://github.com/chaaak6/Masterino/compare/test-workspace-fix-20260906-497bd012acd8...v1.2.7)

<sup>Released on **2026-09-08**</sup>

#### 🐛 Bug Fixes

- **misc**: 完善 Aihub 模型能力与人民币价格展示.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: 完善 Aihub 模型能力与人民币价格展示, closes [#119](https://github.com/chaaak6/Masterino/issues/119) ([c2b22f5](https://github.com/chaaak6/Masterino/commit/c2b22f5))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.2.6](https://github.com/chaaak6/Masterino/compare/v1.2.5...v1.2.6)

<sup>Released on **2026-08-31**</sup>

#### 🐛 Bug Fixes

- **misc**: close Aihub readiness review gaps.
- **misc**: harden Aihub readiness hot path.
- **misc**: unify Aihub readiness lifecycle.
- **misc**: bound notebook document list reads.
- **misc**: 收窄企业用户重绑前置条件.

#### ✨ Features

- **misc**: 支持 Aihub OAuth 自助重新绑定.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: close Aihub readiness review gaps ([0bc5f19](https://github.com/chaaak6/Masterino/commit/0bc5f19))
- **misc**: harden Aihub readiness hot path ([50d79f5](https://github.com/chaaak6/Masterino/commit/50d79f5))
- **misc**: unify Aihub readiness lifecycle ([86217e8](https://github.com/chaaak6/Masterino/commit/86217e8))
- **misc**: bound notebook document list reads ([86f481e](https://github.com/chaaak6/Masterino/commit/86f481e))
- **misc**: 收窄企业用户重绑前置条件 ([037c89b](https://github.com/chaaak6/Masterino/commit/037c89b))

#### What's improved

- **misc**: 支持 Aihub OAuth 自助重新绑定 ([0bbb02a](https://github.com/chaaak6/Masterino/commit/0bbb02a))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.2.5](https://github.com/chaaak6/Masterino/compare/v1.2.4...v1.2.5)

<sup>Released on **2026-08-26**</sup>

#### 🐛 Bug Fixes

- **misc**: harden Electron tool call lifecycle.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: harden Electron tool call lifecycle ([10c3f76](https://github.com/chaaak6/Masterino/commit/10c3f76))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.0.16](https://github.com/chaaak6/Masterino/compare/v1.0.15...v1.0.16)

<sup>Released on **2026-07-29**</sup>

#### ✨ Features

- **misc**: enable opt-in personal memory.

#### 💄 Styles

- **misc**: update i18n.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: enable opt-in personal memory ([5826a47](https://github.com/chaaak6/Masterino/commit/5826a47))

#### Styles

- **misc**: update i18n, closes [#53](https://github.com/chaaak6/Masterino/issues/53) ([9dcd37b](https://github.com/chaaak6/Masterino/commit/9dcd37b))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.15](https://github.com/chaaak6/Masterino/compare/v1.0.14...v1.0.15)

<sup>Released on **2026-07-28**</sup>

#### 🐛 Bug Fixes

- **misc**: restore downloads from image preview.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: restore downloads from image preview ([6a43531](https://github.com/chaaak6/Masterino/commit/6a43531))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.14](https://github.com/chaaak6/Masterino/compare/v1.0.13...v1.0.14)

<sup>Released on **2026-07-28**</sup>

#### 🐛 Bug Fixes

- **docker**: make dependency layer reproducible.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **docker**: make dependency layer reproducible, closes [#56](https://github.com/chaaak6/Masterino/issues/56) ([6249aa9](https://github.com/chaaak6/Masterino/commit/6249aa9))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.13](https://github.com/chaaak6/Masterino/compare/v1.0.12...v1.0.13)

<sup>Released on **2026-07-28**</sup>

#### 🐛 Bug Fixes

- **misc**: allow Aihub media models.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: allow Aihub media models, closes [#55](https://github.com/chaaak6/Masterino/issues/55) ([e243666](https://github.com/chaaak6/Masterino/commit/e243666))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 1.0.12](https://github.com/chaaak6/Masterino/compare/v1.0.11...v1.0.12)

<sup>Released on **2026-07-28**</sup>

#### ✨ Features

- **misc**: complete Masterion platform and security integration.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: complete Masterion platform and security integration, closes [#54](https://github.com/chaaak6/Masterino/issues/54) ([2660ca6](https://github.com/chaaak6/Masterino/commit/2660ca6))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.11](https://github.com/chaaak6/Masterino/compare/v1.0.10...v1.0.11)

<sup>Released on **2026-07-25**</sup>

#### 🐛 Bug Fixes

- **misc**: stabilize Aihub i18n translation requests.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: stabilize Aihub i18n translation requests, closes [#52](https://github.com/chaaak6/Masterino/issues/52) ([2c2ded9](https://github.com/chaaak6/Masterino/commit/2c2ded9))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.10](https://github.com/chaaak6/Masterino/compare/v1.0.9...v1.0.10)

<sup>Released on **2026-07-24**</sup>

#### 🐛 Bug Fixes

- **misc**: improve i18n retry resilience.
- **ci**: allow full i18n retry window.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: improve i18n retry resilience, closes [#51](https://github.com/chaaak6/Masterino/issues/51) ([d1e8473](https://github.com/chaaak6/Masterino/commit/d1e8473))
- **ci**: allow full i18n retry window, closes [#49](https://github.com/chaaak6/Masterino/issues/49) ([27d4dd2](https://github.com/chaaak6/Masterino/commit/27d4dd2))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.9](https://github.com/chaaak6/Masterino/compare/v1.0.8...v1.0.9)

<sup>Released on **2026-07-24**</sup>

#### 🐛 Bug Fixes

- **misc**: add security monitoring guardrails.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: add security monitoring guardrails ([57919b6](https://github.com/chaaak6/Masterino/commit/57919b6))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.8](https://github.com/chaaak6/Masterino/compare/v1.0.7...v1.0.8)

<sup>Released on **2026-07-24**</sup>

#### 🐛 Bug Fixes

- **misc**: block runtime metadata credential fallback.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: block runtime metadata credential fallback ([e206e6c](https://github.com/chaaak6/Masterino/commit/e206e6c))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.7](https://github.com/chaaak6/Masterino/compare/v1.0.6...v1.0.7)

<sup>Released on **2026-07-24**</sup>

#### 🐛 Bug Fixes

- **misc**: enforce runtime response header hardening.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: enforce runtime response header hardening, closes [#44](https://github.com/chaaak6/Masterino/issues/44) ([e7ea9ae](https://github.com/chaaak6/Masterino/commit/e7ea9ae))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.6](https://github.com/chaaak6/Masterino/compare/v1.0.5...v1.0.6)

<sup>Released on **2026-07-24**</sup>

#### 🐛 Bug Fixes

- **misc**: support hardened ACK ingress policy.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: support hardened ACK ingress policy, closes [#43](https://github.com/chaaak6/Masterino/issues/43) ([e37ba4f](https://github.com/chaaak6/Masterino/commit/e37ba4f))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.5](https://github.com/chaaak6/Masterino/compare/v1.0.4...v1.0.5)

<sup>Released on **2026-07-24**</sup>

#### 🐛 Bug Fixes

- **misc**: remediate penetration test findings.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: remediate penetration test findings, closes [#42](https://github.com/chaaak6/Masterino/issues/42) ([7c72607](https://github.com/chaaak6/Masterino/commit/7c72607))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.4](https://github.com/chaaak6/Masterino/compare/v1.0.3...v1.0.4)

<sup>Released on **2026-07-24**</sup>

#### 🐛 Bug Fixes

- **ci**: repair all failing Actions workflows.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **ci**: repair all failing Actions workflows, closes [#38](https://github.com/chaaak6/Masterino/issues/38) ([0331c2e](https://github.com/chaaak6/Masterino/commit/0331c2e))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.1](https://github.com/chaaak6/Masterino/compare/v1.0.0...v1.0.1)

<sup>Released on **2026-07-21**</sup>

#### 🐛 Bug Fixes

- **misc**: correct Masterino brand spelling.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: correct Masterino brand spelling, closes [#31](https://github.com/chaaak6/Masterino/issues/31) ([857d266](https://github.com/chaaak6/Masterino/commit/857d266))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 1.0.0](https://github.com/chaaak6/Masterino/compare/v0.0.16...v1.0.0)

<sup>Released on **2026-07-17**</sup>

#### 🐛 Bug Fixes

- **misc**: 修复 Agent 文档 Markdown 导出.
- **misc**: preserve and preview HTML agent documents.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: 修复 Agent 文档 Markdown 导出, closes [#30](https://github.com/chaaak6/Masterino/issues/30) ([0ac4855](https://github.com/chaaak6/Masterino/commit/0ac4855))
- **misc**: preserve and preview HTML agent documents, closes [#29](https://github.com/chaaak6/Masterino/issues/29) ([7791caa](https://github.com/chaaak6/Masterino/commit/7791caa))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.16](https://github.com/chaaak6/Masterino/compare/v0.0.15...v0.0.16)

<sup>Released on **2026-07-17**</sup>

#### 🐛 Bug Fixes

- **misc**: 修复 HTML Artifact 复制、下载与空间保存.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: 修复 HTML Artifact 复制、下载与空间保存, closes [#28](https://github.com/chaaak6/Masterino/issues/28) ([374a06a](https://github.com/chaaak6/Masterino/commit/374a06a))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.15](https://github.com/chaaak6/Masterino/compare/v0.0.14...v0.0.15)

<sup>Released on **2026-07-16**</sup>

#### 🐛 Bug Fixes

- **misc**: make sandbox file exports reliable.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: make sandbox file exports reliable, closes [#27](https://github.com/chaaak6/Masterino/issues/27) ([58c7f0a](https://github.com/chaaak6/Masterino/commit/58c7f0a))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.14](https://github.com/chaaak6/Masterino/compare/v0.0.13...v0.0.14)

<sup>Released on **2026-07-15**</sup>

#### 🐛 Bug Fixes

- **misc**: configure cloud sandbox and disable email signup.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: configure cloud sandbox and disable email signup ([a2e2785](https://github.com/chaaak6/Masterino/commit/a2e2785))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.13](https://github.com/chaaak6/Masterino/compare/v0.0.12...v0.0.13)

<sup>Released on **2026-07-08**</sup>

#### 🐛 Bug Fixes

- **branding**: inbox agent 自称改为小宗狮AI.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **branding**: inbox agent 自称改为小宗狮AI ([5a57513](https://github.com/chaaak6/Masterino/commit/5a57513))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.12](https://github.com/chaaak6/Masterino/compare/v0.0.11...v0.0.12)

<sup>Released on **2026-07-03**</sup>

#### 🐛 Bug Fixes

- **aihub**: resolve WeCom provisioning failures, username matching, and IAM OAuth binding.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **aihub**: resolve WeCom provisioning failures, username matching, and IAM OAuth binding ([dd15e56](https://github.com/chaaak6/Masterino/commit/dd15e56))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.11](https://github.com/chaaak6/Masterino/compare/v0.0.10...v0.0.11)

<sup>Released on **2026-06-30**</sup>

#### 🐛 Bug Fixes

- **auth**: gate feature pages on aihub runtime state readiness.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **auth**: gate feature pages on aihub runtime state readiness ([e4840a3](https://github.com/chaaak6/Masterino/commit/e4840a3))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 0.0.10](https://github.com/chaaak6/Masterino/compare/v0.0.9...v0.0.10)

<sup>Released on **2026-06-30**</sup>

#### 🐛 Bug Fixes

- **embedding**: align user memory dimensions to 2048.
- **onboarding**: replace Lobe AI branding with BRANDING_NAME.

#### ✨ Features

- **embedding**: adapt to 2048-dim TI embedding service.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **embedding**: align user memory dimensions to 2048 ([ba4c21a](https://github.com/chaaak6/Masterino/commit/ba4c21a))
- **onboarding**: replace Lobe AI branding with BRANDING_NAME ([61abe85](https://github.com/chaaak6/Masterino/commit/61abe85))

#### What's improved

- **embedding**: adapt to 2048-dim TI embedding service ([9059547](https://github.com/chaaak6/Masterino/commit/9059547))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 0.0.9](https://github.com/chaaak6/Masterino/compare/v0.0.8...v0.0.9)

<sup>Released on **2026-06-30**</sup>

#### ✨ Features

- **misc**: WeCom 工作台自动登录入口.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: WeCom 工作台自动登录入口 ([fd586e3](https://github.com/chaaak6/Masterino/commit/fd586e3))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 0.0.8](https://github.com/biel-cc/MasterLion/compare/v0.0.7...v0.0.8)

<sup>Released on **2026-06-25**</sup>

#### ✨ Features

- **misc**: add GLM-5.2 model card and AIHUB_HIDDEN_MODELS deny-list.
- **misc**: switch default model to glm-5.2 and unify AIHUB_DEFAULT_MODEL source.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: add GLM-5.2 model card and AIHUB_HIDDEN_MODELS deny-list ([60a298f](https://github.com/biel-cc/MasterLion/commit/60a298f))
- **misc**: switch default model to glm-5.2 and unify AIHUB_DEFAULT_MODEL source ([2e84e06](https://github.com/biel-cc/MasterLion/commit/2e84e06))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 0.0.7](https://github.com/biel-cc/MasterLion/compare/v0.0.6...v0.0.7)

<sup>Released on **2026-06-23**</sup>

#### ✨ Features

- **misc**: reassign Aihub token ownership + onboarding fallback agents.

#### 🐛 Bug Fixes

- **misc**: use bridge to find managed tokens before falling back to admin API.
- **misc**: use admin credentials for token management in aihub provisioning.
- **misc**: skip aihub provisioning gracefully when admin credentials not configured.
- **misc**: pass corpId/agentId to validateWecomSsoConfig in env-only mode.
- **misc**: WeCom email fetch and aihub provisioning in env-only mode.
- **misc**: WeCom OAuth login route blocked by middleware + Dockerfile optimization.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: reassign Aihub token ownership + onboarding fallback agents ([8a80f6b](https://github.com/biel-cc/MasterLion/commit/8a80f6b))

#### What's fixed

- **misc**: use bridge to find managed tokens before falling back to admin API ([312b6b3](https://github.com/biel-cc/MasterLion/commit/312b6b3))
- **misc**: use admin credentials for token management in aihub provisioning ([0626eb7](https://github.com/biel-cc/MasterLion/commit/0626eb7))
- **misc**: skip aihub provisioning gracefully when admin credentials not configured ([2f67c42](https://github.com/biel-cc/MasterLion/commit/2f67c42))
- **misc**: pass corpId/agentId to validateWecomSsoConfig in env-only mode ([119e73e](https://github.com/biel-cc/MasterLion/commit/119e73e))
- **misc**: WeCom email fetch and aihub provisioning in env-only mode ([c42ba4a](https://github.com/biel-cc/MasterLion/commit/c42ba4a))
- **misc**: WeCom OAuth login route blocked by middleware + Dockerfile optimization ([e8e366e](https://github.com/biel-cc/MasterLion/commit/e8e366e))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

## [Version 0.0.6](https://github.com/biel-cc/MasterLion/compare/v0.0.5...v0.0.6)

<sup>Released on **2026-06-22**</sup>

#### ✨ Features

- **misc**: add WeCom login provisioning.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's improved

- **misc**: add WeCom login provisioning ([e157493](https://github.com/biel-cc/MasterLion/commit/e157493))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.5](https://github.com/biel-cc/MasterLion/compare/v0.0.4...v0.0.5)

<sup>Released on **2026-06-21**</sup>

#### 🐛 Bug Fixes

- **misc**: resolve SPA static asset 404s and desktop route warning.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: resolve SPA static asset 404s and desktop route warning ([e280736](https://github.com/biel-cc/MasterLion/commit/e280736))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.4](https://github.com/biel-cc/MasterLion/compare/v0.0.3...v0.0.4)

<sup>Released on **2026-06-21**</sup>

#### 🐛 Bug Fixes

- **misc**: align mobile experience and branding.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: align mobile experience and branding ([818fae2](https://github.com/biel-cc/MasterLion/commit/818fae2))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.3](https://github.com/biel-cc/MasterLion/compare/v0.0.2...v0.0.3)

<sup>Released on **2026-06-21**</sup>

#### 🐛 Bug Fixes

- **misc**: localize SearXNG to Chinese search engines for GFW-blocked environments.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: localize SearXNG to Chinese search engines for GFW-blocked environments ([219e16e](https://github.com/biel-cc/MasterLion/commit/219e16e))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

### [Version 0.0.2](https://github.com/biel-cc/MasterLion/compare/v0.0.1...v0.0.2)

<sup>Released on **2026-06-21**</sup>

#### 🐛 Bug Fixes

- **misc**: warn on unsupported visual uploads.

<br/>

<details>
<summary><kbd>Improvements and Fixes</kbd></summary>

#### What's fixed

- **misc**: warn on unsupported visual uploads ([1411790](https://github.com/biel-cc/MasterLion/commit/1411790))

</details>

<div align="right">

[![](https://img.shields.io/badge/-BACK_TO_TOP-151515?style=flat-square)](#readme-top)

</div>

# Changelog

All notable Masterino changes are recorded here.

## [0.0.1] - 2026-06-20

Initial Masterino release for the 小宗狮 internal AI workspace.

### Added

- Established Masterino / 小宗狮 branding for the migrated AI Agent workspace.
- Added the standalone `aihub-db-bridge` service so the main application can consume Aihub read-only account, token, model, quota, and usage data without embedding direct Aihub database access.
- Added Aihub account binding and provider pages for the real acceptance account `10193226`.
- Added Aihub model synchronization with user-group ability filtering and token `model_limits` filtering.
- Added RMB quota formatting for Aihub balance, used amount, request count, prompt tokens, completion tokens, and total tokens.
- Added the same-origin S3 upload proxy at `/api/upload/s3-proxy` with signature validation for browser uploads.
- Added Browser Harness acceptance coverage for login, Aihub balance, model visibility, real AI chat, and file upload entrypoints.
- Added initial enterprise directory sync APIs and transaction wrapping for directory snapshot application.
- Added `docs/handoff/` for timestamped handoff documents.

### Changed

- Set the project version to `0.0.1`.
- Renamed user-facing repository documentation from the historical upstream identity to Masterino.
- Updated GitHub metadata to the private repository `chaaak6/Masterino`.
- Changed Docker release builds to use cached dependencies and `USE_CN_MIRROR=true` by default in deploy compose.
- Set `CI=true` in the Docker build environment to avoid pnpm non-TTY module purge failures.
- Changed RustFS CORS initialization to best-effort because RustFS currently returns `decoding xml: EOF` for the CORS API.
- Disabled official market task-template recommendations by default unless `MASTERLION_ENABLE_MARKET_RECOMMENDATIONS=1` is configured.

### Fixed

- Fixed the upload proxy being rewritten to signin by middleware.
- Fixed `OPTIONS /api/upload/s3-proxy` returning a runtime 500 by using a compatible empty `200` response.
- Fixed Aihub quota display so raw quota is not shown as the primary balance.
- Fixed file upload analysis flow so embedding failures do not block current-session attachment usage.
- Fixed browser-harness upload checks to follow the actual attachment menu path.

### Security

- Kept `.env`, `.env.desktop`, `.codex/`, `.next/`, `node_modules/`, temporary logs, and Python cache files out of Git.
- Preserved upload proxy signature validation; unsigned `PUT /api/upload/s3-proxy` returns `403`.
- Documented that Aihub managed tokens must stay server-side and must not be exposed to browser clients.

### Known Issues

- `QSTASH_TOKEN` is not configured in the current deployment, so Upstash Workflow/QStash scheduled workflows are disabled.
- RustFS bucket CORS configuration remains unreliable, but browser uploads are routed through the same-origin proxy.
- Full self-hosted cloud sandbox support is not included in this release; unconfigured sandbox entrypoints are hidden or downgraded.
- Several legacy package names such as `@lobehub/*` and `@lobechat/*` remain by design as internal dependency identifiers.
