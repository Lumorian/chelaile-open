package org.chelaileopen.app.core;

import java.util.List;

/** 搜索流程的纯逻辑：目标解析、坐标转换、请求防乱序、站点打开参数。 */
public final class SearchFlow {
    private SearchFlow() {
    }

    public static final class Target {
        public final String name;
        public final double lat;
        public final double lng;
        public final String sId;
        public final String cityId;

        public Target(String name, double lat, double lng, String sId, String cityId) {
            this.name = name == null ? "" : name;
            this.lat = lat;
            this.lng = lng;
            this.sId = sId == null ? "" : sId;
            this.cityId = CityBinding.or(cityId, "");
        }

        public boolean isStation() {
            return !sId.isEmpty();
        }
    }

    public static Target forStation(String name, double lat, double lng, String sId, String boundCity, String fallbackCity) {
        return new Target(name, lat, lng, sId, CityBinding.or(boundCity, fallbackCity));
    }

    public static Target forPlace(String name, double lat, double lng, String boundCity, String fallbackCity) {
        return new Target(name, lat, lng, "", CityBinding.or(boundCity, fallbackCity));
    }

    public static boolean opensStationOnTap(Target target) {
        return target != null && target.isStation();
    }

    public static boolean showsViewAllLines(Target target, List<?> options) {
        return target != null && target.isStation();
    }

    public static boolean showsRouteLink(Target target) {
        return target != null && target.isStation();
    }

    public static double[] toWgs(double lat, double lng, String gpsType) {
        if ("gcj".equalsIgnoreCase(gpsType)) return Geo.gcj02ToWgs84(lat, lng);
        if ("bd".equalsIgnoreCase(gpsType)) return Geo.bd09ToWgs84(lat, lng);
        return new double[]{lat, lng};
    }

    public static final class Requests {
        private int seq;
        private boolean visible;

        public void onResume() {
            visible = true;
        }

        public void onPause() {
            visible = false;
            seq++;
        }

        public int next() {
            return ++seq;
        }

        public boolean accept(int request) {
            return visible && request == seq;
        }
    }

    public static final class StationOpen {
        public final String cityId;
        public final String sId;
        public final String name;
        public final double lat;
        public final double lng;
        public final String cacheKey;

        StationOpen(String cityId, String sId, String name, double lat, double lng) {
            this.cityId = cityId;
            this.sId = sId;
            this.name = name;
            this.lat = lat;
            this.lng = lng;
            this.cacheKey = CityBinding.key(cityId, sId);
        }

        public boolean valid() {
            return !sId.isEmpty();
        }
    }

    public static StationOpen stationOpen(Target target, String fallbackCity) {
        if (target == null) return stationOpen("", "", 0, 0, "", fallbackCity);
        return stationOpen(target.sId, target.name, target.lat, target.lng, target.cityId, fallbackCity);
    }

    public static StationOpen stationOpen(String sId, String name, double lat, double lng,
                                          String boundCity, String fallbackCity) {
        String sid = sId == null ? "" : sId;
        String safeName = name == null ? "" : name;
        String cityId = CityBinding.or(boundCity, fallbackCity);
        return new StationOpen(cityId, sid, safeName, lat, lng);
    }
}
