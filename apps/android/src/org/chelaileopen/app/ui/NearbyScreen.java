package org.chelaileopen.app.ui;

import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.chelaileopen.app.App;
import org.chelaileopen.app.MainActivity;
import org.chelaileopen.app.core.CityBinding;
import org.chelaileopen.app.core.Format;
import org.chelaileopen.app.core.Geo;
import org.chelaileopen.app.core.Models;
import org.chelaileopen.app.core.NearbyDirection;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** 首页：当前城市 + 附近站点与线路实时到站。 */
public class NearbyScreen extends Screen {
    private LinearLayout list;
    private TextView updatedView;
    private TextView cityView;
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private Runnable ticker;
    private boolean loading;
    private boolean visible;
    private boolean locating;
    private String lastAnnounced;
    private boolean lastLoadFailed;

    private Models.NearLines currentNear;
    private final CityBinding dataCity = new CityBinding();
    private final Map<String, Models.NearStation> nearestBySid = new HashMap<>();
    private String nearestGeoKey = "";
    private final Set<String> pendingPlatforms = new HashSet<>();
    private final Map<String, String> renderedSingleChoice = new HashMap<>();

    public NearbyScreen(MainActivity host) {
        super(host);
    }

    @Override
    public String title() {
        return "附近";
    }

    @Override
    protected View build() {
        ScrollView scroll = new ScrollView(host);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Ui.BG);
        LinearLayout root = Ui.column(host);
        root.setPadding(Ui.dp(host, 14), Ui.dp(host, 12), Ui.dp(host, 14), Ui.dp(host, 24));

        // 城市 + 定位
        LinearLayout bar = Ui.row(host);
        cityView = Ui.text(host, app.cityName() + " 附近", 20, Ui.TEXT, true);
        Ui.heading(cityView);
        bar.addView(cityView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView locate = Ui.button(host, "定位", Ui.SURFACE2, Ui.ACCENT, v -> doLocate());
        bar.addView(locate);
        root.addView(bar);

        updatedView = Ui.text(host, "正在加载附近站点…", 12, Ui.MUTED, false);
        LinearLayout.LayoutParams upLp = Ui.matchWrap();
        upLp.topMargin = Ui.dp(host, 4);
        root.addView(updatedView, upLp);
        root.addView(Ui.space(host, 10));

        list = Ui.column(host);
        root.addView(list);

        TextView footer = Ui.text(host, "数据来源：车来了公开 H5 接口。本应用为开源学习项目，与官方无关", 11, Ui.FAINT, false);
        footer.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams fLp = Ui.matchWrap();
        fLp.topMargin = Ui.dp(host, 18);
        root.addView(footer, fLp);

        scroll.addView(root);
        return scroll;
    }

    private void doLocate() {
        locateAndLoad(true);
    }

    /** 首次启动自动定位；之后只在用户点“定位”时重新获取。 */
    private void maybeAutoLocate() {
        if (app.hasGeo() || app.autoLocateTried() || !visible) return;
        app.markAutoLocateTried();
        locateAndLoad(false);
    }

    private void locateAndLoad(final boolean manual) {
        if (locating) return;
        locating = true;
        if (manual) toast("正在定位…");
        LocationHelper.request(host, new LocationHelper.Callback() {
            @Override
            public void onLocation(double lat, double lng) {
                locating = false;
                app.setGeo(lat, lng);
                if (manual) {
                    toast("已定位：" + String.format(java.util.Locale.US, "%.5f, %.5f", lat, lng));
                }
                resolveCityAndLoad(lat, lng, manual);
            }

            @Override
            public void onFail(String message) {
                locating = false;
                if (manual) {
                    toast(message);
                } else {
                    updatedView.setText("自动定位未成功：" + message + "，可在设置中手动选择城市");
                    updatedView.setTextColor(Ui.MUTED);
                    load(false);
                }
            }
        });
    }

