<p align="center">
  <img src="src/desktop/icons/128x128@2x.png" alt="Amber" width="160">
</p>

<h1 align="center">Amber（琥珀）</h1>

<p align="center"><em>Knowledge finds its way</em></p>

Amber 是一款开源的 AI 音视频处理工具，用户可以导入本地或平台（Bilibili/YouTube/小红书/抖音）上的音视频，取得带时间戳的字幕文稿，再用 AI 校对、总结、翻译等。

发布形式：Windows 客户端。数据只保存在用户电脑上，免费，无遥测，自带模型密钥（BYOK）。许可证为 AGPL-3.0-only。

## 功能特性

- **多来源导入**：本地音视频文件，Bilibili、YouTube、小红书、抖音链接（Bilibili 与抖音合集、YouTube 播放列表可整批导入；小红书只支持视频笔记）；可为音视频附带导入 SRT / VTT / ASS 字幕或 Amber 字幕包，导入时可还原发言人与双语译文。
- **文稿获取**：平台字幕、导入的字幕文件，或语音转录。转录服务当前支持 ElevenLabs 与阿里云百炼，可在其下添加模型，后续会增加更多服务商。
- **灵活接入 AI 模型**：添加多个模型服务，包括自定义 Base URL 与模型 ID；当前支持 OpenAI 兼容与 Anthropic Messages 两种协议。
- **AI 整理**：校对、分章、总结（单条内容与合集归纳）、AI 高光、翻译。AI 处理只在用户点「开始处理」或手动发起时进行，原文改动后不会自动重算。
- **学习**：全文搜索、基于文稿的 AI 对话（回答附可跳转的原文出处）、笔记（下划线、高亮、评论）、术语表。
- **字幕与导出**：导出 Markdown，以及 SRT、VTT、TXT、ASS 字幕（SRT 与 ASS 可双语，ASS 带样式）和 Amber 字幕包（在另一台设备上完整还原字幕、发言人与译文）；也可导出带字幕的视频（硬字幕或软字幕轨）。
- **界面**：四套主题（浅色、深色、经典豆沙绿、羊皮纸）。

## 下载与安装

