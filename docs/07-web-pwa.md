# Web 端 / PWA 使用与部署

Web 端是面向 **iPhone / iOS Safari** 的正式使用形态：不依赖 Mac 或开发者账号，直接由 BFF 托管静态页面，并可通过“添加到主屏幕”作为 PWA 使用。

## 已实现能力

- 手机优先界面：附近线路、线路搜索、线路详情、收藏、定位与城市切换、设置。
- 记住上次位置与使用状态：城市、定位坐标、收藏、上次页面、上次搜索、本地提醒、客户端凭证、常亮开关均保存在 `localStorage`；再次打开无需重新定位。
- 客户端凭证：服务端为浏览器签发随机 `clientId` 与 HMAC 签名的 Bearer token（保存在 `localStorage` 的 `chelaile.clientAuth`），写接口不再通过 URL 传递 `clientId`，日志只记录 pathname。
- 上下车提醒：
  - **系统 Web Push**：服务端每 15 秒拉取线路实时数据，满足条件后通过 VAPID + RFC 8291 加密推送；即使浏览器在后台或 PWA 被挂起，只要系统允许通知即可收到。
  - **订阅轮换**：Service Worker 在没有页面打开时收到 `pushsubscriptionchange`，会从 IndexedDB 读取客户端凭证与 VAPID 公钥，自行重新订阅并调用服务端更新提醒上的旧端点；同步失败的新订阅会暂存到 IndexedDB，在 SW 激活、下次推送或页面打开时重试。页面启动时也会同步一次当前订阅并刷新提醒列表。
  - **跨城市实时数据**：非韶关城市 H5 线路详情只返回静态站点时，协议层会回退到 App 明文 `line!timeTable.action` 合并实时车辆，服务端提醒与浏览器本地提醒都使用该回退。
  - **前台兜底**：浏览器前台时每 15 秒在本地检查一次，回到前台立即检查。
  - 仅在浏览器不支持 Web Push 或通知权限未授予（`PushFallbackError`）时退回本地前台提醒；服务端校验失败、限流或上游请求失败会直接提示错误，不会静默降级。
- PWA：
  - `manifest.webmanifest`、应用图标、独立窗口展示、主屏幕快捷方式（附近 / 搜索）。
  - Service Worker 缓存应用外壳，断网时仍可打开界面；导航请求优先走网络以获取更新；缓存版本由构建时内容哈希自动生成（`chelaile-shell-<hash>`），新 SW 完整缓存后自动 `skipWaiting` 接管（不依赖页面发送消息）并清理旧缓存。
  - 设置页支持“安装到主屏幕”提示（支持 `beforeinstallprompt` 的浏览器）。
  - 保持屏幕常亮：使用 Screen Wake Lock，仅前台生效、浏览器支持有限。

## 本地运行

要求 **Node.js >= 22**（服务端直接运行 TypeScript）。

```bash
npm install
npm run build
npm start
```

默认监听 `http://127.0.0.1:8787`，同一进程同时提供 API 和构建后的前端静态资源。开发时可分别运行：

```bash
npm run dev:server   # BFF，默认 8787
npm run dev          # Vite，默认另一个端口
```

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；局域网/反代部署可设为 `0.0.0.0` 或 `127.0.0.1` |
| `CHELAILE_DATA_DIR` | 仓库根目录 `data/` | 提醒数据与 VAPID 密钥目录 |
| `CHELAILE_LOG` | 开启 | 设为 `0` 关闭请求日志 |
| `CHELAILE_REMINDER_INTERVAL_MS` | `15000` | 服务端提醒检查间隔 |
| `VAPID_SUBJECT` | 项目 GitHub 地址 | VAPID subject，建议改成自己的 `mailto:` 或站点地址 |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | 自动生成 | 可显式注入，必须成对配置，只配置一半会启动报错；未设置时首次启动生成并保存到数据目录 |
| `CHELAILE_AUTH_SECRET` | 自动生成 | 客户端 token 的 HMAC 签名密钥（至少 16 字符）；未设置时生成并保存到 `auth-secret` |
| `CHELAILE_MAX_ACTIVE_TOTAL` | `200` | 服务端全局活跃提醒上限 |
| `CHELAILE_MAX_TOTAL_REMINDERS` | `2000` | 服务端提醒记录总数上限；超限时优先淘汰最旧的已结束/失效记录 |
| `CHELAILE_TOKEN_TTL_DAYS` | `30` | 客户端 HMAC token 有效期（天） |
| `CHELAILE_ALLOWED_ORIGINS` | 空 | 额外允许的跨域 Origin，多个用逗号分隔；默认只允许同源与本机 Vite 开发端口 |
| `CHELAILE_TRUST_PROXY` | `0` | 仅在可信反代之后设为 `1`：取 `X-Forwarded-For` 最右侧地址作为客户端 IP，并用 `X-Forwarded-Proto` 最右侧值判断请求协议；适用于单层反代在右侧追加真实来源的配置，多层反代/CDN 需按可信跳数调整，不可信来源不要开启 |
| `CHELAILE_BASE_URL` / `CHELAILE_API_BASE_URL` | 官方上游 | 一般不需要改 |

