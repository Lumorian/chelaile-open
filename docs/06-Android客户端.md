# Android 客户端（车来了 Open）

> 这是本项目的主要交付物：一个不依赖 Gradle、可以直接用 Android SDK 命令行构建的实时公交客户端。
> 目标应用为「车来了」Android 7.6.8（com.ygkj.chelaile.standard，versionCode 436），本项目与之无官方关联。

- **包名**：org.chelaileopen.app
- **版本**：0.3.3（versionCode 8）
- **最低系统**：Android 7.0（API 24）
- **编译/目标**：API 34
- **语言**：Java 11（无 Kotlin、无 AndroidX、无第三方依赖）
- **构建产物**：apps/android/build/chelaile-open-0.3.3.apk（约 109 KB）
- **仓库发布 APK**：release/chelaile-open-0.3.3.apk

## 1. 功能

| 功能 | 实现 |
| --- | --- |
| 附近线路 | 自动定位/手动城市 → 附近物理站 → 按站分组展示线路、距离、到站预测；10–60 秒自动刷新可调 |
| 自动定位 | 首次启动请求定位权限；30 秒内缓存、GPS/网络双 provider、12 秒超时；成功后反查城市并自动切换 |
| 多城市动态 | H5 静态站点 + App 明文实时接口；北京/上海等非韶关城市也能显示车辆位置与到站预测 |
| 线路搜索 | 下载整城线路表（本地缓存 24 小时）后按线路号精确/模糊过滤，离线可用 |
| 线路详情 | 首末班、票价、站数、当前车辆、最近站、完整站序时间轴、运营信息；车辆位置与时间轴优先展示；非韶关用 App timeTable 补全动态车辆 |
| 横向时间轴 | 站点横向滚动，打开自动聚焦最近站；灰=已过、蓝=车辆下一站、绿=你在这、橙=下车站 |
| 地点搜索 / 直达推荐 | 地点与公交站拼音/中文搜索；点公交站查看本站全部线路与实时到站，也可按当前位置匹配上/下车站，显示步行距离、乘坐站数与推荐乘车卡 |
| 亮色 / 深色 | 两套调色板即时切换，状态栏/导航栏图标同步，偏好持久化 |
| 可调字号 | 标准 100% / 大 115% / 特大 130% / 超大 150%，全局生效并持久化 |
| 无障碍 | TalkBack 语义标签与标题导航、结果动态播报、高对比度配色、48dp 触控目标、跟随系统减少动效；设置内可开关高对比度并跳转系统无障碍设置 |
| 实时到站 | 解析明文 stnStates 与 buses，支持“还有 N 站 / 即将到站 / 已过站 / 等待下一班” |
| 发车时刻表 | 调用 line!depTimeTable.action；无在途车时把 forecastDesc 转成“下一班 HH:MM 发车” |
| 换向 | 交换线路起终点并按反方向重新请求，targetOrder 同步重算 |
| 收藏 | 本机 SharedPreferences，关注页进入自动刷新，长按取消 |
| 上下车提醒 | 前台服务每 20 秒轮询；点时间轴任一站点设置“上车/提前 N 站/下车”提醒，通知带停止按钮 |
| 历史到站 | 本机 SQLite 记录车辆跨站时刻，按 30 分钟桶展示平均值与样本数，明确标注“本机记录” |
| 城市切换 | 506 个城市，支持拼音/中文搜索、热门城市、GPS 反查 |
| 应用内更新 | 设置内检查 GitHub 正式版；校验大小、SHA-256、包名、版本与签名后调起系统安装器 |
| 原生 UI | 深色/亮色主题、底部四 Tab（附近/搜索/关注/设置）、无广告、无账号、无统计 |

### 无障碍支持

