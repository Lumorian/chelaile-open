package org.chelaileopen.app.ui;

import android.content.Context;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** 纯代码 UI 的小工具箱：配色、圆角卡片、文本、按钮。 */
public final class Ui {
    public static int BG = 0xFF0E1116;
    public static int SURFACE = 0xFF161B22;
    public static int SURFACE2 = 0xFF1B2330;
    public static int TEXT = 0xFFE6EDF3;
    public static int MUTED = 0xFF9AA6B2;
    public static int FAINT = 0xFF949EAB;
    public static int ACCENT = 0xFF60A5FA;
    public static int ON_ACCENT = 0xFF0B1220;
    public static int ACCENT_DIM = 0xFF17304F;
    public static int GREEN = 0xFF2ECC71;
    public static int ORANGE = 0xFFF5A524;
    public static int RED = 0xFFF87171;
    public static int LINE = 0xFF2D333B;
    public static int TRACK = 0xFF243040;
    public static int DOT_PASSED = 0xFF6B7684;
    public static int DOT_FUTURE = 0xFF3B82C4;

    private static boolean lightMode;
    private static boolean highContrast;
    private static float fontScale = 1f;

    private static final View.AccessibilityDelegate BUTTON_A11Y = new View.AccessibilityDelegate() {
        @Override
        public void onInitializeAccessibilityNodeInfo(View host, AccessibilityNodeInfo info) {
            super.onInitializeAccessibilityNodeInfo(host, info);
            // 让 TalkBack 把可点击的卡片/行/文字控件读成“按钮”，而不是普通文本。
            info.setClassName("android.widget.Button");
        }
    };

    private Ui() {
    }

    /** App 启动或设置变化时调用；所有页面需在 Activity 重建后重新构建。 */
    public static void configure(boolean light, float scale, boolean contrast) {
        lightMode = light;
        highContrast = contrast;
        fontScale = scale <= 0f ? 1f : scale;
        if (light) {
            if (contrast) {
                BG = 0xFFFFFFFF;
                SURFACE = 0xFFFFFFFF;
                SURFACE2 = 0xFFF0F0F0;
                TEXT = 0xFF000000;
                MUTED = 0xFF1F1F1F;
                FAINT = 0xFF3D3D3D;
                ACCENT = 0xFF00429B;
                ON_ACCENT = 0xFFFFFFFF;
                ACCENT_DIM = 0xFFD6E7FF;
                GREEN = 0xFF005A3C;
                ORANGE = 0xFF7A3E00;
                RED = 0xFFA80000;
                LINE = 0xFF6B7280;
                TRACK = 0xFF6B7280;
                DOT_PASSED = 0xFF4B5563;
                DOT_FUTURE = 0xFF00429B;
            } else {
                BG = 0xFFF5F7FA;
                SURFACE = 0xFFFFFFFF;
                SURFACE2 = 0xFFE9EFF6;
                TEXT = 0xFF17202A;
                MUTED = 0xFF4F5B6A;
                FAINT = 0xFF5F6B7A;
                ACCENT = 0xFF1D64D8;
                ON_ACCENT = 0xFFFFFFFF;
                ACCENT_DIM = 0xFFE3EFFD;
                GREEN = 0xFF0E6B4F;
                ORANGE = 0xFF8A3B00;
                RED = 0xFFC62828;
                LINE = 0xFFDCE3EB;
                TRACK = 0xFFD5E0EC;
                DOT_PASSED = 0xFF7A8797;
                DOT_FUTURE = 0xFF2F6DB5;
            }
        } else {
            if (contrast) {
                BG = 0xFF000000;
                SURFACE = 0xFF0A0A0A;
                SURFACE2 = 0xFF1A1A1A;
                TEXT = 0xFFFFFFFF;
                MUTED = 0xFFE6E6E6;
                FAINT = 0xFFC9C9C9;
                ACCENT = 0xFF8CC8FF;
                ON_ACCENT = 0xFF00131F;
                ACCENT_DIM = 0xFF0A1F33;
                GREEN = 0xFF7CF2A5;
                ORANGE = 0xFFFFCE6B;
                RED = 0xFFFFA3A3;
                LINE = 0xFF7A7A7A;
                TRACK = 0xFF6A6A6A;
                DOT_PASSED = 0xFFA8A8A8;
                DOT_FUTURE = 0xFF8CC8FF;
            } else {
                BG = 0xFF0E1116;
                SURFACE = 0xFF161B22;
                SURFACE2 = 0xFF1B2330;
                TEXT = 0xFFE6EDF3;
                MUTED = 0xFF9AA6B2;
                FAINT = 0xFF949EAB;
                ACCENT = 0xFF60A5FA;
                ON_ACCENT = 0xFF0B1220;
                ACCENT_DIM = 0xFF17304F;
                GREEN = 0xFF2ECC71;
                ORANGE = 0xFFF5A524;
                RED = 0xFFF87171;
                LINE = 0xFF2D333B;
                TRACK = 0xFF243040;
                DOT_PASSED = 0xFF6B7684;
                DOT_FUTURE = 0xFF3B82C4;
            }
        }
    }

