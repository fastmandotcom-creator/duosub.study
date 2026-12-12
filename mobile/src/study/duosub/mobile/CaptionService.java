package study.duosub.mobile;

import android.accessibilityservice.AccessibilityService;
import android.content.SharedPreferences;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Reads text that accessibility already exposes (Live Caption, meeting apps, any visible
 * caption) and forwards it to the bridge's /ingest endpoint. No audio capture, no app opt-in
 * required: the phone's own accessibility layer is the source, the Mac is the hub.
 */
public class CaptionService extends AccessibilityService {
    static final String PREFS = "duosub";
    static final String KEY_BRIDGE = "bridge_url";
    static final String KEY_PACKAGES = "packages";
    static final String KEY_BOTTOM_ONLY = "bottom_only";
    static final String KEY_TARGET_LANG = "target_lang";
    static final String DEFAULT_TARGET_LANG = "vi";
    static final String DEFAULT_BRIDGE = "http://127.0.0.1:4499";

    private static final String TAG = "DuoSubMobile";
    /** Same line is not resent within this window (caption UIs re-render constantly). */
    private static final long DEDUPE_MS = 20_000;
    /** Global throttle so a busy screen cannot flood the bridge. */
    private static final long MIN_INTERVAL_MS = 300;

    private static final int CACHE_SIZE = 200;
    private static final long OVERLAY_HIDE_MS = 12_000;

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Map<String, Long> seen = new LinkedHashMap<>();
    private final ArrayDeque<String> order = new ArrayDeque<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    /** LRU cache: the same caption line is re-rendered many times by caption UIs. */
    private final Map<String, String> translations =
            new LinkedHashMap<String, String>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > CACHE_SIZE;
                }
            };
    private long lastSent;
    private WindowManager windowManager;
    private LinearLayout overlay;
    private TextView overlaySource;
    private TextView overlayTranslation;
    private Runnable hideOverlay;

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        Log.i(TAG, "caption service connected");
        showOverlayWindow();
    }

    @Override
    public void onDestroy() {
        if (overlay != null && windowManager != null) {
            windowManager.removeView(overlay);
            overlay = null;
        }
        io.shutdownNow();
        super.onDestroy();
    }

    private void showOverlayWindow() {
        if (overlay != null) {
            return;
        }
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackgroundColor(0xCC080A0F);
        int pad = (int) (12 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, pad / 2);
        box.setVisibility(View.GONE);

        overlaySource = new TextView(this);
        overlaySource.setTextColor(0xFFFFFFFF);
        overlaySource.setTextSize(16);
        overlayTranslation = new TextView(this);
        overlayTranslation.setTextColor(0xFF7CE7C3);
        overlayTranslation.setTextSize(16);
        box.addView(overlaySource);
        box.addView(overlayTranslation);

        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.BOTTOM;
        windowManager.addView(box, params);
        overlay = box;
    }

    /** Renders the source immediately and its translation when it arrives. */
    private void showBilingual(String source) {
        if (overlay == null) {
            return;
        }
        String target = getSharedPreferences(PREFS, MODE_PRIVATE)
                .getString(KEY_TARGET_LANG, DEFAULT_TARGET_LANG);
        // Cache per target language: switching the selector must not reuse another language.
        String cacheKey = target + '\u0000' + source;
        main.post(() -> {
            overlay.setVisibility(View.VISIBLE);
            overlaySource.setText(source);
            overlayTranslation.setText("…");
            Log.i(TAG, "overlay EN: " + source);
            if (hideOverlay != null) {
                main.removeCallbacks(hideOverlay);
            }
            hideOverlay = () -> overlay.setVisibility(View.GONE);
            main.postDelayed(hideOverlay, OVERLAY_HIDE_MS);
        });

        String cached;
        synchronized (translations) {
            cached = translations.get(cacheKey);
        }
        if (cached != null) {
            main.post(() -> overlayTranslation.setText(cached));
            Log.i(TAG, "overlay " + target + " (cache): " + cached);
            return;
        }
        io.execute(() -> {
            String translated = translateViaGoogle(source, target);
            if (translated == null || translated.isEmpty()) {
                main.post(() -> overlayTranslation.setText("(không dịch được)"));
                return;
            }
            synchronized (translations) {
                translations.put(cacheKey, translated);
            }
            main.post(() -> overlayTranslation.setText(translated));
            Log.i(TAG, "overlay " + target + ": " + translated);
        });
    }

    /**
     * Google's public no-key endpoints. The gtx host is rate-limited/blocked on many
     * networks, so the lighter clients5 endpoint is tried first. Results are cached.
     */
    private static String translateViaGoogle(String text, String target) {
        String encoded;
        try {
            encoded = URLEncoder.encode(text, "UTF-8");
        } catch (Exception error) {
            return null;
        }
        String primary = "https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl="
                + target + "&q=" + encoded;
        String fallback = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl="
                + target + "&dt=t&q=" + encoded;
        String translated = fetchTranslation(primary);
        if (translated == null || translated.isEmpty()) {
            translated = fetchTranslation(fallback);
        }
        return translated;
    }

    /** Parses both response shapes: clients5 `[["vi text","en"]]`, gtx `[[["vi",...]],...]`. */
    private static String fetchTranslation(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(4000);
            connection.setReadTimeout(6000);
            connection.setRequestProperty("User-Agent", "Mozilla/5.0");
            StringBuilder body = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    body.append(line);
                }
            }
            JSONArray first = new JSONArray(body.toString()).getJSONArray(0);
            StringBuilder translated = new StringBuilder();
            if (first.length() > 0 && first.get(0) instanceof JSONArray) {
                // gtx: a list of [translated, source, ...] segment arrays.
                for (int i = 0; i < first.length(); i++) {
                    translated.append(first.getJSONArray(i).getString(0));
                }
            } else {
                // clients5: [translated, detected language].
                translated.append(first.getString(0));
            }
            return translated.toString().trim();
        } catch (Exception error) {
            Log.w(TAG, "translation endpoint failed: " + url.substring(0, Math.min(url.length(), 60)), error);
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) {
            return;
        }
        CharSequence packageName = event.getPackageName();
        if (packageName == null || getPackageName().contentEquals(packageName)) {
            return;
        }

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String filter = prefs.getString(KEY_PACKAGES, "").trim();
        if (!filter.isEmpty() && !allowed(filter, packageName.toString())) {
            return;
        }

        boolean bottomOnly = prefs.getBoolean(KEY_BOTTOM_ONLY, true);
        StringBuilder text = new StringBuilder();
        for (CharSequence part : event.getText()) {
            append(text, part);
        }
        Rect textBounds = new Rect();
        AccessibilityNodeInfo source = event.getSource();
        if (source != null) {
            collect(source, text, 0, textBounds);
        }

        String caption = text.toString().trim().replaceAll("\\s+", " ");
        if (caption.length() < 2 || caption.length() > 500 || !fresh(caption)) {
            return;
        }
        // Captions live at the bottom of the screen; app chrome (toolbars, tabs, address bar)
        // does not. When the bounds are unknown the filter stays out of the way.
        int screenHeight = getResources().getDisplayMetrics().heightPixels;
        if (bottomOnly && !textBounds.isEmpty() && textBounds.centerY() < screenHeight / 2) {
            return;
        }
        send(prefs.getString(KEY_BRIDGE, DEFAULT_BRIDGE), caption);
        showBilingual(caption);
    }

    private static boolean allowed(String filter, String packageName) {
        for (String entry : filter.split(",")) {
            if (entry.trim().equals(packageName)) {
                return true;
            }
        }
        return false;
    }

    private void collect(AccessibilityNodeInfo node, StringBuilder text, int depth, Rect bounds) {
        if (node == null || depth > 6) {
            return;
        }
        int before = text.length();
        append(text, node.getText());
        append(text, node.getContentDescription());
        if (text.length() > before) {
            Rect nodeBounds = new Rect();
            node.getBoundsInScreen(nodeBounds);
            bounds.union(nodeBounds);
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            collect(node.getChild(i), text, depth + 1, bounds);
        }
    }

    private static void append(StringBuilder text, CharSequence part) {
        if (part == null) {
            return;
        }
        String value = part.toString().trim();
        if (value.isEmpty() || text.indexOf(value) >= 0) {
            return;
        }
        if (text.length() > 0) {
            text.append(' ');
        }
        text.append(value);
    }

    private boolean fresh(String caption) {
        long now = System.currentTimeMillis();
        Long last = seen.get(caption);
        if (last != null && now - last < DEDUPE_MS) {
            return false;
        }
        if (now - lastSent < MIN_INTERVAL_MS) {
            return false;
        }
        lastSent = now;
        seen.put(caption, now);
        order.addLast(caption);
        while (order.size() > 80) {
            seen.remove(order.removeFirst());
        }
        return true;
    }

    private void send(String base, String caption) {
        io.execute(() -> {
            HttpURLConnection connection = null;
            try {
                URL url = new URL(base.replaceAll("/+$", "") + "/ingest");
                connection = (HttpURLConnection) url.openConnection();
                connection.setConnectTimeout(3000);
                connection.setReadTimeout(3000);
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");

                JSONObject body = new JSONObject();
                body.put("text", caption);
                body.put("source", "phone");
                body.put("session_id", "phone");
                body.put("language", "auto");
                body.put("final", true);

                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(bytes);
                }
                int code = connection.getResponseCode();
                if (code < 200 || code >= 300) {
                    Log.w(TAG, "ingest HTTP " + code);
                }
            } catch (Exception error) {
                Log.w(TAG, "ingest failed", error);
            } finally {
                if (connection != null) {
                    connection.disconnect();
                }
            }
        });
    }

    @Override
    public void onInterrupt() {
        // Nothing to interrupt: events are pushed by the system.
    }
}