- **TalkBack**：底部导航、按钮、线路/站点/地点卡片与时间轴站点均合并为完整的一句话朗读，并标记为可点击按钮；页面标题与卡片标题使用系统 heading 语义（Android 9+）；加载失败、刷新完成等结果通过 live region / `announceForAccessibility` 播报。装饰性图标与色点对读屏隐藏，避免重复噪音。
- **高对比度**：设置 → 无障碍 → 高对比度，可在标准/高对比度间切换；高对比度下文字与背景对比度提升、卡片和按钮增加可见描边。默认亮/暗配色也满足正文 4.5:1 对比度目标。
- **触控目标**：可点击行、底部标签与主要按钮最小高度 48dp，降低误触。
- **动效**：页面进入淡入动画在系统动画时长缩放为 0（移除动画）时跳过。
- **通知**：到站提醒通知声明 `CATEGORY_REMINDER` / 高优先级并以锁屏私密方式展示，监控前台通知使用 `CATEGORY_PROGRESS` 与 `BigTextStyle`。
- **系统入口**：设置内提供“无障碍设置”按钮，直接打开系统无障碍设置页。

截图见 docs/screenshots：

| 附近 | 线路 | 时间轴 | 发车时刻表 |
| --- | --- | --- | --- |
| ![附近](screenshots/nearby.png) | ![线路](screenshots/line.png) | ![时间轴](screenshots/timeline.png) | ![时刻表](screenshots/timetable.png) |

| 站点 | 搜索 | 提醒菜单 | 设置 |
| --- | --- | --- | --- |
| ![站点](screenshots/station.png) | ![搜索](screenshots/search.png) | ![提醒](screenshots/reminder.png) | ![设置](screenshots/settings.png) |

| 北京（自动定位） | 上海 71 路 |
| --- | --- |
| ![北京](screenshots/beijing.png) | ![上海](screenshots/shanghai.png) |

| 地点搜索 | 直达推荐 | 推荐下车站 | 横向时间轴 |
| --- | --- | --- | --- |
| ![地点搜索](screenshots/route-search.png) | ![直达推荐](screenshots/route-plan.png) | ![下车站](screenshots/timeline-alight.png) | ![横向时间轴](screenshots/timeline.png) |

| 亮色模式 | 130% 字号 |
| --- | --- |
| ![亮色](screenshots/settings-light.png) | ![130% 字号](screenshots/font-130.png) |

## 2. 构建与安装

### 2.1 依赖

- JDK 17（javac --release 11）
- Android SDK：platforms;android-34、build-tools;36.0.0、platform-tools
- 不需要 Gradle、Android Studio 或 AGP

build-tools;34.0.0 的 d8 8.2.2 对匿名内部类存在已知崩溃（NullPointerException: String.length()）。构建脚本会自动选择 SDK 中版本最高的 build-tools；本项目验证使用的是 **36.0.0**。

### 2.2 命令

    export ANDROID_SDK_ROOT=$HOME/android-sdk
    cd apps/android
    ./build.sh
    # 输出 build/chelaile-open-0.3.3.apk

    adb install -r build/chelaile-open-0.3.3.apk
    adb shell am start -n org.chelaileopen.app/.MainActivity

宿主 JVM 逻辑测试（需先完成上面的构建）：

    bash ../../tests/android/nearby-direction.sh
    bash ../../tests/android/search-station.sh

构建脚本的执行链：

1. aapt2 compile 编译 res/；
2. aapt2 link 生成 R.java 与资源 APK；
3. javac --release 11 编译 src/ + build/gen/；
4. d8 --release --min-api 24 生成 classes.dex；
5. zip 装回 APK，zipalign -f 4 对齐；
6. 首次构建自动生成 keystore/debug.keystore，apksigner 签名并打印证书。

注意：keystore/ 不应提交到仓库。发布版请替换为自己的签名密钥，并妥善保管。

### 2.3 模拟器

    # 需要 Android SDK 的 emulator 与 system-images;android-34;google_apis;x86_64
    ANDROID_SDK_ROOT/emulator/emulator -avd chelaile -no-window -no-audio -no-boot-anim       -gpu swiftshader_indirect -no-snapshot -wipe-data

    adb emu geo fix 113.591965 24.813761   # 韶关市政府附近
    adb shell pm grant org.chelaileopen.app android.permission.ACCESS_FINE_LOCATION
    adb shell pm grant org.chelaileopen.app android.permission.POST_NOTIFICATIONS

