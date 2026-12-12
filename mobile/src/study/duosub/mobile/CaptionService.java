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
    static final String KEY_OVERLAY_X = "overlay_x";
    static final String KEY_OVERLAY_Y = "overlay_y";
    static final String KEY_OVERLAY_WIDTH = "overlay_width";
    static final String DEFAULT_TARGET_LANG = "vi";
    static final String DEFAULT_BRIDGE = "http://127.0.0.1:4499";

    private static final String TAG = "DuoSubMobile";
    /** Same line is not resent within this window (caption UIs re-render constantly). */
    private static final long DEDUPE_MS = 20_000;
    /** Global throttle so a busy screen cannot flood the bridge. */
    private static final long MIN_INTERVAL_MS = 300;

    private static final int CACHE_SIZE = 200;
    private static final long OVERLAY_HIDE_MS = 12_000;
    /** Screen-text scraping is disabled: the phone is an audio producer for the Mac's ASR. */
    private static final boolean READ_SCREEN_TEXT = false;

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
    private WindowManager.LayoutParams overlayParams;
    private SharedPreferences prefs;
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
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        int screenWidth = getResources().getDisplayMetrics().widthPixels;
        float density = getResources().getDisplayMetrics().density;

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackgroundColor(0xCC080A0F);
        int pad = (int) (12 * density);
        box.setPadding(pad, pad / 2, pad, pad / 2);
        box.setVisibility(View.GONE);

        // Top bar: drag anywhere on it, or grab the corner handle to resize the width.
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        TextView drag = new TextView(this);
        drag.setText("⠿ kéo để di chuyển");
        drag.setTextSize(10);
        drag.setTextColor(0x99FFFFFF);
        LinearLayout.LayoutParams dragParams =
                new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        bar.addView(drag, dragParams);
        TextView close = new TextView(this);
        close.setText("×");
        close.setTextSize(14);
        close.setTextColor(0x99FFFFFF);
        close.setGravity(Gravity.CENTER);
        bar.addView(close, new LinearLayout.LayoutParams((int) (36 * density), (int) (36 * density)));
        close.setOnClickListener(v -> {
            if (hideOverlay != null) main.removeCallbacks(hideOverlay);
            overlay.setVisibility(View.GONE);
        });
        TextView resize = new TextView(this);
        resize.setText("◢");
        resize.setTextSize(12);
        resize.setTextColor(0x99FFFFFF);
        resize.setGravity(Gravity.CENTER);
        // A generous touch target: the glyph alone is far too small to grab reliably.
        int handleWidth = (int) (56 * density);
        int handleHeight = (int) (36 * density);
        bar.addView(resize, new LinearLayout.LayoutParams(handleWidth, handleHeight));
        box.addView(bar);

        overlaySource = new TextView(this);
        overlaySource.setTextColor(0xFFFFFFFF);
        overlaySource.setTextSize(16);
        overlayTranslation = new TextView(this);
        overlayTranslation.setTextColor(0xFF7CE7C3);
        overlayTranslation.setTextSize(16);
        box.addView(overlaySource);
        box.addView(overlayTranslation);

        int defaultWidth = Math.min(screenWidth, (int) (420 * density));
        overlayParams = new WindowManager.LayoutParams(
                prefs.getInt(KEY_OVERLAY_WIDTH, defaultWidth),
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        overlayParams.gravity = Gravity.BOTTOM | Gravity.START;
        overlayParams.x = clamp(
                prefs.getInt(KEY_OVERLAY_X, Math.max(0, (screenWidth - overlayParams.width) / 2)),
                0, Math.max(0, screenWidth - overlayParams.width));
        overlayParams.y = clamp(
                prefs.getInt(KEY_OVERLAY_Y, (int) (64 * density)),
                0, Math.max(0, getResources().getDisplayMetrics().heightPixels - (int) (160 * density)));

        drag.setOnTouchListener(new DragListener(false));
        resize.setOnTouchListener(new DragListener(true));
        windowManager.addView(box, overlayParams);
        overlay = box;
    }

    private static int clamp(int value, int min, int max) {
        return Math.min(Math.max(value, min), max);
    }

    /** Drags the overlay (or resizes its width) and persists the result on release. */
    private final class DragListener implements View.OnTouchListener {
        private final boolean resizeWidth;
        private float downX;
        private float downY;
        private int startX;
        private int startY;
        private int startWidth;

        DragListener(boolean resizeWidth) {
            this.resizeWidth = resizeWidth;
        }

        @Override
        public boolean onTouch(View view, android.view.MotionEvent event) {
            switch (event.getActionMasked()) {
                case android.view.MotionEvent.ACTION_DOWN:
                    downX = event.getRawX();
                    downY = event.getRawY();
                    startX = overlayParams.x;
                    startY = overlayParams.y;
                    startWidth = overlayParams.width;
                    // Do not let the 12s auto-hide close the overlay mid-gesture.
                    if (hideOverlay != null) main.removeCallbacks(hideOverlay);
                    return true;
                case android.view.MotionEvent.ACTION_MOVE: {
                    int dx = (int) (event.getRawX() - downX);
                    int dy = (int) (event.getRawY() - downY);
                    int screenWidth = getResources().getDisplayMetrics().widthPixels;
                    int screenHeight = getResources().getDisplayMetrics().heightPixels;
                    if (resizeWidth) {
                        int min = (int) (220 * getResources().getDisplayMetrics().density);
                        int max = Math.max(min, screenWidth - overlayParams.x);
                        overlayParams.width = Math.min(Math.max(startWidth + dx, min), max);
                    } else {
                        // Keep at least a grabbable part of the overlay on screen.
                        int maxX = Math.max(0, screenWidth - overlayParams.width);
                        int overlayHeight = overlay.getHeight() > 0 ? overlay.getHeight() : (int) (160 * getResources().getDisplayMetrics().density);
                        int maxY = Math.max(0, screenHeight - overlayHeight);
                        overlayParams.x = clamp(startX + dx, 0, maxX);
                        // Gravity is BOTTOM, so moving up (negative dy) means a larger offset.
                        overlayParams.y = clamp(startY - dy, 0, maxY);
                    }
                    windowManager.updateViewLayout(overlay, overlayParams);
                    return true;
                }
                case android.view.MotionEvent.ACTION_UP:
                case android.view.MotionEvent.ACTION_CANCEL:
                    prefs.edit()
                            .putInt(KEY_OVERLAY_X, overlayParams.x)
                            .putInt(KEY_OVERLAY_Y, overlayParams.y)
                            .putInt(KEY_OVERLAY_WIDTH, overlayParams.width)
                            .apply();
                    if (hideOverlay != null) main.postDelayed(hideOverlay, OVERLAY_HIDE_MS);
                    Log.i(TAG, "overlay geometry x=" + overlayParams.x + " y=" + overlayParams.y
                            + " w=" + overlayParams.width);
                    return true;
                default:
                    return false;
            }
        }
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
        // Audio-only by product decision: captions come from MediaProjection audio → Mac ASR,
        // never from scraping other apps' accessibility text. The service stays bound only to
        // host the overlay window.
        if (!READ_SCREEN_TEXT || event == null) {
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
        Rect textBounds = new Rect();
        AccessibilityNodeInfo source = event.getSource();
        if (source != null) {
            collect(source, text, 0, textBounds, false);
        } else {
            // No node to inspect: keep the raw text, the position and length filters still apply.
            for (CharSequence part : event.getText()) {
                append(text, part);
            }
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

    /**
     * Captions are plain leaf text, outside scrollable lists and not interactive. Everything
     * else (buttons, tabs, fields, comments and descriptions inside lists) is app chrome:
     * that is exactly the junk YouTube used to flood the pipeline with.
     */
    private void collect(
            AccessibilityNodeInfo node, StringBuilder text, int depth, Rect bounds, boolean inScrollable) {
        if (node == null || depth > 6) {
            return;
        }
        boolean scrollable = inScrollable || node.isScrollable();
        boolean interactive = node.isClickable() || node.isEditable() || node.isCheckable()
                || node.isPassword();
        if (interactive) {
            // A button/card brings its label and its children with it (ads, tabs, list rows):
            // nothing inside is a caption.
            return;
        }
        boolean leaf = node.getChildCount() == 0;
        if (!scrollable && leaf) {
            CharSequence value = node.getText();
            if (value == null || value.length() == 0) {
                // Icons expose their meaning as contentDescription; captions use text.
                value = node.getContentDescription();
            }
            if (looksLikeCaption(value)) {
                int before = text.length();
                append(text, value);
                if (text.length() > before) {
                    Rect nodeBounds = new Rect();
                    node.getBoundsInScreen(nodeBounds);
                    bounds.union(nodeBounds);
                }
            }
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            collect(node.getChild(i), text, depth + 1, bounds, scrollable);
        }
    }

    /** At least two letters: rejects counters, timestamps and icon glyphs. */
    private static boolean looksLikeCaption(CharSequence value) {
        if (value == null) {
            return false;
        }
        int letters = 0;
        for (int i = 0; i < value.length(); i++) {
            if (Character.isLetter(value.charAt(i))) {
                letters++;
            }
        }
        return letters >= 2 && value.length() <= 500;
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