    /** 定位成功后反查城市，匹配城市列表并切换，再拉附近线路。 */
    private void resolveCityAndLoad(final double lat, final double lng, final boolean manual) {
        app.run(() -> {
            String cityName = app.api.locateCity(lat, lng);
            if (cityName == null || cityName.isEmpty()) return null;
            List<Models.City> cities = app.cachedCities();
            if (cities == null) {
                cities = app.api.cities();
                app.cacheCities(cities);
            }
            for (Models.City c : cities) {
                if (c.cityName.equals(cityName)) return c;
            }
            return null;
        }, city -> {
            if (city != null) {
                boolean changed = !city.cityId.equals(app.cityId());
                app.setCity(city.cityId, city.cityName);
                cityView.setText(city.cityName + " 附近");
                if (changed || manual) toast("定位到 " + city.cityName);
            } else if (manual) {
                toast("没有匹配到城市，请手动选择");
            }
            load(manual);
        }, error -> {
            if (manual) toast("定位城市失败：" + error.getMessage());
            load(manual);
        });
    }

    @Override
    public void onResume() {
        visible = true;
        lastAnnounced = null;
        load(false);
        startTicker();
        handler.postDelayed(this::maybeAutoLocate, 700);
    }

    @Override
    public void onPause() {
        visible = false;
        stopTicker();
    }

    private void startTicker() {
        stopTicker();
        ticker = new Runnable() {
            @Override
            public void run() {
                if (!visible) return;
                load(false);
                handler.postDelayed(this, Math.max(10, app.refreshSeconds()) * 1000L);
            }
        };
        handler.postDelayed(ticker, Math.max(10, app.refreshSeconds()) * 1000L);
    }

    private void stopTicker() {
        if (ticker != null) handler.removeCallbacks(ticker);
        ticker = null;
    }

    private void load(boolean manual) {
        if (loading) return;
        loading = true;
        if (manual) {
            lastAnnounced = null;
            updatedView.setText("正在刷新…");
            updatedView.setContentDescription(null);
            updatedView.setOnClickListener(null);
            updatedView.setClickable(false);
            updatedView.setMinimumHeight(0);
            updatedView.setGravity(Gravity.TOP | Gravity.START);
        }
        final double lat = app.lat();
        final double lng = app.lng();
        final String cityId = app.cityId();
        final String geoKey = cityId + "|" + lat + "|" + lng;
        if (!geoKey.equals(nearestGeoKey)) {
            nearestBySid.clear();
            nearestGeoKey = "";
        }
        final boolean needStations = app.nearbyMode() == App.NEARBY_SINGLE
                && !geoKey.equals(nearestGeoKey);
        app.run(() -> {
            Models.NearLines near = app.api.nearLines(lat, lng, cityId);
            Models.NearStations stations = null;
            if (needStations) {
                try {
                    stations = app.api.nearStations(lat, lng, cityId);
                } catch (Exception ignored) {
                    // 站点列表失败时退回按 targetStation.distanceToSp 选择方向。
                }
            }
            return new NearLoad(near, stations, geoKey);
        }, loaded -> {
            loading = false;
            if (!visible) return;
            if (loaded.stations != null) {
                nearestBySid.clear();
                for (Models.NearStation st : loaded.stations.stations) {
                    if (st.sId == null || st.sId.isEmpty()) continue;
                    Models.NearStation old = nearestBySid.get(st.sId);
                    if (old == null || (st.distance >= 0 && (old.distance < 0 || st.distance < old.distance))) {
                        nearestBySid.put(st.sId, st);
                    }
                }
                nearestGeoKey = loaded.geoKey;
            }
            currentNear = loaded.near;
            dataCity.loaded(cityId);
            cityView.setText(app.cityName() + " 附近");
            updatedView.setText("更新于 " + Format.nowClock());
            updatedView.setTextColor(Ui.MUTED);
            updatedView.setContentDescription(null);
            updatedView.setOnClickListener(null);
            updatedView.setClickable(false);
            updatedView.setMinimumHeight(0);
            updatedView.setGravity(Gravity.TOP | Gravity.START);
            render(currentNear);
            boolean recovered = lastLoadFailed || manual;
            lastLoadFailed = false;
            lastAnnounced = null;
            if (recovered) {
                Ui.announce(updatedView, "附近线路已更新");
                lastAnnounced = "附近线路已更新";
            }
        }, error -> {
            loading = false;
            if (!visible) return;
            String msg = "加载失败：" + friendly(error) + "，点按重试";
            updatedView.setText(msg);
            updatedView.setTextColor(Ui.RED);
            updatedView.setContentDescription(msg);
            updatedView.setOnClickListener(v -> {
                updatedView.setTextColor(Ui.MUTED);
                load(true);
            });
            updatedView.setMinimumHeight(Ui.dp(host, 48));
            updatedView.setGravity(Gravity.CENTER_VERTICAL);
            lastLoadFailed = true;
            if (!msg.equals(lastAnnounced)) {
                Ui.announce(updatedView, msg);
                lastAnnounced = msg;
            }
        });
    }

