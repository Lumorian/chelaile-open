export interface ReminderOption {
  key: string;
  kind: "board" | "alight";
  advance: number;
  label: string;
  sub: string;
}

export const REMINDER_OPTIONS: readonly ReminderOption[] = [
  { key: "board-0", kind: "board", advance: 0, label: "车辆到站时提醒我", sub: "上车提醒 · 车辆到达该站时通知" },
  { key: "board-1", kind: "board", advance: 1, label: "提前 1 站提醒", sub: "上车提醒 · 还有 1 站到达时通知" },
  { key: "alight-1", kind: "alight", advance: 1, label: "我要在这站下车", sub: "下车提醒 · 还有 1 站时通知" },
  { key: "alight-2", kind: "alight", advance: 2, label: "提前 2 站提醒下车", sub: "下车提醒 · 还有 2 站时通知" },
  { key: "alight-3", kind: "alight", advance: 3, label: "提前 3 站提醒下车", sub: "下车提醒 · 还有 3 站时通知" }
];

/**
 * 只返回服务端 validateReminderInput 会接受的选项：
 * stationOrder 至少为 1，advance 不得超过 min(20, stationOrder)。
 * 例如站序 1 时只能提前 1 站，不能选择提前 2/3 站。
 */
export function reminderOptionsForOrder(stationOrder: number): readonly ReminderOption[] {
  const order = Number.isFinite(stationOrder) ? Math.max(1, Math.floor(stationOrder)) : 1;
  return REMINDER_OPTIONS.filter((option) => option.advance <= Math.min(20, order));
}
