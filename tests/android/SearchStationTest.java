package org.chelaileopen.app.core;

import java.util.Arrays;

/** 搜索结果公交站 sId → physicalStId 解析的纯逻辑测试，不联网。 */
public final class SearchStationTest {
    private static Models.NearStation station(String sId, String sn, String physicalStId, int distance) {
        Models.NearStation st = new Models.NearStation();
        st.sId = sId;
        st.sn = sn;
        st.physicalStId = physicalStId;
        st.distance = distance;
        return st;
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static Models.NearStations near(Models.NearStation... stations) {
        Models.NearStations n = new Models.NearStations();
        n.stations.addAll(Arrays.asList(stations));
        return n;
    }

    public static void main(String[] args) {
        Models.NearStations multi = near(
                station("0751-18", "解放路（东）", "phy-far", 17),
                station("0751-26", "中山公园", "phy-other", 135),
                station("0751-18", "解放路（东）", "phy-near", 0),
                station("0751-18", "解放路（东）", "", 1));
        check("phy-near".equals(multi.closestPhysicalStId("0751-18")),
                "同 sId 多个物理站时应选距离最近的");

        Models.NearStations negative = near(
                station("0751-68", "解放路（西）", "phy-unknown-distance", -1),
                station("0751-68", "解放路（西）", "phy-known", 12));
        check("phy-known".equals(negative.closestPhysicalStId("0751-68")),
                "距离未知的条目应让位给有距离的条目");

        Models.NearStations onlyNegative = near(
                station("0751-68", "解放路（西）", "phy-first", -1),
                station("0751-68", "解放路（西）", "phy-second", -1));
        check("phy-first".equals(onlyNegative.closestPhysicalStId("0751-68")),
                "都没有有效距离时保留第一条");

        check("".equals(multi.closestPhysicalStId("missing")), "没有匹配 sId 时返回空字符串");
        check("".equals(multi.closestPhysicalStId("")), "空 sId 返回空字符串");
        check("".equals(multi.closestPhysicalStId(null)), "null sId 返回空字符串");
        check("".equals(near().closestPhysicalStId("0751-18")), "空站点列表返回空字符串");

        Models.NearStations nullEntry = near(null, station("0751-18", "解放路（东）", "phy-ok", 5));
        check("phy-ok".equals(nullEntry.closestPhysicalStId("0751-18")), "null 条目应被跳过");
    }
}
