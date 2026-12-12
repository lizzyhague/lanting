# 部署说明

[English](deployment.md) | 中文

后端的网页入口只监听 `127.0.0.1`，默认端口 `3010`。要从别的设备访问，外层用 HTTPS 反向代理或
私有网络入口，不要把 Node 监听地址直接暴露到局域网或公网。

`deploy/` 下有 systemd 与 launchd 的通用样例，里面全部是 `__占位符__`。它们只是起点，
不是线上配置：服务名、账户、路径、端口映射和网络入口由各部署环境自己管理，填好的文件
不进 Git。

## 1. 准备

- Node.js 24 或更高版本
- 一个项目根目录：新建群时，工作目录从它下面的第一层文件夹里选
- 要拉进群的 AI 的 CLI，至少安装一个：Claude Code、Codex、Grok、Pi、Cursor、Antigravity、Kimi Code、Kiro CLI、OpenCode。所选模型需要认证时，按对应 CLI 的说明登录。
  Pi 还要用它自己的包管理命令安装权限扩展 `pi-minimal-permission-system`，lanting 才能把工具确认接到网页审批。
  Cursor 用 Cursor Agent CLI，按 Cursor 官方说明安装后运行 `cursor-agent login` 登录；
  lanting 不切换 Cursor 的模型，用的是 Cursor 当前的默认模型。
  Antigravity 用 Google 官方的 Antigravity ACP Server（`agy_acp_server.par`），按官方说明安装；
  它没有单独的登录命令，登录方法见第 7 节。lanting 可以切换 Antigravity 的模型和思考强度，并显示上下文用量与 Gemini 额度。
  ACP Server 只在打开会话后才返回模型列表和 `/usage` 额度报告，所以 lanting 会保活一个常驻 ACP Server 进程，
  复用一个空的 Antigravity 会话（其 id 存在 `DATA_DIR/agents/antigravity/` 下），用于模型列表和额度查询。
  lanting 不支持压缩 Antigravity 的上下文，永久删除群时也不删除 Antigravity 自己保存的会话。
  使用 Kimi Code 需要 Git 和支持 Kimi Agent Protocol（KAP）1.0.0 的 CLI。用运行 lanting 的账户执行
  `kimi login`。首次使用（包括查询模型）时，lanting 在本机回环地址的随机端口启动自己的 `kimi web`
  服务，各群共用服务、会话独立，后端退出时关闭。直连和代理都用到时才会开两个进程。
  新会话把群聊规则追加到 Kimi 的系统提示词中。工作目录需要可写，规则以明文保存在
  `.kimi-code/agents/lanting-*.md`，相同内容复用同一文件，删群后文件仍保留。
  在 Git 仓库中，lanting 会把本地忽略规则写入 `info/exclude`，不修改 `.gitignore`。
  支持切换模型和思考强度、手动压缩上下文，以及永久删群时删除原生会话。用量栏显示当前会话的上下文占用、
  会员的 5 小时和月总额度剩余百分比，以及 Kimi 提供的重置时间。额度查询失败时仍显示已有的上下文用量。
  旧 ACP 会话不迁移，请新建群使用 KAP。
  Kiro CLI 按[官方安装说明](https://kiro.dev/docs/getting-started/installation/)安装，
  并用运行 lanting 的同一个账户执行 `kiro-cli login`。lanting 通过
  `kiro-cli acp --agent-engine v3` 启动，只支持 v3 引擎，固定使用 Default（`vibe`）模式。
  它沿用 CLI 的登录状态，照常读取账户的 `~/.kiro` 配置及项目配置。
  支持模型和推理强度选择、工具审批、上下文与账号额度用量及原生会话删除，不支持手动压缩上下文。
  lanting 会保活一个常驻 Kiro ACP 进程用于查询账号额度。
  lanting 每个会话都会关闭内容共享；也可以选择执行
  `kiro-cli settings codeWhisperer.shareCodeWhispererContentWithAWS false`，
  为其他 CLI 会话关闭内容共享。这个设置名来自 `kiro-cli settings list --all`。
  OpenCode 使用 `opencode acp`；它自己的权限配置决定哪些操作需要审批。lanting 支持模型、思考档位、上下文用量和原生会话删除，暂不支持压缩。每轮结束后关闭进程，尚未完成的后台子代理会停止。
- 一个至少 32 字符的随机登录令牌
- 要上传附件和交付文件的话：同一个系统账户下运行的 [ai-remote-upload](https://github.com/lizzyhague/ai-remote-upload)，
  版本要认得调用方 `lanting`，并支持按 ID 取回附件字节。不装也能用，只是不能上传附件和交付文件

## 2. 装代码和配置

```bash
npm ci
cp deploy/lanting.env.example .env
cp config.example.json config.json
chmod 600 .env config.json
```

编辑 `.env`，至少设置登录令牌。可用的环境变量：

| 变量 | 作用 |
| --- | --- |
| `ACCESS_TOKEN` | 浏览器登录凭据，至少 32 字符 |
| `PORT` | 监听端口，默认 `3010` |
| `CONFIG_PATH` | JSON 配置路径，默认 `./config.json` |
| `DATA_DIR` | 群、群聊记录、设置以及各 CLI 接入保存的状态的存放目录，默认 `./data` |
| `AI_REMOTE_UPLOAD_SOCKET` | ai-remote-upload 的 Unix socket，默认 `~/.local/share/ai-remote/upload.sock` |
| `AI_REMOTE_UPLOAD_ROOT` | ai-remote-upload 的存储目录；用于推导默认传给 Antigravity 的 `blobs` 目录，默认 `${XDG_DATA_HOME:-~/.local/share}/ai-remote/uploads` |
| `LANTING_EXPORT_SOCKET` | 本机对话只读导出 socket，默认 `${XDG_DATA_HOME:-~/.local/share}/ai-remote/lanting-export.sock`；设为 `off` 关闭监听 |
| `WS_COMPRESSION` | WebSocket 压缩，默认开启；`1`/`true`/`on` 开启，`0`/`false`/`off` 关闭；其他值会阻止启动 |
| `ALLOWED_ORIGINS` | 额外允许的浏览器 Origin，逗号分隔 |
| `FRAME_ANCESTORS` | 允许嵌入 lanting 的精确 HTTP(S) 来源，逗号分隔；未设置或为空时禁止嵌入。不接受路径、凭据、通配符或 CSP 关键字。非法值阻止启动。修改后需重启服务。 |

需要嵌入可信外壳时，在部署本地设置例如 `FRAME_ANCESTORS=https://shell.example.com:9443`。
只填写来源，末尾也不带斜杠；多个来源用逗号分隔，分隔处可留空格。主机名和默认端口会规范化，重复来源会去重。
这项设置仅改变静态页面 CSP 的 `frame-ancestors`；登录、API、WebSocket 的 Origin 校验与 `/raw`、`/deliveries/...` 沙箱保持原样。
仅允许自己信任和控制的外壳来源，这些来源上的页面将能嵌入已登录界面。真实部署值不进 Git。

群聊首屏加载最近 40 条记录，每页历史采用 512 KiB 软预算，单条超大记录仍完整保留；更早记录按需加载。完整存储记录和导出不受影响。连接每 30 秒探测一次，容忍连续三次探针未响应；切回前台时探测静默连接，并按需立即重连。

`config.json` 提供项目根目录和各 AI 的 CLI 路径：

```json
{
  "projectRoot": "/absolute/path/to/projects",
  "agents": {
    "claude": { "executable": "/absolute/path/to/claude" },
    "codex": { "executable": "/absolute/path/to/codex" },
    "grok": { "executable": "/absolute/path/to/grok" },
    "pi": { "executable": "/absolute/path/to/pi" },
    "cursor": { "executable": "/absolute/path/to/cursor-agent" },
    "antigravity": { "executable": "/absolute/path/to/agy_acp_server.par" },
    "kimi": { "executable": "/absolute/path/to/kimi" },
    "kiro": { "executable": "/absolute/path/to/kiro-cli" },
    "opencode": { "executable": "/absolute/path/to/opencode" }
  }
}
```

`agents` 只决定这台机器能用哪几种 CLI，没写的种类在设置页里显示为不可选。路径可以用
`~/` 开头。

对于 `antigravity`，lanting 会在每次群聊会话新建和恢复时自动把 `projectRoot`、`~/preview`
和 ai-remote-upload 的 `blobs` 目录作为额外工作目录传给 ACP Server，使内置文件工具能读取附件、
写预览以及跨项目读写。若还要放行其他目录，可在 `agents.antigravity` 下加可选数组
`additionalDirectories`，填入已存在的目录路径（可用 `~/` 开头，不能填系统根目录 `/`）。

群里有哪些 AI，在页面的设置里管理：每个 AI 选一种 CLI 和一个主色，同一种 CLI 可以给
多个 AI 用。第一次启动时，会按 `config.json` 里已配置的 CLI 各生成一个 AI；之后不再
自动添加。

`.env`、`config.json` 和 `data/` 都是本机数据，不提交。

### 对话只读导出

lanting 通过独立的 Unix socket HTTP 接口，为本机同一系统账户下的工具提供只读出口。
socket 目录权限为 `0700`，socket 权限为 `0600`，通过文件系统权限控制访问。
这些路由与浏览器使用的 HTTP、WebSocket 入口分开。

导出监听默认启动，但对话策略默认禁止；没有导出设置的旧数据也按禁止处理。在设置的
**对话导出**标签中，可选择总默认的「允许／禁止」，并为每个当前项目目录选择
「跟随默认／允许／禁止」。在群内 **+ → 对话导出**中，可选择「跟随目录／允许／禁止」。
单群的显式选择优先于目录规则，目录规则优先于总默认。切换总默认时，目录上显式设置的
允许或禁止保持不变。归档群在策略允许时仍可导出；回收站和永久删除中的群排除。

目录规则使用真实目录相对于项目根目录的路径：指向同一目录的符号链接共用一条规则，
指向深层子目录的链接会显示为 `beta/nested` 这样的路径。

接口提供：

- `GET /v1/groups`：当前允许导出的群及元信息，包含最后一条聊天消息的序号和时间；
- `GET /v1/groups/:groupId/messages?afterSeq=0&limit=200`：增量用户发言和 AI 回复，
  带完成／中断／失败状态，过滤群内系统通知；
- `GET` 或 `HEAD /v1/groups/:groupId/attachments/:attachmentId`：通过 ai-remote-upload
  按需读取附件。附件元数据同时提供本机存储 `path`（供同账户本机工具按需读取）与相对于这个
  socket 接口的 `contentPath`；经接口读取时检查当前群策略和生命周期。

`LANTING_EXPORT_SOCKET` 可覆盖 socket 路径，支持展开 `~`。未指定时，优先使用非空的
`XDG_DATA_HOME`，否则使用 `~/.local/share`。设为 `LANTING_EXPORT_SOCKET=off` 可关闭监听。
同一账户运行多个实例时，要分别设置不同的 socket 路径，或关闭其他实例的导出监听。
修改这个环境变量后需重启。

socket 所在目录不存在时，lanting 会以 `0700` 创建；目录已存在时不会修改其权限。
已有目录必须是真实目录（不能是符号链接），归当前运行账号所有，且未向同组或其他用户
开放任何权限，否则 lanting 拒绝启动。自定义 socket 路径应放在私有子目录中，不要直接
放进 `/tmp` 等共用目录。

## 3. 先前台跑一次

应用本身不读 `.env`，交互式测试时要先把变量导进环境：

```bash
set -a
. ./.env
set +a
npm start
```

就绪后健康检查应返回 `{"status":"ok"}`：

```bash
curl --fail --silent --show-error http://127.0.0.1:3010/healthz
```

改过 `PORT` 就换成实际端口。

## 4. 常驻运行

Linux 用 systemd，macOS 用 launchd。不管哪种进程管理器，都要明确设置：

- 工作目录为仓库根目录；
- `HOME`、完整 `PATH` 和上面那些环境变量；
- 启动命令是 Node.js 直接运行 `src/server/main.ts`；
- 异常退出后的重启策略；
- 给 `SIGTERM` 留足正常停止的时间（样例为 15 秒）。

### Linux / systemd

以 `deploy/lanting.service.example` 为起点，把 `__RUN_USER__`、`__RUN_GROUP__`、
`__APP_DIR__`、`__RUN_HOME__`、`__RUNTIME_PATH__`、`__ENV_FILE__` 和 `__NODE_BIN__`
换成本机实际值，再装进 systemd 单元目录。`__RUNTIME_PATH__` 要写完整，服务环境不会
继承交互式 shell 的 `PATH`。

### macOS / launchd

以 `deploy/launchd/lanting.plist.example` 为起点。它是系统级 LaunchDaemon，但通过
`UserName` / `GroupName` 以普通服务用户运行，不用 root。除上面那几个占位符外，还要
换掉 `__LANTING_SERVICE_LABEL__` 和 `__LOG_DIR__`。`ProgramArguments` 里的 Node 路径和
源码入口都必须是绝对路径。

## 5. 更新

Node 直接运行 `.ts`，没有构建步骤。更新代码后重启服务即可生效，再刷新页面。

服务器在提供页面时自动生成带版本地址的脚本和样式，保存在 `public/.web-assets/`。
运行账户必须能写这个目录；它已被 Git 忽略。新增前端文件要登记到
`src/server/http-server.ts` 的静态文件白名单，并重启后端。

## 6. 新增 CLI

部署后再装了新的 CLI，先在本机装好并登录，然后在 `config.json` 的 `agents` 里补上它的
路径，例如：

```json
"codex": { "executable": "/absolute/path/to/codex" }
```

`config.json` 只在启动时读一次，改完要重启 lanting。重启后，这种 CLI 在设置页的下拉里
变为可选，再到设置里添加 AI 或给已有的 AI 选上它。

从 `config.json` 去掉某种 CLI 并重启后，用它的 AI 在设置里显示为不完整，不能拉进新群；
已有的群里点到它时，会在群里如实报错。

## 7. Antigravity ACP Server 的登录

ACP Server 用运行账户主目录下的登录状态，lanting 自己不发起登录，也不读取凭据。部署前先在
服务器上，用运行 lanting 的同一个系统账户登录一次。

ACP Server 没有单独的登录命令，要由一个 ACP 客户端来触发：

1. Linux 上启动 `agy_acp_server.par --uid=`（不带此参数时它会尝试切换用户组，可能直接退出）；
   macOS 上启动 `agy_acp_server.par`，不带此参数。
   它从 stdin 读、往 stdout 写 JSON-RPC 2.0，一行一条消息。
2. 发 `initialize`，再发 `authenticate`，`methodId` 为 `oauth-personal`（个人 Google 账号）。
3. 授权地址打印在 stderr，形如 `Open the following link to authenticate the ACP server: <地址>`。
   进程要一直开着，直到授权完成；超过约 5 分钟没完成，这次登录作废。

授权完成后，浏览器会跳回服务器上的 `127.0.0.1:<回调端口>`。回调端口每次随机，以授权地址里
`redirect_uri` 的端口为准。两种完成方式：

- 在服务器本机的浏览器里打开授权地址（比如通过远程桌面）；
- 服务器没有图形界面时，在另一台电脑上用 SSH 本地端口转发，把那台电脑的
  `127.0.0.1:<回调端口>` 转到服务器的同一端口，例如
  `ssh -L <回调端口>:127.0.0.1:<回调端口> user@server`，再在那台电脑的浏览器里打开授权地址。

登录失效、Server 又不能自己续期时，Antigravity 在群里的发言会失败，原因写着需要重新登录。
照上面的步骤重新登录即可，不用重启 lanting。

## 8. 已知限制

### Ubuntu 上 Codex 的沙盒档位

这是 Codex 的 Linux 沙盒与主机系统的限制，不是 lanting 的问题：不经过 lanting 直接运行
Codex 也一样。lanting 只把选中的权限交给 Codex，自己不另加沙盒。

在 AppArmor 限制非特权用户命名空间的 Ubuntu 上（`kernel.apparmor_restrict_unprivileged_userns = 1`），
Codex 的沙盒可能无法启动。此时选 **只读** 或 **自动（可修改项目）**，所有命令在执行前就失败，
只读命令也一样，报错类似：

```text
bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
```

**完全访问** 不使用沙盒，不受影响。

可行的解决方案（本项目未验证）：Codex [沙盒文档](https://learn.chatgpt.com/codex/sandboxing)
的 Linux 前置条件里写了做法：安装发行版的 `bubblewrap` 软件包；在 Ubuntu 24.04 上再加载
`bwrap-userns-restrict` 这条 AppArmor 规则。这些步骤会改动整机的安全设置，需要 root 权限。
请以 Codex 文档的当前版本为准，不要照抄这里。

不要写 AppArmor 规则去放行 Codex 自带的 `bwrap`：它放在用户账户可写的目录里，这样的规则
实际上等于给以该账户运行的所有程序解除了限制。
