import { useEffect, useState } from "react";
import { useStore, type GeoSource, type WebReminder } from "../store.tsx";
import { reminderWriteKey } from "../lib/serverReminderList.ts";
import { CitySheet } from "../components/CitySheet.tsx";
import {
  enablePushAndTest,
  getPushEnvironment,
  hasInstallPrompt,
  promptInstall,
  reminderRuleText,
  reminderStatusText
} from "../push.ts";

const GEO_SOURCE_LABEL: Record<GeoSource, string> = {
  default: "默认位置",
  locate: "浏览器定位",
  manual: "手动保存",
  saved: "上次使用的位置"
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function SettingsView() {
  const {
    city,
    geo,
    geoMeta,
    setGeo,
    demoMode,
    setDemoMode,
    locate,
    locating,
    showToast,
    favorites,
    reminders,
    cancelReminder,
    refreshReminders,
    keepAwake,
    setKeepAwake
  } = useStore();
  const [sheet, setSheet] = useState(false);
  const [lat, setLat] = useState(String(geo.lat));
  const [lng, setLng] = useState(String(geo.lng));
  const [canceling, setCanceling] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [, setRevision] = useState(0);
  const [, setInstallTick] = useState(0);

  // 定位/手动保存后同步输入框
  useEffect(() => {
    setLat(String(geo.lat));
    setLng(String(geo.lng));
  }, [geo.lat, geo.lng]);

  // 浏览器支持 beforeinstallprompt 时捕获安装事件
  useEffect(() => {
    const bump = () => setInstallTick((n) => n + 1);
    window.addEventListener("chelaile:installprompt", bump);
    return () => window.removeEventListener("chelaile:installprompt", bump);
  }, []);

  // 进入设置页时刷新一次服务端提醒列表
  useEffect(() => {
    void refreshReminders();
  }, [refreshReminders]);

  const env = getPushEnvironment();
  const hasPrompt = hasInstallPrompt();
  const activeCount = reminders.filter((r) => r.status === "active").length;

  const onTestPush = async () => {
    setTesting(true);
    try {
      const res = await enablePushAndTest();
      showToast(res.message);
    } finally {
      setTesting(false);
      setRevision((n) => n + 1);
    }
  };

  const onInstall = async () => {
    const outcome = await promptInstall();
    if (outcome === "accepted") showToast("已添加到主屏幕，请从主屏幕图标打开");
    else if (outcome === "dismissed") showToast("已取消添加到主屏幕");
    else showToast("请用浏览器菜单选择“添加到主屏幕”");
    setInstallTick((n) => n + 1);
  };

  const onCancelReminder = async (record: WebReminder) => {
    const key = reminderWriteKey(record);
    setCanceling((keys) => [...keys, key]);
    try {
      const ok = await cancelReminder(record);
      if (ok) showToast(record.status === "active" ? "已取消提醒" : "已删除提醒");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "取消提醒失败");
    } finally {
      setCanceling((keys) => keys.filter((k) => k !== key));
    }
  };

  let pushTitle: string;
  let pushDesc: string;
  if (env.supported) {
    if (env.permission === "granted") {
      pushTitle = "系统推送已就绪";
      pushDesc = "已授权通知，应用退到后台后由服务端检查并通过系统通知提醒你";
    } else if (env.permission === "denied") {
      pushTitle = "通知权限已被拒绝";
      pushDesc = "请到浏览器或系统设置中重新允许通知，再回来开启推送";
    } else {
      pushTitle = "系统推送可用";
      pushDesc = "点击下方按钮授权通知，并发送一条测试通知确认能收到";
    }
  } else if (env.isIOS && !env.isStandalone) {
    pushTitle = "iOS 需先添加到主屏幕";
    pushDesc = "在 Safari 点「分享」→「添加到主屏幕」，再从主屏幕图标打开本页（需 iOS 16.4 及以上）";
  } else {
    pushTitle = "系统推送不可用";
    pushDesc = env.reason ?? "当前浏览器不支持后台推送";
  }

  const metaText = geoMeta.updatedAt
    ? `${GEO_SOURCE_LABEL[geoMeta.source]} · 上次更新 ${formatTime(geoMeta.updatedAt)}`
    : `当前使用：${GEO_SOURCE_LABEL[geoMeta.source]}`;

  return (
    <div>
      <div className="section-title">通用</div>
      <div className="card">
        <button className="line-row" onClick={() => setSheet(true)}>
          <span className="line-body">
            <span className="line-name">城市</span>
            <span className="line-sub">决定查询哪座城市的公交数据</span>
          </span>
          <span className="arrival">
            <span className="secondary">{city?.cityName ?? "未选择"} ›</span>
          </span>
        </button>
        <button
          className="line-row"
          disabled={locating}
          onClick={async () => {
            const name = await locate();
            if (name) showToast("已定位到 " + name);
          }}
        >
          <span className="line-body">
            <span className="line-name">使用浏览器定位</span>
            <span className="line-sub">{metaText}</span>
          </span>
          <span className="arrival">
            <span className="secondary">{locating ? "定位中…" : "定位 ›"}</span>
          </span>
        </button>
      </div>

      <div className="section-title">到站提醒与推送</div>
      <div className="card">
        <div className="push-status">
          <div className="t">{pushTitle}</div>
          <div className="d">{pushDesc}</div>
          {env.isIOS && !env.isStandalone ? (
            <div className="d">提示：添加到主屏幕后，从图标打开并返回这里授权通知。</div>
          ) : null}
        </div>
        <div className="settings-actions">
          {env.supported ? (
            <button className="action-btn primary" disabled={testing} onClick={() => void onTestPush()}>
              {testing ? "正在申请并发送…" : env.permission === "granted" ? "发送测试通知" : "开启推送并发送测试通知"}
            </button>
          ) : null}
          {!env.isStandalone ? (
            hasPrompt ? (
              <button className="action-btn" onClick={() => void onInstall()}>
                添加到主屏幕
              </button>
            ) : (
              <div className="install-hint">
                {env.isIOS
                  ? "安装方法：Safari 底部「分享」→「添加到主屏幕」，再从主屏幕图标打开。"
                  : "安装方法：浏览器菜单 →「添加到主屏幕」或「安装应用」。"}
              </div>
            )
          ) : (
            <div className="install-hint ok">已从主屏幕运行</div>
          )}
        </div>
        <div className="switch-row">
          <div>
            <div className="t">保持屏幕常亮</div>
            <div className="d">仅在前台生效，用于本地提醒更稳定；后台提醒请依赖系统推送</div>
          </div>
          <button
            className={"switch " + (keepAwake ? "on" : "")}
            onClick={() => setKeepAwake(!keepAwake)}
            aria-label="保持屏幕常亮"
          />
        </div>
      </div>

      <div className="section-title">我的提醒{activeCount > 0 ? `（${activeCount} 条进行中）` : ""}</div>
      <div className="card">
        {reminders.length === 0 ? (
          <div className="reminder-empty">还没有提醒。进入线路详情，点击站点可设置到站或下车提醒。</div>
        ) : (
          <div className="reminder-list">
            {reminders.map((r) => {
              const active = r.status === "active";
              const pending = canceling.includes(reminderWriteKey(r));
              return (
                <div className="reminder-manage" key={r.id}>
                  <div className="reminder-main">
                    <div className="reminder-title">
                      <span className="line-name">{r.lineName}</span>
                      <span className={"reminder-badge " + r.status}>{reminderStatusText(r.status)}</span>
                      <span className="reminder-mode">{r.mode === "push" ? "服务端推送" : "本地检查"}</span>
                    </div>
                    <div className="reminder-rule">
                      {r.stationName} · {reminderRuleText(r)}
                    </div>
                    <div className="reminder-meta">
                      有效期至 {formatTime(r.expiresAt)}
                      {r.lastCheckedAt ? ` · 上次检查 ${formatTime(r.lastCheckedAt)}` : ""}
                      {r.mode === "local" && active ? " · 仅应用前台" : ""}
                    </div>
                    {r.lastError && (r.status === "error" || r.mode === "local") ? (
                      <div className="reminder-reason">{r.lastError}</div>
                    ) : null}
                  </div>
                  <button
                    className="reminder-action"
                    disabled={pending}
                    onClick={() => void onCancelReminder(r)}
                  >
                    {pending ? "处理中" : active ? "取消" : "删除"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="section-title">坐标（手工覆盖）</div>
      <div className="card">
        <div className="field">
          <label>纬度 latitude</label>
          <input value={lat} onChange={(e) => setLat(e.target.value)} inputMode="decimal" />
        </div>
        <div className="field">
          <label>经度 longitude</label>
          <input value={lng} onChange={(e) => setLng(e.target.value)} inputMode="decimal" />
        </div>
        <div className="field">
          <label>位置记录</label>
          <div className="field-note">{metaText}；下次打开会自动沿用，无需重复定位。</div>
        </div>
        <div style={{ padding: "0 16px 16px" }}>
          <button
            className="chip active"
            style={{ width: "100%", padding: "10px 16px", fontSize: 14 }}
            onClick={() => {
              const latText = lat.trim();
              const lngText = lng.trim();
              const nextLat = latText === "" ? NaN : Number(latText);
              const nextLng = lngText === "" ? NaN : Number(lngText);
              if (
                !latText ||
                !lngText ||
                !Number.isFinite(nextLat) ||
                !Number.isFinite(nextLng) ||
                Math.abs(nextLat) > 90 ||
                Math.abs(nextLng) > 180
              ) {
                showToast("坐标格式不正确");
                return;
              }
              setGeo({ lat: nextLat, lng: nextLng }, "manual");
              showToast("已保存坐标");
            }}
          >
            保存坐标
          </button>
        </div>
      </div>

      <div className="section-title">实验</div>
      <div className="card">
        <div className="switch-row">
          <div>
            <div className="t">演示数据模式</div>
            <div className="d">使用内置样例，暂停真实线路的本地提醒，已开启的服务端推送不受影响</div>
          </div>
          <button className={"switch " + (demoMode ? "on" : "")} onClick={() => setDemoMode(!demoMode)} aria-label="演示模式" />
        </div>
      </div>

      <div className="section-title">关于</div>
      <div className="card">
        <div className="field">
          <label>项目</label>
          <div>车来了 · 开放版（chelaile-open）</div>
        </div>
        <div className="field">
          <label>说明</label>
          <div style={{ fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.7 }}>
            本项目通过逆向分析「车来了」Android 客户端的公开 H5 接口实现，仅用于学习与技术研究。
            所有数据版权归原公司所有，请勿用于商业用途。
          </div>
        </div>
        <div className="field">
          <label>本地缓存</label>
          <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
            关注线路 {favorites.length} 条 · 提醒 {reminders.length} 条 · 坐标、城市与上次页面保存在浏览器本地
          </div>
        </div>
      </div>

      <CitySheet open={sheet} onClose={() => setSheet(false)} />
      <div className="footer-note">MIT License · 由社区维护</div>
    </div>
  );
}
