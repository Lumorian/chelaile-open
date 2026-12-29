# Web 端 / PWA 使用与部署

Web 端是面向 **iPhone / iOS Safari** 的正式使用形态：不依赖 Mac 或开发者账号，直接由 BFF 托管静态页面，并可通过“添加到主屏幕”作为 PWA 使用。

## 已实现能力

- 手机优先界面：附近线路、线路搜索、线路详情、收藏、定位与城市切换、设置。
- 记住上次位置与使用状态：城市、定位坐标、收藏、上次页面、上次搜索、本地提醒、clientId、常亮开关均保存在 `localStorage`；再次打开无需重新定位。
- 上下车提醒：
  - **系统 Web Push**：服务端每 15 秒拉取线路实时数据，满足条件后通过 VAPID + RFC 8291 加密推送；即使浏览器在后台或 PWA 被挂起，只要系统允许通知即可收到。
  - **前台兜底**：浏览器前台时每 15 秒在本地检查一次，回到前台立即检查。
  - 推送失败或通知不可用时自动退回本地提醒横幅。
- PWA：
  - `manifest.webmanifest`、应用图标、独立窗口展示、主屏幕快捷方式（附近 / 搜索）。
  - Service Worker 缓存应用外壳，断网时仍可打开界面；导航请求优先走网络以获取更新。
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
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | 自动生成 | 可显式注入；未设置时首次启动生成并保存到数据目录 |
| `CHELAILE_BASE_URL` / `CHELAILE_API_BASE_URL` | 官方上游 | 一般不需要改 |

数据文件：

- `reminders.json`：活跃提醒与浏览器推送订阅；
- `vapid.json`：自动生成的 VAPID 密钥（权限 0600）。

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

当前提醒接口以客户端生成的 `clientId` 作为简单归属标识，适合个人自用；部署到公网时建议在 Nginx 层增加限流、访问控制或基础认证，避免被他人当作推送/代理资源滥用。提醒数据只保存线路信息与订阅端点，不保存账号信息。

## 接口概览

- 原有接口：`/api/health`、`/api/cities`、`/api/locate`、`/api/lines`、`/api/nearby/lines`、`/api/nearby/stations`、`/api/line` 等。
- 提醒接口：
  - `GET /api/reminders?clientId=...`：列出该客户端提醒；
  - `POST /api/reminders`：创建/更新提醒（同一线路/方向/站点/类型/提前站数会去重）；
  - `DELETE /api/reminders/:id?clientId=...`：删除提醒（校验 clientId）；
  - 每个客户端最多 10 条活跃提醒，单条最长 240 分钟。
- 推送接口：
  - `GET /api/push/vapid-public-key`：获取 VAPID 公钥；
  - `POST /api/push/refresh-subscription`：更新浏览器订阅（支持 `oldEndpoint` 轮换）；
  - `POST /api/push/test`：用测试通知验证订阅是否可用。

## 验证命令

```bash
npm run build
node --test tests/reminders.test.ts
npm test
```

其中 `tests/reminders.test.ts` 覆盖提醒判定、输入校验、存储持久化与去重、重试/过期、VAPID 密钥、Web Push 加密与发送状态处理。

## 已知限制

- 后台提醒的可靠性取决于 iOS / Android 对 Web Push 的系统策略，不能替代原生 App 的常驻前台服务。
- 浏览器通知必须由用户授权；未授权时只提供前台横幅提醒。
- Service Worker 缓存版本固定为 `chelaile-shell-v1`，发布更新后需要刷新页面；如遇旧缓存问题可在系统设置中清除站点数据。
- 当前 Web 端仅支持线路方向 0（与现有页面实现一致）。
- 定位精度由浏览器决定，室内或拒绝授权时提示可能不准确。