数据文件：

- `reminders.json`：活跃提醒与浏览器推送订阅；
- `vapid.json`：自动生成的 VAPID 密钥（权限 0600）；
- `auth-secret`：自动生成的客户端 token 签名密钥（权限 0600）。

请自行备份数据目录，尤其是 `vapid.json`；更换 VAPID 密钥后旧订阅会失效并在客户端重新订阅。

## 浏览器与 iOS 注意事项

- **PWA 和 Web Push 需要安全上下文**：必须使用 `https://`（或本机 `localhost`）。局域网 `http://192.168.x.x` 只能访问页面，无法启用 Service Worker 和通知。
- **iOS 需要 16.4 及以上版本**：先在 Safari 打开站点，点“分享 → 添加到主屏幕”，再从主屏幕图标打开 PWA，然后在设置页开启通知。
- **iOS 后台限制**：Web Push 依赖 iOS 系统对 PWA 的通知支持，属于系统行为，无法保证任意机型/省电模式下都实时送达。前台本地提醒只在前台生效。
- 通知权限必须由用户点击按钮触发（设置页的“开启通知 / 发送测试通知”）。
- 任何新的 iPhone 设备或清除站点数据后，需要重新开启通知并重新添加提醒。
- 定位需要浏览器授权；拒绝定位后仍可在设置页手动输入经纬度。

## VPS 部署示例

推荐结构：Nginx 终止 HTTPS → 反代到本机 `127.0.0.1:8787` 的 Node 服务。

### 1. 构建并启动服务

```bash
npm install
npm run build
PORT=8787 HOST=127.0.0.1 \
CHELAILE_DATA_DIR=/var/lib/chelaile/data \
CHELAILE_ALLOWED_ORIGINS=https://bus.example.com \
CHELAILE_TRUST_PROXY=1 \
VAPID_SUBJECT=mailto:you@example.com \
node packages/server/src/index.ts
```

使用 systemd 托管时，把以上命令写入 `ExecStart`，并确保工作目录为仓库根目录、数据目录对运行用户可写。

### 2. Nginx 反向代理

