# Web 端 / PWA 使用与部署

Web 端是面向 **iPhone / iOS Safari** 的正式使用形态：不依赖 Mac 或开发者账号，直接由 BFF 托管静态页面，并可通过“添加到主屏幕”作为 PWA 使用。

## 已实现能力

- 手机优先界面：附近线路、线路搜索、线路详情、收藏、定位与城市切换、设置。
- 记住上次位置与使用状态：城市、定位坐标、收藏、上次页面、上次搜索、本地提醒、客户端凭证、常亮开关均保存在 `localStorage`；再次打开无需重新定位。
- 客户端凭证：服务端为浏览器签发随机 `clientId` 与 HMAC 签名的 Bearer token（保存在 `localStorage` 的 `chelaile.clientAuth`），写接口不再通过 URL 传递 `clientId`，日志只记录 pathname。
- 上下车提醒：
  - **系统 Web Push**：服务端每 15 秒拉取线路实时数据，满足条件后通过 VAPID + RFC 8291 加密推送；即使浏览器在后台或 PWA 被挂起，只要系统允许通知即可收到。
  - **轮询与并发**上限分别为 8 条线路查询和 8 条推送。相同查询合并，跨轮共用并发额度。下一轮跳过仍在排队或查询的线路，其他线路继续检查，到期的推送照常重试。排队或发送中的推送也不会阻塞下一轮查询。重设同一提醒后，已排队的旧规则、旧查询结果和错误都会被丢弃。
  - **投递重试**使用触发时保存的时间和原消息。服务端先将事件写入磁盘，再排队投递，收到结果后立即保存，不等待其他线路完成查询。投递前写入失败时暂缓发送。投递结果写入失败时，即使已无活跃提醒，下一轮仍会补写。如果推送已被接受、结果尚未写入时进程崩溃，重启后仍可能重复投递。正常退出时等待在途投递和写入完成。网络异常、503 等暂时性失败沿用 60 秒冷却，重试原消息，即使车辆已经过站也不再查询下一班车。投递窗口从触发起算 2 分钟，受提醒有效期限制。超窗或收到永久性拒绝时标为投递失败，取消或过期后停止投递。
  - **订阅轮换**：Service Worker 在没有页面打开时收到 `pushsubscriptionchange`，会从 IndexedDB 读取客户端凭证与 VAPID 公钥，自行重新订阅并调用服务端更新提醒上的旧端点。页面每次取得订阅时也会在覆盖本地缓存前比较端点和两项密钥；即使浏览器没有派发轮换事件，发现变化也会登记旧端点并迁移现有提醒，同步失败时保留待同步任务。如果发送期间订阅端点或密钥已变更，旧请求的失败不会让新订阅失效，下一轮即可向新订阅重试原消息。同步遇到 401 时会在 SW 内调用 `/api/client/refresh` 换取同 `clientId` 的新 token 后重试一次，后续退避重试沿用刷新后的 token，并优先复用 IndexedDB 中已被其他上下文更新的 token，避免重复刷新；刷新后仍 401 则停止循环，交由页面恢复。token 无法刷新时不会反复退避重试，而是把新订阅暂存到 IndexedDB，在下次 push 事件、SW 再次收到 `pushsubscriptionchange` 或页面下次打开直接同步当前订阅时重试。连续轮换会合并旧端点，只向服务端同步最新订阅。页面启动时也会同步一次当前订阅并刷新提醒列表。页面与 SW 通过 IndexedDB 共享递增的订阅版本号，服务端按客户端记录最新版本，即使轮换时没有活跃提醒，随后迟到的创建请求也会采用已确认的新订阅。如果页面先用新订阅创建了其他提醒，迟到的 SW 轮换仍会把匹配旧端点的活跃提醒迁移到已确认的最新版本。页面启动同步若晚于创建请求到达，且端点和两项密钥均与已确认的订阅一致，也会按最新版本迁移该客户端的活跃提醒。SW 只接受端点和两项密钥匹配且版本不低于待同步记录的页面确认。
  - **跨城市实时数据**：非韶关城市 H5 线路详情只返回静态站点时，协议层会回退到 App 明文 `line!timeTable.action` 合并实时车辆，服务端提醒与浏览器本地提醒都使用该回退。
  - **前台兜底**在浏览器可见时每 15 秒检查一次，回到前台立即检查。跨轮最多并发 4 个不同查询，相同参数共用一次请求。线路详情查询通过 `maxAgeMs` 指定可接受的快照年龄，服务端按请求发起时间判断，排除同组提醒最近一次创建或重设之前的缓存和在途查询。下一轮还要求快照晚于上一轮检查完成的时间，避免连续两轮使用同一份车辆数据。未读横幅随本地提醒保存，刷新后按触发顺序恢复。手动关闭、点击查看或页面累计可见 15 秒后展示下一条，隐藏期间暂停计时。刷新后当前横幅重新计时。
  - **多标签页同步**会在同源页面间共享本地提醒和横幅的已读状态。写入前按提醒 ID、规则版本、状态和有效期核对最新记录。其他页面的检查时间或网络错误不会使有效的到站结果失效。支持 Web Locks 的浏览器还会串行处理各页面的写入。查询期间取消、过期或升级为推送的本地提醒不会再弹出。浏览器禁用本地存储或存储已满时，只能在本页内存中保存新状态。
  - **本地提醒升级**会先把服务端签发的升级 ID 写入对应版本的本地提醒。若无法保存，页面会停止升级。创建响应丢失后，刷新列表可以按 ID 确认结果。任一标签页都可以撤销在途或已提交的升级。页面收到服务端确认后才提示取消成功。普通本地提醒仍可离线取消。到站时若升级仍在提交，前台先按升级 ID 询问服务端由哪一端投递：服务端已创建记录则刷新列表并交由后台投递，未创建则作废升级授权并由前台本地兜底投递一次；无法联系服务端时仍保留本地兜底。
  - **规则版本与跨页重设**：服务端为每条需求保留单调递增的规则版本，历史记录（含已触发/过期的行）仍在保留期内时不会回收对应版本，次日重建同一规则不会因版本回到 0 而 409。页面完整刷新列表时以服务端返回的规则版本为准，清除服务端已回收的旧版本，并丢弃确认期间已被新写入或刷新取代的过时响应。点击重设时保留当时看到的目标 ID 和版本：刷新后若原提醒已被删除、替换或版本变更，终止本次操作并提示重新确认，不会再悄悄变成新建。
  - **更换 VAPID 密钥**时，页面先把旧订阅端点写入 IndexedDB，再退订。如果申请新订阅失败，下次重试会继续迁移旧提醒。只有取得新订阅后才发送同步请求，成功后再清理对应的待同步记录。
  - **演示模式**在首次渲染前读取保存的开关，附近页和恢复的线路页都直接使用样例数据。演示提醒单独保存在 `chelaile.demoReminders`，只用样例车辆判断并展示应用内横幅。开启演示时暂停真实线路的本地检查，关闭后恢复，提醒有效期照常计算。服务端已设置的推送不受影响。旧版中线路 ID 以 `demo-` 开头的本地提醒会迁移到演示列表。
  - 首次安装 Service Worker 失败或等待激活超过 10 秒时会提示错误，可重新点击设置提醒。仅在浏览器不支持 Web Push 或通知权限未授予（`PushFallbackError`）时退回本地前台提醒；服务端校验失败、限流或上游请求失败会直接提示错误，不会静默降级。
