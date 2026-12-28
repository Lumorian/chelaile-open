import type { City } from "./types.ts";

/** goocity /city/moreCities 的原始城市条目（字段名与线上 JSON 一致）。 */
export interface GoocityCity {
  cityId?: string;
  cityName?: string;
  pinyin?: string;
  cityVersion?: number;
  hot?: number;
  supTBS?: number;
  supportSubway?: number;
  [key: string]: unknown;
}

/** moreCities 条目 → 统一 City；moreCities 用 `supTBS` 表示地铁支持。 */
export function cityFromGoocity(raw: GoocityCity): City {
  return {
    cityId: String(raw.cityId ?? ""),
    cityName: String(raw.cityName ?? ""),
    pinyin: String(raw.pinyin ?? ""),
    cityVersion: Number(raw.cityVersion ?? 0),
    hot: Number(raw.hot ?? 0),
    supportSubway: Number(raw.supTBS ?? raw.supportSubway ?? 0)
  };
}

/**
 * 合并两个来源：
 * - goocity /city/moreCities：494 城，含天津/广州/深圳/厦门/兰州/洛阳等 6 个旧接口缺失城市；
 * - 旧 /cdatasource/citylist?type=all 的 allRealtimeCity：500 城，含 12 个仅旧接口有的城市
 *   （如台北、万荣、文山、如东、保定各线、左权等）。
 *
 * 同一 cityId 以 moreCities 为准（hot / supTBS 更准确）。旧 citylist 的 hot 语义相反
 * （500 城中 491 个为 1，9 个热门城市反而为 0），不能直接当热门标记，
 * 因此旧来源独有的 12 城 hot 归 0；结果按 hot 降序稳定排序（仅 moreCities 的 12 个热门在前）。
 */
export function mergeCityLists(goocity: GoocityCity[], legacy: City[]): City[] {
  const byId = new Map<string, City>();
  for (const raw of goocity) {
    const city = cityFromGoocity(raw);
    if (city.cityId && city.cityName) byId.set(city.cityId, city);
  }
  for (const city of legacy) {
    if (!city || !city.cityId || !city.cityName) continue;
    if (!byId.has(city.cityId)) byId.set(city.cityId, { ...city, hot: 0 });
  }
  return [...byId.values()].sort((a, b) => b.hot - a.hot);
}
