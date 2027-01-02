import { useEffect, useRef, useState } from "react";
import { useStore, type WebReminder } from "../store.tsx";
import { BellIcon } from "./Icons.tsx";
import {
  getPushEnvironment,
  reminderRuleText,
  reminderStatusText
} from "../push.ts";
import { reminderOptionsForOrder, type ReminderOption } from "../lib/reminderOptions.ts";

interface ReminderSheetProps {
  onClose: () => void;
  lineId: string;
  lineName: string;
  cityId: string;
  direction?: number;
  station: { sn: string; order: number; nextSn: string };
}

export function ReminderSheet({ onClose, lineId, lineName, cityId, direction = 0, station }: ReminderSheetProps) {
  const { reminders, createReminder, cancelReminder, showToast, refreshReminders } = useStore();
  // 每次打开或切站都会挂载新面板，旧请求仍可更新列表，但不能再发全局提示。
  const sheet = useRef<HTMLDivElement>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [cancelingId, setCancelingId] = useState<string | null>(null);
  const [result, setResult] = useState<{ key: string; mode: "push" | "local" | "error"; message: string } | null>(null);

  useEffect(() => {
    void refreshReminders();
  }, [refreshReminders]);

  const env = getPushEnvironment();
  const availableOptions = reminderOptionsForOrder(station.order);
  const related = reminders.filter(
    (r) =>
      r.cityId === cityId &&
      r.lineId === lineId &&
      r.direction === direction &&
      r.stationOrder === station.order
  );

  const handleCreate = async (option: ReminderOption) => {
    if (busyKey) return;
    setBusyKey(option.key);
    setResult(null);
    try {
      const res = await createReminder({
        lineId,
        lineName,
        cityId,
        direction,
        stationName: station.sn,
        nextStationName: station.nextSn,
        stationOrder: station.order,
        advance: option.advance,
        kind: option.kind
      });
      if (!sheet.current || !res) return;
      setResult({ ...res, key: option.key });
      showToast(res.mode === "push" ? "已开启后台推送提醒" : "已开启本地提醒");
    } catch (err) {
      if (!sheet.current) return;
      const message = err instanceof Error ? err.message : "设置提醒失败";
      showToast(message);
      setResult({ key: option.key, mode: "error", message });
    } finally {
      setBusyKey(null);
    }
  };

  const handleCancel = async (record: WebReminder) => {
    setCancelingId(record.id);
    try {
      const ok = await cancelReminder(record);
      if (sheet.current && ok) {
        if (record.status === "active") {
          setResult((prev) => prev?.key === `${record.kind}-${record.advance}` ? null : prev);
        }
        showToast("已取消提醒");
      }
    } catch (err) {
      if (sheet.current) showToast(err instanceof Error ? err.message : "取消提醒失败");
    } finally {
      setCancelingId(null);
    }
  };

  return (
    <>
      <div className="sheet-mask" onClick={onClose} />
      <div ref={sheet} className="sheet reminder-sheet" role="dialog" aria-label="到站提醒">
        <div className="sheet-head">
          <div>
            <strong>到站提醒</strong>
            <div className="sheet-sub">
              {lineName || "线路"} · {station.sn}
            </div>
          </div>
          <button onClick={onClose} style={{ color: "var(--text-secondary)" }}>
            关闭
          </button>
        </div>

        <div className="sheet-body">
          {env.supported && env.permission !== "denied" ? (
            <div className="sheet-note">
              后台推送已可用：服务端每 15 秒检查一次车辆位置，应用退到后台也会通知。
            </div>
          ) : env.supported && env.permission === "denied" ? (
            <div className="sheet-note">
              通知权限已被拒绝：设置提醒时会改用本地提醒（仅应用前台有效），请到浏览器或系统设置中允许通知后重试。
            </div>
          ) : (
            <div className="sheet-note">
              当前将使用本地提醒：{env.reason}。应用在前台时每 15 秒检查一次。
              {env.isIOS && !env.isStandalone ? " iPhone / iPad 在「添加到主屏幕」并从图标打开后，才支持后台推送。" : ""}
            </div>
          )}

          {result ? <div className={"sheet-result " + result.mode}>{result.message}</div> : null}

          <div className="reminder-options">
            {availableOptions.map((option) => (
              <button
                key={option.key}
                className="reminder-option"
                disabled={busyKey !== null || cancelingId !== null}
                onClick={() => void handleCreate(option)}
              >
                <span className="ro-icon">
                  <BellIcon size={18} />
                </span>
                <span className="ro-body">
                  <span className="ro-label">{option.label}</span>
                  <span className="ro-sub">{option.sub}</span>
                </span>
                <span className="ro-action">{busyKey === option.key ? "设置中…" : "›"}</span>
              </button>
            ))}
          </div>

          <div className="sheet-divider" />
          <div className="reminder-existing">
            <div className="re-title">该站点的提醒</div>
            {related.length === 0 ? (
              <div className="re-empty">还没有设置提醒</div>
            ) : (
              related.map((r) => (
                <div className="reminder-row" key={r.id}>
                  <div className="rr-body">
                    <div className="rr-title">
                      {reminderRuleText(r)}
                      <span className={"rr-badge " + r.status}>{reminderStatusText(r.status)}</span>
                    </div>
                    <div className="rr-sub">
                      {r.mode === "push" ? "服务端推送" : "本地检查"} · {r.kind === "alight" ? "下车" : "到站"} · 提前 {r.advance} 站
                      {r.lastError ? " · " + r.lastError : ""}
                    </div>
                  </div>
                  <button
                    className="rr-action"
                    disabled={cancelingId !== null || (r.status === "active" && busyKey === `${r.kind}-${r.advance}`)}
                    onClick={() => void handleCancel(r)}
                  >
                    {cancelingId === r.id ? "处理中" : r.status === "active" ? "取消" : "删除"}
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="sheet-tip">提醒有效期 90 分钟，触发后自动失效。只有车辆正在接近该站时才会触发。</div>
        </div>
      </div>
    </>
  );
}
