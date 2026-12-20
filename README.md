# Self-developed Plugin Tools

自己开发的各类小插件合集。每个插件一个文件夹，文件夹里的 `README.md` 有详细的安装和使用说明。

## 插件列表

| 插件 | 类型 | 简介 |
|---|---|---|
| [OpenReview 通知整理器](./openreview-organizer) | Chrome 扩展 | 在 OpenReview 通知页把全部通知按「会议 + 年份」（如 CVPR 2027、WWW 2027）分组显示，支持筛选、搜索、只看未读、批量标为已读。 |
| [arXiv PDF 自动命名](./arxiv-pdf-renamer) | Chrome 扩展 | 下载 arXiv 论文 PDF 时自动把 `2301.12345v2.pdf` 改成论文标题，支持自定义命名模板，并按 Windows / macOS / Linux 的规则处理非法字符和长度。 |
| [Slurm Jobs Monitor](./slurm-jobs-monitor) | VS Code 扩展 | 在 VS Code 侧栏实时查看自己的 Slurm 作业（为 HiPerGator 写，其他 Slurm 集群也能用）：作业卡片、排队作业的预计开始时间和排位、组里剩余可申请的 CPU / GPU / 内存、全集群空闲 GPU、日志查看器、状态栏摘要。只读，不会改动作业。 |

## 通用安装方法（Chrome 扩展）

> 以下步骤适用于两个 Chrome 扩展。VS Code 扩展 Slurm Jobs Monitor 的安装方法不同（用仓库里的 `.vsix` 安装），见 [slurm-jobs-monitor/README.md](./slurm-jobs-monitor/README.md#安装升级卸载)。

1. 下载本仓库：`git clone https://github.com/balibata/Self-developed-plugin-tools.git`，或点 **Code → Download ZIP** 后解压。
2. Chrome 地址栏打开 `chrome://extensions`，打开右上角 **开发者模式**。
3. 点 **加载已解压的扩展程序**，选择对应插件的文件夹（例如 `arxiv-pdf-renamer`）。

> 加载后不要删除或移动该文件夹，否则扩展会失效。更新插件时拉取最新代码，然后在 `chrome://extensions` 里点该扩展的刷新按钮即可。

## 目录结构

```
Self-developed-plugin-tools/
├── README.md
├── openreview-organizer/   # OpenReview 通知整理器
├── arxiv-pdf-renamer/      # arXiv PDF 自动命名
└── slurm-jobs-monitor/     # Slurm Jobs Monitor（VS Code 扩展）
```
