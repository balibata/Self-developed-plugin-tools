# Slurm Jobs Monitor（VS Code 扩展）

在 VS Code 左侧活动栏里实时显示**你自己的** Slurm 作业，相当于一个会自动刷新的 `squeue --me`。主要是为 UF HiPerGator 写的，大部分功能在别的 Slurm 集群上也能用（见[在其他 Slurm 集群上使用](#在其他-slurm-集群上使用)）。

- 每个作业一张卡片：资源（CPU / GPU 型号和数量 / 内存）、已用时间和剩余时间、所在节点；快到时限时变成警告色。
- 排队中的作业直接显示 **Slurm 预计的开始时间**（倒计时）、排队原因的白话解释、在分区里排第几。如果被组配额卡住，还会估算配额最晚什么时候空出来。
- 最上面显示**组里还剩多少 CPU / GPU / 内存可以申请**；下面是可折叠的 **HiPerGator 全集群概览**（每种 GPU 还空几块）。
- 自动找到作业的日志文件，在侧栏里直接看，可以实时跟随、按关键字过滤。
- 作业结束后在 **Recently finished** 里保留一段时间，显示最终状态（COMPLETED / FAILED / TIMEOUT / OUT_OF_MEMORY …），日志照样能看。
- 状态栏显示 `3R 1P · 16 GPU` 这样的摘要。
- **只读**：只调用 `squeue`、`sinfo`、`sacct`、`sacctmgr show`、`scontrol show` 和 `scontrol write batch_script <id> -`（打印到 stdout），不会提交、取消或修改任何作业，也不会改动日志和脚本文件。
- 纯 JavaScript，零依赖，不需要 npm。

<p align="center">
  <img src="docs/images/overview.png" width="360" alt="侧栏总览：配额块、折叠的 HiPerGator 概览、汇总、排队和运行中的作业卡片、Recently finished">
</p>

> 本文所有截图都用虚构数据生成（组名 `mygroup`、作业名 `train-job`、Job ID 等都是假的）。截图和示例里的**配额数字**（如 100 CPU / 800 GB / 16 GPU）也是虚构的；扩展实际显示的是**你自己所在组**的 QOS 上限和占用，每个组都不一样，见[按自己组的情况调整配额块](#按自己组的情况调整配额块)。

## 目录

- [环境要求](#环境要求)
- [安装、升级、卸载](#安装升级卸载)
- [界面导览](#界面导览)
- [常用操作](#常用操作)
- [设置项](#设置项)
  - [按自己组的情况调整配额块](#按自己组的情况调整配额块)
- [命令](#命令)
- [数字是怎么算的](#数字是怎么算的)
- [在其他 Slurm 集群上使用](#在其他-slurm-集群上使用)
- [常见问题](#常见问题)
- [开发与打包](#开发与打包)

## 环境要求

- 本地装好 VS Code（1.80 或更新），用 **Remote - SSH**（或 Remote Tunnels 等其他 Remote 方式）连到集群。连到登录节点或计算节点都可以，只要在那里的终端里能运行 `squeue --me`。
- 扩展运行在**远端**（`extensionKind: workspace`），在集群上直接调用 `squeue`。本地电脑不需要装 Slurm。
- 不需要 Node.js、npm 或 Python（只有自己重新打包时才需要 Python 3）。

## 安装、升级、卸载

预编译好的安装包就在本目录：[`slurm-jobs-monitor-0.4.0.vsix`](./slurm-jobs-monitor-0.4.0.vsix)。

### 方法一：在远端终端里用 `code` 命令（推荐）

1. 把 vsix 放到集群上。例如在集群上直接克隆本仓库：

   ```bash
   git clone https://github.com/balibata/Self-developed-plugin-tools.git
   ```

   也可以在 GitHub 页面下载 vsix 文件，再上传到集群。

2. 在 **VS Code Remote 窗口的集成终端**里（Terminal → New Terminal，这个终端跑在集群上）执行：

   ```bash
   code --install-extension Self-developed-plugin-tools/slurm-jobs-monitor/slurm-jobs-monitor-0.4.0.vsix --force
   ```

   这里的 `code` 是 VS Code Remote 自带的命令，只在 VS Code 的集成终端里能用，普通 SSH 终端里没有。

3. 在命令面板（`Ctrl+Shift+P` / `Cmd+Shift+P`）运行 **Developer: Reload Window**，左侧活动栏会出现 Slurm Jobs 图标。

检查是否装好：运行 `code --list-extensions | grep slurm`，应该能看到 `local.slurm-jobs-monitor`。

### 方法二：在 VS Code 界面里安装

1. 把 vsix 下载到本地电脑（放在集群上也行）。
2. 在已经连到集群的 Remote 窗口里打开扩展视图（`Ctrl+Shift+X`），点右上角 `…` → **Install from VSIX...**，选中 vsix 文件。
3. 装好后，确认它在扩展列表的 **SSH: <主机名> - Installed** 一栏下，而不是 Local - Installed。如果装到了本地，点它的 **Install in SSH: …** 按钮。
4. 运行 **Developer: Reload Window**。

### 升级

用新版本的 vsix 重复上面的安装步骤（`--force` 会覆盖旧版本），然后 Reload Window。设置和 Recently finished 列表都会保留。

### 卸载

```bash
code --uninstall-extension local.slurm-jobs-monitor
```

也可以在扩展视图里找到 **Slurm Jobs Monitor** → 卸载。

## 界面导览

点活动栏的 Slurm Jobs 图标打开侧栏。从上到下依次是：

### 1. Available：组里还剩多少资源

```
AVAILABLE · mygroup                        21:07:23
CPU  ██████░░░░░░░░   56 free / 100
                              +24 pending
GPU  ██████░░░░░░░░    9 free / 16
Mem  █████░░░░░░░░░  528G free / 800G
```

> 上面和截图里的配额数字（上限 100 CPU / 800 GB / 16 GPU、剩余 56 / 528G / 9 等）都是**虚构示例**，不代表任何真实的组。扩展实际显示的是**你自己所在组**的 QOS 上限和当前占用，直接从 Slurm 实时读取，每个组都不一样，不需要手动填。想换成别的 QOS（例如 burst QOS 或另一个组）见[按自己组的情况调整配额块](#按自己组的情况调整配额块)。

- 标题里是 QOS 名。默认显示你**默认账户的默认 QOS**，由扩展用 `sacctmgr show user $USER withassoc` 自动查出，不用自己填。想同时看 burst QOS 等其他 QOS，就在设置 `slurmJobs.quotaQos` 里写，例如 `["mygroup", "mygroup-b"]`（换成你自己组的 QOS 名），每个 QOS 显示一块。详见[按自己组的情况调整配额块](#按自己组的情况调整配额块)。
- 右边的大号数字是**现在还能申请的量**，小字 `/ 100` 是组的上限。
- 进度条里：**蓝色 = 你自己在跑的**，**紫色 = 组里其他人在跑的**，灰色 = 空闲。鼠标悬停能看到具体数字。
- 有排队作业时下面会多一行小字 `+24 pending`（悬停能看到其中有多少是你的）。pending 作业不占配额。
- 剩余为 0 时数字变成警告色；上限是无限时显示 `∞`；上限后面带 `*` 表示剩余量被个人上限或账户上限卡住（悬停有说明）。
- 查询失败时保留上一次的数字，并在区块底部显示带时间的错误小字，不影响下面的作业列表。

### 2. HiPerGator：全集群概览（默认折叠）

折叠时只占一行，例如 `▸ HIPERGATOR  GPU 568 free / 1383 · B200 0 · L4 448 · RTX6000 103`，即全集群空闲 GPU 总数和每种 GPU 的空闲数。点这一行（或视图标题栏的脉搏图标）可以展开或收起，重载窗口后保持上次的状态。

<p align="center">
  <img src="docs/images/cluster-expanded.png" width="360" alt="展开的 HiPerGator 概览：全集群 CPU / 内存 / GPU 和每种 GPU 的空闲数与排队情况">
</p>

展开后显示：

- 全集群 CPU、内存、GPU 各一行：空闲数（大号字）/ 总数 · 使用率。
- **GPUS BY TYPE**：每种 GPU 一行，包括型号和分区名、空闲数、总数、使用率。空闲为 0 时用警告色。
- 每种 GPU 下面一行 `queue: 170 jobs · 215 GPU · 10 users (0 GPU eligible)`：该分区里**申请了 GPU 的排队作业**有多少个、一共要多少块 GPU、来自多少个用户。括号里是其中排队原因为 Priority / Resources 的作业要的 GPU 数，也就是真正在等资源的部分（不算被 hold、等依赖或被自己组配额卡住的）。这一行只在展开时查询。
- 底部是口径说明和数据时间。

### 3. 汇总

一排数字块：running 个数、pending 个数，以及你所有 **running** 作业合计的 CPU / GPU / 内存。有排队作业时下面多一行小字 `next start ~14:30 (in 2h 13m) · 7100001`，即所有排队作业里最早的预计开始时间。再下面是最后刷新时间、数据来源（`json` 或 `text`）和刷新按钮。

### 4. 作业卡片

每个作业一张卡片。宽度 ≥ 700 px 时（例如用 **Open in Editor** 在编辑区打开）自动换成表格布局。

- 第一行：Job ID（数组作业带 `_<task>`）、状态徽标、作业名。右侧是**日志图标**（直接打开 stdout）和**复制 Job ID** 图标。
- 资源标签：CPU 数、GPU 数量和型号（如 `4× b200`）、内存。
- 运行中的作业显示 `已用时间 / 时限`、进度条和剩余时间，每秒走表。剩余时间少于 30 分钟或少于时限的 10% 时（阈值可在设置里改），整张卡片变成警告色。
- 最后一行：分区 · 节点。
- **点击卡片**展开详情：Submit / Start / End 时间、工作目录、stdout / stderr 路径（旁边的 `open` 会在编辑器里打开）、QOS / Account、分区、节点、GPU、优先级、脚本路径、完整的提交命令行，还有 **Logs** 区（见下文）和 `Copy Job ID` 按钮。

<p align="center">
  <img src="docs/images/job-details.png" width="360" alt="展开的运行中作业卡片：详情和 Logs 区">
</p>

### 5. 排队作业的各行怎么读

排队作业的卡片不用展开就能看到下面这几行（见本文开头的截图）：

```
Starts in ~2h 13m  23:20                  ← Slurm 预计的开始时间（倒计时 + 具体时刻）
Resources — Next in line; waiting for enough free nodes / CPUs / GPUs
#26 of 4012 in hpg-b200 · #1 of 20 eligible
Quota frees by ≤ 12-20 22:07 (latest: when job 7000001 of user1 hits its time limit)
limit 3:00:00                              queued 5h 00m
```

| 行 | 含义 |
| --- | --- |
| `Starts in ~2h 13m  23:20` | Slurm backfill 调度器给出的预计开始时间（和 `squeue --start` 同源），本地每秒倒计时。不是今天的会带日期，如 `12-20 03:00`。时间已过但作业还在排队时显示 `expected 20:57 (overdue)`。调度器还没算到这个作业时显示 `Start: not scheduled yet`。**这个时间会变**，见[数字是怎么算的](#数字是怎么算的)。 |
| `Resources — …` | 排队原因（Slurm 的 Reason）加一句英文解释。约 45 种常见原因有解释，例如 `Priority`、`Resources`、`QOSGrpCpuLimit`、`Dependency`、`JobHeldUser`；表里没有的原样显示。永远不会开始的情况（依赖永远不满足、超过分区时限等）用红色显示。 |
| `#26 of 4012 in hpg-b200` | 在这个分区所有排队作业里按优先级排第几。作业投了多个分区时显示排得最靠前的那个，悬停可以看到每个分区的排位。 |
| `· #1 of 20 eligible` | 只数排队原因是 Priority / Resources 的作业（真正在抢节点的）时排第几。很多排队作业其实是被 hold、在等依赖或被自己组的配额卡住，所以这个数字更有参考价值。**只是参考**：backfill 会让小作业、短作业插队。 |
| `Quota frees by ≤ …` | 只在作业被组配额卡住时出现（Reason 为 `QOSGrpCpuLimit` / `QOSGrpMemLimit` / `QOSGrpGRES`）：配额**最晚**什么时候能容下这个作业，括号里是到那时到达时限的是谁的哪个作业。被个人上限卡住（`QOSMax*PerUser`）时写作 `Your per-user limit frees by ≤ …`。另外两种写法：`Request exceeds QOS limit (GPU), will never start`（申请量本身就超过上限），`Quota has room now; waiting for the scheduler`（配额已经够了，在等调度）。 |
| `limit … / queued …` | 申请的时限，以及已经排队多久。 |

被组配额卡住的作业，Slurm 给的预计开始时间往往只考虑了空闲节点、没考虑组配额，所以会偏早。这类作业请以 `Quota frees by` 这一行为准（预计时间的悬停提示里也会提醒）。

### 6. 日志查看器

点卡片上的日志图标，或在详情的 Logs 区点某个文件，侧栏就切换到日志查看器：

<p align="center">
  <img src="docs/images/log-viewer.png" width="360" alt="日志查看器：文件下拉框、Follow / Wrap / 过滤 / Tab / Editor">
</p>

- 顶部：返回按钮、Job ID 和作业名、文件下拉框（在这个作业的几个日志之间切换）、重新扫描按钮。
- 工具条：
  - **Follow**：每 2 秒检查一次文件，有新内容就追加并滚到底。手动往上滚会暂停自动滚动，并出现 `↓ Jump to latest` 按钮。
  - **Wrap**：长行自动换行。
  - **Filter lines**：只显示包含关键字的行（不区分大小写），并显示匹配的行数。
  - **Tab**：在编辑区新开一个标签页显示同样的查看器，可以同时开多个。
  - **Editor**：用 VS Code 的文本编辑器打开文件本身。
- 默认只读文件末尾一段（约 64 KB，最多 2000 行），点顶部的 **Load earlier** 再往前读一段。
- tqdm 这类用 `\r` 刷新的进度条只显示最后的状态，ANSI 颜色码会被去掉。
- 文件被截断或替换时自动从末尾重新加载；文件还不存在时（作业还在排队）会等它出现。
- 离开查看器或侧栏不可见时，立即停止读文件。

**Logs 区里会列出哪些文件**（标签含义）：

| 标签 | 来源 |
| --- | --- |
| `stdout` / `stderr` / `stdout+stderr` | squeue 给出的输出路径（`%x-%j` 这类写法已展开）。stdout 和 stderr 是同一个文件时只列一次。作业还没开始时也会列出，标 `not created yet`。 |
| `script` | 作业脚本。优先用 Slurm 保存的**提交时的脚本快照**（`scontrol write batch_script`，只读查看），拿不到时用磁盘上的脚本文件。 |
| `script-ref` | 从脚本里解析出来的路径：`#SBATCH --output/--error`，以及脚本正文里用到 `$SLURM_JOB_ID` 等变量的文件路径。变量替换是保守的，替换不了的路径直接丢掉；只列出确实存在的文件。 |
| `sibling` | stdout / stderr 所在目录里、文件名含有这个 Job ID 的其他文件（按完整数字匹配，`123` 不会匹配到 `1234`）。 |
| `pattern` | 你在设置 `slurmJobs.extraLogPatterns` 里自己加的模式匹配到的文件。 |

第一次展开详情或打开查看器时才会检索，结果会缓存。作业状态变化时（如 PENDING → RUNNING）自动重新检索，也可以手动点 `rescan`。

### 7. Recently finished

作业离开队列后会移到列表底部的 **Recently finished** 分组（默认最多 10 个、保留 24 小时）。扩展用 `sacct` 查出最终状态：COMPLETED（绿）、FAILED（红）、TIMEOUT（橙）、CANCELLED（黄）、OUT_OF_MEMORY（紫），以及运行时长和退出码。sacct 暂时查不到时会隔一段时间重试几次，最后仍查不到就显示 `ENDED`。这些作业的日志照常可以看。

- 点卡片上的 `×` 单独移除；点分组标题的 `clear` 或运行命令 **Clear Recently Finished Jobs** 清空。
- VS Code 关着的时候结束的作业，下次打开后也能识别出来。
- 汇总数字和状态栏只统计还在队列里的作业。

### 8. 状态栏

窗口左下角显示 `$(server) 3R 1P · 16 GPU`，即 running 数、pending 数和 running 作业占用的 GPU 数。

- 鼠标悬停：作业列表、最早的预计开始时间、各 QOS 的剩余资源（如 `mygroup free: 56 CPU · 9 GPU · 528 GB`）、集群 GPU 摘要，以及最近的错误。
- 点击打开 Slurm Jobs 侧栏。
- 有作业快到时限时，状态栏项变成警告底色；查询出错时末尾多一个警告图标。

## 常用操作

| 想做的事 | 怎么做 |
| --- | --- |
| 看某个作业的输出 | 点卡片右上角的日志图标（直接打开 stdout），或展开卡片后在 Logs 区点文件 |
| 只看报错或某个关键字 | 在查看器的 **Filter lines** 里输入关键字，如 `error`、`loss` |
| 在大窗口里看 | 点视图标题栏的 **Open in Editor**（整个界面放到编辑区，变宽后自动换成表格），或点日志查看器里的 **Tab** |
| 用编辑器打开原文件 | 点查看器的 **Editor**，或详情里 stdout / stderr 旁边的 `open` |
| 复制 Job ID | 点卡片右上角的复制图标，或详情里的 `Copy Job ID`（方便粘到 `scancel`、`seff` 等命令里） |
| 立即刷新 | 点视图标题栏的刷新按钮，或运行命令 **Slurm Jobs: Refresh**（作业、配额、集群概览一起刷新） |
| 展开 / 收起集群概览 | 点 HIPERGATOR 那一行，或标题栏的脉搏图标 |
| 不想看配额块 / 集群块 | 把设置 `slurmJobs.showQuota` / `slurmJobs.showCluster` 设为 `false`（对应的查询也会停止） |

刷新频率：侧栏（或编辑区标签页）**可见**时每 10 秒查一次自己的作业；都不可见时每 60 秒查一次，只为更新状态栏。配额块每 30 秒查一次；集群概览展开时每 60 秒、折叠时每 120 秒查一次。侧栏不可见时这两块都不查。上一次查询还没返回时，不会发起新的查询。

## 设置项

在设置（`Ctrl+,`）里搜索 `slurmJobs`，或者直接写进 `settings.json`。用户设置和 Remote 设置（设置界面上方的 “Remote [SSH: …]” 标签页）都会生效，Remote 设置优先。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `slurmJobs.refreshInterval` | `10` | 侧栏或编辑区标签页可见时查询作业的间隔（秒），最小 3 |
| `slurmJobs.backgroundRefreshInterval` | `60` | 都不可见时的查询间隔（秒），只为更新状态栏。`0` = 不可见时完全暂停；填 1–9 按 10 处理 |
| `slurmJobs.showStatusBar` | `true` | 是否显示状态栏项 |
| `slurmJobs.squeuePath` | `""` | `squeue` 的路径。留空 = 先在 `PATH` 里找，再试 `/opt/slurm/bin/squeue` 等常见位置。其他 Slurm 命令（`sinfo`、`sacct`、`scontrol`、`sacctmgr`）也会先在它旁边找 |
| `slurmJobs.dataSource` | `"auto"` | `auto`：优先用 `squeue --me --json`，不支持时退回文本输出；`json`：只用 JSON；`text`：只用 `squeue -O …` 文本输出 |
| `slurmJobs.commandTimeout` | `20` | 单条 Slurm 命令的超时（秒），最小 2 |
| `slurmJobs.warnMinutes` | `30` | 运行中的作业剩余时间少于这么多分钟时高亮 |
| `slurmJobs.warnPercent` | `10` | 剩余时间少于时限的这个百分比时高亮 |
| `slurmJobs.extraLogPatterns` | `[]` | 额外的日志文件模式，用法见[日志找不到怎么办](#日志找不到怎么办)。占位符：`${jobId}` `${jobName}` `${workDir}` `${user}` `${arrayJobId}` `${arrayTaskId}`；`*` 只能用在最后一段文件名里；相对路径相对作业的工作目录 |
| `slurmJobs.recentMaxJobs` | `10` | Recently finished 最多保留几个作业（0–100），`0` = 关闭这个分组 |
| `slurmJobs.recentRetentionHours` | `24` | 结束的作业在 Recently finished 里保留多少小时 |
| `slurmJobs.showQuota` | `true` | 是否显示最上面的 Available 配额块（关掉后也不再查询） |
| `slurmJobs.quotaQos` | `[]` | 配额块要显示的 QOS 列表，每个显示一块，例如 `["mygroup", "mygroup-b"]`。留空 = 默认账户的默认 QOS。只接受由字母、数字、`.`、`_`、`-` 组成的名字，最多 8 个 |
| `slurmJobs.quotaRefreshInterval` | `30` | 配额块的查询间隔（秒），最小 10；侧栏不可见时不查 |
| `slurmJobs.showCluster` | `true` | 是否显示可折叠的 HiPerGator 集群概览（关掉后也不再查询，标题栏按钮隐藏）。默认是折叠的 |
| `slurmJobs.clusterRefreshInterval` | `60` | 集群概览展开时的查询间隔（秒），最小 30；折叠时取 2 倍；侧栏不可见时不查 |

示例（`settings.json`）：

```jsonc
{
  "slurmJobs.quotaQos": ["mygroup", "mygroup-b"],
  "slurmJobs.warnMinutes": 60,
  "slurmJobs.extraLogPatterns": ["${workDir}/outputs/train-${jobId}.log"]
}
```

### 按自己组的情况调整配额块

配额块里的上限和占用**不需要手动填**：扩展每次都直接读 Slurm 的实时限额（`scontrol show assoc_mgr`），所以每个人看到的是自己组的数字。需要决定的只是“显示哪个 QOS”。`slurmJobs.quotaQos` 留空（默认）时，扩展这样自动探测：

1. 运行 `sacctmgr -nP show user $USER withassoc format=user,defaultaccount,account,qos,defaultqos`，列出你所有的 account 和 QOS（结果缓存 15 分钟）。
2. 取**默认 account** 那一行的**默认 QOS**（defaultqos）。
3. 那一行没有设默认 QOS 时，取和 account 同名的 QOS；也没有的话，取那一行 QOS 列表里的第一个。

所以只在一个组、限额就设在默认 QOS 上的人，一般什么都不用改。下面几种情况需要自己在设置里改（示例里的 `mygroup` / `mygroup-b` 是占位名，**换成你自己组的 QOS 名**）：

| 情况 | 怎么改 |
| --- | --- |
| 想同时看 burst QOS（HiPerGator 上一般是组名加 `-b`） | `"slurmJobs.quotaQos": ["mygroup", "mygroup-b"]`，每个 QOS 显示一块 |
| 属于多个组 / account，想看的不是默认 account 的那个组，或想几个组一起看 | 把想看的 QOS 都写进 `slurmJobs.quotaQos`，例如 `["mygroup", "<另一个组的 QOS 名>"]` |
| 自动探测失败（配额块报 `cannot determine the default QOS` 或 `no default QOS found`），或者探测到的 QOS 不是限额所在的那个（集群的 QOS 命名方式不同） | 用下面的命令查到正确的 QOS 名，写进 `slurmJobs.quotaQos` |
| 不想看配额块 | `"slurmJobs.showQuota": false`，配额查询也随之停止 |

- 写了 `slurmJobs.quotaQos` 之后就只显示列表里的 QOS，不再用自动探测的默认 QOS。扩展仍会运行上面的 `sacctmgr` 命令，用来找出每个 QOS 属于哪个 account（显示账户上限要用）；这一步失败也照常显示，只在配额块底部给一行提示。
- 最多 8 个；名字只能由字母、数字、`.`、`_`、`-` 组成，不合法的会被忽略。列表里的 QOS 在 `scontrol show assoc_mgr` 里查不到时，配额块会提示 `QOS … not found`。
- 改完设置立即生效（扩展会清掉旧数字重新查询），不用 Reload Window。用户设置和 Remote 设置都可以写。

查自己有哪些 account / QOS、某个 QOS 的上限是多少（都是只读命令，可以在集成终端里直接运行）：

```bash
# 你的 account、每个 account 能用的 QOS、默认 QOS
sacctmgr -nP show assoc user=$USER format=account,qos,defaultqos
# 扩展自动探测时用的就是这一条（第 2 列是默认 account）
sacctmgr -nP show user $USER withassoc format=user,defaultaccount,account,qos,defaultqos
# 某个 QOS 的组上限和当前占用：GrpTRES=cpu=上限(占用),mem=上限(占用)（mem 单位是 MB）,...
# 把 mygroup 换成你自己组的 QOS 名
scontrol show assoc_mgr flags=qos qos=mygroup | grep -E '^QOS=|GrpTRES='
```

在 HiPerGator 上还可以运行 `slurmInfo -g <你的组>`，和它显示的组配额对照（配额块的内存同样按 GB 向下取整）。

## 命令

在命令面板里输入 `Slurm Jobs` 就能找到：

| 命令 | 作用 | 其他入口 |
| --- | --- | --- |
| `Slurm Jobs: Refresh` | 立即刷新作业、配额和集群概览 | 视图标题栏的刷新按钮；编辑区标签页标题栏 |
| `Slurm Jobs: Open in Editor` | 在编辑区打开同样的界面（变宽后自动用表格） | 视图标题栏按钮 |
| `Slurm Jobs: Toggle HiPerGator Overview` | 展开 / 收起集群概览 | 视图标题栏的脉搏图标（`showCluster` 关闭时隐藏） |
| `Slurm Jobs: Clear Recently Finished Jobs` | 清空 Recently finished 分组 | 视图标题栏的 `…` 菜单 |
| `Slurm Jobs: Show Jobs View` | 打开并聚焦 Slurm Jobs 侧栏 | 点击状态栏项 |

## 数字是怎么算的

- **剩余 = 组上限 − 全组 running 占用**（最小为 0）。配额是整个组共享的 QOS 上限（`GrpTRES`），组里别人的 running 作业也会占用。**pending 作业不计入**，只在旁边提示 `+N pending`。如果 QOS 还设了个人上限（`MaxTRESPU`）或账户上限（`MaxTRESPA`），剩余取三者中最小的，并在上限后面标 `*`。数据来自 `scontrol show assoc_mgr`，也就是 Slurm 实际执行限额时用的实时数字。内存以 GB 显示、向下取整（和 `slurmInfo` 一致）。剩余大于 0 不代表马上能跑：这里只看配额，不看集群有没有空闲节点。
- **预计开始时间来自 Slurm 的 backfill 调度器，会变**：别人的作业提前结束、有更高优先级的作业提交、节点故障，都会让它提前或推后。被组配额卡住的作业，这个时间往往偏早（见上文）。
- **配额释放时间是上界**。计算时假设同一 QOS 里每个正在跑的作业都跑满时限，按结束时间依次释放资源；期间同 QOS 里优先级比你高的排队作业先占用；直到 CPU / GPU / 内存里所有设了上限的项都够你的作业为止。实际上作业常常提前结束，所以多半会更早。它也不考虑有没有空闲节点。CPU-分钟、作业数、节点数这类上限不在估算范围内。
- **排位**：同一分区里所有排队作业按优先级从高到低排（优先级相同时按 Job ID 先后）。backfill 会让小作业插队，所以只能当参考。
- **集群概览和 `slurmInfo` 同口径**。它用的就是 `slurmInfo` 自己调用的 `sinfo -e --json`，按同样的规则计算：跳过状态含 DRAIN 或 RESERVED 的节点；“总计”是所有分区相加（一个节点同时属于两个分区会算两次，`slurmInfo` 也是这样）；百分比截断取整；B200 / L4 / RTX6000 三种 GPU 分别取 hpg-b200 / hpg-turin / hpg-rtx6000 分区，其他 GPU 型号取拥有该型号最多的分区。所以这里的数字可以直接和 `slurmInfo` 的集群部分对照。

## 在其他 Slurm 集群上使用

扩展不调用 HiPerGator 的站点脚本，但有几项功能依赖集群的配置。按功能分：

| 功能 | 依赖 | 在其他集群上 |
| --- | --- | --- |
| 作业列表、状态栏、运行时间 / 剩余时间 | `squeue --me`（`--json` 或文本输出） | 通用。`squeue` 不支持 `--json` 时自动改用文本输出（`dataSource: auto`）。`squeue` 不在 `PATH` 里时设置 `slurmJobs.squeuePath` |
| 排队作业的预计开始、Reason 解释、排位 | `squeue` | 通用。预计开始时间需要集群用 backfill 调度器，否则一直显示 `not scheduled yet` |
| 日志检索和查看器 | 作业的输出文件在你当前连接的节点上能读到 | 通用。脚本快照需要 `scontrol write batch_script`，拿不到时用磁盘上的脚本 |
| Recently finished 的最终状态 | `sacct`（集群要开 slurmdbd 记账） | 没有 `sacct` 时显示 `ENDED`，其余功能照常 |
| Available 配额块、配额释放估算 | 组的限额设在 **QOS 的 `GrpTRES`** 上；普通用户能运行 `scontrol show assoc_mgr`；`sacctmgr` 能查到你的默认 QOS | 很多集群把限额设在账户（association）上，或者不让普通用户看 assoc_mgr，这时会显示 `∞` 或错误提示。可以用 `slurmJobs.quotaQos` 手动指定 QOS，或者把 `slurmJobs.showQuota` 关掉 |
| HiPerGator 集群概览 | `sinfo -e --json` | 计算方式通用：支持 `sinfo --json` 的集群都能显示 CPU / 内存 / GPU 总量和每种 GPU 的空闲数（GPU 型号按 sinfo 里的 gres 自动识别）。但区块标题固定是 “HiPerGator”，脚注里关于 `slurmInfo` 和 Burst QOS 的说明以及 B200 / L4 / RTX6000 的分区对应关系都是 HiPerGator 专属的。用不上就把 `slurmJobs.showCluster` 关掉 |

## 常见问题

### 装好了但活动栏看不到图标

- 装完要运行 **Developer: Reload Window**。
- 确认装在远端：扩展视图里它应该在 **SSH: <主机名> - Installed** 下。如果只在 Local 下，点 **Install in SSH: …**。在远端集成终端里用 `code --install-extension` 装的一定在远端。
- 图标可能被收进活动栏的 `…` 里或被隐藏了：右键活动栏，看 “Slurm Jobs” 有没有勾选。也可以在命令面板运行 **Slurm Jobs: Show Jobs View**。

### `code` 命令很慢或卡住

集成终端里的 `code` 是 VS Code 远端服务器的命令行入口，装扩展时要解压并写到远端的扩展目录。登录节点负载高或文件系统慢时可能要等几十秒，等它结束就好。实在不行就用[方法二](#方法二在-vs-code-界面里安装)从界面安装。注意 `code` 只在 VS Code 的集成终端里能用。

### 侧栏一直没有数据，或者顶部出现错误条

- 先在同一个远端的集成终端里运行 `squeue --me`，确认能正常输出。
- 提示找不到 `squeue`：用 `which squeue` 查到路径，填到 `slurmJobs.squeuePath`。
- 提示超时：集群繁忙时 slurmctld 响应慢，可以调大 `slurmJobs.commandTimeout`。
- 查询失败时界面保留上一次的数据，错误条上有出错时间；之后查询成功，错误条会自动消失。
- 配额块或集群块单独报错，不影响作业列表；原因一般是上面[在其他 Slurm 集群上使用](#在其他-slurm-集群上使用)一节说的那些。

### 配额块显示的数字和我们组不一样 / 显示的是别的组

- 先说明：本文截图和示例里的 100 CPU / 800 GB / 16 GPU 等是虚构数字，和你们组对不上是正常的。扩展里显示的才是你们组的真实数字。
- 看配额块标题 `AVAILABLE · <QOS 名>`，确认显示的是哪个 QOS。如果是别的组：扩展默认取的是你**默认 account 的默认 QOS**，你属于多个组时它可能不是你想看的那个。用 `sacctmgr -nP show assoc user=$USER format=account,qos,defaultqos` 查到你们组的 QOS 名，写进设置 `slurmJobs.quotaQos`，例如 `["mygroup"]`（换成你自己组的 QOS 名）。具体见[按自己组的情况调整配额块](#按自己组的情况调整配额块)。
- QOS 对了但数字和别的工具（如 `slurmInfo -g <你的组>`）有出入：
  - 配额块每 30 秒查一次，两边取数时间不同；点刷新按钮可以立即重查。
  - “剩余”只扣掉全组 **running** 作业的占用，pending 作业不扣（只在旁边显示 `+N pending`）。
  - 上限后面带 `*` 时，剩余量是被个人上限或账户上限卡住的，比“组上限 − 组占用”小。
  - 内存按 GB 向下取整显示。
  - 要看原始数字，运行 `scontrol show assoc_mgr flags=qos qos=<你的 QOS>`，`GrpTRES=` 里括号外是上限、括号里是占用（mem 单位 MB）。
- 你们组的限额如果不是设在 QOS 的 `GrpTRES` 上（而是设在 account 上），配额块会显示 `∞`，见[在其他 Slurm 集群上使用](#在其他-slurm-集群上使用)。

### 日志找不到怎么办

扩展会自动找 squeue 给出的 stdout / stderr、脚本里 `#SBATCH --output` 指定的文件、脚本里用到 `$SLURM_JOB_ID` 的路径，以及 stdout 同目录下文件名含 Job ID 的文件。如果你的程序把日志写到别处（例如训练框架自己的输出目录），用 `slurmJobs.extraLogPatterns` 告诉它：

```jsonc
"slurmJobs.extraLogPatterns": [
  "${workDir}/outputs/train-${jobId}-*.log",   // 相对作业的工作目录；* 只能出现在文件名部分
  "/path/to/logs/${jobName}_${jobId}.txt"
]
```

- 可用的占位符：`${jobId}`、`${jobName}`、`${workDir}`、`${user}`、`${arrayJobId}`、`${arrayTaskId}`。
- 占位符没有值时整个模式会被跳过，例如对非数组作业用 `${arrayTaskId}`。
- `*` 只能用在最后一段（文件名），目录部分不能用通配符；每个模式最多取 50 个匹配。
- 改完设置后，在 Logs 区点 `rescan`。

### 它会不会动我的作业？

不会。扩展只运行查询类命令（`squeue`、`sinfo`、`sacct`、`sacctmgr show`、`scontrol show`、`scontrol write batch_script <id> -`），代码里有白名单检查，其他命令一律拒绝执行。界面上没有取消、提交、修改作业的按钮，扩展也不会写入或删除日志和脚本。查看器只能打开这个作业检索结果里的文件。

### 会不会给调度器带来压力？

默认只在侧栏可见时每 10 秒查一次自己的作业（`squeue --me`，开销很小）；不可见时每 60 秒一次，设 `slurmJobs.backgroundRefreshInterval: 0` 可以完全暂停。排位查询最多每 60 秒一次；集群概览里的排队统计只在展开时查。

## 开发与打包

不需要 npm 或 vsce，只要 Node.js（跑测试）和 Python 3（打包）：

```bash
cd slurm-jobs-monitor
node --test              # 单元测试（test/，fixture 都是脱敏或虚构的数据）
python3 build_vsix.py    # 生成 slurm-jobs-monitor-<version>.vsix
```

发新版本时记得改 `package.json` 里的 `version`。vsix 里只打包 `package.json`、`extension.js`、`README.md`、`LICENSE`、`lib/`、`media/`。

目录结构：

```
package.json        扩展清单（命令、设置项）
extension.js        扩展入口：轮询、侧栏 / 编辑区界面、日志查看器、状态栏
lib/                squeue / sinfo / assoc_mgr 解析、配额与排队估算、日志检索、tail 读取（不依赖 vscode，可单测）
media/              webview 的渲染、脚本、样式和图标
test/               node --test 单元测试和 fixture
scripts/            开发用的 vscode stub、冒烟测试、无头浏览器界面检查（webview-harness.js，加 --demo 生成本文截图）
build_vsix.py       无 npm 打包脚本
docs/images/        本文截图
```

许可证：MIT。
