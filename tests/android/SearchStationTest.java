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

    private static final class StubApi extends Api {
        double seenLat;
        double seenLng;
        String seenCityId;

        StubApi() {
            super("test-user", "999", 0, 0);
        }

        @Override
        public Models.NearStations nearStations(double lat, double lng, String cityId) {
            seenLat = lat;
            seenLng = lng;
            seenCityId = cityId;
            return near(
                    station("0751-26", "中山公园", "phy-other", 135),
                    station("0751-18", "解放路（东）", "", 0),
                    station("0751-18", "解放路（东）", "phy-far", 17),
                    station("0751-18", "解放路（东）", "phy-near", 5));
        }
    }

    public static void main(String[] args) throws Exception {
        Models.NearStations multi = near(
                station("0751-26", "中山公园", "phy-other", 135),
                station("0751-18", "解放路（东）", "", 0),
                station("0751-18", "解放路（东）", "phy-far", 17),
                station("0751-18", "解放路（东）", "phy-near", 5));
        check("phy-near".equals(multi.closestPhysicalStId("0751-18")),
                "同 sId 多个物理站时应跳过空 ID 并选最近的有效站");
        Models.NearStations unknownFirst = near(
                station("0751-18", "解放路（东）", "phy-unknown", -1),
                station("0751-18", "解放路（东）", "phy-valid", 8));
        check("phy-valid".equals(unknownFirst.closestPhysicalStId("0751-18")),
                "负距离未知站不能压过有有效距离的站");
        Models.NearStations validFirst = near(
                station("0751-18", "解放路（东）", "phy-valid", 8),
                station("0751-18", "解放路（东）", "phy-unknown", -1));
        check("phy-valid".equals(validFirst.closestPhysicalStId("0751-18")),
                "有有效距离的站不能被后出现的负距离未知站覆盖");

        check("".equals(multi.closestPhysicalStId("missing")), "没有匹配 sId 时返回空字符串");
        check("".equals(near().closestPhysicalStId("0751-18")), "空站点列表返回空字符串");

        StubApi api = new StubApi();
        String resolved = api.resolvePhysicalStId("0751-18", 24.801346, 113.594056, "241");
        check("phy-near".equals(resolved), "resolvePhysicalStId 应返回匹配物理站");
        check(api.seenLat == 24.801346 && api.seenLng == 113.594056,
                "resolvePhysicalStId 必须用搜索站点坐标查询，而不是当前位置");
        check("241".equals(api.seenCityId), "resolvePhysicalStId 必须透传搜索结果所属城市");
        check("".equals(api.resolvePhysicalStId("missing", 24.8, 113.5, "241")),
                "附近站中无匹配 sId 时返回空字符串");
        check("".equals(api.resolvePhysicalStId("", 24.8, 113.5, "241")), "空 sId 直接返回空字符串");
        System.out.println("SearchStation tests passed");
    }
}
