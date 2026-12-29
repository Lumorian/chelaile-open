import { useEffect, useState } from "react";
import { useStore } from "../store.tsx";
import { BellIcon } from "./Icons.tsx";
import {
  getPushEnvironment,
  reminderRuleText,
  reminderStatusText
} from "../push.ts";

interface ReminderSheetProps {
  open: boolean;
  onClose: () => void;
  lineId: string;
  lineName: string;
  cityId: string;
  direction?: number;
  station: { sn: string; order: number; nextSn: string } | null;
}

const OPTIONS = [
  { key: "board-0", kind: "board", advance: 0, label: "车辆到站时提醒我", sub: "上车提醒 · 车辆到达该站时通知" },
  { key: "board-1", kind: "board", advance: 1, label: "提前 1 站提醒", sub: "上车提醒 · 还有 1 站到达时通知" },
  { key: "alight-1", kind: "alight", advance: 1, label: "我要在这站下车", sub: "下车提醒 · 还有 1 站时通知" },
  { key: "alight-2", kind: "alight", advance: 2, label: "提前 2 站提醒下车", sub: "下车提醒 · 还有 2 站时通知" },
  { key: "alight-3", kind: "alight", advance: 3, label: "提前 3 站提醒下车", sub: "下车提醒 · 还有 3 站时通知" }
] as const;

export function ReminderSheet({ open, onClose, lineId, lineName, cityId, direction = 0, station }: ReminderSheetProps) {
  const { reminders, createReminder, cancelReminder, showToast, refreshReminders } = useStore();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [cancelingId, setCancelingId] = useState<string | null>(null);
  const [result, setResult] = useState<{ mode: "push" | "local"; message: string } | null>(null);

  useEffect(() => {
    if (open) {
      setResult(null);
      void refreshReminders();
    }
  }, [open, station?.sn, station?.order, refreshReminders]);

  if (!open || !station) return null;

  const env = getPushEnvironment();
  const related = reminders.filter(
    (r) => r.lineId === lineId && r.direction === direction && r.stationOrder === station.order
  );

  const handleCreate = async (option: (typeof OPTIONS)[number]) => {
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
      setResult(res);
      showToast(res.mode === "push" ? "已开启后台推送提醒" : "已开启本地提醒");
    } catch (err) {
      const message = err instanceof Error ? err.message : "设置提醒失败";
      showToast(message);
      setResult({ mode: "local", message });
    } finally {
      setBusyKey(null);
    }
  };

  const handleCancel = async (id: string) => {
    setCancelingId(id);
    const ok = await cancelReminder(id);
    if (ok) showToast("已取消提醒");
    setCancelingId(null);
  };

  return (
    <>
      <div className="sheet-mask" onClick={onClose} />
      <div className="sheet reminder-sheet" role="dialog" aria-label="到站提醒">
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
          {env.supported ? (
            <div className="sheet-note">
              后台推送已可用：服务端每 15 秒检查一次车辆位置，应用退到后台也会通知。
            </div>
          ) : (
            <div className="sheet-note">
              当前将使用本地提醒：{env.reason}。应用在前台时每 15 秒检查一次。
              {env.isIOS && !env.isStandalone ? " iPhone / iPad 在「添加到主屏幕」并从图标打开后，才支持后台推送。" : ""}
            </div>
          )}

          {result ? <div className={"sheet-result " + result.mode}>{result.message}</div> : null}

          <div className="reminder-options">
            {OPTIONS.map((option) => (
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
                    disabled={cancelingId !== null}
                    onClick={() => void handleCancel(r.id)}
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
