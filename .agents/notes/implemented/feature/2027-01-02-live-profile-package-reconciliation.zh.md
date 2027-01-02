# Agent Note: 运行中 profile 的包实时协调

Status: implemented

[English](2027-01-02-live-profile-package-reconciliation.md) | 中文

## Problem

运行中的 profile 从 npm 包加载插件，但不修改用户 patch 的包侧变化仍可能需要重启。HMR 监听 profile patch，并且只比较 profile manifest 中的有序组合包列表，忽略仅依赖字段变化和 `pnpm-lock.yaml`；它比较已加载模块文件，却不比较决定模块解析与格式的 `package.json` manifest；也不监听 profile 之外链接工作区包的目标目录。因此安装、更新或重建自研插件后，只能等待下一次无关的重新组合或重启。

## Decision

[DSH HMR](../../../../packages/boot/hmr/README.zh.md) 把 profile 的 `package.json`、`pnpm-lock.yaml` 与 patch 文件视为同一个实时输入指纹。任一变化都会运行 profile 协调，包括仅依赖字段的 manifest 修改和包管理器写入 lockfile；协调成功后记录该指纹，插件管理器在同一 HMR 队列内直接调用 `reconcileProfile`，因此监听器不会重复执行事务。这取代了[当前 profile 插件管理](../architecture/2026-09-14-current-profile-plugin-management.zh.md)中描述的 manifest 监听行为。

协调还会比较 profile 与链接包根目录之下每个已加载包的 `package.json` manifest，使用与模块文件相同的 inode、大小和修改时间标识。变化或被删除的 manifest 通过 `PackageManifests.invalidate()` 让 Node 的包配置与解析缓存失效。只有解析相关字段（`name`、`main`、`type`、`exports`、`imports`、`dependencies`、`dsh`）变化时，才会把该包下的已加载模块标为陈旧；只改元数据的 manifest 修改只更新记录，不重启插件。profile 自身的 manifest 同样失效并记录；其解析字段变化只把最近包作用域为 profile manifest 的模块标为陈旧，而 `node_modules` 下的包由各自的 manifest 决定。

profile 目录之外的链接包目标会被直接监听新增、修改和删除事件。事件经过防抖并强制触发 profile 协调，因此重建自研链接包无需修改 profile manifest 即可替换运行中的模块。监听器在初始化与成功协调后同步，并随 HMR 服务关闭。指向 profile 自身 pnpm store 的链接不监听，因为它们位于 profile 目录内，相关文件已被模块比较覆盖。

## Alternatives considered

**包侧变化一律要求重启。** 包更新和链接包重建会让旧模块一直运行到进程重启，使安装与更新流程和插件管理器已经支持的实时配置变更不一致。

**每次 manifest 修改都触发完整重启。** `description`、`version` 等元数据字段可能在安装过程中变化而不影响解析；强制所有已加载插件重新导入会造成不必要的重建与无关的激活失败。

**只监听 profile 目录。** pnpm 从 profile 之外的目录链接工作区包；在包检出目录中重建不会改变 profile 下的任何文件，运行中的插件会保持陈旧代码。

**链接包下每个文件事件都立即重载。** 构建输出与原子写入会产生多个事件；经过防抖并通过 HMR 队列只执行一次协调，可使模块替换与插件操作保持串行。

## Consequences

仅依赖字段的 profile 更新、包 manifest 的解析变化和链接包重建可以应用到运行中的 profile，无需重启 DSH。只改元数据的 manifest 修改会重新组合配置而不重启已加载插件模块，记录的输入指纹避免插件管理器的直接更新触发重复的监听处理。将包映射迁移到 profile 之外的新位置仍会报告 `package-moved`，因为运行时解析无法发布后继；通过禁用 HMR 的组合包加载的包和静态宿主图上的模块保留原有重启要求。链接监听覆盖现有链接目标下的原地变化，而 profile 之外的私有依赖树只有在其本身是被链接目标时才被监听。