    private String friendly(Exception e) {
        if (e instanceof java.net.UnknownHostException) return "网络不可用";
        String m = e.getMessage();
        return m == null || m.isEmpty() ? e.getClass().getSimpleName() : m;
    }

    private void render(Models.NearLines near) {
        currentNear = near;
        renderedSingleChoice.clear();
        list.removeAllViews();
        if (near == null || near.groups.isEmpty()) {
            LinearLayout card = Ui.card(host);
            TextView emptyTitle = Ui.text(host, "附近没有查到线路", 15, Ui.TEXT, true);
            Ui.heading(emptyTitle);
            card.addView(emptyTitle);
            TextView hint = Ui.text(host, "可能当前城市不在实时数据覆盖范围。可以到「设置」切换城市，或点「定位」重新获取位置。", 13, Ui.MUTED, false);
            LinearLayout.LayoutParams lp = Ui.matchWrap();
            lp.topMargin = Ui.dp(host, 6);
            card.addView(hint, lp);
            list.addView(card);
            return;
        }
        int mode = app.nearbyMode();
        int shown = 0;
        for (Models.NearGroup g : near.groups) {
            if (g.lines.isEmpty()) continue;
            View card;
            if (mode == App.NEARBY_MERGED) card = groupCardMerged(g);
            else card = groupCard(g, mode == App.NEARBY_SINGLE);
            list.addView(card);
            View sp = Ui.space(host, 10);
            list.addView(sp);
            if (++shown >= 12) break;
        }
        if (shown == 0) {
            LinearLayout card = Ui.card(host);
            TextView emptyTitle = Ui.text(host, "附近站点还没有实时数据", 15, Ui.TEXT, true);
            Ui.heading(emptyTitle);
            card.addView(emptyTitle);
            card.addView(Ui.text(host, "深夜 0-5 点多数线路没有发车，白天再来看看。", 13, Ui.MUTED, false));
            list.addView(card);
        }
    }

    /** 附近分组只有 sId，站点详情需要 physicalStId，这里就近换一次。 */
    private void openStation(Models.NearGroup g) {
        if (g.sId == null || g.sId.isEmpty()) {
            toast("该站点没有详情");
            return;
        }
        final double lat;
        final double lng;
        if (g.lat != 0 && g.lng != 0) {
            double[] gcj = Geo.bd09ToGcj02(g.lat, g.lng);
            double[] w = Geo.gcj02ToWgs84(gcj[0], gcj[1]);
            lat = w[0];
            lng = w[1];
        } else {
            lat = app.lat();
            lng = app.lng();
        }
        final String stationCityId = cityForData();
        app.run(() -> app.api.nearStations(lat, lng, stationCityId), result -> {
            Models.NearStation hit = null;
            for (Models.NearStation st : result.stations) {
                if (g.sId.equals(st.sId)) {
                    hit = st;
                    break;
                }
            }
            if (hit == null || hit.physicalStId.isEmpty()) {
                toast("该站点没有详情");
                return;
            }
            host.push(new StationScreen(host, hit.physicalStId, hit.sn.isEmpty() ? g.sn : hit.sn, stationCityId));
        }, error -> toast("打开站点失败：" + friendly(error)));
    }

    private LinearLayout stationCard(Models.NearGroup g) {
        LinearLayout card = Ui.card(host);
        card.setClickable(true);
        Ui.setRipple(card);
        card.setOnClickListener(v -> openStation(g));
        // 卡片本身不单独聚焦；站点标题行作为按钮朗读，线路行保留各自的朗读标签。
        card.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);

