# 车来了 · 开放版（Android / Web PWA）

## ⚠️ 免责声明

**本仓库发布的内容仅用于个人学习、技术研究与交流，未获得任何相关权利方、应用开发者或服务运营方的授权、许可或认可。请勿将本项目用于商业用途、非法用途或侵犯他人合法权益的用途。**

本项目为独立实现的逆向学习项目，与任何相关公司、应用开发者或服务运营方均无关联。使用本项目可能违反相关服务条款或适用法律法规，由此产生的任何风险、损失或法律纠纷均由使用者自行承担，与作者无关。

本项目不包含原应用的二进制文件、源代码、广告、账号系统或统计 SDK；仓库内 APK 仅为技术验证与学习交流产物，请于下载后 24 小时内自行删除。

> 一个从 APK 逆向出发、完全独立实现的开源实时公交 Android 客户端。
>
> 目标应用：**车来了 7.6.8**（com.ygkj.chelaile.standard，versionCode 436）
>
> GitHub：https://github.com/Lumorian/chelaile-open

<p align="center">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg" />
  <img alt="android" src="https://img.shields.io/badge/Android-7.0%2B-3DDC84.svg" />
  <img alt="web pwa" src="https://img.shields.io/badge/Web-PWA-5A67D8.svg" />
  <img alt="version" src="https://img.shields.io/badge/version-0.3.3-3B82F6.svg" />
  <img alt="dependencies" src="https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg" />
</p>

---

## 这是什么

「车来了」是一款国内主流的实时公交 App，核心代码用娜迦（SecNeo）DexHelper 加固。本项目没有硬脱壳，而是从 APK 字符串池与公开 H5 流量中还原出同一套网关协议，然后用**纯 Java + Android SDK** 重写了一个可运行的客户端。

交付形态有两端：

- **Android APK**：无 Gradle、无 AndroidX、无 Kotlin、无第三方运行时依赖，一个约 109 KB 的 APK 直接调用线上网关；
- **Web 端 / PWA**：手机浏览器优先，支持 iOS Safari“添加到主屏幕”、持久化定位与使用状态、服务端 Web Push 后台到站提醒，无需 Mac 或开发者账号即可发布。

Android 端提供附近线路、搜索、线路详情、发车时刻表、换向、收藏、上下车提醒、本机历史到站；Web 端提供同类核心实时公交功能与提醒。两端均无广告、无登录、无埋点。

TypeScript protocol/server/web 现同时作为 Web 端的协议层、BFF 与前端实现；CLI 仍用于协议研究与抓包对照。

## 功能

| 功能 | 说明 |
| --- | --- |
| 🚏 附近线路 | 自动定位或手选城市，按物理站分组展示线路、距离、到站预测，10–60 秒自动刷新可调 |
| 🧭 附近方向显示 | 设置可选默认分开、只显示最近站台方向（按定位自动判断），或合并同一线路上下行 |
| 🎯 自动定位 | 首次启动请求定位权限，GPS/网络双 provider、12 秒超时；成功后反查城市并自动切换 |
| 🌆 多城市动态 | H5 静态站点 + App 明文实时接口，北京/上海等非韶关城市也能显示车辆位置与到站预测 |
| 🔍 线路搜索 | 首次下载整城线路表并缓存 24 小时，之后按线路号精确/模糊过滤，离线也能搜 |
| 🕒 实时到站 | 解析 stnStates 与车辆位置，显示「还有 N 站」「即将到站」「已过站」「等待下一班」 |
| 🗺️ 线路详情 | 首末班、票价、站数、运营信息、完整站序时间轴、当前车辆位置；车辆位置与时间轴优先展示；非韶关用 App 实时接口补全 |
| ⏱️ 发车时刻表 | 支持首站历史/预测发车时刻，分段展示，无在途车时提示「下一班 HH:MM 发车」 |
| ⇄ 换向 | 一键切换上下行，起终点、站序与 ETA 同步刷新 |
| ⭐ 收藏 | 本机保存关注线路，关注页集中查看，长按取消 |
| 🔔 上下车提醒 | 点时间轴任一站点，设置上车/提前 N 站/下车提醒；前台服务轮询并发通知 |
| 🕘 历史到站 | 本机 SQLite 记录车辆跨站时刻，按 30 分钟桶展示平均值与样本数 |
| 🌆 城市切换 | 506 个城市（合并 goocity 与旧 citylist），支持中文/拼音搜索、热门城市在前、GPS 反查 |
| 🔄 应用内更新 | 设置内手动检查 GitHub 正式版；校验大小、SHA-256、包名、版本与签名后调起系统安装器 |
| ↔️ 横向时间轴 | 站点横向滚动、自动聚焦最近站；灰=已过、蓝=车辆下一站、绿=你在这、橙=下车站 |
| 🌗 亮色 / 深色 | 设置内即时切换，状态栏与导航栏同步适配，偏好持久化 |
| 🔠 可调字号 | 标准 100% / 大 115% / 特大 130% / 超大 150%，全局生效并持久化 |
| ♿ 无障碍 | TalkBack 朗读标签、标题导航与动态播报；高对比度配色；48dp 触控目标；跟随系统减少动效 |
| 📍 地点搜索与推荐 | 搜地点/公交站；点公交站查看经过本站的全部线路与实时到站，也可按当前位置推荐直达线路，显示上/下车站、步行距离与乘坐站数 |
| 🧩 原生 UI | 原生 View 绘制，无 WebView、无地图 SDK、无广告位 |

