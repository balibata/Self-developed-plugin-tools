# OpenReview 通知整理器（Chrome 扩展）

OpenReview 的通知页（`openreview.net/notifications`）把所有会议的邮件通知混在一条时间线里。这个扩展会读取当前邮箱下的**全部**通知，按「会议 + 年份」（如 CVPR 2027、WWW 2027、NeurIPS 2026）自动分组显示。

## 安装

1. 下载本仓库（`git clone https://github.com/balibata/Self-developed-plugin-tools.git`，或在 GitHub 页面点 **Code → Download ZIP** 后解压），找到其中的 `openreview-organizer` 文件夹（放在一个不会被删掉的位置）。
2. Chrome 地址栏打开 `chrome://extensions`，打开右上角 **开发者模式**。
3. 点 **加载已解压的扩展程序**，选择 `openreview-organizer` 文件夹。
4. 建议把扩展固定到工具栏。

## 使用

1. 先在浏览器里登录 OpenReview。
2. 点工具栏上的扩展图标，会直接打开 `https://openreview.net/notifications`（也可以自己打开这个页面）。
3. 页面右侧消息区顶部会出现「按会议整理」工具栏，下面就是分组后的通知。

### 界面功能

- **会议 → 年份两级分组**：会议之间按最近一条通知排序，同一会议内按年份倒序；每组显示条数和未读数。
- **顶部筛选标签**：点「全部」或某个「会议 年份」标签，只看这一组。
- **搜索**：按主题、会议名或收件组（如 `ICLR 2027 Conference Reviewers`）过滤。
- **只看未读**：勾选后隐藏已读通知。
- **展开正文**：点一条通知展开内容，同时自动标为已读；每组右侧有「全部标为已读」。
- **折叠分组**：点组标题即可折叠，折叠状态会被记住。
- **刷新**：重新拉取全部通知。
- **原始视图 / 按会议分组**：随时切回 OpenReview 原本的列表，选择会被记住。
- **多邮箱**：在左侧切换邮箱时会自动重新读取该邮箱的通知。

### 会议是怎么识别的

按以下顺序尝试，命中即停：

1. 邮件主题开头的方括号，如 `[WWW 2027]`、`[CVPR 2027 Workshop]`、`[ICML'26]`、`[AAAI-27]`；
2. 通知所属的 OpenReview 组 ID，如 `thecvf.com/CVPR/2027/Conference/Reviewers` → CVPR 2027；
3. 主题里任意位置出现的「会议名 + 年份」，如 `... ACM MM 2026 ...`。

都识别不到的归入「其他 / 未识别」。

### 合并会议名（设置）

同一个会议可能被识别成不同的名字（例如 `TheWebConf` 和 `WWW`）。点工具栏的「设置」，每行写一条规则：

```
# 识别到的名字 = 统一显示名
TheWebConf = WWW
ACL ARR = ACL
```

分隔符支持 `=`、`=>`、`->`、`:`、`：`，左边不区分大小写。内置规则已经包括：TheWebConf/WebConf → WWW、NIPS → NeurIPS、ACMMM/MM → ACM MM 等。

## 说明

- 扩展只在 `openreview.net` 上运行，用你当前的登录状态调用 OpenReview 官方 API（`api2.openreview.net`）读取通知、标记已读，不会把数据发到其他地方。
- 只申请了 `storage` 权限，用来保存视图模式、折叠状态和合并规则。
- 通知正文只渲染为纯文本和链接，不执行其中的 HTML / 脚本。
- 单个邮箱最多读取约 3 万条通知。