- 系统要求：Windows 11（64 位）。
- 在 [Releases](https://github.com/lifefindsitsway/Amber/releases) 下载 `Amber_<版本>_x64-setup.exe` 并运行。
- 安装包尚未使用 Windows 代码签名（Authenticode），部分设备上 SmartScreen 可能提示。请先核对下载来源是本仓库的 Releases 页面，再自行决定是否继续安装。
- 更新：客户端启动时检查一次更新，发现新版本只提示，由用户决定是否下载安装；可在「关于 Amber」中关闭自动检查或手动检查。

## 快速开始

1. 在「新总结」里选择本地音视频文件，或粘贴 Bilibili / YouTube / 小红书 / 抖音链接，点「开始处理」。
2. 文稿优先取平台字幕；没有字幕时，在「功能设置」里添加一个转录服务后生成。部分平台字幕需要登录才能取得，可在「功能设置 › 平台账号」登录。
3. 需要 AI 处理时，在「功能设置 › 模型」里添加模型服务，然后对文稿做校对、总结、翻译或对话。

## 数据与隐私

- 资料库只保存在本机，客户端无需注册或登录，项目不收集任何遥测数据。
- 会访问网络的操作包括：获取平台内容、调用用户配置的 AI 服务、检查更新等。发送给 AI 服务的音频与文稿受该服务商的隐私政策约束，费用也由它收取。
- API Key 加密保存在本机。
- 备份：可把整个资料库导出为一个 `.amberbackup` 文件。备份不含 API Key 与平台登录状态；文件未加密，请妥善保管；只能恢复到全新安装的 Amber，不支持合并。

## 开发指南

### 环境要求

- Node.js：满足 `package.json` 的 `engines`。
- pnpm：版本见 `package.json` 的 `packageManager`，可经 Corepack 启用。
- 构建 Windows 安装包另需 Rust 与 Tauri 构建环境；日常开发不需要。

开发环境与宿主无关，Linux、WSL 或其它能运行上述工具的机器均可。

### 本地开发

```sh
git clone https://github.com/lifefindsitsway/Amber.git
cd Amber
pnpm install --frozen-lockfile
gh release download runtime-assets-2026.10.21 --repo lifefindsitsway/amber-runtime-assets --dir runtime-assets
pnpm setup:tools --assets runtime-assets
pnpm dev
```

yt-dlp、FFmpeg、Deno 与字幕字体来自固定版本的 Amber Runtime Assets，发布在资源仓库 [lifefindsitsway/amber-runtime-assets](https://github.com/lifefindsitsway/amber-runtime-assets) 的 Release `runtime-assets-2026.10.21`。每个文件的版本与 SHA256 以 Release 附带的 `manifest.json` 与 `SHA256SUMS` 为准；`pnpm setup:tools` 会先核对 `SHA256SUMS` 的摘要，再按它校验每个文件后安装到 `.amber-tools/`。只需要本机平台的文件时，可以用 `--pattern` 只下载部分文件，做法见 `.github/workflows/ci.yml`。

`node_modules/`、`dist/`、`.amber-tools/`、`src/desktop/gen/` 都可以删除后重新生成。

### 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm dev` | 本地模式后端 + Vite 开发服务器（`http://localhost:5173`），数据在 `.amber-dev/` |
| `pnpm typecheck` | 类型检查 |
| `pnpm test` | 单元与组件测试 |
| `pnpm test:file -- <路径>` | 运行指定测试文件 |
| `pnpm test:guards` | 结构化守卫（依赖边界、凭据扫描等） |
| `pnpm test:e2e` | 浏览器冒烟测试（需先 `pnpm exec playwright install chromium`） |
| `pnpm build` | 构建前端与服务器产物到 `dist/` |

### 项目结构

| 目录 | 内容 |
|---|---|
| `src/shared/` | 前后端共用的类型、枚举、默认值与界面文案 |
| `src/server/` | 后端：API、应用服务、领域模型、任务管线与各类 adapter |
| `src/web/` | React 前端 |
| `src/desktop/` | Tauri 外壳（Rust），只负责窗口、文件选择、sidecar 生命周期等 |
| `src/tooling/` | 构建、打包、版本检查等工具脚本 |
| `test/` | 测试，目录镜像 `src/` |

后端按 Ports & Adapters 组织：应用服务、领域模型与管线只依赖 port 接口，具体实现在 `src/server/adapters/`。`pnpm test:guards` 会检查这些依赖边界。

### 服务器模式

同一套代码还有一个单用户的服务器模式：一个实例只有一个账号（管理员）。它用于开发与自动化测试，也可以按下文部署到自己的服务器，经 HTTPS 从公网访问。

本机开发与测试（缺省只监听 `127.0.0.1`）：

```sh
pnpm build
AMBER_MODE=server AMBER_DATA_DIR=<数据目录> AMBER_BIN_DIR=.amber-tools/bin \
AMBER_PUBLIC_ORIGIN=http://127.0.0.1:3000 node dist/server/server.js
```

首次启动会在控制台输出一次性 setup token，打开 `http://127.0.0.1:3000/setup` 创建账号。

#### 部署到服务器

推荐的结构：Caddy 在同一台机器上负责 HTTPS，Amber 只监听 `127.0.0.1`。下文以域名 `amber.example.com`、端口 `3000`、程序目录 `/opt/amber`、数据目录 `/var/lib/amber` 为例。

启动时会检查部署方式，不符合时拒绝启动并说明原因：

| 监听地址（`AMBER_HOST`） | 对外地址（`AMBER_PUBLIC_ORIGIN`） | 结果 |
|---|---|---|
| 回环 | `http://` 回环地址 | 允许（本机开发） |
| 回环 | `https://` 域名 | 允许（推荐的部署方式） |
| 非回环 | 回环地址 | 拒绝 |
| 非回环 | `https://` 域名 | 须设置 `AMBER_LISTEN_PUBLIC=1`，不推荐 |
| 任意 | `http://` 域名 | 拒绝 |

对外地址是域名时，`AMBER_TRUSTED_PROXY_CIDRS` 必须填写反向代理所在的网段（同机的 Caddy 写 `127.0.0.1/32`），且只接受回环与私网网段。不填时所有请求的来源都是代理的地址，按来源 IP 的登录限速会变成对所有人生效。启动日志会打印一行 `deployment`，列出监听地址、对外地址、可信代理与本机浏览器登录功能是否启用（公网部署下该功能自动关闭）。

**准备**：服务器上安装满足 `engines` 的 Node.js 与 pnpm，按「本地开发」取得源码与 Runtime Assets，然后在 `/opt/amber` 执行 `pnpm install --frozen-lockfile`、`pnpm setup:tools --assets runtime-assets`、`pnpm build`。创建专用系统用户：

```sh
sudo useradd --system --home-dir /var/lib/amber --shell /usr/sbin/nologin amber
sudo install -d -o amber -g amber -m 0700 /var/lib/amber
```

Amber 启动时会把自己拥有的数据目录根目录权限设为 `0700`。

**Caddyfile**（`/etc/caddy/Caddyfile`）：

```caddyfile
{
	servers {
		timeouts {
			read_header 10s
			idle 2m
		}
	}
}

amber.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

`read_header` 限制读取请求头的时间。不要设置 `read_body` 与 `write`：它们限制整个上传或下载的时长，会中断大文件和实时进度推送。上传中途连续 60 秒收不到数据时，Amber 自己会中止并清理。Caddy 会丢弃客户端自带的 `X-Forwarded-For`，再写入真实来源地址，Amber 只信任来自 `AMBER_TRUSTED_PROXY_CIDRS` 的这一项。

**systemd 单元**（`/etc/systemd/system/amber.service`）：

```ini
[Unit]
Description=Amber
After=network-online.target
Wants=network-online.target

[Service]
User=amber
Group=amber
WorkingDirectory=/opt/amber
Environment=AMBER_MODE=server
Environment=AMBER_HOST=127.0.0.1
Environment=AMBER_PORT=3000
Environment=AMBER_PUBLIC_ORIGIN=https://amber.example.com
Environment=AMBER_TRUSTED_PROXY_CIDRS=127.0.0.1/32
Environment=AMBER_DATA_DIR=/var/lib/amber
Environment=AMBER_BIN_DIR=/opt/amber/.amber-tools/bin
ExecStart=/usr/bin/node /opt/amber/dist/server/server.js
Restart=on-failure
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/amber
# 私网、运营商 NAT、链路本地（含云元数据 169.254.169.254）与 IPv6 本地网段
IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 fc00::/7 fe80::/10

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now amber
```

`IPAddressDeny=` 作用于整个服务，Amber 启动的 yt-dlp、FFmpeg、Deno 子进程同样受限，作为 Amber 自身出网策略之外的第二道防线。它的边界：

- 它挡的是私网与云元数据地址；本机回环（`127.0.0.0/8`、`::1`）没有禁止，因为 Caddy 要经回环连接 Amber。所以本机回环上的其它服务不在保护范围内，不要在同一台机器的回环上运行没有鉴权的敏感服务。
- 服务器的 DNS 解析器如果是私网地址（看 `/etc/resolv.conf`；`127.0.0.53` 之类的回环地址不受影响），要加一行 `IPAddressAllow=<解析器地址>`，否则 Amber 无法解析域名。
- 要访问内网的自建模型服务时，除了在设置的「出网白名单」里添加它的地址，还要在这里加 `IPAddressAllow=<该服务的地址>`。`IPAddressAllow=` 优先于 `IPAddressDeny=`。
- 视频缓存缺省放在数据目录下的 `media`。要在「功能设置 › 存储 › 本地缓存」把它改到别的磁盘时，先建好目标文件夹并交给 `amber` 用户（`sudo install -d -o amber -g amber -m 700 /srv/amber-cache`），再在 `ReadWritePaths=` 里追加这个路径（空格分隔）并重启服务，否则 `ProtectSystem=strict` 会让 Amber 无法写入。
- 这项限制依赖内核的 cgroup BPF 支持，部分容器类 VPS 不支持。部署后验证：

```sh
# 确认配置已加载
systemctl show amber -p IPAddressDeny
# 在同样限制下访问一个私网地址与云元数据地址：应立即失败（通常提示 Operation not permitted），而不是等到超时或成功
sudo systemd-run --wait --pipe -p IPAddressDeny="10.0.0.0/8 169.254.0.0/16" curl -sS -m 5 http://10.0.0.1/ http://169.254.169.254/
```

**首个账号**：用浏览器打开 `https://amber.example.com/setup`，填入服务日志里的一次性 setup token：

```sh
sudo journalctl -u amber --no-pager | grep 'setup token'
```

token 有效 30 分钟、只能用一次；过期后重启服务会生成新的。请经正式域名打开 `/setup`：经 SSH 端口转发等其它地址打开时，提交会被拒绝。

**平台登录**：服务器上可用的方式如下。平台是否限制来自服务器 IP 的访问与 Amber 无关，部署后需要实测。

| 平台 | 服务器上可用的方式 |
|---|---|
| Bilibili | 扫码、粘贴 cookie |
| YouTube | 粘贴 cookie |
| 小红书 | 粘贴 cookie |
| 抖音 | 不需要登录 |

#### 运维

**忘记密码**：停止服务，在本机终端运行 `reset-password`（必须明确给出数据目录；服务运行时会拒绝），再启动：

```sh
sudo systemctl stop amber
sudo -u amber /usr/bin/node /opt/amber/dist/server/server.js reset-password --data-dir /var/lib/amber
sudo systemctl start amber
```

重置后所有已登录的设备都需要重新登录。

**备份与恢复**：停止服务后整目录拷贝，其中包括数据库、媒体文件与密钥目录 `secrets/`：

```sh
sudo systemctl stop amber
sudo tar -C /var/lib -czpf amber-$(date +%Y%m%d).tar.gz amber
sudo systemctl start amber
```

恢复就是停止服务、把整个目录放回原处（属主为 `amber`）、再启动。可以先把备份解压到另一个目录、以它为数据目录启动一个临时实例，确认能登录、内容完整，以此验证备份可用。

也可以在网页的「设置 → 备份与恢复」里导出备份：服务器先在数据目录的临时区生成 `.amberbackup` 文件，完成后点「下载」保存到本机；文件整份下载完成后或 1 小时后从服务器删除。这种备份与客户端的备份一样，不含密码、API Key、平台登录状态与主密钥，未加密。恢复要替换整个资料库，只能在服务器上停止服务后进行，且只接受服务端导出的备份（客户端与服务端之间迁移资料用内容包）：

```sh
sudo systemctl stop amber
sudo install -d -o amber -g amber -m 0700 /var/lib/amber-restored
sudo -u amber /usr/bin/node /opt/amber/dist/server/server.js restore apply --mode server --archive <备份文件> --data-dir /var/lib/amber-restored
sudo -u amber /usr/bin/node /opt/amber/dist/server/server.js reset-password --data-dir /var/lib/amber-restored
```

然后把 systemd 单元里的 `AMBER_DATA_DIR` 改为 `/var/lib/amber-restored`，执行 `sudo systemctl daemon-reload` 后再启动。恢复后需要重新填写 API Key、重新登录平台账号。

主密钥默认保存在 `secrets/master.key`（若改用环境变量 `AMBER_SECRET_KEY` 提供，它不在数据目录里，需要另外保管）。主密钥丢失后内容仍在，但加密保存的凭据无法读取，需要重新填写：模型服务与转录服务的 API Key、联网搜索的密钥，以及各平台的登录状态。

**升级**：停止服务，更新源码后重新执行 `pnpm install --frozen-lockfile` 与 `pnpm build`（Runtime Assets 版本变化时再执行 `pnpm setup:tools`），再启动；升级前先做一次备份。从多用户的旧版本升级时，先在 0.9.2 里删到只剩一个账号，否则新版本会拒绝启动并列出多余的账号。

**注意**：

- 同一个数据目录只能运行一个实例，数据目录应放在本地磁盘上。
- 不要给服务端配置 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 之类的出网代理环境变量。

**可选防护**：

在 Caddy 里只允许指定的来源地址访问：

```caddyfile
amber.example.com {
	@outside not remote_ip 203.0.113.0/24
	respond @outside 403
	reverse_proxy 127.0.0.1:3000
}
```

或用 fail2ban 封禁反复输错密码的来源。Amber 每次密码校验失败会在服务日志里记一条带来源 IP 的记录（不含用户名与密码）：

```ini
# /etc/fail2ban/filter.d/amber.conf
[Definition]
failregex = ^(?=.*"msg":"login_failed").*"ip":"<HOST>"

# /etc/fail2ban/jail.d/amber.conf
[amber]
enabled = true
backend = systemd
journalmatch = _SYSTEMD_UNIT=amber.service
filter = amber
port = http,https
maxretry = 10
findtime = 10m
bantime = 1h
```

## 许可证

Amber 以 [AGPL-3.0-only](LICENSE) 发布。安装包附带 `LICENSE`、`THIRD_PARTY_NOTICES.md`（第三方组件及许可证）与 `SOURCE.md`（源码获取方式）。安装包中的 FFmpeg 为 GPL 构建，其完整对应源码与第三方许可证包发布在上述 Runtime Assets Release 中，地址见 `SOURCE.md`。

## 反馈与贡献

问题与建议请提交到 [Issues](https://github.com/lifefindsitsway/Amber/issues)。较大的改动请先开 Issue 讨论，再提交 Pull Request。