## 界面

| 附近 | 线路 | 时间轴 | 发车时刻表 |
| --- | --- | --- | --- |
| ![附近](docs/screenshots/nearby.png) | ![线路](docs/screenshots/line.png) | ![时间轴](docs/screenshots/timeline.png) | ![时刻表](docs/screenshots/timetable.png) |

| 站点 | 搜索 | 到站提醒 | 设置 |
| --- | --- | --- | --- |
| ![站点](docs/screenshots/station.png) | ![搜索](docs/screenshots/search.png) | ![提醒](docs/screenshots/reminder.png) | ![设置](docs/screenshots/settings.png) |

| 北京（自动定位） | 上海 71 路 |
| --- | --- |
| ![北京](docs/screenshots/beijing.png) | ![上海](docs/screenshots/shanghai.png) |

| 地点搜索 | 直达推荐 | 推荐下车站 | 横向时间轴 |
| --- | --- | --- | --- |
| ![地点搜索](docs/screenshots/route-search.png) | ![直达推荐](docs/screenshots/route-plan.png) | ![下车站](docs/screenshots/timeline-alight.png) | ![横向时间轴](docs/screenshots/timeline.png) |

| 亮色模式 | 特大字号 |
| --- | --- |
| ![亮色](docs/screenshots/settings-light.png) | ![130% 字号](docs/screenshots/font-130.png) |

## 下载与安装

仓库内附构建好的 APK：

    release/chelaile-open-0.3.3.apk

- 大小：111,982 字节
- SHA-256：5ec8ee21fec7c437e903628b499ea4353001c16fab393737fe36187373330111
- GitHub Releases：https://github.com/Lumorian/chelaile-open/releases/tag/v0.3.3
- 最低系统：Android 7.0（API 24）
- 目标 SDK：34

安装：

    adb install -r release/chelaile-open-0.3.3.apk
    adb shell am start -n org.chelaileopen.app/.MainActivity

首次启动会请求定位权限；授权后自动定位并匹配城市。通知权限不在启动时请求，首次设置到站提醒时再请求。拒绝定位仍可手动选城市。

APK 使用仓库内的 debug keystore 签名，只适合本地测试。正式分发请用自己的发布密钥重新签名。

### 应用内更新

从 v0.3.2 起，进入「设置 → 关于 → 检查更新」，手动查询本仓库的 GitHub Releases 正式版。确认下载后，客户端会核对文件大小、SHA-256、包名、版本和签名，再打开系统安装器。Android 8 及以上首次安装时，按提示允许此来源安装应用，返回后确认更新。取消授权后可在当前页面点「继续安装」。

更新只接受 `vX.Y.Z` 正式版（草稿与预发布会被忽略）以及同版本的 `chelaile-open-X.Y.Z.apk` 资产。发布时请使用 `vX.Y.Z` 标签，上传同版本 APK，递增 `versionCode` 并沿用原签名。构建脚本默认在本地生成 debug keystore，使用不同密钥的自编译版无法直接覆盖安装 GitHub 发布版。

## 自己构建

依赖：

- JDK 17（javac --release 11）
- Android SDK：platforms;android-34、build-tools;36.0.0、platform-tools
- 不需要 Gradle、Android Studio 或 AGP

构建：

    export ANDROID_SDK_ROOT=$HOME/android-sdk
    cd apps/android
    ./build.sh
    # 产物：build/chelaile-open-0.3.3.apk

脚本依次执行 aapt2 compile/link、javac、d8、zipalign、apksigner。首次运行会自动生成 keystore/debug.keystore。