        LinearLayout head = Ui.row(host);
        head.setMinimumHeight(Ui.dp(host, 48));
        String name = g.sn == null || g.sn.isEmpty() ? "附近站点" : g.sn;
        TextView nameView = Ui.text(host, name, 16, Ui.TEXT, true);
        nameView.setSingleLine(true);
        nameView.setEllipsize(android.text.TextUtils.TruncateAt.END);
        head.addView(nameView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        String dist = Geo.formatDistance(g.distance);
        head.addView(Ui.chip(host, dist.isEmpty() ? "附近" : dist, Ui.SURFACE2, Ui.MUTED));
        String desc = name + (dist.isEmpty() ? "" : "，距离 " + dist) + "，点按查看站点详情";
        head.setClickable(true);
        Ui.accessibleButton(head, desc);
        head.setOnClickListener(v -> openStation(g));
        card.addView(head);
        return card;
    }

    private View groupCard(Models.NearGroup g, boolean single) {
        LinearLayout card = stationCard(g);
        List<Models.NearLine> lines = single ? singleDirectionLines(g) : g.lines;
        for (Models.NearLine n : lines) {
            View row = lineRow(n);
            LinearLayout.LayoutParams lp = Ui.matchWrap();
            lp.topMargin = Ui.dp(host, 10);
            card.addView(row, lp);
        }
        return card;
    }

    private View groupCardMerged(Models.NearGroup g) {
        LinearLayout card = stationCard(g);
        Map<String, List<Models.NearLine>> grouped = NearbyDirection.groupLines(g.lines);
        for (List<Models.NearLine> dirs : grouped.values()) {
            View row = dirs.size() == 1 ? lineRow(dirs.get(0)) : mergedLineRow(dirs);
            LinearLayout.LayoutParams lp = Ui.matchWrap();
            lp.topMargin = Ui.dp(host, 10);
            card.addView(row, lp);
        }
        return card;
    }

