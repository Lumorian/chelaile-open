package org.chelaileopen.app.core;

public final class BoardingStopTest {
    private static void expect(Models.Detail detail, int order, String expected) {
        detail.targetOrder = order;
        String actual = Format.primary(detail);
        if (!expected.equals(actual)) throw new AssertionError(order + ": " + actual);
    }

    public static void main(String[] args) {
        Models.Detail detail = new Models.Detail();
        Models.Bus front = new Models.Bus();
        front.order = 6;
        Models.Bus back = new Models.Bus();
        back.order = 3;
        detail.buses.add(front);
        detail.buses.add(back);
        Models.BusTravel travel = new Models.BusTravel();
        travel.order = 8;
        travel.travelTime = 121;
        front.travels.add(travel);
        expect(detail, 8, "还有 2 站 · 约 3 分钟");
        expect(detail, 7, "还有 1 站");
        expect(detail, 6, "车辆即将到站");
        expect(detail, 5, "还有 2 站");
        expect(detail, 2, "车辆已过站");
        detail.buses.clear();
        expect(detail, 8, "暂无实时数据");
    }
}
