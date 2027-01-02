package org.chelaileopen.app.ui;

import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.chelaileopen.app.MainActivity;
import org.chelaileopen.app.R;
import org.chelaileopen.app.core.CityBinding;
import org.chelaileopen.app.core.Geo;
import org.chelaileopen.app.core.Models;
import org.chelaileopen.app.core.SearchFlow;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** 搜索：线路号/线路名；搜地点/公交站，公交站可看全部线路，也可按当前位置推荐直达。 */
public class SearchScreen extends Screen {
    private EditText input;
    private LinearLayout results;
    private TextView hint;
    private TextView lineTab;
    private TextView placeTab;
    private boolean placeMode;
    private Models.PlaceSearch lastPlaces;
    private String placeCityId;
    private String resultCityId;
    private String settledHint = "";
    private String resultsHint = "";
    private final SearchFlow.Requests requests = new SearchFlow.Requests();
    private final Map<String, String> physicalStIdCache = new HashMap<>();

    public SearchScreen(MainActivity host) {
        super(host);
    }

    @Override
    public String title() {
        return "搜索";
    }

    @Override
    protected View build() {
        ScrollView scroll = new ScrollView(host);
        scroll.setBackgroundColor(Ui.BG);
        scroll.setFillViewport(true);
        LinearLayout root = Ui.column(host);
        root.setPadding(Ui.dp(host, 14), Ui.dp(host, 12), Ui.dp(host, 14), Ui.dp(host, 28));

        LinearLayout modes = Ui.row(host);
        lineTab = modeButton("线路", false);
        placeTab = modeButton("地点", true);
        lineTab.setContentDescription("按线路搜索");
        placeTab.setContentDescription("按地点搜索");
        LinearLayout.LayoutParams ml1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        ml1.rightMargin = Ui.dp(host, 8);
        modes.addView(lineTab, ml1);
        modes.addView(placeTab, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        lineTab.setOnClickListener(v -> setMode(false));
        placeTab.setOnClickListener(v -> setMode(true));
        root.addView(modes);

        LinearLayout bar = Ui.row(host);
        bar.setPadding(0, Ui.dp(host, 10), 0, 0);
        input = new EditText(host);
        input.setHint("线路号，如 38、101");
        input.setHintTextColor(Ui.FAINT);
        input.setTextColor(Ui.TEXT);
        input.setTextSize(Ui.sp(host, 15));
        input.setSingleLine(true);
        input.setBackground(Ui.surface(host, Ui.SURFACE, Ui.dp(host, 10)));
        input.setPadding(Ui.dp(host, 12), Ui.dp(host, 8), Ui.dp(host, 12), Ui.dp(host, 8));
        input.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        input.setOnEditorActionListener((v, actionId, event) -> {
            doSearch(input.getText().toString());
            return true;
        });
        bar.addView(input, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView btn = Ui.button(host, "搜索", Ui.ACCENT, Ui.ON_ACCENT, v -> doSearch(input.getText().toString()));
        LinearLayout.LayoutParams blp = Ui.wrapWrap();
        blp.leftMargin = Ui.dp(host, 8);
        bar.addView(btn, blp);
        root.addView(bar);

        final String initialHint = "在 " + app.cityName() + " 搜索线路；切换到「地点」可按地名找公交站";
        hint = Ui.text(host, initialHint, 12, Ui.MUTED, false);
        settledHint = initialHint;
        LinearLayout.LayoutParams hlp = Ui.matchWrap();
        hlp.topMargin = Ui.dp(host, 10);
        Ui.liveRegion(hint);
        root.addView(hint, hlp);

        results = Ui.column(host);
        LinearLayout.LayoutParams rlp = Ui.matchWrap();
        rlp.topMargin = Ui.dp(host, 10);
        root.addView(results, rlp);

        scroll.addView(root);
        updateModeStyles();
        return scroll;
    }

    private TextView modeButton(String text, boolean place) {
        TextView t = Ui.button(host, text, Ui.SURFACE2, Ui.MUTED, v -> setMode(place));
        return t;
    }

    private void setMode(boolean place) {
        placeMode = place;
        updateModeStyles();
        if (input != null) {
            input.setHint(place ? "地点/地标/公交站，如 天安门、韶关东站" : "线路号，如 38、101");
        }
        showHint(place
                ? "搜索地点或公交站；点公交站查看经过本站的全部线路，点地点可按当前位置推荐直达路线"
                : "在 " + app.cityName() + " 的线路表里搜索，离线也能用（首次需联网下载线路表）");
        if (results != null) results.removeAllViews();
        lastPlaces = null;
        placeCityId = null;
        resultCityId = null;
        resultsHint = "";
        requests.next();
    }

    private void updateModeStyles() {
        if (lineTab == null) return;
        lineTab.setBackground(Ui.surface(host, placeMode ? Ui.SURFACE2 : Ui.ACCENT_DIM, Ui.dp(host, 10)));
        lineTab.setTextColor(placeMode ? Ui.MUTED : Ui.ACCENT);
        placeTab.setBackground(Ui.surface(host, placeMode ? Ui.ACCENT_DIM : Ui.SURFACE2, Ui.dp(host, 10)));
        placeTab.setTextColor(placeMode ? Ui.ACCENT : Ui.MUTED);
        lineTab.setSelected(!placeMode);
        placeTab.setSelected(placeMode);
    }

    private void doSearch(String keyword) {
        final String kw = keyword == null ? "" : keyword.trim();
        if (kw.isEmpty()) {
            toast(placeMode ? "请输入地点或公交站名" : "请输入线路号或线路名");
            return;
        }
        final int request = requests.next();
        busyHint("正在搜索「" + kw + "」…");
        if (placeMode) {
            final String cityId = app.cityId();
            app.run(() -> app.api.searchPlaces(kw, cityId), places -> {
                if (!requests.accept(request)) return;
                lastPlaces = places;
                placeCityId = cityId;
                resultCityId = cityId;
                if (places == null || places.count() == 0) {
                    resultsHint = "没有找到「" + kw + "」相关的地点或公交站";
                    showHint(resultsHint);
                    results.removeAllViews();
                    return;
                }
                resultsHint = "找到 " + places.pois.size() + " 个地点、" + places.stations.size()
                        + " 个公交站、" + places.lines.size() + " 条相关线路";
                showHint(resultsHint);
                renderPlaces(places);
            }, error -> {
                if (!requests.accept(request)) return;
                resultsHint = "搜索失败：" + friendly(error);
                showHint(resultsHint);
            });
            return;
        }
        final String cityId = app.cityId();
        app.run(() -> app.searchLines(kw, cityId), lines -> {
            if (!requests.accept(request)) return;
            resultCityId = cityId;
            resultsHint = "在 " + app.cityName() + " 找到 " + lines.size() + " 条线路";
            showHint(resultsHint);
            renderLines(lines);
        }, error -> {
            if (!requests.accept(request)) return;
            resultsHint = "搜索失败：" + friendly(error);
            showHint(resultsHint);
        });
    }

    private void renderPlaces(Models.PlaceSearch places) {
        results.removeAllViews();
        if (places == null) return;
        final String boundCity = CityBinding.or(placeCityId, CityBinding.or(resultCityId, app.cityId()));
        if (!places.lines.isEmpty()) {
            section("相关线路");
            for (int i = 0; i < Math.min(10, places.lines.size()); i++) {
                renderLineCard(places.lines.get(i), null);
            }
        }
        if (!places.pois.isEmpty()) {
            section("地点");
            for (int i = 0; i < Math.min(10, places.pois.size()); i++) {
                Models.Poi poi = places.pois.get(i);
                double[] wgs = SearchFlow.toWgs(poi.lat, poi.lng, places.gpsType);
                int dist = Geo.distance(app.lat(), app.lng(), wgs[0], wgs[1]);
                String sub = poi.address.isEmpty() ? poi.sn : poi.address;
                if (!poi.sn1Tag.isEmpty()) sub = sub.isEmpty() ? poi.sn1Tag : poi.sn1Tag + "，" + sub;
                SearchFlow.Target target = SearchFlow.forPlace(poi.title(), wgs[0], wgs[1], boundCity, app.cityId());
                renderPlaceCard(target, target.name, sub, dist, "地点");
            }
        }
        if (!places.stations.isEmpty()) {
            section("公交站");
            for (int i = 0; i < Math.min(12, places.stations.size()); i++) {
                Models.PlaceStation st = places.stations.get(i);
                double[] sw = SearchFlow.toWgs(st.lat, st.lng, st.gpsType);
                int dist = Geo.distance(app.lat(), app.lng(), sw[0], sw[1]);
                String sub = st.stopNum > 0
                        ? st.stopNum + " 条线路经过，点击查看"
                        : "点击查看经过本站的线路";
                SearchFlow.Target target = SearchFlow.forStation(st.sn, sw[0], sw[1], st.sId, boundCity, app.cityId());
                renderPlaceCard(target, target.name, sub, dist, "公交站");
            }
        }
    }

    private void section(String title) {
        TextView tv = Ui.text(host, title, 13, Ui.MUTED, true);
        Ui.heading(tv);
        LinearLayout.LayoutParams lp = Ui.matchWrap();
        lp.topMargin = Ui.dp(host, results.getChildCount() == 0 ? 2 : 10);
        lp.bottomMargin = Ui.dp(host, 4);
        results.addView(tv, lp);
    }

    private void renderPlaceCard(SearchFlow.Target target, String title, String subtitle, int distance, String kind) {
        LinearLayout card = Ui.card(host);
        card.setClickable(true);
        Ui.setRipple(card);
        card.setOnClickListener(v -> {
            if (SearchFlow.opensStationOnTap(target)) openStation(target);
            else recommend(target);
        });
        String distText = distance >= 0 ? Geo.formatDistance(distance) : "";
        LinearLayout top = Ui.row(host);
        top.addView(Ui.text(host, title, 16, Ui.TEXT, true), new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        if (distance >= 0) top.addView(Ui.chip(host, distText, Ui.SURFACE2, Ui.MUTED));
        card.addView(top);
        String subText = subtitle == null || subtitle.isEmpty() ? kind : kind + "：" + subtitle;
        TextView sub = Ui.text(host, subText, 12, Ui.MUTED, false);
        LinearLayout.LayoutParams lp = Ui.matchWrap();
        lp.topMargin = Ui.dp(host, 4);
        card.addView(sub, lp);
        Ui.accessibleButton(card, title
                + (distText.isEmpty() ? "" : "，距离 " + distText)
                + "，" + subText
                + (SearchFlow.opensStationOnTap(target) ? "，点按查看本站线路" : "，点按查看乘车推荐"));
        if (SearchFlow.showsRouteLink(target)) {
            TextView route = Ui.text(host, "从当前位置到这里 →", 12, Ui.ACCENT, true);
            route.setClickable(true);
            route.setFocusable(true);
            route.setPadding(0, Ui.dp(host, 6), 0, 0);
            // 卡片本身合并朗读，路线入口是独立操作，需要单独暴露给 TalkBack。
            route.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
            route.setOnClickListener(v -> recommend(target));
            card.addView(route, Ui.matchWrap());
        }
        LinearLayout.LayoutParams clp = Ui.matchWrap();
        clp.bottomMargin = Ui.dp(host, 10);
        results.addView(card, clp);
    }

    private void renderLineCard(Models.Line line, String extra) {
        LinearLayout card = Ui.card(host);
        card.setClickable(true);
        Ui.setRipple(card);
        final String cityId = CityBinding.or(resultCityId, app.cityId());
        card.setOnClickListener(v -> host.push(new LineScreen(host, line, 0, null, cityId)));
        LinearLayout row = Ui.row(host);
        TextView name = Ui.text(host, LineScreen.displayName(line), 17, Ui.TEXT, true);
        row.addView(name, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        String timeText = "";
        if (!line.firstTime.isEmpty() || !line.lastTime.isEmpty()) {
            timeText = line.firstTime + "-" + line.lastTime;
            row.addView(Ui.chip(host, timeText, Ui.SURFACE2, Ui.MUTED));
        }
        card.addView(row);
        String start = line.startSn == null ? "" : line.startSn;
        String end = line.endSn == null ? "" : line.endSn;
        String dir = start + "  →  " + end;
        if (extra != null && !extra.isEmpty()) dir = extra + "：" + dir;
        TextView d = Ui.text(host, dir, 12, Ui.MUTED, false);
        LinearLayout.LayoutParams lp = Ui.matchWrap();
        lp.topMargin = Ui.dp(host, 4);
        card.addView(d, lp);
        String desc = LineScreen.displayName(line)
                + (extra != null && !extra.isEmpty() ? "，" + extra : "")
                + "，从 " + (start.isEmpty() ? "起点" : start) + " 开往 " + (end.isEmpty() ? "终点" : end)
                + (timeText.isEmpty() ? "" : "，运营时间 " + timeText)
                + "，点按查看线路";
        Ui.accessibleButton(card, desc);
        LinearLayout.LayoutParams clp = Ui.matchWrap();
        clp.bottomMargin = Ui.dp(host, 10);
        results.addView(card, clp);
    }

    private void renderLines(List<Models.Line> lines) {
        results.removeAllViews();
        for (Models.Line line : lines) renderLineCard(line, null);
    }

    /** 搜索结果转站点详情：先按站点坐标把 sId 换成 physicalStId，再复用附近页的站点详情。 */
    private void openStation(SearchFlow.Target target) {
        // 站点详情归属搜索时的城市，别被随后完成的定位切换带偏。
        final SearchFlow.StationOpen open = SearchFlow.stationOpen(target, app.cityId());
        if (!open.valid()) {
            toast("该站点没有详情");
            return;
        }
        final int request = requests.next();
        restoreHint();
        String cached = physicalStIdCache.get(open.cacheKey);
        if (cached != null && !cached.isEmpty()) {
            if (requests.accept(request)) host.push(new StationScreen(host, cached, open.name, open.cityId));
            return;
        }
        toast("正在打开「" + open.name + "」…");
        app.run(() -> app.api.resolvePhysicalStId(open.sId, open.lat, open.lng, open.cityId), physicalId -> {
            if (!requests.accept(request)) return;
            if (physicalId == null || physicalId.isEmpty()) {
                toast("没有找到该站点的线路信息");
                return;
            }
            physicalStIdCache.put(open.cacheKey, physicalId);
            host.push(new StationScreen(host, physicalId, open.name, open.cityId));
        }, error -> {
            if (!requests.accept(request)) return;
            toast("打开站点失败：" + friendly(error));
        });
    }

    @Override
    public void onResume() {
        requests.onResume();
        restoreHint();
    }

    @Override
    public void onPause() {
        requests.onPause();
        restoreHint();
    }

    private void showHint(String text) {
        settledHint = text == null ? "" : text;
        if (hint != null) hint.setText(settledHint);
    }

    private void busyHint(String text) {
        if (hint != null) hint.setText(text == null ? "" : text);
    }

    private void restoreHint() {
        if (hint != null && !settledHint.isEmpty()) hint.setText(settledHint);
    }

    private void recommend(SearchFlow.Target target) {
        final int request = requests.next();
        busyHint("正在查找从当前位置到「" + target.name + "」的乘车方案…");
        final String cityId = CityBinding.or(target.cityId, app.cityId());
        final double olat = app.lat(), olng = app.lng();
        app.runRoute(() -> {
            if (!requests.current(request)) return new ArrayList<RouteOption>();
            Models.NearLines origin = app.api.nearLines(olat, olng, cityId);
            if (!requests.current(request)) return new ArrayList<RouteOption>();
            return buildOptions(origin, olat, olng, target.lat, target.lng, cityId, requests, request);
        }, options -> {
            if (!requests.accept(request)) return;
            renderOptions(target, options);
        }, error -> {
            if (!requests.accept(request)) return;
            showHint("路线推荐失败：" + friendly(error));
        });
    }

    private List<RouteOption> buildOptions(Models.NearLines origin,
                                           double olat, double olng, double dlat, double dlng, String cityId,
                                           SearchFlow.Requests requests, int request) {
        Map<String, RouteOption> best = new HashMap<>();
        Map<String, Boolean> seen = new HashMap<>();
        if (origin == null || !requests.current(request)) return new ArrayList<>();
        for (Models.NearGroup og : origin.groups) {
            if (!requests.current(request)) return new ArrayList<>();
            for (Models.NearLine ol : og.lines) {
                if (!requests.current(request)) return new ArrayList<>();
                if (ol.line == null || ol.line.lineId.isEmpty() || seen.containsKey(ol.line.lineId)) continue;
                seen.put(ol.line.lineId, Boolean.TRUE);
                Models.Route route;
                try {
                    route = app.api.lineRoute(ol.line.lineId, cityId);
                } catch (Exception e) {
                    continue;
                }
                if (route == null || route.stations.isEmpty()) continue;
                int bi = -1, ai = -1;
                int bd = Integer.MAX_VALUE, ad = Integer.MAX_VALUE;
                for (int i = 0; i < route.stations.size(); i++) {
                    Models.Stop st = route.stations.get(i);
                    double[] rp = routePoint(route, st);
                    if (rp[0] == 0 || rp[1] == 0) continue;
                    int db = Geo.distance(olat, olng, rp[0], rp[1]);
                    if (db < bd) { bd = db; bi = i; }
                    int da = Geo.distance(dlat, dlng, rp[0], rp[1]);
                    if (da < ad) { ad = da; ai = i; }
                }
                if (bi < 0 || ai < 0 || bd > 1500 || ad > 1500) continue;
                Models.Stop board = route.stations.get(bi);
                Models.Stop alight = route.stations.get(ai);
                if (board.order <= 0 || alight.order <= board.order) continue;
                RouteOption r = new RouteOption();
                r.line = route.line == null || route.line.lineId.isEmpty() ? ol.line : route.line;
                r.boardName = board.sn.isEmpty() ? og.sn : board.sn;
                r.alightName = alight.sn;
                r.boardOrder = board.order;
                r.alightOrder = alight.order;
                r.walkBoard = bd;
                r.walkAlight = ad;
                String key = ol.line.lineId;
                RouteOption old = best.get(key);
                if (old == null || r.score() < old.score()) best.put(key, r);
            }
        }
        List<RouteOption> out = new ArrayList<>(best.values());
        out.sort((a, b) -> Integer.compare(a.score(), b.score()));
        if (out.size() > 6) return new ArrayList<>(out.subList(0, 6));
        return out;
    }

    private double[] routePoint(Models.Route route, Models.Stop s) {
        if ("wgs".equalsIgnoreCase(route.gpsType)) return new double[]{s.lat, s.lng};
        return Geo.stationToWgs(s);
    }

    private double[] groupWgs(Models.NearGroup g) {
        if (g.targetStation != null && g.targetStation.bestLat() != 0 && g.targetStation.bestLng() != 0) {
            return new double[]{g.targetStation.bestLat(), g.targetStation.bestLng()};
        }
        return Geo.bd09ToWgs84(g.lat, g.lng);
    }

    private void renderOptions(SearchFlow.Target target, List<RouteOption> options) {
        results.removeAllViews();
        showHint(options == null || options.isEmpty()
                ? "没有找到从当前位置到「" + target.name + "」的直达方案"
                : "找到 " + options.size() + " 条从当前位置到「" + target.name + "」的直达方案");
        Ui.IconButton back = Ui.iconButton(host, R.drawable.ic_arrow_back, "返回搜索结果",
                Ui.SURFACE2, Ui.ACCENT, 18, v -> {
                    requests.next();
                    showHint(resultsHint.isEmpty() ? "返回搜索结果" : resultsHint);
                    renderPlaces(lastPlaces);
                });
        results.addView(back, Ui.matchWrap());
        if (SearchFlow.showsViewAllLines(target, options)) {
            TextView stationBtn = Ui.button(host, "查看「" + target.name + "」经过的全部线路", Ui.ACCENT_DIM, Ui.ACCENT,
                    v -> openStation(target));
            LinearLayout.LayoutParams sbp = Ui.matchWrap();
            sbp.topMargin = Ui.dp(host, 8);
            results.addView(stationBtn, sbp);
        }
        section("从当前位置到「" + target.name + "」");
        if (options == null || options.isEmpty()) {
            LinearLayout card = Ui.card(host);
            TextView emptyTitle = Ui.text(host, "暂未找到直达公交方案", 16, Ui.TEXT, true);
            Ui.heading(emptyTitle);
            card.addView(emptyTitle);
            TextView sub = Ui.text(host, target.isStation()
                    ? "可以点上方按钮查看「" + target.name + "」经过的全部公交线路与实时到站，也可以换一个更具体的地点名。"
                    : "可能是附近站点或目的地周边线路没有重叠。可以换一个更具体的地点名，或先在「附近」页查看当前站点的全部线路。", 12, Ui.MUTED, false);
            LinearLayout.LayoutParams lp = Ui.matchWrap();
            lp.topMargin = Ui.dp(host, 6);
            card.addView(sub, lp);
            results.addView(card, Ui.matchWrap());
            return;
        }
        for (RouteOption o : options) {
            LinearLayout card = Ui.card(host);
            card.setClickable(true);
            Ui.setRipple(card);
            card.setOnClickListener(v -> {
                final String cityId = CityBinding.or(target.cityId, app.cityId());
                host.push(new LineScreen(host, o.line, o.boardOrder, o.boardName, o.alightOrder, o.alightName, cityId));
            });
            LinearLayout top = Ui.row(host);
            top.addView(Ui.text(host, LineScreen.displayName(o.line), 17, Ui.TEXT, true), new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            top.addView(Ui.chip(host, "直达", Ui.ACCENT_DIM, Ui.ACCENT));
            card.addView(top);
            TextView route = Ui.text(host, "步行 " + Geo.formatDistance(o.walkBoard) + " 到 " + o.boardName + " 上车\n"
                    + "乘 " + (o.alightOrder - o.boardOrder) + " 站到 " + o.alightName + " 下车\n"
                    + "步行 " + Geo.formatDistance(o.walkAlight) + " 到达 " + target.name, 12, Ui.MUTED, false);
            LinearLayout.LayoutParams lp = Ui.matchWrap();
            lp.topMargin = Ui.dp(host, 5);
            card.addView(route, lp);
            TextView open = Ui.text(host, "查看实时到站", 11, Ui.ACCENT, true);
            Ui.setTrailingIcon(host, open, R.drawable.ic_chevron_right, Ui.ACCENT, 14);
            LinearLayout.LayoutParams olp = Ui.matchWrap();
            olp.topMargin = Ui.dp(host, 6);
            card.addView(open, olp);
            Ui.accessibleButton(card, LineScreen.displayName(o.line) + "，直达，步行 "
                    + Geo.formatDistance(o.walkBoard) + " 到 " + o.boardName + " 上车，乘 "
                    + (o.alightOrder - o.boardOrder) + " 站到 " + o.alightName + " 下车，步行 "
                    + Geo.formatDistance(o.walkAlight) + " 到达 " + target.name + "，点按查看实时到站");
            LinearLayout.LayoutParams clp = Ui.matchWrap();
            clp.bottomMargin = Ui.dp(host, 10);
            results.addView(card, clp);
        }
        TextView note = Ui.text(host, "推荐按步行距离和乘坐站数排序，仅供参考；实时到站以线路页为准", 11, Ui.FAINT, false);
        results.addView(note, Ui.matchWrap());
    }

    private String friendly(Exception e) {
        if (e == null || e.getMessage() == null || e.getMessage().isEmpty()) return "未知错误";
        return e.getMessage();
    }

    private static final class RouteOption {
        Models.Line line;
        String boardName = "";
        String alightName = "";
        int boardOrder;
        int alightOrder;
        int walkBoard;
        int walkAlight;

        int score() {
            return walkBoard + walkAlight + (alightOrder - boardOrder) * 120;
        }
    }
}