```nginx
server {
    listen 443 ssl http2;
    server_name bus.example.com;

    ssl_certificate     /etc/letsencrypt/live/bus.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/bus.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

证书可使用 Let's Encrypt / Certbot。不要把 `8787` 直接暴露到公网，也不要使用自签证书——iOS 会拒绝非受信任证书下的 Service Worker 和 Web Push。

### 3. 升级

```bash
git pull
npm install
npm run build
# 重启服务（systemd: systemctl restart chelaile）
```

### 4. 安全提醒

- 提醒、推送测试与订阅轮换接口需要 `Authorization: Bearer <token>`；首次打开页面自动调用 `POST /api/client/register` 获取服务端签发的 `clientId` 与签名 token，token 仅存于浏览器本地，服务端通过 HMAC 校验归属。
- 推送订阅端点在服务端校验：仅允许常见推送服务白名单（FCM、Mozilla、Apple、Windows WNS）的 HTTPS 443 端点，拒绝内嵌凭证与任意主机；发起推送时禁用自动重定向，避免 SSRF/请求滥用。`/api/push/test` 不再回显上游或订阅状态细节。
- 写接口按 IP 限流（创建/删除提醒 30 次/分钟、订阅刷新 20 次/分钟、测试推送 10 次/分钟、客户端注册 30 次/小时；普通读接口 240 次/分钟），每个 bucket 独立计数并返回标准 `429` 与 `Retry-After`。全局活跃提醒数量受 `CHELAILE_MAX_ACTIVE_TOTAL` 限制；每个客户端最多 10 条活跃提醒、最多保留 100 条非 active 记录，全局最多 `CHELAILE_MAX_TOTAL_REMINDERS` 条。
- 请求日志只记录 method、pathname、状态码与耗时，不包含查询串、token 或请求头；路径解码失败返回 400，不会打崩服务。`CHELAILE_TRUST_PROXY=1` 仅在明确处于可信反向代理之后时启用，且在 `X-Forwarded-For` 中只取最右侧地址、按 `X-Forwarded-Proto` 最右侧协议值校验同源，避免客户端伪造 XFF 绕过限流或伪造协议；多层代理/CDN 场景应按可信跳数调整代理头。客户端 token 带 `iat/exp` 过期校验；旧版无 `exp` 的 token 会被拒绝，升级后客户端收到 401 会自动重新注册并开启新会话。
- 提醒数据只保存线路信息与订阅端点，不保存账号信息。部署到公网仍建议在 Nginx 层增加额外限流或访问控制。

## 接口概览

- 原有接口：`/api/health`、`/api/cities`、`/api/locate`、`/api/lines`、`/api/nearby/lines`、`/api/nearby/stations`、`/api/line` 等。
- 客户端凭证：
  - `POST /api/client/register`：签发 `{ clientId, token }`；
- 提醒接口（均需 `Authorization: Bearer <token>`，归属以 token 为准）：
  - `GET /api/reminders`：列出当前客户端提醒；
  - `POST /api/reminders`：创建/更新提醒（同一城市/线路/方向/站点/类型/提前站数会去重；同规则已有提醒时会刷新归属与订阅）；
  - `DELETE /api/reminders/:id`：删除当前客户端的提醒；
  - 每个客户端最多 10 条活跃提醒，全局最多 `CHELAILE_MAX_ACTIVE_TOTAL`（默认 200）条，全局记录总数最多 `CHELAILE_MAX_TOTAL_REMINDERS`（默认 2000）条，单条最长 240 分钟。
- 推送接口：
  - `GET /api/push/vapid-public-key`：获取 VAPID 公钥；
  - `POST /api/push/refresh-subscription`（需鉴权）：更新浏览器订阅（支持 `oldEndpoint` 轮换，仅更新该客户端匹配的提醒）；
  - `POST /api/push/test`（需鉴权）：用测试通知验证订阅是否可用；失败时不回显上游/订阅状态细节。

## 验证命令

```bash
npm run build
node --test tests/reminders.test.ts
npm test
```

测试覆盖：提醒判定与输入校验、存储持久化/去重（含跨城市同线路 ID）/全局上限/状态变更落盘、重试与过期、VAPID 密钥与半配置校验、Web Push 加密发送与端点白名单/重定向防护、非韶关线路详情 App `timeTable` 回退与 `state=-5` 保留、HTTP 鉴权/token 过期/限流（独立 bucket、XFF、429）/日志脱敏/订阅轮换（仅 active 未过期）/推送测试不回显/畸形 URI 返回 400、线路详情缓存 key 区分城市与方向及覆盖保护、Service Worker 无页面时自行恢复订阅。

## 已知限制

- 后台提醒的可靠性取决于 iOS / Android 对 Web Push 的系统策略，不能替代原生 App 的常驻前台服务。
- 浏览器通知必须由用户授权；未授权时只提供前台横幅提醒。
- Service Worker 缓存版本由构建产物哈希决定；正常情况下新版本会自动接管并清理旧缓存，如遇旧缓存异常可在系统设置中清除站点数据。
- 当前 Web 端仅支持线路方向 0（与现有页面实现一致）。
- 定位精度由浏览器决定，室内或拒绝授权时提示可能不准确。