- PWA：
  - `manifest.webmanifest`、应用图标、独立窗口展示、主屏幕快捷方式（附近 / 搜索）。
  - Service Worker 缓存应用外壳，断网时仍可打开界面；导航请求优先走网络以获取更新；缓存版本由构建时内容哈希自动生成（`chelaile-shell-<hash>`），新 SW 完整缓存后自动 `skipWaiting` 接管（不依赖页面发送消息）；激活阶段不等待网络重试，仅在确认新应用壳存在时清理旧缓存，缺少 `index.html` 时也不会导致激活失败。缺失的带扩展名静态资源直接返回 404，只有无扩展名的前端路由才回退到 `index.html`。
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
| `CHELAILE_TRUST_PROXY` | `0` | 仅在可信反代之后启用：`1` 或布尔开启等价于 1 跳，数字 `1..16` 表示从 `X-Forwarded-For` 右侧数第 N 项为真实客户端 IP（`X-Forwarded-Proto` 仍取最右可信值）；单层 Nginx 用 `1`，多层代理/CDN 按可信层数设置；不可信来源不要开启 |
| `CHELAILE_BASE_URL` / `CHELAILE_API_BASE_URL` | 官方上游 | 一般不需要改 |

数据文件：

- `reminders.json` 保存提醒记录与浏览器推送订阅。创建、重设、删除和订阅轮换在文件原子替换成功后才对读取与轮询生效。每个客户端另存一份最新的带版本订阅快照，按 24 小时清理，快照总数上限与 `CHELAILE_MAX_TOTAL_REMINDERS` 相同，超限时淘汰最早更新的快照。旧版文件可继续读取。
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