注意：build-tools 34.0.0 的 d8 8.2.2 对匿名内部类有已知崩溃，脚本会自动选择 SDK 中版本最高的 build-tools；本项目验证使用 36.0.0。

## 实现结构

    apps/android/
    ├── AndroidManifest.xml
    ├── build.sh                         aapt2 + javac + d8 + zipalign + apksigner
    ├── res/                             深色主题、图标、字符串
    └── src/org/chelaileopen/app/
        ├── App.java                     Application、prefs、线程池、线路表缓存、收藏
        ├── MainActivity.java            四个 Tab、页面栈、权限
        ├── core/
        │   ├── Api.java                 H5 + App 双参数网关：公共参数、剥壳、状态码、AES 解密
        │   ├── Crypto.java              MD5 / AES-256-ECB
        │   ├── Models.java              JSON → 领域对象
        │   ├── Format.java              ETA、距离、运营时间、时刻表文案
        │   └── Geo.java                 WGS-84 / GCJ-02 / BD-09
        ├── data/HistoryStore.java       SQLite 本机历史到站
        ├── service/ReminderService.java 前台服务 + 通知
        └── ui/                          附近、搜索、线路、站点、关注、设置

协议要点：

- 网关：web 接口用 https://web.chelaile.net.cn；城市主列表 goocity 接口用 https://api.chelaile.net.cn
- **H5 参数**：s=h5、v=9.1.2、vc=1、src=wechat_shaoguan、sign=1、cityId、geo_lat/geo_lng、lat/lng、gpstype=wgs；用于 encryptedLineDetail、encryptedPhyStnDetail、depTimeTable 等
- **App 参数**：s=android、v=7.6.8、vc=436、src=android、sign=1、cityId、geo_lat/geo_lng、lat/lng、gpstype=wgs；用于 nearLines、nearPhysicalStns、timeTable 等明文端点
- 请求头必须带 Android Chrome UA 与 Referer（跟随请求域名：web / api）
- 响应壳：\*\*YGKJ{...}YGKJ##；少数接口直接返回 data
- 加密端点：H5 AES-256-ECB/PKCS#7，密文在 data.encryptResult，Base64 编码；App 参数下的 encrypted 端点密文格式不同，未解，不依赖
- cryptoSign：有序 k=v&... 拼接固定盐后取 MD5；当前服务端不校验，但客户端仍按原协议发送
- 非韶关动态：H5 静态详情 + App stop!nearlines.action / line!timeTable.action 明文实时数据合并

更多端点、字段和语义见 [docs/06-Android客户端.md](docs/06-Android客户端.md) 与 [docs/02-协议参考.md](docs/02-协议参考.md)。

## Web 端 / PWA

适合没有 Mac / 开发者账号的 iPhone 用户，也支持 Android 浏览器：

- 浏览器 / PWA 界面：附近线路、搜索、线路详情、收藏、定位与城市切换、设置；
- 记住用户状态：城市、定位、收藏、上次页面、搜索与提醒保存在 `localStorage`，再次打开无需重新定位；
- 上下车提醒：服务端每 15 秒检查并发送 Web Push（非韶关城市自动回退 App 明文实时接口），浏览器前台时本地每 15 秒检查作为兜底；Service Worker 在无页面打开时也能恢复轮换后的推送订阅；
- 安全：客户端 token 鉴权、推送端点白名单与禁重定向、写接口限流、全局/单客户端提醒数量上限、访问日志脱敏；
- PWA 能力：主屏幕安装、离线应用外壳、主屏幕快捷方式、屏幕常亮（前台）。

快速运行（Node.js >= 22）：

```bash
npm install
npm run build
npm start
```

默认访问 `http://127.0.0.1:8787`。**PWA 与通知需要 HTTPS**，iPhone 请通过部署到 HTTPS 的站点打开，并在 Safari 中“添加到主屏幕”后到设置页开启通知。完整部署、VPS / Nginx 示例、环境变量与 iOS 限制见 [docs/07-web-pwa.md](docs/07-web-pwa.md)。

## 横向时间轴与蓝点

- 时间轴横向滚动，打开线路页会先自动聚焦到离你最近的站；
- buses[].order 表示车辆**正在驶向的下一站**序号，不是已过站序号；
- 已过站（stop.order < bus.order）为灰点；
- 车辆下一站（stop.order == bus.order）为蓝色 ACCENT 点，并显示「车辆下一站」；
- 你所在/关注的站为绿点，显示「你在这（N 米）」；
- 推荐方案的下车站为橙色圆点，显示「下车站」；
- 车辆 marker 使用公交车图标插在下一站附近，文案「距 N 米」或「即将到站」。

