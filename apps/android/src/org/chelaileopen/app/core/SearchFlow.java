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
        public final boolean station;

        public Target(String name, double lat, double lng, String sId, String cityId) {
            this(name, lat, lng, sId, cityId, sId != null && !sId.isEmpty());
        }

        Target(String name, double lat, double lng, String sId, String cityId, boolean station) {
            this.name = name == null ? "" : name;
            this.lat = lat;
            this.lng = lng;
            this.sId = sId == null ? "" : sId;
            this.cityId = CityBinding.or(cityId, "");
            this.station = station;
        }

        public boolean isStation() {
            return station;
        }
    }

    public static Target forStation(String name, double lat, double lng, String sId, String boundCity, String fallbackCity) {
        return new Target(name, lat, lng, sId, CityBinding.or(boundCity, fallbackCity), true);
    }

    public static Target forPlace(String name, double lat, double lng, String boundCity, String fallbackCity) {
        return new Target(name, lat, lng, "", CityBinding.or(boundCity, fallbackCity), false);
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
        private volatile int seq;
        private volatile boolean visible;

        public synchronized void onResume() {
            visible = true;
        }

        public synchronized void onPause() {
            visible = false;
            seq++;
        }

        public synchronized int next() {
            return ++seq;
        }

        /** 后台任务可安全读取，用来在发现请求已被取代时提前停止后续网络请求。 */
        public boolean current(int request) {
            return request == seq;
        }

        public boolean accept(int request) {
            return visible && current(request);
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
