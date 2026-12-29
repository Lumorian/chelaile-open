package org.chelaileopen.app.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** 附近线路分组、方向选择等纯逻辑，方便单测与复用。 */
public final class NearbyDirection {
    private NearbyDirection() {
    }

    /** 同一条线路的上下行共享名称与线路编号，仅 direction 不同。 */
    public static String routeKey(Models.NearLine n) {
        String name = n == null || n.line == null || n.line.name == null ? "" : n.line.name.trim();
        String no = n == null || n.line == null || n.line.lineNo == null ? "" : n.line.lineNo.trim();
        if (name.isEmpty()) name = no;
        if (no.isEmpty()) no = name;
        String id = n == null || n.line == null || n.line.lineId == null ? "" : n.line.lineId;
        if (name.isEmpty()) name = id;
        return name + "|" + no;
    }

    /** 按线路名称 + 线路编号分组，保留原始顺序。 */
    public static Map<String, List<Models.NearLine>> groupLines(List<Models.NearLine> lines) {
        Map<String, List<Models.NearLine>> grouped = new LinkedHashMap<>();
        if (lines == null) return grouped;
        for (Models.NearLine n : lines) {
            if (n == null) continue;
            String key = routeKey(n);
            List<Models.NearLine> bucket = grouped.get(key);
            if (bucket == null) {
                bucket = new ArrayList<>();
                grouped.put(key, bucket);
            }
            bucket.add(n);
        }
        return grouped;
    }

    /**
     * 从同一线路的方向列表里选一个：
     * 1. 站台详情线路集合只命中一个方向时选它；
     * 2. 否则选 targetStation.distanceToSp 最小正值；
     * 3. 再无可用数据时退回第一条。
     */
    public static Models.NearLine pickDirection(List<Models.NearLine> dirs, Set<String> platformIds) {
        if (dirs == null || dirs.isEmpty()) return null;
        if (dirs.size() <= 1) return dirs.get(0);
        if (platformIds != null && !platformIds.isEmpty()) {
            Models.NearLine match = null;
            int count = 0;
            for (Models.NearLine n : dirs) {
                if (n != null && n.line != null && n.line.lineId != null
                        && !n.line.lineId.isEmpty() && platformIds.contains(n.line.lineId)) {
                    match = n;
                    count++;
                }
            }
            if (count == 1) return match;
        }
        Models.NearLine best = null;
        int bestDist = Integer.MAX_VALUE;
        for (Models.NearLine n : dirs) {
            if (n == null) continue;
            int d = n.targetStation == null ? -1 : n.targetStation.distanceToSp;
            if (d > 0 && d < bestDist) {
                bestDist = d;
                best = n;
            }
        }
        return best != null ? best : dirs.get(0);
    }

    public static String choiceKey(Models.NearLine n) {
        if (n == null || n.line == null) return "";
        if (n.line.lineId != null && !n.line.lineId.isEmpty()) return n.line.lineId;
        return routeKey(n) + "#" + n.line.direction;
    }
}