    private View lineRow(Models.NearLine n) {
        LinearLayout row = Ui.row(host);
        row.setClickable(true);
        row.setMinimumHeight(Ui.dp(host, 48));
        Ui.setRipple(row);
        row.setOnClickListener(v -> host.push(new LineScreen(host, n.line, n.targetStation.order, null, cityForData())));

        LinearLayout left = Ui.column(host);
        TextView name = Ui.text(host, n.line.name, 15, Ui.TEXT, true);
        left.addView(name);
        String dest = n.line.endSn == null || n.line.endSn.isEmpty() ? "" : "开往 " + n.line.endSn;
        if (!dest.isEmpty()) {
            TextView d = Ui.text(host, dest, 12, Ui.MUTED, false);
            LinearLayout.LayoutParams lp = Ui.matchWrap();
            lp.topMargin = Ui.dp(host, 2);
            left.addView(d, lp);
        }
        row.addView(left, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row.addView(arrivalView(n));
        String arrival = Format.arrival(n);
        String desc = LineScreen.displayName(n.line)
                + (dest.isEmpty() ? "" : "，" + dest)
                + "，" + arrival + "，点按查看线路详情";
        Ui.accessibleButton(row, desc);
        return row;
    }

    /** 合并模式下，同一线路只出现一次名称，下面分别列上下行方向，各自可点进线路详情。 */
    private View mergedLineRow(List<Models.NearLine> dirs) {
        Models.NearLine first = dirs.get(0);
        LinearLayout box = Ui.column(host);
        LinearLayout head = Ui.row(host);
        TextView name = Ui.text(host, first.line.name, 15, Ui.TEXT, true);
        head.addView(name, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        head.addView(Ui.chip(host, "上下行", Ui.SURFACE2, Ui.MUTED));
        box.addView(head);

        for (int i = 0; i < dirs.size(); i++) {
            final Models.NearLine n = dirs.get(i);
            LinearLayout row = Ui.row(host);
            row.setClickable(true);
            row.setMinimumHeight(Ui.dp(host, 48));
            Ui.setRipple(row);
            row.setOnClickListener(v -> host.push(new LineScreen(host, n.line, n.targetStation.order, null, cityForData())));
            LinearLayout left = Ui.column(host);
            String dest = n.line.endSn == null || n.line.endSn.isEmpty() ? "方向 " + (i + 1) : "开往 " + n.line.endSn;
            left.addView(Ui.text(host, dest, 13, Ui.MUTED, false));
            row.addView(left, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            row.addView(arrivalView(n));
            String desc = LineScreen.displayName(n.line) + "，" + dest + "，" + Format.arrival(n) + "，点按查看线路详情";
            Ui.accessibleButton(row, desc);
            LinearLayout.LayoutParams lp = Ui.matchWrap();
            lp.topMargin = Ui.dp(host, 7);
            box.addView(row, lp);
        }
        return box;
    }

    private TextView arrivalView(Models.NearLine n) {
        String text = Format.arrival(n);
        int color = text.contains("分钟") || text.contains("即将") ? Ui.GREEN : Ui.MUTED;
        TextView eta = Ui.text(host, text, 14, color, true);
        eta.setGravity(Gravity.RIGHT);
        return eta;
    }

    private List<Models.NearLine> singleDirectionLines(Models.NearGroup g) {
        List<Models.NearLine> out = new ArrayList<>();
        Map<String, List<Models.NearLine>> grouped = NearbyDirection.groupLines(g.lines);
        Models.NearStation nearest = nearestBySid.get(g.sId);
        Set<String> platformIds = null;
        if (nearest != null && nearest.physicalStId != null && !nearest.physicalStId.isEmpty()) {
            platformIds = app.cachedPlatformLines(cityForData(), nearest.physicalStId);
            if (platformIds == null) resolvePlatformLines(cityForData(), nearest);
        }
        for (Map.Entry<String, List<Models.NearLine>> e : grouped.entrySet()) {
            Models.NearLine chosen = NearbyDirection.pickDirection(e.getValue(), platformIds);
            out.add(chosen);
            renderedSingleChoice.put(g.sId + "|" + e.getKey(), NearbyDirection.choiceKey(chosen));
        }
        return out;
    }

    private String cityForData() {
        return dataCity.city(app.cityId());
    }

    private void resolvePlatformLines(final String cityId, final Models.NearStation st) {
        final String key = cityId + "|" + st.physicalStId;
        if (pendingPlatforms.contains(key)) return;
        pendingPlatforms.add(key);
        final String stationName = st.sn == null ? "" : st.sn;
        app.run(() -> {
            Models.StationDetail detail = app.api.stationDetail(st.physicalStId, stationName, cityId);
            return NearbyDirection.platformLineIds(detail, st.physicalStId);
        }, ids -> {
            pendingPlatforms.remove(key);
            if (ids == null || ids.isEmpty()) return; // 不缓存空结果，下次刷新继续重试
            app.cachePlatformLines(cityId, st.physicalStId, ids);
            if (visible && currentNear != null && app.nearbyMode() == App.NEARBY_SINGLE
                    && singleChoiceChanged(cityId, st)) {
                render(currentNear);
            }
        }, error -> {
            // 仅解除 pending，不记永久失败；下一次自动刷新会重试站点详情，期间先用启发式方向。
            pendingPlatforms.remove(key);
        });
    }

    /** 平台线路集合补到后，只有实际选中的方向变化时才刷新列表，避免无谓跳动滚动位置。 */
    private boolean singleChoiceChanged(String cityId, Models.NearStation st) {
        Set<String> ids = app.cachedPlatformLines(cityId, st.physicalStId);
        for (Models.NearGroup g : currentNear.groups) {
            Models.NearStation nearest = nearestBySid.get(g.sId);
            if (nearest == null || !st.physicalStId.equals(nearest.physicalStId)) continue;
            for (Map.Entry<String, List<Models.NearLine>> e : NearbyDirection.groupLines(g.lines).entrySet()) {
                if (e.getValue().size() <= 1) continue;
                Models.NearLine chosen = NearbyDirection.pickDirection(e.getValue(), ids);
                String prev = renderedSingleChoice.get(g.sId + "|" + e.getKey());
                if (prev != null && !prev.equals(NearbyDirection.choiceKey(chosen))) return true;
            }
        }
        return false;
    }

    private static final class NearLoad {
        final Models.NearLines near;
        final Models.NearStations stations;
        final String geoKey;

        NearLoad(Models.NearLines near, Models.NearStations stations, String geoKey) {
            this.near = near;
            this.stations = stations;
            this.geoKey = geoKey;
        }
    }
}
