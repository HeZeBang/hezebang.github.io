---
title: 使用 Desktop Commander 白嫖 AWS Quick 的 SOTA 模型
published: 2026-12-09
pinned: false
description: "在 Linux (Hyprland + Bottles/Wine 11.23) 上跑通 Windows 版 AWS Quick Desktop，再通过 supergateway + Tailscale Serve 接入 Desktop Commander MCP，绕过原生沙箱限制，让它跨 Tailnet 像现代 coding agent 一样操作任意电脑。"
tags: ["Linux", "Wine", "Hyprland", "Tailscale", "MCP", "AWS Quick"]
image: ./152719222_p0.png
category: Linux
---

AWS Quick Desktop（包名 `quickwork`）背靠 AWS 订阅提供了一线 SOTA 模型的桌面端体验，而且最重要的是，**他是按照调用模型的时间而不是 Token 计费！！！**

但官方把他定位成了日常辅助，类似 Gemini Web Chat，而且只发了 Windows 和 macOS 版，且本地文件系统和命令执行都受限于自带的沙箱与白名单（`allowed_folders.db`），跑一个 Python 居然连 `os` 这些都被拦截，更没有原生的 bash，白嫖之路道阻且长……

因此我准备记录下我的折腾过程：先把 Windows 版 AWS Quick 装进 Linux（Manjaro + Hyprland + Flatpak Bottles）的 Wine 11.23 环境里，修掉桌面缩放、托盘、浮窗抢焦点和 Chromium 中文方块等一连串坑；再借鉴 [gemini-desktop-commander-mcp](https://github.com/kuraneko1/gemini-desktop-commander-mcp) 的思路做减法，用 `supergateway` + `Tailscale Serve` 把 [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) 接到 Quick 的 Remote MCP 上，逃出原生沙箱限制，做到理论上可接入 Tailnet 内任意一台电脑。

## 整体架构：为什么能“白嫖”且不被沙箱卡死

Quick 桌面端其实分两半：前端是打包在 `resources/app.asar` 里的 Electron 应用，本地是一个 PyInstaller 打包的 Windows helper（`quickwork-agent.exe`），负责认证、本地工具和连接桌面侧 MCP。

社区已经有 [amazon-quick-desktop-linux](https://github.com/babyhuey/amazon-quick-desktop-linux) 用“原生 Linux Electron + Wine 跑 `quickwork-agent.exe`”的混合架构跑通了它；但如果你已经有现成的 Bottles，或者想直接跑原版 Windows 应用，也完全可以整个塞进 Wine 里，只把核心的 Wine 兼容性补丁对齐即可。

而在工具侧，拆解 `app.asar` 可以确认 Quick 原生支持两种 MCP 形态：

```text
QW_SHARED_MCP_JSON_ERR_NEEDS_COMMAND_OR_URL =
  'Server config needs a "command" (local) or a "url" (remote)'
```

也就是说，除了在 Wine 里用 `command` 跑本地 stdio MCP（受限于 Wine 环境且必须准备 Windows 版 `node.exe`），它还原生支持 **Remote（HTTPS URL）+ `Connect from this desktop`**：由本机帮手发起请求连接一个 HTTPS MCP 端点，这样我们就有机会自建 MCP，把该机器完整的 Linux 原生文件与终端能力暴露给云端模型。

```text
+--------------------+     HTTPS (Tailnet only)     +---------------------+     stdio     +--------------------+
| AWS Quick (Wine)   | ---------------------------> | Tailscale Serve     | ------------> | Desktop Commander  |
| python-httpx/0.28  |   POST /sse (Streamable)     | -> supergateway     |   (Linux)     | (真实宿主机 Shell) |
+--------------------+   Authorization: Bearer ...  |    127.0.0.1:8010   |               +--------------------+
```

---

## 第一部分：在 Bottles / Wine 中跑通 AWS Quick Desktop

### 1. Wine 版本与底层依赖（对齐 Linux 移植版修复）

Bottles 默认拉出来的 `soda-9.0-1` 基于 Wine 9.0，直接跑 `quickwork-agent.exe` 会因为 Wine 9.0 太老而失败（表现为 `init_sys_streams` 初始化失败）。参考 `amazon-quick-desktop-linux` 的要求，至少需要 **Wine 10.0+**，这里直接换成 `kron4ek-wine-11.23-amd64`。

Bottle（`~/.var/app/com.usebottles.bottles/data/bottles/bottles/AmazonQuick/bottle.yml`）需要补齐以下几项：

| 项目          | 配置 / 命令                                                                 | 解决的问题                                                                                                   |
| ------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Runner        | `kron4ek-wine-11.23-amd64`                                                  | 满足 Wine ≥ 10.0 硬性要求，避免 `init_sys_streams` 报错                                                      |
| DLL Overrides | `mscoree: d`、`mshtml: d`                                                   | 等价 `WINEDLLOVERRIDES="mscoree,mshtml="`，跳过 Mono/Gecko 阻塞                                              |
| 运行库        | `winetricks -q ucrtbase2019`                                                | 修复 Wine 内置 `_locking()` 忙时不设置 `errno`，导致 Python `filelock` 抛 `OSError(0)`、登录态无法写入的问题 |
| 浏览器路由    | `HKCU\Software\Wine\WineBrowser\Browsers` = `google-chrome-stable,xdg-open` | 避免拉起 Firefox 后被容器插件或严格跟踪保护打断 SSO 回调死循环                                               |

### 2. 绕过官方 NSIS 安装器的 PowerShell 检测

官方安装包 `Amazon-Quick.exe` 直接在 Wine 下静默安装会以 exit code 2 中止。用 `WINEDEBUG=err+all` 抓日志可以看到它在前置检查里调用了 PowerShell：

```text
powershell.exe -C "if ((Get-CimInstance -ClassName Win32_Process | ? {$_.Path -and $_.Path.StartsWith('C:\users\<user>\AppData\Local\Programs\quickwork', ...)}).Count -gt 0) { exit 0 } else { exit 1 }"
```

Wine 里的 `powershell.exe` 是个 stub，直接返回退出码 `0`——安装器便误以为应用正在运行而触发 `Abort`。

绕过方法与 `amazon-quick-desktop-linux` 一致：直接用 `7z` 从 NSIS 安装包里抽出 `$PLUGINSDIR/app-64.7z`，解到 `%LOCALAPPDATA%\Programs\quickwork`：

```bash
mkdir -p /tmp/aq-x
7z e -y -o/tmp/aq-x ~/Downloads/Amazon-Quick.exe '$PLUGINSDIR/app-64.7z'
7z x -y -o"$PREFIX/drive_c/users/<user>/AppData/Local/Programs/quickwork" /tmp/aq-x/app-64.7z
```

包内的 `resources/agent.zip` 使用的是 Windows 反斜杠路径分隔符，直接用普通解压工具可能会把目录拍平。需要用 Python 按 `\\` 转 `/` 解压到 `resources/agent/` 目录，然后把 Bottles 的启动项直接指向 `Amazon Quick.exe` 即可。

### 3. Hyprland / Wayland 桌面集成踩坑

跑起来之后，在 Hyprland（`scale = 2` 高分屏 + `xwayland { force_zero_scaling = true }`）环境下会连遇到四个典型问题：

1. **高分屏文字极小**：在 `force_zero_scaling = true` 下 XWayland 按 1:1 物理像素渲染，Wine 默认报 96 DPI，Electron 认为 `devicePixelRatio = 1`。将 bottle 的 `Parameters.custom_dpi` 设为 `192`（写入注册表 `HKCU\Control Panel\Desktop\LogPixels = 0xc0`）后，Electron 正常以 2x 渲染，字号和边缘锐度都恢复正常。
2. **XWayland 指针模糊**：在 `force_zero_scaling` 下，X11 客户端传给合成器的指针缓冲区仍是 1x（`24x24`），Hyprland 的 `PointerManager.cpp` 会按 `outputScale = 2` 做双线性放大（`CAIRO_FILTER_BILINEAR`），导致指针发虚。Wine 11.23 的 `winewayland.drv` 实测暂无法正常创建该 Electron 窗口，因此这块保持 XWayland 现状作为已知权衡。
3. **托盘图标独立浮窗融入 Quickshell**：Wine 的 `explorer.exe` 找不到 `_NET_SYSTEM_TRAY_S0` 时会额外弹出一个“System Tray”浮动窗口。需要一个 **XEmbed → StatusNotifierItem** 桥接器（注意 `snixembed` 方向正好相反，是 SNI → XEmbed；这里需要 KDE 的 `xembedsniproxy`，这里用了 standalone 版 `BLumia/xembed-sni-proxy` 去掉 ECM 依赖本地编译）。
   - 同时遇到右键无菜单的问题：Quickshell 的 `SystemTrayItem` 只暴露了 `activate()` 与 `secondaryActivate()`，caelestia 的 `TrayItem.qml` 在右键时调用 `secondaryActivate()`，而上游 `xembedsniproxy` 把 `SecondaryActivate` 映射为鼠标中键（`XCB_BUTTON_INDEX_2`）。把 `sniproxy.cpp` 里的 `SecondaryActivate` 改为发送右键（`XCB_BUTTON_INDEX_3`）重编，再挂进 systemd user service（`xembedsniproxy.service`），即可顺利嵌入左侧栏托盘并正常弹出右键菜单。
4. **下拉菜单抢焦点导致无法选择，以及不要误伤文件对话框**：登录页的 Region `<select>` 下拉框在 Wine 下被映射成一个独立的受管浮窗（`class = amazon quick.exe`, `title = ""`, `floating = true`）。在 Hyprland 打开了 `misc:focus_on_activate = true` 和 `input:follow_mouse = 1` 时，菜单窗口抢走或失去焦点会让 Chromium 判定失活并立刻收起。
   - **千万不要**对所有 `xwayland = true, float = true` 窗口盲目加 `no_focus`，否则像 `Select a folder to allow access` 这样同样是 `amazon quick.exe` + 浮动的真实文件对话框会彻底点不进去、无法键盘交互。
   - 稳妥的做法是**用空标题区分菜单与对话框**（文件对话框带标题且具有 `_NET_WM_WINDOW_TYPE_DIALOG` 和 `WM_TRANSIENT_FOR`，下拉菜单没有标题），在 `~/.config/hypr/lua/rules.lua` 里拆成两层规则：

```lua
-- 所有 XWayland 无标题浮窗（菜单、下拉、tooltip）：不抢初始焦点和激活事件
hl.window_rule({
    name = "xwayland-popup-no-focus-steal",
    match = { xwayland = true, float = true, title = "^$" },
    no_initial_focus = true,
    suppress_event = "activate",
})

-- AWS Quick 的 Chromium 下拉菜单：彻底移出焦点体系，同时保住带标题的文件对话框
hl.window_rule({
    name = "aws-quick-menu-no-focus",
    match = { class = [[^(amazon quick\.exe)$]], float = true, title = "^$" },
    no_focus = true,
})
```

### 4. 解决 Chromium 中文字体显示问题·

在 Wine 里直接往 `drive_c/windows/Fonts/` 丢 Noto Sans CJK，或只配 `HKCU\Software\Wine\Fonts\Replacements`，**对 Notepad 等 GDI 程序有效，但对 Electron/Chromium 依然全是方框 `□□□`**。

检查应用样式（Quick 居然没有拦截开发者工具），发现原因，页面的 CSS 字体栈是：

```css
--qs-font-family:
  "Amazon Ember", "Helvetica Neue", "Segoe UI", Helvetica, Arial, sans-serif;
```

Wine 里既没有 `Amazon Ember` 也没有 `Segoe UI`，Chromium 解析到最后落在了只有拉丁字符的 `Arial` 上；而 Wine 的 DirectWrite（`dwrite`）不像真实 Windows 那样有完整的跨字体族字符回退链，于是汉字全部退化成 tofu，GDI 层的 `Replacements` 表它根本不看。

根本解法是用 `fontTools` 从系统 `/usr/share/fonts/noto-cjk/NotoSansCJK-{Regular,Bold}.ttc` 和 `NotoSerifCJK-Regular.ttc` 里抽出 SC/TC/JP 字面，重写 SFNT `name` 表（ID `1/2/3/4/6/16/17`），**直接伪装成页面请求的第一顺位家族名**（`Amazon Ember`、`Segoe UI`、`Microsoft YaHei`、`SimSun` 等）丢进 `drive_c/windows/Fonts/` 并注册到 `HKLM\Software\Microsoft\Windows NT\CurrentVersion\Fonts`：

| 文件                                    | 注册家族名               | 来源              |
| --------------------------------------- | ------------------------ | ----------------- |
| `amazonember.otf` / `amazonemberbd.otf` | `Amazon Ember` / Bold    | Noto Sans CJK SC  |
| `segoeui.otf` / `segoeuibd.otf`         | `Segoe UI` / Bold        | Noto Sans CJK SC  |
| `msyh.otf` / `msyhbd.otf`               | `Microsoft YaHei` / Bold | Noto Sans CJK SC  |
| `simsun.otf`                            | `SimSun`                 | Noto Serif CJK SC |

同时删掉 Winetricks 遗留的 `HKCU\Software\Wine\Fonts\Replacements` 里的 `"Segoe UI"="Times New Roman"`，重启应用后界面与会话标题里的中文即刻正常渲染。

---

## 第二部分：配置 Desktop Commander 逃出原生沙箱

### 1. 为什么不照搬 `gemini-desktop-commander-mcp` 的全套组件

我首先参考了 [kuraneko1/gemini-desktop-commander-mcp](https://github.com/kuraneko1/gemini-desktop-commander-mcp) 的技术栈，因为他也是让 Gemini Web Chat 拥有了控制电脑的能力：

`Desktop Commander (stdio)` → `supergateway (HTTP)` → `proxy/server.py (OAuth 2.0 代理)` → `Tailscale Funnel (公网 HTTPS)`

之所以这么复杂，是因为 Gemini 的自定义 MCP 强制要求 OAuth 2.0 发现文档与公网 HTTPS。但我们的目标是接进本机跑着的 Quick（选 `Connect from this desktop`），只需要做大幅减法：

1. **不需要开 Funnel 暴露公网**：只需 `tailscale serve`（仅 Tailnet 内网可达）提供合法的 Let's Encrypt HTTPS 证书即可满足 Quick 对 `https://` 的正则校验（`/^https:\/\/\S+$/`）。
2. **不需要 OAuth 代理**：Quick 的 Remote MCP 原生支持 `Custom headers`，可以直接配合 `supergateway` 的 `SUPERGATEWAY_API_KEY` 做 Bearer 校验。

### 2. 接入过程中的三个协议坑

实测排查时通过本地 TCP 中继抓包 + `journalctl` 日志，踩出三个非常隐蔽的坑：

1. **UI 标着 `Transport: sse`，实际发的是 Streamable HTTP**：抓包看到 Quick 的桌面 helper（`User-Agent: python-httpx/0.28.1`，`clientInfo: aws-quick-desktop`）直接发的是 `POST /sse` 携带 `initialize` JSON-RPC，而不是传统 SSE 的 `GET` 长连接。把 `supergateway` 配成 `--outputTransport streamableHttp` 但路径仍保留 `--streamableHttpPath /sse`，就能让 Quick 顺利握手。
2. **不能开 `--stateful`**：在 `--stateful` 模式下，`supergateway` 会先由网关自己向 Desktop Commander 发送一次 `initialize`；随后转发客户端的 `initialize` 时被 Desktop Commander 当成重复初始化忽略，客户端只收到 keepalive 直到超时。去掉 `--stateful` 改为无状态后，立即返回 `result` 与完整的 25 个工具列表。
3. **本机代理环境会截断 `.ts.net` 的 TLS 握手**：如果宿主环境里设置了 `HTTPS_PROXY=http://127.0.0.1:<proxy_port>`（如 Clash），Quick 里的 `python-httpx` 会把 `*.ts.net` 也塞给本地代理，导致报 `SSL: UNEXPECTED_EOF_WHILE_READING`（实测 Tailscale Serve 并不会剥离 `Authorization` 头，只是追加了 `Tailscale-User-*` 头）。需要在 bottle 的 `Environment_Variables` 里配好绕过列表：

```yaml
Environment_Variables:
  NO_PROXY: localhost,127.0.0.1,::1,.ts.net,*.ts.net,<machine>.<tailnet>.ts.net,100.64.0.0/10
```

### 3. 最终可复用的 systemd 服务与 Quick 配置

鉴权密钥单独存放并限制权限：

```bash
mkdir -p ~/.config/desktop-commander
printf 'SUPERGATEWAY_API_KEY=%s\n' "$(openssl rand -hex 32)" > ~/.config/desktop-commander/key.env
chmod 600 ~/.config/desktop-commander/key.env
```

`~/.config/systemd/user/desktop-commander-bridge.service`：

```ini
[Unit]
Description=Desktop Commander MCP via supergateway (stdio -> streamable HTTP, loopback only)
After=network.target

[Service]
Type=simple
Environment=PATH=%h/.nvm/versions/node/v25.8.1/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=%h/.config/desktop-commander/key.env
ExecStart=%h/.nvm/versions/node/v25.8.1/bin/npx -y supergateway \
    --stdio "npx -y @wonderwhy-er/desktop-commander" \
    --outputTransport streamableHttp \
    --baseUrl https://<machine>.<tailnet>.ts.net \
    --host 127.0.0.1 --port 8010 \
    --streamableHttpPath /sse \
    --cors \
    --healthEndpoint /healthz
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

启用服务并用 Tailscale Serve 仅在 Tailnet 内暴露：

```bash
systemctl --user daemon-reload
systemctl --user enable --now desktop-commander-bridge.service
tailscale serve --bg 8010
```

在 Quick 的 Add MCP 页面配置如下：

| 字段           | 填写内容                                                          |
| -------------- | ----------------------------------------------------------------- |
| URL            | `https://<machine>.<tailnet>.ts.net/sse`                          |
| Authentication | `Custom headers` → Header 名 `Authorization`，值 `Bearer <token>` |
| Host           | **Connect from this desktop**                                     |

为了让模型倾向于主动调度这套工具，Name 与 Description 也直接写成了面向模型的行为约束：

- **Name**：`Local Desktop (This PC)`
- **Description**：

```text
Runs directly on the user's own computer — the same machine the Quick app is running on. Use this server whenever a task needs the real machine instead of a guess: list, read, write, edit, move or search local files and folders; run shell commands and scripts; start and drive long-running terminal processes (REPLs, dev servers, watchers, builds) and read their output later; inspect configuration, logs and installed software; check disk and system state. File paths are Linux paths on this host (for example /home/<user>/...). Prefer these tools over asking the user to paste file contents or run commands manually. Commands execute as the logged-in user, so anything destructive or irreversible must match what the user explicitly asked for.
```

### 4. 接入任意 Tailnet 机器

由于整个传输层已经变成了标准的 `https://<any-node>.<tailnet>.ts.net/sse` + Streamable HTTP + Bearer Token，这套配置**并不绑定在本机**：

因此理论上，只要 Tailnet 里的另一台 Linux / macOS / Windows 机器也起了 `supergateway` + `desktop-commander` 并打开 `tailscale serve --bg 8010`，Quick 在 `Connect from this desktop` 模式下就能通过 Tailscale 内网直接连过去，让云端 SOTA 模型把控制面投射到 Tailnet 内的任意一台机器上（且不经公网暴露，只受 Tailnet 与 Bearer Token 双重保护）。

---

## 也许下一步：Fork Desktop Commander 补齐现代 Coding Agent 的 Harness 能力

目前跑通的 Desktop Commander 提供的是约 25 个通用基础工具（`read_file`、`write_file`、`edit_block`、`start_process`、`interact_with_process`、`start_search` 等），在“能连上、能干活”这一步已经够用，但离现代 coding agent（如 Claude Code、Codex、Antigravity 等）顺手的 **harness toolkit** 还有一段明显差距。

下一步计划 fork 一份 `DesktopCommanderMCP` 自己维护，参考 KISS 的标杆 Pi Coding Agent，重点补齐以下能力：

1. **更现代的局部编辑工具**：原版编辑工具还是纯粗略匹配+替换，堪比上一代的 harness，因此需要更倾向于现代语料库的编辑工具。
2. **后台任务与超时/流式状态管理**：把 `start_process` / 长命令输出裁剪、自动后台化、退出通知与按行/字节分页读取做得更贴合 agent 上下文预算，避免大构建日志一次性撑爆模型上下文。
3. **Computer Use / 切换和设置 root dir / grep 等工具链……**

> 封面来自 [画师 happy](https://www.pixiv.net/users/17498405) 的 [萌えみのり様](https://www.pixiv.net/artworks/152719222)。
>
> ![萌えみのり様](./152719222_p0.png)
