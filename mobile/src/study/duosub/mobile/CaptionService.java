package study.duosub.mobile;

import android.accessibilityservice.AccessibilityService;
import android.content.SharedPreferences;
import android.graphics.PixelFormat;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Hosts the floating caption overlay and mirrors the bridge's /events stream onto it: the
 * phone sends app audio (MediaProjection) to the Mac, the Mac runs the ASR, and the resulting
 * captions come back here. No screen text is read from other apps.
 */
public class CaptionService extends AccessibilityService {
    static final String PREFS = "duosub";
    static final String KEY_BRIDGE = "bridge_url";
    static final String KEY_TARGET_LANG = "target_lang";
    static final String KEY_OVERLAY_X = "overlay_x";
    static final String KEY_OVERLAY_Y = "overlay_y";
    static final String KEY_OVERLAY_WIDTH = "overlay_width";
    static final String DEFAULT_TARGET_LANG = "vi";
    static final String DEFAULT_BRIDGE = "http://127.0.0.1:4499";

    private static final String TAG = "DuoSubMobile";
    private static final long RECONNECT_MS = 2_000;
    private static final long OVERLAY_HIDE_MS = 12_000;
    private static final int CACHE_SIZE = 200;

    /** Translations run here; the event stream keeps its own thread so it never blocks them. */
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService stream = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    /** LRU cache: the same caption line is re-rendered many times by caption UIs. */
    private final Map<String, String> translations =
            new LinkedHashMap<String, String>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > CACHE_SIZE;
                }
            };
    private volatile boolean running = true;
    private volatile HttpURLConnection eventsConnection;
    private WindowManager windowManager;
    private WindowManager.LayoutParams overlayParams;
    private SharedPreferences prefs;
    private LinearLayout overlay;
    private TextView overlaySource;
    private TextView overlayTranslation;
    private TextView overlayLink;
    private Runnable hideOverlay;

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        Log.i(TAG, "caption service connected");
        showOverlayWindow();
        startEventStream();
    }

    @Override
    public void onDestroy() {
        running = false;
        HttpURLConnection connection = eventsConnection;
        if (connection != null) {
            // Unblocks the reader thread waiting on the stream.
            connection.disconnect();
        }
        if (overlay != null && windowManager != null) {
            windowManager.removeView(overlay);
            overlay = null;
        }
        stream.shutdownNow();
        io.shutdownNow();
        super.onDestroy();
    }

    /**
     * Follows the bridge's SSE stream forever: `since=latest` skips old captions, and a dropped
     * connection (Wi-Fi blip, Mac asleep) reconnects with a short backoff.
     */
    private void startEventStream() {
        stream.execute(() -> {
            while (running) {
                String base = bridgeUrl().replaceAll("/+$", "");
                HttpURLConnection connection = null;
                try {
                    connection = (HttpURLConnection) new URL(base + "/events?since=latest").openConnection();
                    connection.setConnectTimeout(4_000);
                    // SSE is long-lived: keep-alive comments arrive every 15 s, so no read timeout.
                    connection.setReadTimeout(0);
                    connection.setRequestProperty("Accept", "text/event-stream");
                    eventsConnection = connection;
                    setLink(true);
                    try (BufferedReader reader = new BufferedReader(
                            new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                        String event = "";
                        String line;
                        while (running && (line = reader.readLine()) != null) {
                            if (line.startsWith("event:")) {
                                event = line.substring(6).trim();
                            } else if (line.startsWith("data:") && "segment".equals(event)) {
                                onSegment(line.substring(5).trim());
                            } else if (line.isEmpty()) {
                                event = "";
                            }
                            if (!base.equals(bridgeUrl().replaceAll("/+$", ""))) {
                                // A new address was saved: drop this stream and reconnect there.
                                break;
                            }
                        }
                    }
                } catch (Exception error) {
                    if (running) {
                        Log.w(TAG, "events stream lost: " + error.getMessage());
                    }
                } finally {
                    eventsConnection = null;
                    setLink(false);
                    if (connection != null) {
                        connection.disconnect();
                    }
                }
                if (!running) {
                    return;
                }
                try {
                    Thread.sleep(RECONNECT_MS);
                } catch (InterruptedException stop) {
                    return;
                }
            }
        });
    }

    private String bridgeUrl() {
        return getSharedPreferences(PREFS, MODE_PRIVATE)
                .getString(KEY_BRIDGE, DEFAULT_BRIDGE);
    }

    /** Green dot = captions are flowing from the Mac; red = reconnecting. */
    private void setLink(boolean connected) {
        Log.i(TAG, "events link " + connected);
        main.post(() -> {
            if (overlayLink != null) {
                overlayLink.setTextColor(connected ? 0xFF4ADE80 : 0xFFF87171);
            }
        });
    }

    @Override
    public void onAccessibilityEvent(android.view.accessibility.AccessibilityEvent event) {
        // Never read other apps' screen text: the phone only sends audio to the Mac.
    }

    @Override
    public void onInterrupt() {
        // Nothing to interrupt: the overlay is driven by the bridge stream.
    }

    /** One bridge event (flattened `{"seq":…,"kind":"segment","text":…,"final":…}`). */
    private void onSegment(String json) {
        try {
            JSONObject event = new JSONObject(json);
            if (!"segment".equals(event.optString("kind"))) {
                return;
            }
            String text = event.optString("text", "").trim();
            if (text.isEmpty()) {
                return;
            }
            showCaption(text, event.optBoolean("final", false));
        } catch (Exception error) {
            Log.w(TAG, "bad segment event", error);
        }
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
        overlayLink = new TextView(this);
        overlayLink.setText("●");
        overlayLink.setTextSize(10);
        overlayLink.setTextColor(0x66FFFFFF);
        overlayLink.setPadding(0, 0, (int) (6 * density), 0);
        bar.addView(overlayLink);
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

    /** Renders one segment: the source immediately, the translation once it is final. */
    private void showCaption(String source, boolean isFinal) {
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
            overlayTranslation.setText(isFinal ? "…" : "");
            Log.i(TAG, "overlay EN: " + source);
            if (hideOverlay != null) {
                main.removeCallbacks(hideOverlay);
            }
            hideOverlay = () -> overlay.setVisibility(View.GONE);
            main.postDelayed(hideOverlay, OVERLAY_HIDE_MS);
        });
        if (!isFinal) {
            // Partials are revised constantly; translating each revision would spam the endpoint.
            return;
        }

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
}
