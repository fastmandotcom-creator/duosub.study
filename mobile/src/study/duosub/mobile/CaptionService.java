package study.duosub.mobile;

import android.accessibilityservice.AccessibilityService;
import android.content.SharedPreferences;
import android.graphics.Rect;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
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
    static final String DEFAULT_BRIDGE = "http://127.0.0.1:4499";

    private static final String TAG = "DuoSubMobile";
    /** Same line is not resent within this window (caption UIs re-render constantly). */
    private static final long DEDUPE_MS = 20_000;
    /** Global throttle so a busy screen cannot flood the bridge. */
    private static final long MIN_INTERVAL_MS = 300;

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Map<String, Long> seen = new LinkedHashMap<>();
    private final ArrayDeque<String> order = new ArrayDeque<>();
    private long lastSent;

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        Log.i(TAG, "caption service connected");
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