## 3. 代码结构

    apps/android/
    ├── AndroidManifest.xml
    ├── build.sh
    ├── res/
    │   ├── drawable/ic_launcher.xml      应用图标（蓝色公交矢量）
    │   ├── drawable/ic_stat_bus.xml      通知栏小图标
    │   └── values/{strings,colors,styles}.xml
    └── src/org/chelaileopen/app/
        ├── App.java                      Application 单例、prefs、线程池（含路线推荐线程池）、线路表缓存、收藏
        ├── MainActivity.java             四 Tab + 页面栈 + 权限结果转发（含安装权限）
        ├── UpdateProvider.java           更新 APK 的校验、暂存与临时读取 ContentProvider
        ├── core/
        │   ├── Api.java                  H5 + App 双参数网关（GET、剥壳、状态码、AES 解密、动态补全、更新下载）
        │   ├── Crypto.java               MD5 / AES-256-ECB（Android JCE）
        │   ├── Models.java               线上 JSON → 领域对象（含 Release 版本/资产校验）
        │   ├── SearchFlow.java           搜索流程纯逻辑：目标解析、坐标转换、请求防乱序、站点打开
        │   ├── CityBinding.java          页面数据绑定加载时城市
        │   ├── Format.java               ETA/距离/运营时间/时刻表文案
        │   └── Geo.java                  WGS-84 / GCJ-02 / BD-09 转换与 haversine
        ├── data/
        │   └── HistoryStore.java         SQLite 本机历史到站
        ├── service/
        │   └── ReminderService.java      前台服务 + 通知
        └── ui/
            ├── Ui.java                   主题/字号/高对比度与无障碍组件工具（dp/卡片/按钮/语义/播报）
            ├── Screen.java               页面基类
            ├── NearbyScreen.java / SearchScreen.java / FavoritesScreen.java / SettingsScreen.java
            ├── LineScreen.java           线路详情、时间轴、时刻表、提醒菜单
            ├── StationScreen.java        站台分组与线路入口
            ├── FlowLayout.java           发车时刻表班次 chip 的自动换行布局
            └── LocationHelper.java       定位权限、自动定位与 LocationManager

## 4. 协议客户端

core/Api.java 同时使用两套公共参数：H5 参数负责需要 AES 解密的线路/站点详情，App 参数负责明文实时车辆接口。线路/站点请求同一网页网关，城市主列表额外使用 goocity 域名 `https://api.chelaile.net.cn`（web 域名不提供 `/goocity/*`），响应外壳一致。

- **网关**：web 接口用 https://web.chelaile.net.cn；城市主列表 goocity 用 https://api.chelaile.net.cn
- **请求头**：Android Chrome UA、Referer: 跟随请求域名、Connection: close
- **H5 参数**：s=h5、v=9.1.2、vc=1、src=wechat_shaoguan、sign=1、userId/h5Id、cityId、geo_lat/geo_lng、lat/lng、gpstype=wgs
- **App 参数**：s=android、v=7.6.8、vc=436、src=android、sign=1、userId/h5Id、cityId、geo_lat/geo_lng、lat/lng、gpstype=wgs
- **响应壳**：\*\*YGKJ{...}YGKJ##；jsonr.status 00 成功、01 无数据（不抛异常）；`moreCities` 为 jsonr 包裹，旧 citylist 及少数接口直接返回 {"data": ...}，客户端做了回退
- **H5 加密**：data.encryptResult 为 AES-256-ECB/PKCS#7 的 Base64 密文，密钥为 32 字节 ASCII 常量
- **签名**：cryptoSign 为有序 k=v&... + 盐的 MD5；当前服务端不校验，但按原协议发送
- **App 密文**：App 参数请求 encryptedLineDetail 会返回另一种密文（非 H5 AES-ECB），当前未解；因此不走这条路，改用 H5 静态详情 + App 明文 timeTable 合并

主要端点：

