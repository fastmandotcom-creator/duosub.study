package study.duosub.mobile;

import android.util.Base64;
import android.util.Log;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Posts captured PCM16 (mono, 16 kHz) to the bridge's /ingest/audio. The phone only captures;
 * the Mac runs the ASR.
 */
public final class BridgeAudio {
    static final int SAMPLE_RATE = 16_000;
    private static final String TAG = "DuoSubMobile";

    private BridgeAudio() {
    }

    /**
     * Posts one PCM chunk. Returns the bridge's HTTP status, or -1 when the Mac is unreachable,
     * so the caller can tell the user why no captions appear instead of failing silently.
     */
    static int post(String bridgeUrl, byte[] data, int length, String signal) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(bridgeUrl.replaceAll("/+$", "") + "/ingest/audio");
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(3000);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");

            JSONObject body = new JSONObject();
            body.put("audio_base64", Base64.encodeToString(data, 0, length, Base64.NO_WRAP));
            body.put("sample_rate", SAMPLE_RATE);
            body.put("signal", signal);

            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(payload);
            }
            int code = connection.getResponseCode();
            if (code < 200 || code >= 300) {
                Log.w(TAG, "audio ingest HTTP " + code);
            }
            return code;
        } catch (Exception error) {
            Log.w(TAG, "audio ingest failed", error);
            return -1;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }
}
