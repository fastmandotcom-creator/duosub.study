package study.duosub.mobile;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Base64;
import android.util.Log;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Streams microphone PCM16 (16 kHz mono) to the bridge's /ingest/audio, so the Mac - not the
 * phone - runs the ASR. The phone only captures.
 */
public final class MicStreamer {
    private static final String TAG = "DuoSubMobile";
    private static final int SAMPLE_RATE = 16_000;
    /** 100 ms per POST: small enough for live captions, big enough to keep overhead low. */
    private static final int CHUNK_SAMPLES = 1_600;

    private final String bridgeUrl;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private Thread thread;

    MicStreamer(String bridgeUrl) {
        this.bridgeUrl = bridgeUrl;
    }

    boolean isRunning() {
        return running.get();
    }

    void start() {
        if (!running.compareAndSet(false, true)) {
            return;
        }
        thread = new Thread(this::loop, "duosub-mic");
        thread.start();
    }

    void stop() {
        running.set(false);
        if (thread != null) {
            try {
                thread.join(1500);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            thread = null;
        }
    }

    private void loop() {
        int minBuffer = AudioRecord.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int bufferSize = Math.max(minBuffer, CHUNK_SAMPLES * 2 * 4);
        AudioRecord record = null;
        try {
            record = new AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufferSize);
            if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                Log.w(TAG, "AudioRecord not initialized");
                return;
            }
            byte[] data = new byte[CHUNK_SAMPLES * 2];
            record.startRecording();
            while (running.get()) {
                int read = record.read(data, 0, data.length);
                if (read > 0) {
                    postAudio(bridgeUrl, data, read);
                }
            }
            record.stop();
        } catch (Exception error) {
            Log.w(TAG, "microphone stream failed", error);
        } finally {
            running.set(false);
            if (record != null) {
                record.release();
            }
        }
    }

    /** Shared by the microphone and MediaProjection capture paths. */
    static void postAudio(String bridgeUrl, byte[] data, int length) {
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

            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(payload);
            }
            int code = connection.getResponseCode();
            if (code < 200 || code >= 300) {
                Log.w(TAG, "audio ingest HTTP " + code);
            }
        } catch (Exception error) {
            Log.w(TAG, "audio ingest failed", error);
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }
}