- 提醒、推送测试与订阅轮换接口需要 `Authorization: Bearer <token>`；首次打开页面自动调用 `POST /api/client/register` 获取服务端签发的 `clientId` 与签名 token，token 仅存于浏览器本地，服务端通过 HMAC 校验归属。token 过期时客户端优先带原 token 调用 `POST /api/client/refresh` 换取同 `clientId` 的新 token（允许 180 天内过期的旧 token 刷新）。支持 Web Locks 且可使用共享存储时，同源页面会串行注册和刷新，获得锁后复用其他页面已写入的凭证。缺少 Web Locks 时仅合并本页的并发请求。只有刷新接口明确返回 401/403（凭证失效）才清除本地凭证并重新注册，遇到 429、5xx、超时或网络异常会保留原凭证，避免丢失原 `clientId` 下的提醒归属。
- 推送订阅端点在服务端校验：仅允许常见推送服务白名单（FCM、Mozilla、Apple、Windows WNS）的 HTTPS 443 端点，拒绝内嵌凭证与任意主机；发起推送时禁用自动重定向，避免 SSRF/请求滥用。`/api/push/test` 不再回显上游或订阅状态细节。
- 写接口按 IP 限流（创建/删除提醒 30 次/分钟、token 刷新与订阅刷新共用 20 次/分钟、测试推送 10 次/分钟、客户端注册 30 次/小时；普通读接口 240 次/分钟），每个 bucket 独立计数并返回标准 `429` 与 `Retry-After`；其中 token 刷新接口也需要 `Authorization: Bearer <token>`，并与订阅刷新共用同一个 20 次/分钟的 `refresh` 桶，不是单独计数。`Retry-After` 按对应 bucket 的窗口或最早释放名额的时间计算（例如注册桶接近 1 小时）。限流器内存 key 数有上限（默认 10000），达到上限且无法清理过期 key 时对新 key fail-closed 返回 429，不淘汰仍在活跃窗口内的桶，避免大量伪造 IP 挤掉正常用户的限流记录；满载时的全表过期清理按时间节流，最多约每秒一次，避免 CPU 放大。全局活跃提醒数量受 `CHELAILE_MAX_ACTIVE_TOTAL` 限制；每个客户端最多 10 条活跃提醒、最多保留 100 条非 active 记录，全局最多 `CHELAILE_MAX_TOTAL_REMINDERS` 条。
- 请求日志只记录 method、pathname、状态码与耗时，不包含查询串、token 或请求头。上游 HTTP 错误统一返回 502，异常日志中的上游信息仅包含路径和状态码。路径解码失败返回 400，不会打崩服务。`CHELAILE_TRUST_PROXY` 仅在明确处于可信反向代理之后时启用：配置为数字 N 时从 `X-Forwarded-For` 右侧数第 N 项取真实客户端 IP（右侧 N 项由可信代理追加，左侧项可被伪造），并按 `X-Forwarded-Proto` 最右侧协议值校验同源；单层代理设为 `1`，多层代理/CDN 按可信层数调整，避免误伤用户或让客户端伪造 XFF 绕过限流。客户端 token 带 `iat/exp` 过期校验；旧版无 `exp` 的 token 会被拒绝。收到 401 时客户端先通过 `/api/client/refresh` 刷新 token（保留 `clientId`）；只有刷新接口明确返回 401/403 才清理本地凭证并重新注册。瞬时限流或服务/网络异常不会清掉凭证。
- 提醒数据只保存线路信息与订阅端点，不保存账号信息。部署到公网仍建议在 Nginx 层增加额外限流或访问控制。

## 接口概览

- 原有接口：`/api/health`、`/api/cities`、`/api/locate`、`/api/lines`、`/api/nearby/lines`、`/api/nearby/stations`、`/api/line` 等。
- 客户端凭证：
  - `POST /api/client/register`：签发 `{ clientId, token }`；
  - `POST /api/client/refresh`：从合法（含 180 天内过期）的 `Authorization: Bearer` 旧 token 换取同 `clientId` 的新 token；
