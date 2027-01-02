package org.chelaileopen.app.ui;

import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.ScrollView;
import android.widget.TextView;

import org.chelaileopen.app.App;
import org.chelaileopen.app.MainActivity;
import org.chelaileopen.app.UpdateProvider;
import org.chelaileopen.app.core.Api;
import org.chelaileopen.app.core.Models;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** 设置：城市、定位、刷新间隔、历史记录、关于。 */
public class SettingsScreen extends Screen {
    public static final int INSTALL_PERMISSION = 501;
    private TextView updateButton;
    private boolean readyToInstall;
    private TextView cityValue;
    private TextView refreshValue;
    private TextView historyValue;
    private TextView appearanceValue;
    private TextView contrastValue;
    private TextView nearbyValue;

    public SettingsScreen(MainActivity host) {
        super(host);
    }

    @Override
    public String title() {
        return "设置";
    }

    @Override
    protected View build() {
        ScrollView scroll = new ScrollView(host);
        scroll.setBackgroundColor(Ui.BG);
        scroll.setFillViewport(true);
        LinearLayout root = Ui.column(host);
        root.setPadding(Ui.dp(host, 14), Ui.dp(host, 12), Ui.dp(host, 14), Ui.dp(host, 28));

        LinearLayout cityCard = Ui.card(host);
        cardTitle(cityCard, "城市");
        cityValue = Ui.text(host, app.cityName(), 13, Ui.MUTED, false);
        LinearLayout.LayoutParams lp = Ui.matchWrap();
        lp.topMargin = Ui.dp(host, 4);
        cityCard.addView(cityValue, lp);
        LinearLayout cityRow = Ui.row(host);
        cityRow.setPadding(0, Ui.dp(host, 10), 0, 0);
        TextView pick = Ui.button(host, "切换城市", Ui.SURFACE2, Ui.ACCENT, v -> showCityDialog());
        TextView locate = Ui.button(host, "用当前位置", Ui.SURFACE2, Ui.TEXT, v -> locateCity());
        LinearLayout.LayoutParams p1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        p1.rightMargin = Ui.dp(host, 8);
        cityRow.addView(pick, p1);
        cityRow.addView(locate, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        cityCard.addView(cityRow);
        root.addView(cityCard);
        root.addView(Ui.space(host, 10));

        LinearLayout refreshCard = Ui.card(host);
        cardTitle(refreshCard, "自动刷新间隔");
        refreshValue = Ui.text(host, app.refreshSeconds() + " 秒", 13, Ui.MUTED, false);
        LinearLayout.LayoutParams rlp = Ui.matchWrap();
        rlp.topMargin = Ui.dp(host, 4);
        refreshCard.addView(refreshValue, rlp);
        TextView change = Ui.button(host, "修改", Ui.SURFACE2, Ui.ACCENT, v -> showRefreshDialog());
        LinearLayout.LayoutParams clp = Ui.matchWrap();
        clp.topMargin = Ui.dp(host, 10);
        refreshCard.addView(change, clp);
        root.addView(refreshCard);
        root.addView(Ui.space(host, 10));

        LinearLayout appearanceCard = Ui.card(host);
        cardTitle(appearanceCard, "显示与字体");
        appearanceValue = Ui.text(host, appearanceText(), 13, Ui.MUTED, false);
        LinearLayout.LayoutParams alp = Ui.matchWrap();
        alp.topMargin = Ui.dp(host, 4);
        appearanceCard.addView(appearanceValue, alp);
        LinearLayout appearanceRow = Ui.row(host);
        appearanceRow.setPadding(0, Ui.dp(host, 10), 0, 0);
        TextView themeBtn = Ui.button(host, "切换主题", Ui.SURFACE2, Ui.ACCENT, v -> showThemeDialog());
        TextView fontBtn = Ui.button(host, "调整字体", Ui.SURFACE2, Ui.ACCENT, v -> showFontDialog());
        LinearLayout.LayoutParams al1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        al1.rightMargin = Ui.dp(host, 8);
        appearanceRow.addView(themeBtn, al1);
        appearanceRow.addView(fontBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        appearanceCard.addView(appearanceRow);
        root.addView(appearanceCard);
        root.addView(Ui.space(host, 10));

        LinearLayout a11yCard = Ui.card(host);
        cardTitle(a11yCard, "无障碍");
        contrastValue = Ui.text(host, contrastText(), 13, Ui.MUTED, false);
        LinearLayout.LayoutParams cvlp = Ui.matchWrap();
        cvlp.topMargin = Ui.dp(host, 4);
        a11yCard.addView(contrastValue, cvlp);
        LinearLayout a11yRow = Ui.row(host);
        a11yRow.setPadding(0, Ui.dp(host, 10), 0, 0);
        TextView contrastBtn = Ui.button(host, "高对比度", Ui.SURFACE2, Ui.ACCENT, v -> showContrastDialog());
        contrastBtn.setContentDescription("调整高对比度，当前" + (app.highContrast() ? "开启" : "关闭"));
        TextView systemA11yBtn = Ui.button(host, "无障碍设置", Ui.SURFACE2, Ui.ACCENT, v -> openSystemA11y());
        systemA11yBtn.setContentDescription("打开系统无障碍设置");
        LinearLayout.LayoutParams ac1 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        ac1.rightMargin = Ui.dp(host, 8);
        a11yRow.addView(contrastBtn, ac1);
        a11yRow.addView(systemA11yBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        a11yCard.addView(a11yRow);
        TextView a11yHint = Ui.text(host, "已适配 TalkBack：按钮、线路、站点、时间轴与到站提示都有完整朗读。也可在系统无障碍设置中开启屏幕朗读。", 11, Ui.MUTED, false);
        LinearLayout.LayoutParams ahlp = Ui.matchWrap();
        ahlp.topMargin = Ui.dp(host, 8);
        a11yCard.addView(a11yHint, ahlp);
        root.addView(a11yCard);
        root.addView(Ui.space(host, 10));

        LinearLayout nearbyCard = Ui.card(host);
        cardTitle(nearbyCard, "附近线路显示");
        nearbyValue = Ui.text(host, nearbyModeLabel(), 13, Ui.MUTED, false);
        LinearLayout.LayoutParams nlp = Ui.matchWrap();
        nlp.topMargin = Ui.dp(host, 4);
        nearbyCard.addView(nearbyValue, nlp);
        TextView nearbyChange = Ui.button(host, "修改", Ui.SURFACE2, Ui.ACCENT, v -> showNearbyModeDialog());
        LinearLayout.LayoutParams nclp = Ui.matchWrap();
        nclp.topMargin = Ui.dp(host, 10);
        nearbyCard.addView(nearbyChange, nclp);
        root.addView(nearbyCard);
        root.addView(Ui.space(host, 10));

        LinearLayout historyCard = Ui.card(host);
        cardTitle(historyCard, "本机历史到站");
        historyValue = Ui.text(host, "用于在没有实时数据时给出历史到站参考；数据只存在这台手机上，不会上传。", 12, Ui.MUTED, false);
        LinearLayout.LayoutParams hlp = Ui.matchWrap();
        hlp.topMargin = Ui.dp(host, 4);
        historyCard.addView(historyValue, hlp);
        TextView clear = Ui.button(host, "清空历史记录", Ui.SURFACE2, Ui.RED, v -> confirmClearHistory());
        LinearLayout.LayoutParams clp2 = Ui.matchWrap();
        clp2.topMargin = Ui.dp(host, 10);
        historyCard.addView(clear, clp2);
        root.addView(historyCard);
        root.addView(Ui.space(host, 10));

        LinearLayout about = Ui.card(host);
        cardTitle(about, "关于");
        PackageInfo installed = UpdateProvider.installed(app);
        TextView body = Ui.text(host, "车来了 Open " + installed.versionName + "\n"
                + "一个开源的公交到站客户端，复刻自车来了 Android 版 7.6.8 的公开 H5 接口。\n\n"
                + "数据来源：web.chelaile.net.cn 的公开接口，版权归原公司所有\n"
                + "本项目仅用于学习与研究，不与官方关联，请勿商用\n"
                + "代码以 MIT 协议开源\n"
                + "无广告、无统计、无账号", 12, Ui.MUTED, false);
        LinearLayout.LayoutParams blp = Ui.matchWrap();
        blp.topMargin = Ui.dp(host, 6);
        about.addView(body, blp);
        updateButton = Ui.button(host, "检查更新", Ui.SURFACE2, Ui.ACCENT, v -> {
            if (readyToInstall) install();
            else checkUpdate(installed.versionName);
        });
        LinearLayout.LayoutParams ulp = Ui.matchWrap();
        ulp.topMargin = Ui.dp(host, 10);
        about.addView(updateButton, ulp);
        root.addView(about);

        TextView version = Ui.text(host, "version " + installed.versionName + "（build "
                + UpdateProvider.versionCode(installed) + "）", 11, Ui.FAINT, false);
        version.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams vlp = Ui.matchWrap();
        vlp.topMargin = Ui.dp(host, 16);
        root.addView(version, vlp);

        scroll.addView(root);
        return scroll;
    }

    @Override
    public void onResume() {
        cityValue.setText(app.cityName());
        refreshValue.setText(app.refreshSeconds() + " 秒");
        if (appearanceValue != null) appearanceValue.setText(appearanceText());
        if (contrastValue != null) contrastValue.setText(contrastText());
        if (nearbyValue != null) nearbyValue.setText(nearbyModeLabel());
        app.run(() -> app.history.totalSamples("", 0), n -> {
        }, e -> {
        });
    }

    private TextView cardTitle(LinearLayout card, String text) {
        TextView title = Ui.text(host, text, 15, Ui.TEXT, true);
        Ui.heading(title);
        card.addView(title);
        return title;
    }

    private String contrastText() {
        return app.highContrast()
                ? "高对比度：开启（增强文字对比与卡片边框）"
                : "高对比度：关闭（标准配色）";
    }

    private void showContrastDialog() {
        String[] labels = {"标准对比度（默认）", "高对比度（增强文字与边框）"};
        int checked = app.highContrast() ? 1 : 0;
        new AlertDialog.Builder(host)
                .setTitle("高对比度")
                .setSingleChoiceItems(labels, checked, (dialog, which) -> {
                    app.setHighContrast(which == 1);
                    dialog.dismiss();
                    host.recreate();
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void openSystemA11y() {
        try {
            host.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
        } catch (RuntimeException e) {
            toast("无法打开系统无障碍设置：" + e.getMessage());
        }
    }

    private void updateStatus(String label, boolean enabled) {
        updateButton.setText(label);
        updateButton.setEnabled(enabled);
    }

    private boolean active() {
        return updateButton.isAttachedToWindow() && !host.isFinishing() && !host.isDestroyed();
    }

    private void checkUpdate(String installed) {
        updateStatus("正在检查更新…", false);
        app.run(() -> Api.checkUpdate(installed), release -> {
            updateStatus("检查更新", true);
            if (!active()) return;
            if (release == null) {
                toast("当前已是最新版本");
                return;
            }
            new AlertDialog.Builder(host)
                    .setTitle("发现新版本 " + release.version)
                    .setMessage("当前版本 " + installed + "\n从 GitHub 下载 "
                            + ((release.size + 1023) / 1024) + " KB，校验后由系统确认安装。")
                    .setPositiveButton("下载并安装", (dialog, which) -> download(release))
                    .setNegativeButton("取消", null)
                    .show();
        }, error -> updateFailed("检查更新失败", error));
    }

    private void download(Models.Release release) {
        updateStatus("正在下载并校验…", false);
        app.run(() -> {
            UpdateProvider.prepare(app, release);
            return release.version;
        }, version -> {
            if (!active()) return;
            updateStatus("继续安装 " + version, true);
            readyToInstall = true;
            if (host.hasWindowFocus()) install();
        }, error -> updateFailed("下载更新失败", error));
    }

    private void updateFailed(String message, Exception error) {
        updateStatus("检查更新", true);
        readyToInstall = false;
        if (active()) toast(message + "：" + error.getMessage());
    }

    private boolean needsPermission() {
        return Build.VERSION.SDK_INT >= 26 && !app.getPackageManager().canRequestPackageInstalls();
    }

    private void install() {
        if (needsPermission()) {
            new AlertDialog.Builder(host)
                    .setTitle("需要安装应用权限")
                    .setMessage("请在系统设置中允许此来源安装应用，返回后继续安装。")
                    .setPositiveButton("去设置", (dialog, which) -> {
                        try {
                            host.startActivityForResult(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                    Uri.parse("package:" + app.getPackageName())), INSTALL_PERMISSION);
                        } catch (RuntimeException e) {
                            updateFailed("无法打开安装权限设置", e);
                        }
                    })
                    .setNegativeButton("取消", null)
                    .show();
            return;
        }
        try {
            host.startActivity(UpdateProvider.installIntent(app));
            updateStatus("检查更新", true);
            readyToInstall = false;
        } catch (Exception e) {
            updateFailed("无法打开系统安装器", e);
        }
    }

    public void onInstallPermissionResult() {
        if (needsPermission()) toast("未允许安装，可稍后继续");
        else install();
    }

    private void showCityDialog() {
        List<Models.City> cached = app.cachedCities();
        if (cached != null) {
            showCityList(cached);
            return;
        }
        toast("正在加载城市列表…");
        app.run(() -> app.api.cities(), cities -> {
            app.cacheCities(cities);
            showCityList(cities);
        }, error -> toast("加载城市列表失败：" + error.getMessage()));
    }

    private void showCityList(List<Models.City> cities) {
        LinearLayout box = Ui.column(host);
        box.setPadding(Ui.dp(host, 16), Ui.dp(host, 8), Ui.dp(host, 16), Ui.dp(host, 8));
        EditText filter = new EditText(host);
        filter.setHint("搜索城市名或拼音");
        filter.setHintTextColor(Ui.FAINT);
        filter.setTextColor(Ui.TEXT);
        filter.setBackground(Ui.surface(host, Ui.SURFACE2, Ui.dp(host, 8)));
        int filterPad = Ui.dp(host, 12);
        filter.setPadding(filterPad, filterPad, filterPad, filterPad);
        filter.setSingleLine(true);
        box.addView(filter, Ui.matchWrap());
        ListView listView = new ListView(host);
        box.addView(listView, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Ui.dp(host, 360)));

        List<String> names = new ArrayList<>();
        for (Models.City c : cities) names.add(c.cityName);
        ArrayAdapter<String> adapter = new ArrayAdapter<>(host, android.R.layout.simple_list_item_1, names);
        listView.setAdapter(adapter);
        filter.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {
            }

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                String kw = s.toString().trim().toLowerCase(Locale.ROOT);
                adapter.clear();
                for (Models.City c : cities) {
                    if (kw.isEmpty() || c.cityName.contains(kw) || c.pinyin.toLowerCase(Locale.ROOT).startsWith(kw)) {
                        adapter.add(c.cityName);
                    }
                }
                adapter.notifyDataSetChanged();
            }

            @Override
            public void afterTextChanged(Editable s) {
            }
        });

        AlertDialog dialog = new AlertDialog.Builder(host)
                .setTitle("选择城市")
                .setView(box)
                .setNegativeButton("取消", null)
                .create();
        listView.setOnItemClickListener((parent, view, position, id) -> {
            String name = adapter.getItem(position);
            for (Models.City c : cities) {
                if (c.cityName.equals(name)) {
                    app.setCity(c.cityId, c.cityName);
                    cityValue.setText(c.cityName);
                    toast("已切换到 " + c.cityName);
                    break;
                }
            }
            dialog.dismiss();
        });
        dialog.show();
    }

    private void locateCity() {
        toast("正在定位…");
        LocationHelper.request(host, new LocationHelper.Callback() {
            @Override
            public void onLocation(double lat, double lng) {
                app.setGeo(lat, lng);
                toast("定位成功，正在匹配城市…");
                app.run(() -> app.api.locateCity(lat, lng), cityName -> {
                    if (cityName == null || cityName.isEmpty()) {
                        toast("没有匹配到城市，请手动选择");
                        return;
                    }
                    findAndSetCity(cityName);
                }, error -> toast("定位城市失败：" + error.getMessage()));
            }

            @Override
            public void onFail(String message) {
                toast(message);
            }
        });
    }

    private void findAndSetCity(String name) {
        List<Models.City> cached = app.cachedCities();
        if (cached != null) {
            applyCity(cached, name);
            return;
        }
        app.run(() -> app.api.cities(), cities -> {
            app.cacheCities(cities);
            applyCity(cities, name);
        }, error -> toast("加载城市列表失败"));
    }

    private void applyCity(List<Models.City> cities, String name) {
        for (Models.City c : cities) {
            if (c.cityName.equals(name)) {
                app.setCity(c.cityId, c.cityName);
                cityValue.setText(c.cityName);
                toast("已切换到 " + c.cityName);
                return;
            }
        }
        toast("城市列表里没有「" + name + "」");
    }

    private String appearanceText() {
        return (app.lightMode() ? "亮色" : "深色") + "，" + fontLabel();
    }

    private String fontLabel() {
        float s = app.fontScale();
        if (s >= 1.45f) return "超大 150%";
        if (s >= 1.25f) return "特大 130%";
        if (s >= 1.1f) return "大 115%";
        return "标准 100%";
    }

    private String nearbyModeLabel() {
        switch (app.nearbyMode()) {
            case App.NEARBY_SINGLE:
                return "只显示一个方向（按最近站台自动选择）";
            case App.NEARBY_MERGED:
                return "合并同一线路的上下行";
            default:
                return "默认（上下行分别显示）";
        }
    }

    private void showNearbyModeDialog() {
        String[] labels = {
                "默认（上下行分别显示）",
                "只显示一个方向（按最近站台自动选择）",
                "合并同一线路的上下行"
        };
        new AlertDialog.Builder(host)
                .setTitle("附近线路显示")
                .setSingleChoiceItems(labels, app.nearbyMode(), (dialog, which) -> {
                    app.setNearbyMode(which);
                    if (nearbyValue != null) nearbyValue.setText(nearbyModeLabel());
                    dialog.dismiss();
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void showThemeDialog() {
        String[] labels = {"深色模式（默认）", "亮色模式"};
        int checked = app.lightMode() ? 1 : 0;
        new AlertDialog.Builder(host)
                .setTitle("选择主题")
                .setSingleChoiceItems(labels, checked, (dialog, which) -> {
                    app.setLightMode(which == 1);
                    dialog.dismiss();
                    host.recreate();
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void showFontDialog() {
        final float[] values = {1.0f, 1.15f, 1.3f, 1.5f};
        String[] labels = {"标准 100%", "大 115%", "特大 130%", "超大 150%" };
        int checked = 0;
        for (int i = 0; i < values.length; i++) if (Math.abs(values[i] - app.fontScale()) < 0.01f) checked = i;
        new AlertDialog.Builder(host)
                .setTitle("字体大小")
                .setSingleChoiceItems(labels, checked, (dialog, which) -> {
                    app.setFontScale(values[which]);
                    dialog.dismiss();
                    host.recreate();
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void showRefreshDialog() {
        final int[] values = {10, 15, 30, 60};
        String[] labels = {"10 秒", "15 秒", "30 秒", "60 秒"};
        int checked = 1;
        for (int i = 0; i < values.length; i++) if (values[i] == app.refreshSeconds()) checked = i;
        new AlertDialog.Builder(host)
                .setTitle("自动刷新间隔")
                .setSingleChoiceItems(labels, checked, (dialog, which) -> {
                    app.setRefreshSeconds(values[which]);
                    refreshValue.setText(values[which] + " 秒");
                    dialog.dismiss();
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private void confirmClearHistory() {
        new AlertDialog.Builder(host)
                .setTitle("清空历史到站记录？")
                .setMessage("只会删除这台手机上的记录，无法恢复。")
                .setPositiveButton("清空", (dialog, which) -> app.run(() -> {
                    app.history.clearAll();
                    return app.history.totalSamples("", 0);
                }, n -> toast("已清空历史记录"), error -> toast("清空失败")))
                .setNegativeButton("取消", null)
                .show();
    }
}
