package org.chelaileopen.app;

import android.app.Application;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;

import org.chelaileopen.app.core.Api;
import org.chelaileopen.app.core.Models;
import org.chelaileopen.app.data.HistoryStore;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** 全局状态：设置、缓存、收藏、线程池。 */
public class App extends Application {
    public interface Done<T> {
        void ok(T value);
    }

    public interface Fail {
        void error(Exception e);
    }

    private static App instance;

    public SharedPreferences prefs;
    public Api api;
    public Handler main;
    public ExecutorService io;
    public ExecutorService routeIo;
    public HistoryStore history;

    /** 附近线路显示方式：0=默认分开显示，1=只显示一个方向，2=合并同一线路上下行。 */
    public static final int NEARBY_DEFAULT = 0;
    public static final int NEARBY_SINGLE = 1;
    public static final int NEARBY_MERGED = 2;

    private static final int PLATFORM_CACHE_MAX = 256;
    private static final long PLATFORM_CACHE_TTL_MS = 12L * 60L * 60L * 1000L;

    private final Object cacheLock = new Object();
    private final Map<String, List<Models.Line>> lineCache = new HashMap<>();
    private long lineCacheEpoch;
    private final Map<String, LineLoad> lineLoads = new HashMap<>();
    private final Map<String, PlatformLinesEntry> platformLineCache =
            new LinkedHashMap<String, PlatformLinesEntry>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, PlatformLinesEntry> eldest) {
                    return size() > PLATFORM_CACHE_MAX;
                }
            };
    private List<Models.City> cityCache;

    private static final class LineLoad {
        final CountDownLatch done = new CountDownLatch(1);
        List<Models.Line> result;
        Exception error;

        void complete(List<Models.Line> result, Exception error) {
            this.result = result;
            this.error = error;
            done.countDown();
        }

        List<Models.Line> await() throws Exception {
            try {
                done.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new Exception(e);
            }
            if (error != null) throw error;
            return result;
        }
    }

    private static final class PlatformLinesEntry {
        final Set<String> lineIds;
        final long fetchedAt;

        PlatformLinesEntry(Set<String> lineIds, long fetchedAt) {
            this.lineIds = lineIds;
            this.fetchedAt = fetchedAt;
        }
    }

    public static App get(Context ctx) {
        return (App) ctx.getApplicationContext();
    }

    public static App get() {
        return instance;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        prefs = getSharedPreferences("chelaile", MODE_PRIVATE);
        main = new Handler(Looper.getMainLooper());
        io = Executors.newFixedThreadPool(3);
        // 路线推荐会逐条线路请求站序，且会被后续点击取代；独立线程池避免占满 io 后
        // 把站点详情、搜索等短请求排到慢请求后面。
        routeIo = Executors.newCachedThreadPool();
        history = new HistoryStore(this);

        String userId = prefs.getString("userId", null);
        if (userId == null) {
            String alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
            StringBuilder sb = new StringBuilder("browser_");
            Random r = new Random();
            for (int i = 0; i < 8; i++) sb.append(alphabet.charAt(r.nextInt(alphabet.length())));
            userId = sb.toString();
            prefs.edit().putString("userId", userId).apply();
        }
        api = new Api(userId, cityId(), lat(), lng());
    }

    public String cityId() {
        return prefs.getString("cityId", "241");
    }

    public String cityName() {
        return prefs.getString("cityName", "韶关");
    }

    public double lat() {
        return Double.parseDouble(prefs.getString("lat", "24.813761"));
    }

    public double lng() {
        return Double.parseDouble(prefs.getString("lng", "113.591965"));
    }

    public int refreshSeconds() {
        return prefs.getInt("refreshSec", 15);
    }

    public boolean lightMode() {
        return prefs.getBoolean("lightMode", false);
    }

    public void setLightMode(boolean light) {
        prefs.edit().putBoolean("lightMode", light).apply();
    }

    /** 高对比度：增强文字与背景对比，并给卡片/按钮补边框。 */
    public boolean highContrast() {
        return prefs.getBoolean("highContrast", false);
    }

    public void setHighContrast(boolean enabled) {
        prefs.edit().putBoolean("highContrast", enabled).apply();
    }

    /** 字号倍数：标准 1.0、大 1.15、特大 1.3、超大 1.5。 */
    public float fontScale() {
        return prefs.getFloat("fontScale", 1f);
    }

    public void setFontScale(float scale) {
        if (scale < 0.8f) scale = 0.8f;
        if (scale > 1.8f) scale = 1.8f;
        prefs.edit().putFloat("fontScale", scale).apply();
    }

    public void setCity(String cityId, String cityName) {
        prefs.edit().putString("cityId", cityId).putString("cityName", cityName).apply();
        api.setCity(cityId);
        synchronized (cacheLock) {
            lineCache.clear();
            lineCacheEpoch++;
        }
    }

    public void setGeo(double lat, double lng) {
        prefs.edit()
                .putString("lat", String.valueOf(lat))
                .putString("lng", String.valueOf(lng))
                .putBoolean("geoSet", true)
                .apply();
        api.setGeo(lat, lng);
    }

    /** 用户是否已经有过一次成功定位（包括手动定位）。 */
    public boolean hasGeo() {
        return prefs.getBoolean("geoSet", false);
    }

    /** 自动定位只尝试一次，避免每次启动都弹系统权限框。 */
    public boolean autoLocateTried() {
        return prefs.getBoolean("autoLocateTried", false);
    }

    public void markAutoLocateTried() {
        prefs.edit().putBoolean("autoLocateTried", true).apply();
    }

    public void setRefreshSeconds(int sec) {
        prefs.edit().putInt("refreshSec", sec).apply();
    }

    public int nearbyMode() {
        int mode = prefs.getInt("nearbyMode", NEARBY_DEFAULT);
        if (mode < NEARBY_DEFAULT || mode > NEARBY_MERGED) return NEARBY_DEFAULT;
        return mode;
    }

    public void setNearbyMode(int mode) {
        if (mode < NEARBY_DEFAULT || mode > NEARBY_MERGED) mode = NEARBY_DEFAULT;
        prefs.edit().putInt("nearbyMode", mode).apply();
    }

    /** 最近一次拉到的站台线路集合缓存；站台方向不常变，避免每次刷新都请求站点详情。 */
    public Set<String> cachedPlatformLines(String cityId, String physicalStId) {
        String key = cityId + "|" + physicalStId;
        synchronized (cacheLock) {
            PlatformLinesEntry entry = platformLineCache.get(key);
            if (entry == null) return null;
            if (System.currentTimeMillis() - entry.fetchedAt > PLATFORM_CACHE_TTL_MS) {
                platformLineCache.remove(key);
                return null;
            }
            return entry.lineIds;
        }
    }

    public void cachePlatformLines(String cityId, String physicalStId, Set<String> lineIds) {
        String key = cityId + "|" + physicalStId;
        synchronized (cacheLock) {
            if (lineIds == null || lineIds.isEmpty()) {
                // 空结果通常是瞬时失败或无数据，不写入缓存，让后续刷新继续重试。
                platformLineCache.remove(key);
                return;
            }
            Set<String> copy = Collections.unmodifiableSet(new HashSet<>(lineIds));
            platformLineCache.put(key, new PlatformLinesEntry(copy, System.currentTimeMillis()));
        }
    }

    /** 统一的后台任务入口：结果回主线程。 */
    public <T> void run(Callable<T> task, Done<T> done, Fail fail) {
        execute(io, task, done, fail);
    }

    /** 路线推荐的专用入口：不与 io 共享线程，连续点击时最新请求也能立即开始。 */
    public <T> void runRoute(Callable<T> task, Done<T> done, Fail fail) {
        execute(routeIo, task, done, fail);
    }

    private <T> void execute(ExecutorService pool, Callable<T> task, Done<T> done, Fail fail) {
        pool.execute(() -> {
            try {
                T value = task.call();
                if (done != null) main.post(() -> done.ok(value));
            } catch (Exception e) {
                if (fail != null) main.post(() -> fail.error(e));
            }
        });
    }

    public List<Models.City> cachedCities() {
        return cityCache;
    }

    public void cacheCities(List<Models.City> cities) {
        cityCache = cities;
    }

    private File linesFile(String cityId) {
        return new File(getCacheDir(), "lines_" + cityId + ".json");
    }

    /** 城市线路表：内存 → 24h 文件缓存 → 网络。同城并发请求复用同一个在途加载，网络期间不持有缓存锁。 */
    public List<Models.Line> linesForCity(String cityId) throws Exception {
        LineLoad load;
        long loadEpoch = 0;
        boolean owner = false;
        synchronized (cacheLock) {
            List<Models.Line> mem = lineCache.get(cityId);
            if (mem != null) return mem;
            load = lineLoads.get(cityId);
            if (load == null) {
                File f = linesFile(cityId);
                if (f.exists() && System.currentTimeMillis() - f.lastModified() < 24L * 3600 * 1000) {
                    try {
                        String text = new String(java.nio.file.Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                        JSONArray arr = new JSONArray(text);
                        List<Models.Line> cached = new ArrayList<>();
                        for (int i = 0; i < arr.length(); i++) cached.add(Models.Line.from(arr.optJSONObject(i)));
                        if (!cached.isEmpty()) {
                            lineCache.put(cityId, cached);
                            return cached;
                        }
                    } catch (Exception ignored) {
                    }
                }
                load = new LineLoad();
                lineLoads.put(cityId, load);
                loadEpoch = lineCacheEpoch;
                owner = true;
            }
        }
        if (!owner) return load.await();
        boolean completed = false;
        try {
            List<Models.Line> list = api.cityLines(cityId);
            if (list == null) list = new ArrayList<>();
            // 空结果通常是瞬时失败或无数据，不写入缓存，让后续搜索继续重试。
            if (!list.isEmpty()) {
                JSONArray arr = new JSONArray();
                try {
                    for (Models.Line l : list) {
                        JSONObject o = new JSONObject();
                        o.put("lineId", l.lineId);
                        o.put("name", l.name);
                        o.put("startSn", l.startSn);
                        o.put("endSn", l.endSn);
                        o.put("firstTime", l.firstTime);
                        o.put("lastTime", l.lastTime);
                        o.put("direction", l.direction);
                        arr.put(o);
                    }
                    File outFile = linesFile(cityId);
                    try (FileOutputStream out = new FileOutputStream(outFile)) {
                        out.write(arr.toString().getBytes(StandardCharsets.UTF_8));
                    }
                } catch (Exception ignored) {
                }
                synchronized (cacheLock) {
                    // setCity() 期间清空缓存后，旧的在途下载不能在结束时把缓存又填回去。
                    if (lineCacheEpoch == loadEpoch) lineCache.put(cityId, list);
                }
            }
            load.complete(list, null);
            completed = true;
            return list;
        } catch (Exception e) {
            load.complete(null, e);
            completed = true;
            throw e;
        } catch (Error e) {
            // 释放等待同一城市的线程，避免它们永久挂在 await() 上。
            load.complete(null, new Exception(e));
            completed = true;
            throw e;
        } finally {
            if (!completed) load.complete(null, new Exception("线路加载异常中止"));
            synchronized (cacheLock) {
                if (lineLoads.get(cityId) == load) lineLoads.remove(cityId);
            }
        }
    }

    public List<Models.Line> searchLines(String keyword, String cityId) throws Exception {
        List<Models.Line> all = linesForCity(cityId);
        String kw = keyword == null ? "" : keyword.trim().toLowerCase(Locale.ROOT);
        List<Models.Line> exact = new ArrayList<>();
        List<Models.Line> fuzzy = new ArrayList<>();
        if (kw.isEmpty()) return fuzzy;
        for (Models.Line l : all) {
            String name = l.name.toLowerCase(Locale.ROOT);
            if (name.equals(kw)) exact.add(l);
            else if (name.contains(kw)) fuzzy.add(l);
        }
        if (!exact.isEmpty()) return exact;
        fuzzy.sort((a, b) -> Integer.compare(a.name.length(), b.name.length()));
        return fuzzy.size() > 40 ? new ArrayList<>(fuzzy.subList(0, 40)) : fuzzy;
    }

    // ---------- 收藏 ----------

    public JSONArray favorites() {
        try {
            return new JSONArray(prefs.getString("favorites", "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    public boolean isFavorite(String lineId) {
        JSONArray arr = favorites();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o != null && lineId.equals(o.optString("lineId"))) return true;
        }
        return false;
    }

    public void toggleFavorite(Models.Line line, String cityId) {
        JSONArray arr = favorites();
        JSONArray next = new JSONArray();
        boolean removed = false;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            if (line.lineId.equals(o.optString("lineId"))) {
                removed = true;
                continue;
            }
            next.put(o);
        }
        if (!removed) {
            try {
                JSONObject o = new JSONObject();
                o.put("lineId", line.lineId);
                o.put("name", line.name);
                o.put("direction", line.direction);
                o.put("startSn", line.startSn);
                o.put("endSn", line.endSn);
                o.put("cityId", cityId);
                next.put(o);
            } catch (Exception ignored) {
            }
        }
        prefs.edit().putString("favorites", next.toString()).apply();
    }

    public void removeFavorite(String lineId, int direction) {
        JSONArray arr = favorites();
        JSONArray next = new JSONArray();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            if (lineId.equals(o.optString("lineId")) && o.optInt("direction", 0) == direction) continue;
            next.put(o);
        }
        prefs.edit().putString("favorites", next.toString()).apply();
    }
}
