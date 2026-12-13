# mac-remote

用手机网页控制这台 Mac（Orbit）并使用它的终端（[remote-term](remote-term/README.md)）；经 Azure 中继连接，Mac 不开放任何端口。

```
手机浏览器 ──HTTPS/SSE──▶ nginx(TLS) ──▶ relay (零 Express Node, 127.0.0.1:3030)      [Azure]
                                              ▲ WSS 出站直连（绕过系统代理）
MacRemote.app（纯 AppKit + 原生 Swift OrbitCore）──▶ CoreAudio/CoreWLAN/DDC/AppKit    [Mac]
  └─ posix_spawn(disclaim) ──▶ RemoteTerm.app（独立 TCC 身份）──▶ node agent ──▶ zsh
```

- **单原生进程 Orbit**：`MacRemote.app` 内置 `OrbitCore.swift`，直接调用 CoreAudio、CoreWLAN、SystemConfiguration、IOKit、CoreBrightness、DisplayServices、IOAVService(DDC) 与 AppKit，零 Node.js 进程、零 `macctl` 子进程、事件驱动 + SSE 实时推送。
- **白名单在 Mac 上执行**：所有能力都在 `shared/actions.js` 与 `OrbitCore` 白名单内，没有任意命令入口，**没有关机/重启/睡眠**（`test/power.test.js` 强校验）。
- **零 Express 中继**：`shared/relay-core.js` 提供共享零依赖 `node:http` 核心与内存静态缓存，与 `remote-term/relay` 共用核心但保持双进程独立部署。

## 目录

| 路径 | 作用 |
|---|---|
| `shared/actions.js` | Orbit 动作目录与参数校验 |
| `shared/relay-core.js` | 两套 Relay 共用的零依赖 HTTP/静态缓存/会话/限流/审计/WS 鉴权内核 |
| `launcher/OrbitCore.swift` | 原生 Swift Orbit Agent（控制、策略、DDC、OpenClaw、审计、直连 WSS、`--cli`/`--setup`/`--selftest`） |
| `launcher/MacRemote.swift` | 纯 AppKit 菜单栏壳与状态窗 + 外部 `RemoteTerm.app` 权限隔离拉起器 |
| `relay/` | Orbit Azure 中继（scrypt + TOTP + SSE + 转发）；`deploy/` 含 systemd/nginx 模板 |
| `remote-term/` | 手机终端（term.dkz12345.com），见 [remote-term/README.md](remote-term/README.md) |
| `web/` | 中性登录页（`public/`）与 SSE 实时控制面板（`app/`） |
| `scripts/` | `preview.js`（本机 UI 预览）、`smoke-relay.js`（端到端冒烟测试） |

## 开发与构建

```bash
npm run setup                                            # 安装 relay 最小依赖（仅 ws）
npm test                                                 # 全量 Orbit 测试（含 Swift --selftest、SSE、电源禁令）
npm --prefix remote-term test                            # 全量 remote-term 测试
bash launcher/build.sh                                   # 编译签名安装 ~/Applications/MacRemote.app 与 RemoteTerm.app（--check 只编不装）
~/Applications/MacRemote.app/Contents/MacOS/MacRemote --setup wss://control.dkz12345.com/agent
~/Applications/MacRemote.app/Contents/MacOS/MacRemote --cli state.get
```

## 部署：control.dkz12345.com

```bash
rsync -az --delete --exclude node_modules --exclude data --exclude .env -e "ssh -i <私钥>" relay web shared leo@20.48.14.96:/opt/apps/mac-remote-relay/
ssh -i <私钥> leo@20.48.14.96 'cd /opt/apps/mac-remote-relay/relay && npm ci --omit=dev && sudo systemctl restart mac-remote-relay'
```
