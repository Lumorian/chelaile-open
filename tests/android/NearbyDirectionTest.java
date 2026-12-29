package org.chelaileopen.app.core;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class NearbyDirectionTest {
    private static Models.NearLine line(String name, String no, String id, int dir, int dts) {
        Models.NearLine n = new Models.NearLine();
        n.line.name = name;
        n.line.lineNo = no;
        n.line.lineId = id;
        n.line.direction = dir;
        n.targetStation.distanceToSp = dts;
        return n;
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static Set<String> ids(String... values) {
        return new HashSet<>(Arrays.asList(values));
    }

    public static void main(String[] args) {
        Models.NearLine a = line("38", "2410075", "751135962641", 0, 388);
        Models.NearLine b = line("38", "2410075", "751135962642", 1, 640);
        Models.NearLine c = line("1", "2410080", "751135962651", 0, 640);

        Map<String, List<Models.NearLine>> grouped = NearbyDirection.groupLines(Arrays.asList(a, b, c));
        check(grouped.size() == 2, "同名同编号上下行应合并为一组");
        List<Models.NearLine> g38 = grouped.get(NearbyDirection.routeKey(a));
        check(g38 != null && g38.size() == 2, "38 路应保留两个方向");

        Models.NearLine sameName = line("38", "2410099", "other", 0, 100);
        check(NearbyDirection.groupLines(Arrays.asList(a, sameName)).size() == 2,
                "同名但编号不同应分成两组");

        Models.NearLine noName = line("", "2410075", "id", 0, 10);
        check("2410075|2410075".equals(NearbyDirection.routeKey(noName)),
                "名称缺失时用编号兜底");

        check(NearbyDirection.pickDirection(Arrays.asList(a, b), null) == a,
                "无站台集合时选距离更小的方向");
        check(NearbyDirection.pickDirection(Arrays.asList(a, b), Collections.<String>emptySet()) == a,
                "空站台集合时回退距离启发式");
        check(NearbyDirection.pickDirection(Arrays.asList(a, b), ids("751135962642")) == b,
                "站台集合只命中一个方向时应选该方向");
        check(NearbyDirection.pickDirection(Arrays.asList(a, b), ids("751135962641", "751135962642")) == a,
                "双向都命中时回退距离启发式");
        check(NearbyDirection.pickDirection(Arrays.asList(a, b), ids("unknown")) == a,
                "站台集合无命中时回退距离启发式");
        check(NearbyDirection.pickDirection(Collections.singletonList(c), ids("751135962642")) == c,
                "单方向线路直接保留");

        Models.NearLine n1 = line("9", "n", "id9a", 0, -1);
        Models.NearLine n2 = line("9", "n", "id9b", 1, 0);
        check(NearbyDirection.pickDirection(Arrays.asList(n1, n2), null) == n1,
                "没有有效距离时退回第一条");

        check("751135962641#0".equals(NearbyDirection.choiceKey(a)), "choiceKey 使用 lineId + 方向");
        Models.NearLine shared0 = line("9", "n", "shared", 0, 5);
        Models.NearLine shared1 = line("9", "n", "shared", 1, 6);
        check(!NearbyDirection.choiceKey(shared0).equals(NearbyDirection.choiceKey(shared1)),
                "上下行共享 lineId 时 choiceKey 仍应区分方向");
        Models.NearLine noId = line("9", "n", "", 1, 5);
        check("9|n#1".equals(NearbyDirection.choiceKey(noId)), "无 lineId 时使用分组 + 方向");
        check("".equals(NearbyDirection.choiceKey(null)), "空输入安全");
        Models.NearLine dup0a = line("3", "300", "dupA", 0, 10);
        dup0a.line.startSn = "A";
        dup0a.line.endSn = "B";
        Models.NearLine dup0b = line("3", "300", "dupB", 0, 20);
        dup0b.line.startSn = "A";
        dup0b.line.endSn = "B";
        Map<String, List<Models.NearLine>> dupResult =
                NearbyDirection.groupLines(Arrays.asList(dup0a, dup0b));
        check(dupResult.size() == 2, "同方向重复条目不应并入同一上下行组");

        Models.NearLine a0 = line("7", "700", "a0", 0, 10);
        a0.line.startSn = "A";
        a0.line.endSn = "B";
        Models.NearLine b0 = line("7", "700", "b0", 0, 11);
        b0.line.startSn = "A";
        b0.line.endSn = "C";
        Models.NearLine b1 = line("7", "700", "b1", 1, 12);
        b1.line.startSn = "C";
        b1.line.endSn = "A";
        Models.NearLine a1 = line("7", "700", "a1", 1, 13);
        a1.line.startSn = "B";
        a1.line.endSn = "A";
        Map<String, List<Models.NearLine>> unrelated =
                NearbyDirection.groupLines(Arrays.asList(a0, b0, b1, a1));
        check(unrelated.size() == 2, "同名同编号但起终点不互逆的线路不应混为一组");
        for (List<Models.NearLine> bucket : unrelated.values()) {
            check(bucket.size() == 2, "每组应只包含一对互逆方向");
        }

        check(NearbyDirection.groupLines(null).isEmpty(), "空列表安全");
        check(NearbyDirection.pickDirection(Collections.<Models.NearLine>emptyList(), null) == null,
                "空方向列表安全");

        System.out.println("NearbyDirection tests passed");
    }
}