| 方法 | 端点 | 参数与用途 |
| --- | --- | --- |
| cities() | `api.chelaile.net.cn/goocity/city/moreCities` + `/cdatasource/citylist` | 两来源并行合并（moreCities 优先，hot 降序），506 城市；单源失败自动降级 |
| locateCity() | /cdatasource/citylist?type=gpsRealtimeCity | 旧 App 参数，GPS 反查城市名 |
| cityLines() | /api/bus/cityLineList | App 参数，整城线路表（本地搜索） |
| lineRoute() | /api/bus/line!lineRoute.action | App 参数，站序 + 轨迹（BD-09） |
| nearLines() | /api/bus/stop!nearlines.action | App 参数，明文附近线路与动态 stnStates |
| nearStations() | /api/bus/stop!nearPhysicalStns.action | App 参数，明文附近物理站 |
| lineDetail() | /api/bus/line!encryptedLineDetail.action | H5 参数，AES 解密；buses 为空时用 lineTimeTable 补全 |
| lineTimeTable() | /api/bus/line!timeTable.action | App 参数，明文动态 buses，只用于补全详情 |
| depTimeTable() | /api/bus/line!depTimeTable.action | H5 参数，首站发车时刻表（明文） |
| stationDetail() | /api/bus/stop!encryptedPhyStnDetail.action | H5 参数，AES 解密 |
| lineSummary() | /api/bus/line!summary.action | H5 参数，线路文字简介（可失败降级） |

### 4.1 多城市动态合并

- 北京/上海等非韶关城市，H5 encryptedLineDetail 返回完整站点表，但 buses=[]、realData=false。
- App line!timeTable.action 仍返回动态 buses：busId、order、nextStationName、lat/lng、distanceToSc、distanceToWaitStn、speed、timeStr、state、travels[]（含 arrivalTime、travelTime、recommTip）。
- Api.lineDetail 在 buses 为空时调用 lineTimeTable，把 buses 与 line.state/desc 合并进同一个 Detail；UI 不区分城市。动态补全失败时静默保留静态详情。
- 附近页直接使用 App stop!nearlines.action 的明文 nearLines；stnStates 含 arrivalTime(epoch ms)、travelTime(秒)、value(站数)、order、state。
- 已验证：北京 1 路（33 站、9 辆在路上）、上海 71 路（24 站、实时 ETA 与完整时刻表）；杭州/重庆在无车时段会显示 line.desc“等待发车/不在运营时间”。

## 5. 关键语义

### 5.1 到站与时间轴

- targetOrder：用户关注/最近站点的站序，用于计算 ETA。
- buses[].order：车辆**正在驶向的下一站**站序，不是已过站序号。
- “你在这”不使用服务端 nearStnOrder，而是用当前 GPS 对所有站点（优先 wgsLat/wgsLng，否则 BD-09→GCJ-02→WGS-84）计算几何最近站；同一位置打开 1 路/2 路/120 路都会落到同一站。nearStnOrder 只在坐标缺失时兜底。
- 绿点 chip 显示“你在这（N 米）”，距离为 haversine 到最近站。
- 时间轴横向滚动，打开时自动聚焦最近站；站点格显示站名、轨道圆点与状态 chip。
- 时间轴高亮规则：
  - stop.order < bus.order：已过站（灰）
  - stop.order == bus.order：车辆下一站（蓝）
  - 用户站：绿点 + “你在这（N 米）”
  - 推荐方案下车站：橙点 + “下车站”
  - 其余：淡蓝未到
- 车辆 marker 使用公交车图标插在 stop.order == bus.order 的行附近，文案“距 N 米”或“即将到站”。

### 5.1.1 地点搜索与直达推荐

搜索页有“线路 / 地点”两个 tab。地点搜索调用 query!encryptedNSearch.action，支持中文与拼音模糊匹配，结果分为地点（POI）、公交站、线路。

公交站卡片与附近页一致，点击直接打开站点详情（经过本站的全部线路与实时到站）：

