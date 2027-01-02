package org.chelaileopen.app.core;

import java.util.Arrays;
import java.util.Collections;
import java.util.Map;

/** 搜索站解析、搜索目标、坐标转换、城市绑定与请求参数的纯逻辑测试，不联网。 */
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
                    station("0751-18", "解放路（东）", "phy-near", 5),
                    station("0751-18", "解放路（东）", "phy-far", 17));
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
        Models.NearStations nearestFirst = near(
                station("0751-18", "解放路（东）", "phy-near", 5),
                station("0751-18", "解放路（东）", "phy-far", 17));
        check("phy-near".equals(nearestFirst.closestPhysicalStId("0751-18")),
                "最近的有效物理站出现在列表前面时也应被选中");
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

        SearchFlow.Target stationTarget = SearchFlow.forStation("解放路（东）", 24.8, 113.5, "0751-18", "241", "999");
        check("解放路（东）".equals(stationTarget.name), "forStation 应保留站名");
        check("0751-18".equals(stationTarget.sId), "forStation 应保留 sId");
        check("241".equals(stationTarget.cityId), "forStation 应绑定搜索结果城市");
        check(stationTarget.lat == 24.8 && stationTarget.lng == 113.5, "forStation 应保留坐标");
        check(stationTarget.isStation(), "forStation 目标应为公交站");
        check(SearchFlow.opensStationOnTap(stationTarget), "公交站点击应打开站点详情");
        check(SearchFlow.showsViewAllLines(stationTarget, Collections.emptyList()),
                "公交站空线路列表也应显示查看全部线路");
        check(SearchFlow.showsViewAllLines(stationTarget, Collections.singletonList("l1")),
                "公交站有线路选项时应显示查看全部线路");
        check(SearchFlow.showsRouteLink(stationTarget), "公交站应显示线路入口");

        SearchFlow.Target noSidStation = SearchFlow.forStation("无编号站", 24.8, 113.5, "", "241", "999");
        check(noSidStation.isStation(), "缺少 sId 的公交站仍应识别为公交站");
        check(SearchFlow.opensStationOnTap(noSidStation), "缺少 sId 的公交站点击仍走站点详情入口");
        check(SearchFlow.showsViewAllLines(noSidStation, Collections.emptyList()),
                "缺少 sId 的公交站仍显示查看全部线路");
        check(SearchFlow.showsRouteLink(noSidStation), "缺少 sId 的公交站仍显示线路入口");
        check(!SearchFlow.stationOpen(noSidStation, "999").valid(), "缺少 sId 的站点打开参数应无效");

        SearchFlow.Target placeTarget = SearchFlow.forPlace("中山公园", 24.7, 113.4, "241", "999");
        check("中山公园".equals(placeTarget.name), "forPlace 应保留地名");
        check("".equals(placeTarget.sId), "地名目标没有 sId");
        check("241".equals(placeTarget.cityId), "forPlace 应绑定搜索结果城市");
        check(placeTarget.lat == 24.7 && placeTarget.lng == 113.4, "forPlace 应保留坐标");
        check(!placeTarget.isStation(), "forPlace 目标不是公交站");
        check(!SearchFlow.opensStationOnTap(placeTarget), "地名结果点击不应打开站点详情");
        check(!SearchFlow.showsViewAllLines(placeTarget, Collections.emptyList()),
                "地名结果不显示查看全部线路");
        check(!SearchFlow.showsViewAllLines(placeTarget, Collections.singletonList("l1")),
                "地名结果有线路选项也不显示查看全部线路");
        check(!SearchFlow.showsRouteLink(placeTarget), "地名结果不显示线路入口");

        check("999".equals(SearchFlow.forStation("解放路（东）", 24.8, 113.5, "0751-18", null, "999").cityId),
                "forStation 绑定城市为 null 时回退默认城市");
        check("999".equals(SearchFlow.forStation("解放路（东）", 24.8, 113.5, "0751-18", "", "999").cityId),
                "forStation 绑定城市为空串时回退默认城市");
        check("999".equals(SearchFlow.forPlace("中山公园", 24.7, 113.4, null, "999").cityId),
                "forPlace 绑定城市为 null 时回退默认城市");
        check("999".equals(SearchFlow.forPlace("中山公园", 24.7, 113.4, "", "999").cityId),
                "forPlace 绑定城市为空串时回退默认城市");

        double[] wgs = SearchFlow.toWgs(24.8, 113.5, "wgs");
        check(wgs.length == 2 && wgs[0] == 24.8 && wgs[1] == 113.5, "wgs 坐标应保持不变");
        double[] bd = SearchFlow.toWgs(24.8, 113.5, "bd");
        double[] expectedBd = Geo.bd09ToWgs84(24.8, 113.5);
        check(bd.length == 2 && bd[0] == expectedBd[0] && bd[1] == expectedBd[1],
                "bd 坐标应转换为 WGS84");
        double[] gcj = SearchFlow.toWgs(24.8, 113.5, "gcj");
        double[] expectedGcj = Geo.gcj02ToWgs84(24.8, 113.5);
        check(gcj.length == 2 && gcj[0] == expectedGcj[0] && gcj[1] == expectedGcj[1],
                "gcj 坐标应转换为 WGS84");

        SearchFlow.StationOpen stationOpen = SearchFlow.stationOpen(stationTarget, "999");
        check("241".equals(stationOpen.cityId), "stationOpen 应使用目标绑定的城市");
        check("0751-18".equals(stationOpen.sId), "stationOpen 应保留 sId");
        check("解放路（东）".equals(stationOpen.name), "stationOpen 应保留站名");
        check(stationOpen.lat == 24.8 && stationOpen.lng == 113.5, "stationOpen 应保留坐标");
        check("241|0751-18".equals(stationOpen.cacheKey), "stationOpen 缓存键应为 城市|sId");
        check(stationOpen.valid(), "有 sId 的 stationOpen 应有效");

        SearchFlow.StationOpen emptySid = SearchFlow.stationOpen("", "解放路（东）", 24.8, 113.5, "241", "999");
        check(!emptySid.valid(), "空 sId 的 stationOpen 应无效");

        SearchFlow.StationOpen emptyBound = SearchFlow.stationOpen("0751-18", "解放路（东）", 24.8, 113.5, "", "999");
        check("999".equals(emptyBound.cityId), "stationOpen 绑定城市为空时应回退");
        check("999|0751-18".equals(emptyBound.cacheKey), "回退城市的缓存键应为 999|sId");
        check(emptyBound.valid(), "回退城市后的 stationOpen 仍应有效");

        SearchFlow.StationOpen nullBound = SearchFlow.stationOpen("0751-18", "解放路（东）", 24.8, 113.5, null, "999");
        check("999".equals(nullBound.cityId), "stationOpen 绑定城市为 null 时应回退");

        SearchFlow.StationOpen nullName = SearchFlow.stationOpen("0751-18", null, 24.8, 113.5, "241", "999");
        check("".equals(nullName.name), "stationOpen 的 null 站名应规范化为空串");
        check(nullName.valid(), "null 站名不应影响 stationOpen 有效性");

        SearchFlow.Requests requests = new SearchFlow.Requests();
        int preResume = requests.next();
        check(!requests.accept(preResume), "onResume 前的 token 不应被接受");
        check(requests.current(preResume), "后台取消检查只判断请求是否被取代，不依赖可见性");
        requests.onResume();
        int token1 = requests.next();
        check(requests.accept(token1), "onResume 后 next() 的 token 应被接受");
        int token2 = requests.next();
        check(!requests.accept(token1), "新的 next() 应使旧 token 失效（最后者生效）");
        check(!requests.current(token1), "后台取消检查应判定被取代的旧请求已过期");
        check(requests.current(token2), "后台取消检查应保留最新请求");
        check(requests.accept(token2), "最新 token 应被接受");
        requests.onPause();
        check(!requests.accept(token2), "onPause 后当前 token 应失效");
        check(!requests.current(token2), "onPause 后后台取消检查也应判定旧请求已过期");
        requests.onResume();
        check(!requests.accept(token2), "仅 onResume 不应复活旧 token");
        check(!requests.current(token2), "仅 onResume 不应复活旧请求的取消检查");
        int token3 = requests.next();
        check(requests.accept(token3), "resume 后新的 next() 应被接受");

        CityBinding binding = new CityBinding();
        check("999".equals(binding.city("999")), "未加载城市时应返回回退城市");
        binding.loaded("241");
        check("241".equals(binding.city("999")), "loaded 后应返回绑定城市");
        binding.loaded("");
        check("999".equals(binding.city("999")), "loaded 空城市应回退");
        binding.loaded(null);
        check("999".equals(binding.city("999")), "loaded null 城市应回退");

        check("241".equals(CityBinding.or("241", "999")), "CityBinding.or 应优先绑定城市");
        check("999".equals(CityBinding.or(null, "999")), "CityBinding.or 绑定城市为 null 时应回退");
        check("999".equals(CityBinding.or("", "999")), "CityBinding.or 绑定城市为空串时应回退");
        check("241|s1".equals(CityBinding.key("241", "s1")), "CityBinding.key 应生成 城市|id");

        Map<String, String> place = api.placeSearchParams("  解放路  ", "241");
        check("解放路".equals(place.get("key")), "placeSearchParams 应裁剪搜索词");
        check("241".equals(place.get("cityId")), "placeSearchParams 应使用指定城市");
        check("999".equals(api.placeSearchParams("解放路", null).get("cityId")),
                "placeSearchParams cityId 为 null 时保留基础城市");
        check("999".equals(api.placeSearchParams("解放路", "").get("cityId")),
                "placeSearchParams cityId 为空串时保留基础城市");

        Map<String, String> nearParams = api.nearStationsParams(24.801346, 113.594056, "241");
        check("241".equals(nearParams.get("cityId")), "nearStationsParams 应使用指定城市");
        check("24.801346".equals(nearParams.get("lat"))
                        && "24.801346".equals(nearParams.get("geo_lat")),
                "nearStationsParams 的 lat 与 geo_lat 都应使用查询坐标");
        check("113.594056".equals(nearParams.get("lng"))
                        && "113.594056".equals(nearParams.get("geo_lng")),
                "nearStationsParams 的 lng 与 geo_lng 都应使用查询坐标");
        check("2".equals(nearParams.get("cityState")), "nearStationsParams 应带 cityState=2");

        Map<String, String> dep = api.depTimeTableParams("l1", "解放路", 1, 3, "241");
        check("241".equals(dep.get("cityId")), "depTimeTableParams 应使用指定城市而非基础城市");
        check("l1".equals(dep.get("lineId")), "depTimeTableParams 应带 lineId");
        check("1".equals(dep.get("direction")), "depTimeTableParams 应带 direction");
        check("3".equals(dep.get("targetOrder")), "depTimeTableParams 应带 targetOrder");
        check("999".equals(api.depTimeTableParams("l1", "解放路", 1, 3, null).get("cityId")),
                "depTimeTableParams cityId 为 null 时应回退基础城市");
        check("999".equals(api.depTimeTableParams("l1", "解放路", 1, 3, "").get("cityId")),
                "depTimeTableParams cityId 为空串时应回退基础城市");

        Map<String, String> summary = api.lineSummaryParams("l1", "解放路", 1, "241");
        check("241".equals(summary.get("cityId")), "lineSummaryParams 应使用指定城市");
        check("l1".equals(summary.get("lineId")), "lineSummaryParams 应带 lineId");
        check("1".equals(summary.get("direction")), "lineSummaryParams 应带 direction");
        check("999".equals(api.lineSummaryParams("l1", "解放路", 1, null).get("cityId")),
                "lineSummaryParams cityId 为 null 时应回退基础城市");

        System.out.println("SearchStation tests passed");
    }
}
