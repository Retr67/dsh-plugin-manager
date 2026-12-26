# dsh-plugin-manager

DeepSeek Harness (DSH) 插件管理器：在 WebUI **设置 → 插件 → 插件管理** 里可视化**查看、临时打开、关闭**其他插件。

- **用户插件**（可开关）：你在 `profile/package.json` 里安装的社区插件 + 你自己在 `cordis.patch.yml` 里加的条目（如 MCP 桥梁）。
- **系统组件**（只读）：DSH 自带的 host/web 基础设施，只展示、不提供开关，避免误关导致 Harness 起不来。
- 开关**无需重启 dsh**：走的是 Cordis loader 的 `entry.update({ disabled })`（与官方 dsh-market 主题开关同一条路）。默认在切换后**自动刷新网页**，让带前端界面的插件（桌宠、侧边栏等）也立即完全生效；也可在面板里切到**手动刷新**模式（选择保存在浏览器 localStorage）。
- **跨重启保持**：被关闭的插件 id 会记在 `<profile>/.plugin-manager/state.json`，下次启动时自动回放为关闭，直到你把它打开。
- 「恢复已关闭的插件」会在确认后重新启用由本管理器关闭的可管理插件。


## 安装与卸载

使用已有的 DSH、Node.js 与 npm。在此目录运行 `node manage.mjs install web`。Windows 也可运行 `.\install.ps1`，macOS 或 Linux 可运行 `sh install.sh`。默认在本地打包，安装后重启目标 DSH，再刷新网页。请保留 `.dsh-packages`，DSH 可能继续引用其中的文件。

用 `node manage.mjs upgrade web` 升级，用 `node manage.mjs remove web` 卸载。将 `web` 换为你的配置名。若未自动找到 DSH，请通过 `DSH_CLI` 指向本机已安装的命令行入口 `bin.js`。操作前备份目标配置与原安装包。回退可重新安装可信旧包，再按需恢复设置。

## 使用

1. **重启 dsh**：安装后重启一次 `dsh web`（让插件加载），并**刷新浏览器页面**。
2. 打开 **设置（⚙️ / Settings）→ 插件 → 插件管理**。
3. 你会看到：
   - **用户插件（可开关）**：每个插件一行，右侧有开关，点击即可**打开 / 关闭**。
   - **系统组件（只读）**：只展示，不提供开关，防止误关导致 Harness 起不来。
4. 刷新模式：
   - 默认**自动刷新**：开关后页面自动刷新，带前端界面的插件也会立即完全生效。
   - 可切到**手动刷新**：开关后不自动刷新，面板的「刷新」仅更新列表，刷新整个网页可重载前端（选择会保存在浏览器 localStorage）。

## 状态与恢复

- 管理器自身和系统组件只读。只处理当前配置可识别的顶层插件及受支持的分组。权限不明的条目保持只读。
- 状态文件为 `<profile>/.plugin-manager/state.json`。更改在临时文件中完成，再替换正式文件。更新失败会尝试恢复原开关。请以刷新后的列表为准。
- 如果状态文件损坏，管理器会进入只读模式。停止 DSH 后先备份该文件，再恢复已知正常的副本，或将损坏文件改名保留后重启。后一种方式会取消此前保存的关闭记录。
- 自动刷新默认开启。若页面有未提交的输入，可先切到手动刷新。卸载不会自动删除历史关闭记录。

## HTTP API（同源校验）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET  | `/plugin-manager/list`  | 返回插件列表与开关状态 |
| POST | `/plugin-manager/toggle` | `{ id, enabled }` 热开关某个插件 |
| POST | `/plugin-manager/reset`  | 恢复所有被保持关闭的插件 |


## 访问范围

默认从本机的 `localhost`、`127.0.0.1` 或 `[::1]` 访问。升级后请刷新网页，让面板带上新版请求标记。反向代理部署可在本插件条目的 `config.allowedOrigin` 中明确指定唯一 HTTPS 来源，如 `https://dsh.example.invalid`，不带路径或末尾斜杠。代理须保留正确的 Host，并自行负责登录验证。来源校验不能代替 DSH 的身份验证。

切换要求 JSON 对象和布尔值 `enabled`。列表不返回本机配置目录。运行 `npm test` 可在临时目录验证开关、并发与失败恢复。MIT 许可见 LICENSE。