- 搜索结果的公交站只有 `sId` 和站点坐标，没有 `physicalStId`；
- 客户端先把 `gpsType` 统一转成 WGS-84，再以站点坐标为圆心调用 `stop!nearPhysicalStns.action`，按 `sId` 匹配并取距离最近的 `physicalStId`；
- 同一 `sId` 在道路两侧可能有多个 `physicalStId`，它们返回的站点详情都包含同一个物理站组；
- 解析结果按 `cityId|sId` 缓存在页面内；卡片底部保留“从当前位置到这里”，仍可按当前位置生成直达方案；直达推荐页也为公交站目标提供“查看全部线路”入口。

选中地点（POI）或点公交站的“从当前位置到这里”后，客户端用当前位置附近线路与目的地坐标生成直达方案：

- 遍历起点 nearLines 的去重 lineId，逐条请求 lineRoute 获取完整站序；
- 在站序中找离起点最近的上车站（≤1500 米）和离目的地最近的下车站（≤1500 米），要求 alight.order > board.order；
- 评分 = 上车步行距离 + 下车步行距离 + 乘坐站数 × 120 米，每条线路保留最优方案，取前 6 条；
- 推荐卡显示“步行 N 米 → X 上车；乘 N 站 → Y 下车；步行 N 米到达”，点击进入线路页并高亮上/下车站；
- 当前仅支持直达，不做换乘；无直达时明确提示“没有找到直达方案”。
- lineRoute 根字段 gpstype 可能是 bd/wgs/gcj，Route/Stop 会保留 gpsType，坐标先按 gpsType 转 WGS-84 再计算距离。
- ETA 使用 stopsLeft = targetOrder - bus.order：小于 0 且 depDesc 非空 → “等待下一班”，否则“车辆已过站”；等于 0 → “车辆即将到站”；大于 0 → “还有 N 站”。

### 5.2 发车时刻表

depTable=1 的线路（如韶关 12、101、201、21、23A、23B）需要额外调用 line!depTimeTable.action。返回的 timetable 为分段数组：

- type=1：首段；type=0：中间预测段；type=2：末段；
- 每段含 fTime/eTime/depInterval/depIntervalTips/forecastDesc/schedules[]/times[]；
- 如果没有任何在途车，UI 用 forecastDesc 里的 HH:MM 把主 ETA 设为“下一班 HH:MM 发车”，并标注“首站发车预测”。

### 5.3 历史到站

上游没有公开历史到站接口；本机用 HistoryStore 记录两次刷新之间 bus.order 的增量，将跨过的每一站写入 SQLite（line_id, direction, station_order, station_name, bus_id, ts, clock_min）。UI 按 30 分钟桶聚合 AVG(clock_min) 与样本数，明确显示“历史到站（本机记录）/ 仅本机 / 官方接口不提供历史到站”。数据只存本机，不上传。

### 5.4 上下车提醒

ReminderService 是 dataSync 类型前台服务：

- 每 20 秒调用 lineDetail；
- 条件：存在 0 < bus.order <= stationOrder 且 stationOrder - bus.order <= advance；
- kind=board 生成“车辆即将到站/还有 N 站到 X，请准备上车”；
- kind=alight 生成“即将到达 X，请准备下车”；
- 触发后发高优先级通知并 stopSelf()；常驻通知带“停止提醒” action；
- 时间轴点任一站点 → 菜单可选“车辆到站时提醒我（上车）/提前 1–3 站/我要在这站下车（提前 1 站）”。
- 首次设置提醒时才请求 POST_NOTIFICATIONS；拒绝则 Toast 提示无法发送通知。

### 5.5 坐标

上游 lineRoute、nearLines 等返回 **BD-09**；nearPhysicalStns 请求需要 WGS-84。Geo 提供：

- wgs84ToGcj02 / gcj02ToWgs84（4 次迭代）
- bd09ToGcj02 / gcj02ToBd09 / bd09ToWgs84
- stationToWgs：优先 wgsLat/wgsLng；其次 gpsType==wgs 原样返回、gcj 走 gcj02ToWgs84、其余按 bd09ToWgs84 转换

附近分组跳站点详情前，必须先把分组的 BD-09 坐标转 WGS-84 再查 nearPhysicalStns，否则会查到另一片区域。

