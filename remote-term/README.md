# remote-term

在 iPhone 上使用这台 Mac 的终端：面容 ID 通行密钥登录、端到端加密、持久 PTY 会话。

```
手机 PWA ──HTTPS/WSS──▶ nginx(TLS) ──▶ relay (零 Express Node, 127.0.0.1:3040)      [Azure]
                                           ▲ 仅转发密文
MacRemote.app ▶ RemoteTerm.app (独立 TCC) ─▶ node agent (同步 AES-GCM + 3ms 合并) ─▶ zsh [Mac]
```

- **零重型认证/推送依赖**：内置 `shared/webauthn.js`（兼容现有 `credentials.json` CBOR COSE 公钥）与 RFC 8291/8292 原生 Web Push，彻底移除 Express、`@simplewebauthn/server` 与 `web-push`。
- **端到端加密与权限隔离**：Node 端使用同步 `node:crypto` AES-256-GCM（与浏览器 WebCrypto 字节互通）+ 3ms 输出合并；Mac 端经 `responsibility_spawnattrs_setdisclaim` 独立以 `dev.remote-term.launcher` 身份运行。

## 开发与部署

```bash
npm run setup                                # 安装最小依赖并复制 xterm 到 web/app/vendor
npm test                                     # 全量测试（加密、零依赖 WebAuthn、WebPush、PTY、端到端）
node agent/setup.js wss://term.dkz12345.com/agent
```

部署到 Azure（`/opt/apps/remote-term-relay`，端口 `127.0.0.1:3040`）：

```bash
npm run vendor
rsync -az --delete --exclude node_modules --exclude data --exclude .env --exclude relay-core.js -e "ssh -i <私钥>" relay shared web leo@20.48.14.96:/opt/apps/remote-term-relay/
rsync -az -e "ssh -i <私钥>" ../shared/relay-core.js leo@20.48.14.96:/opt/apps/remote-term-relay/relay/relay-core.js
ssh -i <私钥> leo@20.48.14.96 'cd /opt/apps/remote-term-relay/relay && npm ci --omit=dev && sudo systemctl restart remote-term-relay'
```
