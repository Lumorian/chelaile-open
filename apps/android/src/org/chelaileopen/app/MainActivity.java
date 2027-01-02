package org.chelaileopen.app;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.chelaileopen.app.ui.FavoritesScreen;
import org.chelaileopen.app.ui.LocationHelper;
import org.chelaileopen.app.ui.NearbyScreen;
import org.chelaileopen.app.ui.Screen;
import org.chelaileopen.app.ui.SearchScreen;
import org.chelaileopen.app.ui.SettingsScreen;
import org.chelaileopen.app.ui.Ui;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
    private FrameLayout content;
    private TextView titleView;
    private ImageView backView;
    private LinearLayout nav;
    private final List<Screen> stack = new ArrayList<>();
    private int currentTab = 0;
    private final TextView[] tabViews = new TextView[4];
    private final ImageView[] tabIcons = new ImageView[4];
    private final LinearLayout[] tabItems = new LinearLayout[4];

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        App app = App.get(this);
        Ui.configure(app.lightMode(), app.fontScale(), app.highContrast());
        getWindow().setStatusBarColor(Ui.BG);
        getWindow().setNavigationBarColor(Ui.SURFACE);
        int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE;
        if (Ui.isLight()) {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        getWindow().getDecorView().setSystemUiVisibility(flags);
        buildLayout();
        LocationHelper.attach(this);
        int tab = savedInstanceState == null ? 0 : savedInstanceState.getInt("tab", 0);
        switchTab(Math.max(0, Math.min(3, tab)));
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putInt("tab", currentTab);
    }

    private void buildLayout() {
        LinearLayout root = Ui.column(this);
        root.setBackgroundColor(Ui.BG);
        root.setFitsSystemWindows(true);

        // 顶栏
        LinearLayout header = Ui.row(this);
        header.setBackgroundColor(Ui.SURFACE);
        header.setPadding(Ui.dp(this, 8), Ui.dp(this, 10), Ui.dp(this, 12), Ui.dp(this, 10));
        backView = Ui.image(this, R.drawable.ic_arrow_back, Ui.TEXT);
        backView.setClickable(true);
        Ui.setRipple(backView);
        Ui.accessibleButton(backView, "返回");
        backView.setOnClickListener(v -> pop());
        header.addView(backView, new LinearLayout.LayoutParams(Ui.dp(this, 48), Ui.dp(this, 48)));
        titleView = Ui.text(this, "", 18, Ui.TEXT, true);
        titleView.setSingleLine(true);
        titleView.setEllipsize(android.text.TextUtils.TruncateAt.END);
        Ui.heading(titleView);
        Ui.liveRegion(titleView);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        titleLp.leftMargin = Ui.dp(this, 6);
        header.addView(titleView, titleLp);
        root.addView(header, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        content = new FrameLayout(this);
        content.setBackgroundColor(Ui.BG);
        root.addView(content, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // 底部导航
        nav = Ui.row(this);
        nav.setBackgroundColor(Ui.SURFACE);
        nav.setPadding(0, Ui.dp(this, 4), 0, Ui.dp(this, 4));
        String[] labels = {"附近", "搜索", "关注", "设置"};
        int[] iconRes = {
                R.drawable.ic_nav_nearby,
                R.drawable.ic_nav_search,
                R.drawable.ic_nav_star,
                R.drawable.ic_nav_settings
        };
        for (int i = 0; i < labels.length; i++) {
            LinearLayout item = Ui.column(this);
            item.setGravity(Gravity.CENTER);
            item.setMinimumHeight(Ui.dp(this, 48));
            ImageView icon = Ui.image(this, iconRes[i], Ui.MUTED);
            icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            TextView label = Ui.text(this, labels[i], 11, Ui.MUTED, false);
            label.setGravity(Gravity.CENTER);
            label.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            item.addView(icon, new LinearLayout.LayoutParams(Ui.dp(this, 24), Ui.dp(this, 24)));
            LinearLayout.LayoutParams labelLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            labelLp.topMargin = Ui.dp(this, 2);
            item.addView(label, labelLp);
            final int index = i;
            item.setClickable(true);
            Ui.accessibleButton(item, labels[i] + "标签页");
            item.setOnClickListener(v -> switchTab(index));
            tabViews[i] = label;
            tabIcons[i] = icon;
            tabItems[i] = item;
            nav.addView(item, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }
        root.addView(nav, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        setContentView(root);
    }

    private Screen createTab(int index) {
        switch (index) {
            case 1:
                return new SearchScreen(this);
            case 2:
                return new FavoritesScreen(this);
            case 3:
                return new SettingsScreen(this);
            default:
                return new NearbyScreen(this);
        }
    }

    public void switchTab(int index) {
        if (!stack.isEmpty()) stack.get(stack.size() - 1).onPause();
        stack.clear();
        currentTab = index;
        stack.add(createTab(index));
        render();
    }

    public void push(Screen screen) {
        if (!stack.isEmpty()) stack.get(stack.size() - 1).onPause();
        stack.add(screen);
        render();
        if (animationsEnabled()) {
            content.setAlpha(0f);
            content.animate().alpha(1f).setDuration(140).start();
        } else {
            content.setAlpha(1f);
        }
    }

    /** 遵循系统“移除动画/动画时长缩放”无障碍设置。 */
    private boolean animationsEnabled() {
        try {
            return android.provider.Settings.Global.getFloat(getContentResolver(),
                    android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) > 0f;
        } catch (Exception e) {
            return true;
        }
    }

    public void pop() {
        if (!stack.isEmpty() && stack.get(stack.size() - 1).onBackPressed()) return;
        if (stack.size() > 1) {
            stack.remove(stack.size() - 1).onPause();
            render();
        } else if (currentTab != 0) {
            switchTab(0);
        }
    }

    private void render() {
        Screen top = stack.get(stack.size() - 1);
        content.removeAllViews();
        content.addView(top.getView(), new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        titleView.setText(top.title());
        boolean canBack = stack.size() > 1;
        backView.setVisibility(canBack ? View.VISIBLE : View.INVISIBLE);
        for (int i = 0; i < 4; i++) {
            boolean active = i == currentTab && stack.size() == 1;
            tabViews[i].setTextColor(active ? Ui.ACCENT : Ui.MUTED);
            tabIcons[i].setColorFilter(active ? Ui.ACCENT : Ui.MUTED);
            tabItems[i].setSelected(active);
        }
        top.onResume();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == SettingsScreen.INSTALL_PERMISSION && !stack.isEmpty()) {
            Screen top = stack.get(stack.size() - 1);
            if (top instanceof SettingsScreen) ((SettingsScreen) top).onInstallPermissionResult();
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        LocationHelper.onPermissionResult(this, requestCode, grantResults);
        if (!stack.isEmpty()) {
            stack.get(stack.size() - 1).onRequestPermissionsResult(requestCode, permissions, grantResults);
        }
    }

    @Override
    public void onBackPressed() {
        if (!stack.isEmpty() && stack.get(stack.size() - 1).onBackPressed()) return;
        if (stack.size() > 1) {
            stack.remove(stack.size() - 1).onPause();
            render();
            return;
        }
        if (currentTab != 0) {
            switchTab(0);
            return;
        }
        super.onBackPressed();
    }

    public void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }

}