### 5.6 应用内更新

设置 → 关于 → 检查更新（`SettingsScreen` → `Api.checkUpdate` → `Models.Release`）：

- 请求 `https://api.github.com/repos/Lumorian/chelaile-open/releases/latest`，只接受 `vX.Y.Z` 三段式正式版；跳过 draft / prerelease，版本不高于当前 versionName 时提示已是最新。
- 资产必须是同版本的 `chelaile-open-X.Y.Z.apk`，`state=uploaded`，`browser_download_url` 与 `https://github.com/Lumorian/chelaile-open/releases/download/vX.Y.Z/chelaile-open-X.Y.Z.apk` 完全一致，且带 GitHub 提供的 `digest=sha256:<64 位十六进制>`；大小上限 64 MB。
- 确认后下载到应用 cache 临时文件：限制最大长度为资产 size，要求最终 URL 仍为 HTTPS；边下载边计算 SHA-256，结束后比对大小与摘要。
- `UpdateProvider.prepare` 再用 `PackageManager.getPackageArchiveInfo` 核对包名、versionName、versionCode 严格大于当前值，以及签名证书与当前安装一致；校验通过才改名为 `cache/update.apk`。
- 安装通过 `UpdateProvider`（authority `org.chelaileopen.app.update`）向系统安装器临时授予只读 URI 权限。Android 8 及以上先经 `ACTION_MANAGE_UNKNOWN_APP_SOURCES` 请求允许安装未知应用，返回后继续；用户取消授权后设置页按钮变为「继续安装」。
- 限制：仅手动检查，无下载进度、取消与断点续传；下载期间离开设置页不会自动继续。

## 6. 权限

| 权限 | 用途 |
| --- | --- |
| INTERNET / ACCESS_NETWORK_STATE | 请求公交数据 |
| ACCESS_FINE_LOCATION / ACCESS_COARSE_LOCATION | 附近站点、GPS 选城 |
| POST_NOTIFICATIONS | 到站提醒 |
| FOREGROUND_SERVICE / FOREGROUND_SERVICE_DATA_SYNC | 后台轮询提醒 |
| WAKE_LOCK | 保持轮询期间唤醒 |
| REQUEST_INSTALL_PACKAGES | 应用内更新调起系统安装器 |

首次启动自动请求定位权限（精确/近似）；授权后定位、反查城市并自动切换。拒绝定位仍可手动选城市或点“定位”重试。通知权限不在启动时请求，首次设置到站提醒时再请求，避免和定位权限弹窗竞争。

## 7. 验证清单（2026-11-09，Android 14 x86_64 模拟器，0.3.0；文案已按 0.3.3 去除 AI 味后的界面统一）