- 提醒接口（均需 `Authorization: Bearer <token>`，归属以 token 为准）：
  - `GET /api/reminders`：列出当前客户端提醒，并返回该客户端所有规则的当前版本（含已删除/POST 墓碑）；有历史记录引用时保留对应版本；
  - `POST /api/reminder-upgrades` 为当前客户端签发一次性 `upgradeId`。未提交的 ID 在 2 分钟后或服务重启时失效，每个客户端最多保留 10 个，全局上限与 `CHELAILE_MAX_TOTAL_REMINDERS` 相同。
  - `POST /api/reminder-upgrades/:upgradeId/claim`：前台投递前按升级 ID 裁决归属，服务端已创建对应提醒时返回 `{ server: true }` 并保留记录；否则作废未使用的升级授权并返回 `{ server: false }`，此后迟到的创建只能得到 `409`。
  - `POST /api/reminders` 按城市、线路、方向、站序、类型和提前站数去重。重设已有后台提醒时传入原记录的 `expectedId` 与读取列表得到的 `expectedRuleVersion`，升级本地提醒时附带 `upgradeId`。若原记录已删除、已失效或不再匹配，规则版本已变化，或升级 ID 已撤销，服务端返回 `409`，页面刷新列表。重复提交同一升级 ID 只返回仍有效的原记录。两个字段都省略时沿用创建或更新行为。
  - `DELETE /api/reminder-upgrades/:upgradeId` 撤销在途的升级，或删除已落盘的对应提醒。重复撤销不会影响后来重设的提醒。升级的申请和撤销与创建、删除提醒共用写入限流。
  - `DELETE /api/reminders/:id`：删除当前客户端的提醒；
  - 每个客户端最多 10 条活跃提醒，全局最多 `CHELAILE_MAX_ACTIVE_TOTAL`（默认 200）条，全局记录总数最多 `CHELAILE_MAX_TOTAL_REMINDERS`（默认 2000）条，单条最长 240 分钟。
- 推送接口：
  - `GET /api/push/vapid-public-key`：获取 VAPID 公钥；
  - `POST /api/push/refresh-subscription`（需鉴权）：更新浏览器订阅（`oldEndpoint` 可限定旧端点，`subscription.version` 为正安全整数，服务端仅使用已确认的最新版本迁移提醒，旧版本和无版本请求不能回滚订阅）；
  - `POST /api/push/test`（需鉴权）：用测试通知验证订阅是否可用；失败时不回显上游/订阅状态细节。

## 验证命令

```bash
npm run build
node --test tests/reminders.test.ts
npm test
```

测试覆盖：提醒判定与输入校验、存储持久化/去重（含跨城市同线路 ID）/全局上限/状态变更落盘、重试与过期、VAPID 密钥与半配置校验、并发首次生成 auth/VAPID 密钥的原子发布与一致性、Web Push 加密发送与端点白名单/重定向防护、非韶关线路详情 App `timeTable` 回退与 `state=-5` 保留、HTTP 鉴权/token 过期与宽限刷新/限流（独立 bucket、fail-closed 容量、按窗口计算 `Retry-After`、清理节流、多层 XFF、429）/CORS 白名单与预检 `Vary: Origin`/日志脱敏/订阅轮换（仅 active 未过期）/推送测试不回显/畸形 URI 返回 400/静态资源 404 与 SPA 回退区分、线路详情缓存 key 区分城市与方向且不包含经纬度并剔除上游依赖坐标的距离字段、API 客户端瞬断保留凭证与并发 401 刷新合并、Service Worker 无页面时自行恢复订阅/401 刷新 token 并沿用新 token 重试/刷新后仍 401 不循环/失败保留 pending 不重复退避/`PUSH_REFRESH_SYNCED` 事务内按端点和密钥精确清理/成功同步后 CAS 清理不覆盖并发新轮换/activate 不阻塞且正确处理缓存与缺失 `index.html`。

### 提醒面板手动回归

- 在浏览器中延迟第 5 站的创建请求，关闭面板，打开第 6 站，再放行请求。第 5 站应新增提醒，第 6 站的按钮可操作，面板和全局提示均不显示第 5 站的结果。
- 重复上述操作，改为关闭后重开第 5 站，并让旧请求返回错误。新面板应保持可操作，且不显示旧错误。
- 延迟已有提醒的重设请求，到同页设置中取消该提醒。确认未提前提示成功，放行重设请求后应完成删除。改用另一标签页先删除，再放行重设请求，检查其返回 `409` 且刷新后提醒仍不存在。
- 拒绝通知权限并创建本地提醒，恢复权限后升级同一规则。分别模拟创建成功后丢失响应再取消，以及另一页先取消再放行创建。两次都应在重载后无记录，模拟车辆到站时发送 0 次。
- 保持页面打开，更换服务端 VAPID 密钥。让退订后的首次 `subscribe()` 抛出 `AbortError`，在同一面板重试。确认旧提醒和新提醒都投向新订阅。

## 已知限制

- 后台提醒的可靠性取决于 iOS / Android 对 Web Push 的系统策略，不能替代原生 App 的常驻前台服务。
- 浏览器通知必须由用户授权；未授权时只提供前台横幅提醒。
- Service Worker 缓存版本由构建产物哈希决定；正常情况下新版本会自动接管并清理旧缓存，如遇旧缓存异常可在系统设置中清除站点数据。
- 当前 Web 端仅支持线路方向 0（与现有页面实现一致）。
- 定位精度由浏览器决定，室内或拒绝授权时提示可能不准确。

