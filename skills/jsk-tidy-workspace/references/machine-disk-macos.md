# macOS 整机开发盘巡检

只在用户明确要求整机磁盘专项时使用。先运行工作区盘点的 `--all` 模式，把下列候选并入同一张分级表。
本页的清理命令仅在用户确认对应项后执行。

## 建立 APFS 基线

```sh
df -H / /System/Volumes/Data
diskutil apfs list
tmutil listlocalsnapshots /System/Volumes/Data
docker system df
```

记录 Data 所在容器的可用空间、VM 卷和本地快照。若存在快照，删除文件后仍可能有物理块被引用。
同一容器内的 System、Data、VM 共享空闲空间，统计一次即可。Docker 内部可回收量和宿主机镜像占用分开报告。
统一用十进制 SI（1 GB = 10⁹ B）。`du -sk` 的 KiB 乘 1024 再除 10⁹ 得 GB，1 GiB = 2³⁰ B。

用 `du -x -k -d 1 "$HOME"` 定位大户，再逐层下钻。标明权限受限和跳过的路径。
重点复核三类重复计量：

| 路径或对象 | 核对方法 |
| --- | --- |
| Chrome `code_sign_clone` | 应用克隆可能和原应用共享 APFS CoW 块，勿把各副本大小相加计入收益。 |
| `/Library/Developer/CoreSimulator/Volumes` | 用 `mount` 核实只读映像，底层运行时资产只计一次。 |
| 多棵 worktree 的 `node_modules` | CoW 克隆可能共享依赖。优先核实各树独占的构建产物，实收以 `df -H` 为准。 |

## Tier 1 · 可再生缓存与旧工具

先查大小、当前版本和使用方。关闭相关应用或等更新、构建结束，再按确认清单操作。

- Chrome 限定到 `~/Library/Caches/Google/Chrome/`。整个 `Caches/Google/*` 还包含 Android Studio 缓存。
- updater 限定到已核实的更新下载目录，如 `~/Library/Caches/orca-updater/`。
  保留正在安装的包和应用的会话、用户配置、数据库。
- 核对 `~/.npm/_npx`、`~/Library/Caches/ms-playwright` 和 `~/.cache/opengrep`。
  对照各项目锁文件及工具实际使用的浏览器版本，只列出已淘汰的具体版本目录。
- 包管理器先用 `npm config get cache`、`brew cleanup -n -s --prune=all` 和 `uv cache dir` 核对范围。
  确认允许后续重新下载，再分别执行：

```sh
npm cache clean --force
brew cleanup -s --prune=all
uv cache clean
```

## Tier 3 · 按开发需求选做

### Xcode 与模拟器

- 用 `xcrun simctl list devices` 对照项目测试矩阵。Shutdown 表示已关机，仍可能是常用设备。
  `delete unavailable` 只覆盖运行时不可用的设备。确认可丢弃设备内数据后逐个 `xcrun simctl delete <UUID>`。
- 检查 `~/Library/Developer/Xcode/iOS DeviceSupport/` 的机型和系统版本，只选已淘汰的真机符号。
  运行时从 Xcode 管理。清理 DerivedData 前核对当前构建与索引任务。

### Android NDK

1. 对照项目 `ndkVersion`、构建脚本和已装版本，列出要保留的 NDK。
2. **先核对并修正环境，再卸载旧版。** 检查 `~/.zshenv`、`~/.zshrc` 中的 `ANDROID_HOME`、
   `ANDROID_NDK_HOME`、`PATH` 和编译器别名。把需改的配置及目标路径一并提交用户确认。
3. 新开终端运行 `test -d "$ANDROID_NDK_HOME"`，确认编译器解析到保留版本并通过项目构建验证。
4. 在 SDK Manager 中卸载已确认的旧版本，或用 `sdkmanager --uninstall "ndk;<版本>"` 定向处理。

### Rust 与 pnpm

- 用 `rustup toolchain list`、`rustup override list` 核对默认版本与目录覆盖。
  检索各仓 `rust-toolchain*`、CI 和 MSRV 测试引用，逐个 `rustup toolchain uninstall <旧工具链>`。
  项目仍需的交叉编译工具链保留。闲置构建产物优先用项目已有的 clean 命令。
- 在各项目运行 `pnpm store path` 并查 `.npmrc`。保留 macOS 默认 `~/Library/pnpm/store` 和所有在用 store。
  对 `~/.local/share/pnpm/store`、仓内 `.pnpm-store` 等旧位置，核实无引用后单独列项。

### 个人数据与 VM

- 用 `du -k -d 1 "$HOME/Downloads"` 核对下载目录，逐个确认旧安装包、压缩包和解压目录。
- IM 应用只通过应用内「存储空间管理」处理，保留容器目录。不同地区版本可能同时在用。
- 用 `sysctl vm.swapusage` 核实 Swap。待用户保存工作并选择空闲时间重启，单独记录重启前后差值。

## 已验证的避坑项与验收

- `conda clean` 在缺少依赖包时可能崩溃。先核对工具可用性和硬链接占用，失败项不计收益。
- SQLite 先只读查询 `PRAGMA freelist_count;` 和 `PRAGMA page_size;`。空闲页少时跳过 `VACUUM`，
  即使空闲页多也需先确认应用退出、备份与重写数据库所需的临时空间。
- macOS 脚本避免依赖 GNU `xargs -r`，先判空，再按精确参数逐项执行。
- 跳过 `docker image prune -a`。停止或移除容器后，常用基础镜像也可能进入候选。
  命名卷沿用工作区盘点的容器挂载与 Compose 项目双重核对。

复跑基线命令，按相同单位报告可用空间变化。若实收偏小，复核快照、共享块、未关闭的文件句柄和虚拟磁盘回收情况。