    public static boolean isLight() {
        return lightMode;
    }

    public static boolean isHighContrast() {
        return highContrast;
    }

    public static float fontScale() {
        return fontScale;
    }

    /** 把设计稿 sp 换算成当前字号倍数。 */
    public static float sp(Context c, float sp) {
        return sp * fontScale;
    }

    public static int dp(Context c, float v) {
        return Math.round(v * c.getResources().getDisplayMetrics().density);
    }

    public static TextView text(Context c, CharSequence s, float sp, int color, boolean bold) {
        TextView t = new TextView(c);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp(c, sp));
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setLineSpacing(dp(c, 2), 1f);
        return t;
    }

    public static LinearLayout column(Context c) {
        LinearLayout l = new LinearLayout(c);
        l.setOrientation(LinearLayout.VERTICAL);
        return l;
    }

    public static FlowLayout flow(Context c) {
        return new FlowLayout(c, 6, 6);
    }

    public static LinearLayout row(Context c) {
        LinearLayout l = new LinearLayout(c);
        l.setOrientation(LinearLayout.HORIZONTAL);
        l.setGravity(android.view.Gravity.CENTER_VERTICAL);
        return l;
    }

    public static GradientDrawable round(int color, float radiusPx) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(radiusPx);
        return d;
    }

    public static GradientDrawable stroke(int fill, int strokeColor, float radiusPx, int strokeWidthPx) {
        GradientDrawable d = round(fill, radiusPx);
        d.setStroke(strokeWidthPx, strokeColor);
        return d;
    }

    /** 普通表面：高对比度下统一加 LINE 描边，避免白底/亮底表面边界消失。 */
    public static GradientDrawable surface(Context c, int bg, float radiusPx) {
        return highContrast ? stroke(bg, LINE, radiusPx, Math.max(1, dp(c, 1))) : round(bg, radiusPx);
    }

    public static LinearLayout card(Context c) {
        LinearLayout l = column(c);
        l.setBackground(surface(c, SURFACE, dp(c, 14)));
        int p = dp(c, 14);
        l.setPadding(p, p, p, p);
        return l;
    }

    public static void gap(View v, int bottomDp) {
        LinearLayout.LayoutParams lp = (LinearLayout.LayoutParams) v.getLayoutParams();
        if (lp == null) lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(v.getContext(), bottomDp);
        v.setLayoutParams(lp);
    }

    public static View space(Context c, int h) {
        View v = new View(c);
        v.setLayoutParams(new LinearLayout.LayoutParams(1, dp(c, h)));
        return v;
    }

    public static TextView button(Context c, String label, int bg, int fg, View.OnClickListener click) {
        TextView t = text(c, label, 14, fg, true);
        t.setGravity(android.view.Gravity.CENTER);
        t.setBackground(surface(c, bg, dp(c, 10)));
        int ph = dp(c, 16), pv = dp(c, 10);
        t.setPadding(ph, pv, ph, pv);
        t.setClickable(true);
        t.setFocusable(true);
        // 48dp 是最小推荐触控尺寸，大字号下文字会把它自然撑得更高。
        t.setMinimumHeight(dp(c, 48));
        t.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
        t.setAccessibilityDelegate(BUTTON_A11Y);
        t.setOnClickListener(click);
        return t;
    }

    /** 可点击的卡片/行：合并子节点为一整句朗读，并让 TalkBack 识别为按钮。 */
    public static void accessibleButton(View v, String description) {
        v.setContentDescription(description);
        v.setFocusable(true);
        v.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
        v.setAccessibilityDelegate(BUTTON_A11Y);
        hideChildrenFromAccessibility(v);
    }

    /** 纯装饰图标/色点，避免 TalkBack 逐个聚焦。 */
    public static void decorative(View v) {
        v.setFocusable(false);
        v.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    private static void hideChildrenFromAccessibility(View v) {
        if (!(v instanceof ViewGroup)) return;
        ViewGroup g = (ViewGroup) v;
        for (int i = 0; i < g.getChildCount(); i++) {
            View child = g.getChildAt(i);
            child.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            hideChildrenFromAccessibility(child);
        }
    }

    /** Android 9+ 把文本标成标题，TalkBack 可按键/标题导航快速跳转。 */
    public static void heading(TextView v) {
        if (v == null) return;
        if (Build.VERSION.SDK_INT >= 28) v.setAccessibilityHeading(true);
    }

    /** 结果/错误提示变化时自动礼貌播报，不打断当前朗读。 */
    public static void liveRegion(TextView v) {
        if (v == null) return;
        v.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    }

    public static void announce(View v, CharSequence message) {
        if (v == null || message == null || message.length() == 0) return;
        v.announceForAccessibility(message);
    }

    /** 统一的矢量图标视图，调用方按需设置 LayoutParams。 */
    public static ImageView image(Context c, int resId, int color) {
        ImageView v = new ImageView(c);
        v.setImageResource(resId);
        v.setColorFilter(color);
        v.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        return v;
    }

    /** 图标和文字作为一个整体居中的按钮，避免 compound drawable 在宽按钮里贴左。 */
    public static class IconButton extends LinearLayout {
        private final ImageView icon;
        private final TextView label;

        public IconButton(Context c, int resId, String text, int bg, int fg, int iconDp, View.OnClickListener click) {
            super(c);
            setOrientation(HORIZONTAL);
            setGravity(android.view.Gravity.CENTER);
            setBackground(surface(c, bg, dp(c, 10)));
            setMinimumHeight(dp(c, 48));
            int ph = dp(c, 12), pv = dp(c, 10);
            setPadding(ph, pv, ph, pv);
            setClickable(true);
            setFocusable(true);
            setOnClickListener(click);
            icon = image(c, resId, fg);
            int px = dp(c, iconDp);
            addView(icon, new LinearLayout.LayoutParams(px, px));
            label = text(c, text, 14, fg, true);
            label.setGravity(android.view.Gravity.CENTER);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.leftMargin = dp(c, 6);
            addView(label, lp);
            accessibleButton(this, text);
        }

        public void setLabel(CharSequence text) {
            label.setText(text);
            setContentDescription(text);
        }

        public void setIconTint(int resId, int color) {
            icon.setImageResource(resId);
            icon.setColorFilter(color);
            label.setTextColor(color);
        }

        public void setTextColor(int color) {
            label.setTextColor(color);
        }
    }

    public static IconButton iconButton(Context c, int resId, String label, int bg, int fg, int iconDp,
                                        View.OnClickListener click) {
        return new IconButton(c, resId, label, bg, fg, iconDp, click);
    }

    /** 给文字按钮右侧加一个矢量图标。 */
    public static void setTrailingIcon(Context c, TextView t, int resId, int color, int sizeDp) {
        Drawable d = c.getDrawable(resId);
        if (d == null) return;
        d = d.mutate();
        d.setTint(color);
        int px = dp(c, sizeDp);
        d.setBounds(0, 0, px, px);
        t.setCompoundDrawables(null, null, d, null);
        t.setCompoundDrawablePadding(dp(c, 4));
    }

    public static TextView chip(Context c, String label, int bg, int fg) {
        TextView t = text(c, label, 11, fg, false);
        t.setBackground(surface(c, bg, dp(c, 8)));
        int ph = dp(c, 7), pv = dp(c, 3);
        t.setPadding(ph, pv, ph, pv);
        return t;
    }

    public static void setRipple(View v) {
        TypedValue out = new TypedValue();
        if (v.getContext().getTheme().resolveAttribute(android.R.attr.selectableItemBackground, out, true)) {
            v.setForeground(v.getContext().getDrawable(out.resourceId));
        }
    }

    public static LinearLayout.LayoutParams matchWrap() {
        return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    public static LinearLayout.LayoutParams wrapWrap() {
        return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    public static void divider(Context c, LinearLayout parent) {
        View v = new View(c);
        v.setBackgroundColor(LINE);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(c, 0.7f)));
        parent.addView(v, lp);
    }
}
