package org.chelaileopen.app.core;

import java.util.ArrayList;
import java.util.HashSet;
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

    /**
     * 按线路名称 + 线路编号分组，保留原始顺序。
     * 同一组最多容纳两个方向，且方向不能重复；若起终点信息完整但无法互逆，也不合并。
     */
    public static Map<String, List<Models.NearLine>> groupLines(List<Models.NearLine> lines) {
        Map<String, List<Models.NearLine>> grouped = new LinkedHashMap<>();
        if (lines == null) return grouped;
        for (Models.NearLine n : lines) {
            if (n == null) continue;
            String base = routeKey(n);
            String key = base;
            int suffix = 1;
            List<Models.NearLine> bucket = grouped.get(key);
            while (bucket != null && !compatible(bucket, n)) {
                suffix++;
                key = base + "|group" + suffix;
                bucket = grouped.get(key);
            }
            if (bucket == null) {
                bucket = new ArrayList<>();
                grouped.put(key, bucket);
            }
            bucket.add(n);
        }
        return grouped;
    }

    private static boolean compatible(List<Models.NearLine> bucket, Models.NearLine n) {
        if (bucket.isEmpty()) return true;
        if (bucket.size() >= 2 || n.line == null) return false;
        for (Models.NearLine existing : bucket) {
            if (existing != null && existing.line != null && existing.line.direction == n.line.direction) {
                return false;
            }
        }
        Models.NearLine first = bucket.get(0);
        if (first == null || first.line == null) return true;
        String es = trim(first.line.startSn);
        String ee = trim(first.line.endSn);
        String ns = trim(n.line.startSn);
        String ne = trim(n.line.endSn);
        if (!es.isEmpty() && !ee.isEmpty() && !ns.isEmpty() && !ne.isEmpty()) {
            return ns.equals(ee) && ne.equals(es);
        }
        return true;
    }

    private static String trim(String value) {
        return value == null ? "" : value.trim();
    }

    /** 详情可能包含对向站台。只取目标站台的线路，缺失时留空以便按距离选择并重试。 */
    public static Set<String> platformLineIds(Models.StationDetail detail, String physicalStId) {
        Set<String> ids = new HashSet<>();
        if (detail == null || physicalStId == null || physicalStId.isEmpty()) return ids;
        for (Models.StationEntry entry : detail.entries) {
            if (entry == null || !physicalStId.equals(entry.physicalStId) || entry.lines == null) continue;
            for (Models.StationLine line : entry.lines) {
                if (line == null || line.line == null) continue;
                String id = line.line.lineId;
                if (id != null && !id.isEmpty()) ids.add(id);
            }
        }
        return ids;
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

    /** 始终包含方向，避免上下行共享 lineId 时无法区分。 */
    public static String choiceKey(Models.NearLine n) {
        if (n == null || n.line == null) return "";
        String base = n.line.lineId != null && !n.line.lineId.isEmpty()
                ? n.line.lineId : routeKey(n);
        return base + "#" + n.line.direction;
    }
}
