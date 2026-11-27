# arXiv PDF 自动命名（Chrome 扩展）

下载 arXiv 论文 PDF 时，自动把 `2301.12345v2.pdf` 这样的文件名改成论文标题，并处理成当前系统能用的合法文件名。

## 安装

1. 下载本仓库（`git clone https://github.com/balibata/Self-developed-plugin-tools.git`，或在 GitHub 页面点 **Code → Download ZIP** 后解压），找到其中的 `arxiv-pdf-renamer` 文件夹（放在一个不会被删掉的位置）。
2. Chrome 地址栏打开 `chrome://extensions`，打开右上角 **开发者模式**。
3. 点 **加载已解压的扩展程序**，选择 `arxiv-pdf-renamer` 文件夹。
4. 建议把扩展固定到工具栏，点图标即可设置。

## 它会做什么

- 识别这些下载：`arxiv.org/pdf/…`、`arxiv.org/abs/…`、`export.arxiv.org/…`、旧式编号（如 `hep-th/9901001`），以及别的网站下载下来、文件名本身就是 arXiv 编号的 PDF。
- 通过 arXiv 官方 API 和摘要页（同时请求，谁快用谁）取标题，同一篇论文会缓存。
- 清理标题里的 LaTeX：`$\alpha$` → α、`\emph{X}` → X、`Schr\"{o}dinger` → Schrödinger、`$O(n^{2})$` → O(n^2)。
- 处理非法字符：`:` → ` - `，`?` `*` `<` `>` 删除，`/` `\` `|` → `-`，`"` → `'`；也可以选择换成全角字符（`：？＂`），更贴近原标题。
- 自动检测系统并控制长度：Windows 按字符数（整条路径不能超过约 260 字符），macOS / Linux 按字节数（单个文件名最多 255 字节，中文一个字占 3 字节）。超长时在单词边界截断。
- 同名文件自动加 ` (1)`，不会覆盖。
- 如果 9 秒内拿不到标题（比如断网），就用 Chrome 原来的文件名，不会卡住下载。

> 为什么 Mac 上也会替换 `:` 和 `?`：Chrome 的下载接口在所有系统上都只接受“可移植”的文件名，带这些字符的名字会被直接拒绝、退回原文件名。所以字符规则在各系统统一，系统检测用来决定长度上限。

## 命名模板

| 占位符 | 含义 | 示例 |
|---|---|---|
| `{title}` | 论文标题 | Attention Is All You Need |
| `{id}` | arXiv 编号（不含版本号） | 1706.03762 |
| `{year}` | 首次提交年份 | 2017 |
| `{author}` | 第一作者姓 | Vaswani |

例子：

- `{title}` → `Attention Is All You Need.pdf`
- `[{id}] {title}` → `[1706.03762] Attention Is All You Need.pdf`
- `{author} {year} - {title}` → `Vaswani 2017 - Attention Is All You Need.pdf`
- `papers/{year}/{title}` → 保存到 下载目录/papers/2017/ 下

缺少某个字段时，空括号和多余的分隔符会自动去掉。

## 非 arXiv 的 PDF（可选）

在弹窗里勾选“也处理非 arXiv 的 PDF”，Chrome 会请求读取网站的权限。之后：

1. 如果这个 PDF 正在 Chrome 的 PDF 阅读器里打开，用它的内嵌标题（就是标签页上显示的标题）；
2. 否则，如果是从论文页面（OpenReview、ACL Anthology、期刊网站等）点的下载，并且该页面声明的 PDF 正是这个文件，用页面里的论文标题。

拿不到可信标题时保持原文件名。这部分是尽力而为，arXiv 是主要场景。

## 注意

- 如果装了其他会改下载文件名的扩展，可能互相冲突，只保留一个即可。
- 开启了 Chrome 的“下载前询问每个文件的保存位置”时，保存对话框里会预填好新名字。
- 弹窗里的“试一下”可以输入 arXiv 链接或编号，预览会生成的文件名。
