package org.chelaileopen.app.core;

/** 页面加载数据时固定城市，未加载成功才回退当前城市。 */
public final class CityBinding {
    private String loadedCityId;

    public void loaded(String cityId) {
        this.loadedCityId = cityId == null ? "" : cityId;
    }

    /** 加载数据时的城市优先；尚未加载或为空时回退到 fallback。 */
    public String city(String fallback) {
        return or(loadedCityId, fallback);
    }

    public static String or(String bound, String fallback) {
        if (bound != null && !bound.isEmpty()) return bound;
        return fallback == null ? "" : fallback;
    }

    /** 站点解析缓存键：城市 + sId。 */
    public static String key(String cityId, String id) {
        return or(cityId, "") + "|" + (id == null ? "" : id);
    }
}