| 项目 | 结果 |
| --- | --- |
| build.sh 从零构建 | ✅ 0.3.0，apksigner 校验通过 |
| 冷启动/权限 | ✅ 首次启动弹定位权限；Allow 后自动定位 |
| 自动定位韶关 | ✅ geo 113.591965,24.813761 → “韶关 附近” |
| 自动定位北京 | ✅ geo 116.397,39.908 → “北京 附近” |
| 附近动态 | ✅ 韶关东堤中路 139m；北京天安门东 200m；上海西藏中路 89m |
| “你在这”一致性 | ✅ 韶关 1/2 路均“东堤中路（144 米）”；北京 1/120 路均天安门东（260/201m 为站台坐标差异） |
| 附近 → 站点详情 | ✅ BD-09→WGS-84 后命中 physicalStId |
| 站点 → 线路 | ✅ 站台 1/2 分组、线路 ETA |
| 线路详情（北京） | ✅ 1 路 33 站、9 辆在路上、主 ETA“还有 4 站” |
| 线路详情（上海） | ✅ 71 路 24 站、车辆即将到站、完整发车时刻表 |
| 线路时间轴 | ✅ 灰/蓝/淡蓝/绿、车辆 marker 位于下一站之前、“你在这（N 米）” |
| 发车时刻表 | ✅ 韶关 12 路分段；上海 71 路 05:30–06:00 约 10 分钟/班、06:00–10:00 约 7 分钟/班；长班次列表自动换行 |
| 到站提醒/通知权限 | ✅ 首次提醒弹通知权限；Allow 后前台服务 foregroundId=1001；上车/下车文案正确 |
| 关注/长按取消 | ✅ 弹窗“取消关注 1路？” |
| 清空历史 | ✅ 弹窗 + Toast“已清空历史记录” |
| 城市切换/刷新间隔 | ✅ 热门城市、拼音搜索、10/15/30/60 秒 |
| 亮色/深色切换 | ✅ 设置内即时切换，浅色背景/深色文字/卡片描边正常 |
| 可调字号 | ✅ 100%/115%/130%/150% 全局生效，布局可滚动 |
| 地点搜索（拼音） | ✅ 输入 sihui 返回四惠/四惠东/四惠长途客运站；tiantan 返回天坛公园等 POI |
| 搜索公交站 → 站点详情 | ✅ 解放路（东）按坐标查出 physicalStId，展示 2 个站台与全部线路 |
| 直达推荐（四惠） | ✅ 1路区间/1路，天安门东步行 260m 上车，乘 8 站到四惠枢纽站，步行 252m 到达 |
| 推荐下车站 | ✅ 线路页出现“推荐乘车”卡，横向时间轴四惠枢纽站橙点 + “下车站” |

0.3.2 重新从零构建与 apksigner 校验通过；JVM 离线更新单测通过（版本比较、资产/摘要校验、拒绝草稿/预发布/错名资产），未重新运行模拟器端到端测试。

0.3.3 从零构建与 apksigner 校验通过（签名与 0.3.2 一致，versionCode 8）；`npm test` 175 通过 / 0 失败 / 5 跳过；`SearchStationTest`、`NearbyDirectionTest` 通过；未重新运行模拟器端到端测试。

## 8. 已知限制

1. **加密线路详情仍是 H5 通道**：H5 encryptedLineDetail 只对韶关返回 buses；其它城市用 H5 静态站点 + App 明文 timeTable 补全动态车辆。App 参数下的 encrypted 端点密文格式不同，当前未解。
2. **动态覆盖随城市和时段变化**：北京、上海已实测有车；杭州、重庆等城市在无车时段会返回空 buses，页面显示“等待发车/不在运营时间”，不是客户端故障。
3. **自动定位按城市名匹配**：GPS 反查只返回 cityName，客户端再按名称查 cityId；极少数边界或重名场景可能选错，可在设置中手动切换。
4. **夜间空窗**：0:00–5:00 上游几乎无车，页面会显示“等待下一班/首班未发”，这是真实数据状态。
5. **搜索是客户端过滤**：encryptedNSearch 参数未逆清；首次需下载整城线路表，北京约 1.5 MB。
6. **时刻表并非所有线路都有**：lineDetail.depTable=1 时才请求 depTimeTable；其它线路只显示实时/固定班次描述。
7. **历史到站只在本机**：依赖用户多次打开线路页，样本少时只显示“还没有记录”。
8. **提醒依赖前台服务**：系统可能因省电策略回收；轮询间隔 20 秒，精度有限。
9. **未实现**：地图选站、地铁换乘、账号登录、支付、广告、官方推送、语音搜索。
10. **路线推荐仅直达**：当前不做换乘；无直达时明确提示，后续补一次换乘方案。
11. **接口稳定性**：上游可能随时改参数/加签/停服；本项目只做学习研究，不保证长期可用。

## 9. 安全与合规

- 不包含原 App 的 dex/so/资源，不重新分发原二进制；
- 不绕过登录、付费、广告或任何授权数据；
- 无埋点、无账号、无上传；收藏与历史只在本机；
- 请求频率保持低（附近 30 秒、提醒 20 秒），不做批量抓取；
- 接口数据版权归原公司所有，代码以 MIT 发布，仅供学习研究，请勿商用。

如权利方认为本项目侵犯权益，请提交 issue，我们会立即处理。