## 已知限制

1. **城市列表是两来源并集**：合并 goocity moreCities（494 城）与旧 citylist（500 城）后共 506 城，补齐天津、广州、深圳、厦门、兰州、洛阳；上游无实时数据的 17 城与两来源均不存在的 9 个地级市不纳入、不伪造 ID。
2. **加密线路详情仍是 H5 通道**：H5 encryptedLineDetail 只对韶关返回 buses；其它城市用 H5 静态站点 + App 明文 timeTable 补全动态车辆。App 参数下的 encrypted 端点密文格式不同，当前未解。
3. **夜间空窗**：0:00–5:00 上游几乎无车，界面显示「等待下一班/首班未发」，这是真实状态。
4. **搜索是客户端过滤**：服务端 encryptedNSearch 参数未逆清；首次需下载整城线路表，北京约 1.5 MB。
5. **时刻表并非所有线路都有**：只有 lineDetail.depTable=1 的线路才请求 depTimeTable。
6. **历史到站只在本机**：公开接口不提供历史到站；本机记录依赖多次打开线路页，样本少时只显示「还没有记录」。
7. **提醒可靠性受系统限制**：Android 端依赖前台服务轮询，轮询间隔 20 秒；Web 端由服务端每 15 秒检查并发送 Web Push，前台另有本地 15 秒兜底。iOS 需 16.4+ 且必须添加到主屏幕，后台推送仍受系统省电策略影响，无法保证必达。
8. **未实现**：地图选站、地铁换乘、账号登录、支付、广告、语音搜索。
9. **路线推荐只做直达**：按起点附近线路与完整站序匹配上/下车站，暂不做一次换乘；无直达时会明确提示「没有找到直达方案」。
10. **接口可能随时变更**：本项目只做学习研究，不保证长期可用。

## 仓库结构

    apps/android/       主交付物：Android 客户端
    packages/protocol/  TypeScript 协议库（协议对照与测试用）
    packages/server/    BFF：代理协议接口、托管 Web 静态资源、Web Push 提醒
    apps/web/           React Web / PWA 客户端（iOS 与手机浏览器使用）
    apps/cli/           命令行客户端（调试用）
    docs/               逆向报告、协议、架构、Android 说明、合规
    tests/              协议单元测试与线上联调

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/01-逆向分析报告.md](docs/01-逆向分析报告.md) | APK 结构、SecNeo 加固、字符串池取证、接口面与加密定位 |
| [docs/02-协议参考.md](docs/02-协议参考.md) | 端点、参数、响应、加密签名、错误码、curl 示例 |
| [docs/03-架构与实现.md](docs/03-架构与实现.md) | TypeScript 协议层/BFF/Web 的架构与数据流 |
| [docs/04-合规与免责.md](docs/04-合规与免责.md) | 法律边界、抓取频率、数据归属、侵权处理 |
| [docs/05-路线图与已知问题.md](docs/05-路线图与已知问题.md) | Android 0.3.3 状态、已知问题与后续计划 |
| [docs/06-Android客户端.md](docs/06-Android客户端.md) | Android 架构、构建、协议、时间轴/时刻表/提醒/坐标、验证清单 |
| [docs/07-web-pwa.md](docs/07-web-pwa.md) | Web / PWA 功能、本地运行、HTTPS 与 VPS 部署、iOS 通知限制、提醒接口 |

## 合规与免责

本项目**仅供学习、研究与技术交流**，未获得任何相关权利方、应用开发者或服务运营方的授权、许可或认可，与任何相关公司、应用开发者或服务运营方均无任何关联。

- 代码与文档以 MIT 协议开源；接口数据的一切权利归相关权利方所有；
- 不包含原 App 的 dex/so/资源，不重新分发原二进制；
- 不绕过登录、付费、广告或任何授权数据；
- 请求频率保持低（附近 30 秒、提醒 20 秒），不做批量抓取；
- 请勿用于商业用途、大规模抓取或违反《网络安全法》《数据安全法》的场景；
- 线上接口随时可能变更或加签，本项目不保证长期可用；
- 使用本项目产生的任何后果由使用者自行承担。

若权利方认为本项目侵犯其权益，请提交 issue，我们会立即处理。

## 参与贡献

欢迎 Issue 与 PR，尤其是白天（07:00–09:00、17:00–19:00）的真实车辆样本和 Android 真机兼容性反馈。详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [路线图](docs/05-路线图与已知问题.md)。

变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## License

[MIT](LICENSE) © chelaile-open contributors
