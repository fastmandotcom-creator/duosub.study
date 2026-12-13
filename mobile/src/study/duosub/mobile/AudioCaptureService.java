package study.duosub.mobile;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.MediaRecorder;
import android.media.AudioRecord;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;
import android.widget.Toast;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Captures audio played by other apps through MediaProjection and streams it to the bridge.
 * Android only exposes apps that allow playback capture, and it excludes calls
 * (VOICE_COMMUNICATION) - that limitation is the platform's, not ours.
 */
public class AudioCaptureService extends Service {
    static final String ACTION_START = "study.duosub.mobile.START_AUDIO";
    static final String ACTION_STOP = "study.duosub.mobile.STOP_AUDIO";
    static final String EXTRA_RESULT_CODE = "result_code";
    static final String EXTRA_DATA = "data";
    /** "mic" = caption a phone call through the microphone; absent = app playback. */
    static final String EXTRA_MODE = "mode";
    static final String MODE_MIC = "mic";
    static final AtomicBoolean RUNNING = new AtomicBoolean(false);

    private static final String TAG = "DuoSubMobile";
    private static final String CHANNEL = "duosub-capture";
    private static final int NOTIFICATION_ID = 7;
    private static final int SAMPLE_RATE = 16_000;
    private static final int CHUNK_SAMPLES = 1_600;

    private MediaProjection projection;
    private AudioRecord record;
    private Thread thread;
    private NotificationManager notificationManager;
    private Notification.Action stopAction;
    /** Last HTTP status shown in the notification; 200 = healthy, so the first success stays quiet. */
    private int lastIngestCode = 200;
    /** Consecutive 409 chunks: the desktop is no longer listening to this phone. */
    private int rejectedChunks = 0;
    /** What is being sent to the Mac, for the notification. */
    private String sourceLabel = "âm thanh app";
    /** True when capturing the microphone for a phone call instead of app playback. */
    private boolean micMode = false;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @SuppressWarnings("deprecation") // getParcelableExtra(String, Class) is API 33+, minSdk is lower.
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            return START_NOT_STICKY;
        }
        if (ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        micMode = MODE_MIC.equals(intent.getStringExtra(EXTRA_MODE));
        sourceLabel = micMode ? "micro điện thoại" : "âm thanh app";
        startForegroundCompat();
        if (micMode) {
            if (!RUNNING.get()) {
                startCapture(true);
            }
            return START_NOT_STICKY;
        }
        if (Build.VERSION.SDK_INT < 29 || RUNNING.get()) {
            return START_NOT_STICKY;
        }
        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
        Intent data = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableExtra(EXTRA_DATA, Intent.class)
                : intent.getParcelableExtra(EXTRA_DATA);
        if (resultCode != Activity.RESULT_OK || data == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        projection = manager.getMediaProjection(resultCode, data);
        if (projection == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                stopSelf();
            }
        }, new Handler(Looper.getMainLooper()));
        startCapture(false);
        return START_NOT_STICKY;
    }

    private void startCapture(boolean micMode) {
        SharedPreferences prefs = getSharedPreferences(CaptionService.PREFS, MODE_PRIVATE);
        String bridgeUrl = prefs.getString(CaptionService.KEY_BRIDGE, CaptionService.DEFAULT_BRIDGE);

        AudioFormat format = new AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(SAMPLE_RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                .build();
        int minBuffer = AudioRecord.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        try {
            AudioRecord.Builder builder = new AudioRecord.Builder()
                    .setAudioFormat(format)
                    .setBufferSizeInBytes(Math.max(minBuffer, CHUNK_SAMPLES * 2 * 4));
            if (micMode) {
                // A call's audio uses USAGE_VOICE_COMMUNICATION, which Android never lets an app
                // capture. The microphone (speakerphone) is the only legal way to hear the call.
                builder.setAudioSource(MediaRecorder.AudioSource.MIC);
            } else {
                AudioPlaybackCaptureConfiguration config =
                        new AudioPlaybackCaptureConfiguration.Builder(projection)
                                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                                .build();
                builder.setAudioPlaybackCaptureConfig(config);
            }
            record = builder.build();
        } catch (Exception error) {
            Log.w(TAG, "AudioRecord build failed", error);
            stopSelf();
            return;
        }
        if (record.getState() != AudioRecord.STATE_INITIALIZED) {
            Log.w(TAG, "AudioRecord not initialized");
            stopSelf();
            return;
        }
        int captureRate = record.getSampleRate();
        int captureChannels = record.getChannelCount();
        Log.i(TAG, (micMode ? "microphone" : "playback") + " capture at " + captureRate + " Hz, " + captureChannels + " ch");

        RUNNING.set(true);
        thread = new Thread(() -> {
            byte[] data = new byte[CHUNK_SAMPLES * 2 * Math.max(1, captureChannels)];
            record.startRecording();
            int chunks = 0;
            long peak = 0;
            while (RUNNING.get()) {
                int read = record.read(data, 0, data.length);
                if (read <= 0) {
                    continue;
                }
                byte[] pcm = (captureRate == SAMPLE_RATE && captureChannels == 1)
                        ? java.util.Arrays.copyOf(data, read)
                        : to16kMono(data, read, captureRate, captureChannels);
                for (int i = 0; i + 1 < pcm.length; i += 2) {
                    peak = Math.max(peak, Math.abs((short) ((pcm[i] & 0xFF) | (pcm[i + 1] << 8))));
                }
                if (++chunks % 50 == 0) {
                    Log.i(TAG, "projection pcm peak=" + peak + " over " + chunks + " chunks");
                    peak = 0;
                }
                if (pcm.length > 0) {
                    int code = BridgeAudio.post(bridgeUrl, pcm, pcm.length, micMode ? "mic" : "playback");
                    reportIngest(code, bridgeUrl);
                    if (code == 409) {
                        // The desktop is not listening (phone source off, session stopped).
                        // Stop after ~10 s instead of draining the battery forever; the grace
                        // period covers a desktop session restart, which is brief.
                        if (++rejectedChunks >= 100) {
                            Log.i(TAG, "bridge stopped listening: stopping capture");
                            RUNNING.set(false);
                            stopSelf();
                            break;
                        }
                    } else {
                        rejectedChunks = 0;
                    }
                }
            }
            record.stop();
        }, "duosub-projection");
        thread.start();
    }

    /**
     * Mix to mono and linearly resample to 16 kHz. The playback-capture AudioRecord may deliver
     * its native rate/channels regardless of the requested format; posting that as 16 kHz would
     * pitch-shift speech and the ASR would hear noise.
     */
    static byte[] to16kMono(byte[] data, int length, int srcRate, int channels) {
        int frames = length / 2 / Math.max(1, channels);
        if (frames < 2 || srcRate <= 0) {
            return new byte[0];
        }
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        double step = (double) srcRate / SAMPLE_RATE;
        for (double pos = 0; pos < frames - 1; pos += step) {
            int index = (int) pos;
            double frac = pos - index;
            int a = monoAt(data, index, channels);
            int b = monoAt(data, index + 1, channels);
            int value = (int) Math.round(a + (b - a) * frac);
            out.write(value & 0xFF);
            out.write((value >> 8) & 0xFF);
        }
        return out.toByteArray();
    }

    private static int monoAt(byte[] data, int frame, int channels) {
        int sum = 0;
        for (int c = 0; c < channels; c++) {
            int i = (frame * channels + c) * 2;
            sum += (short) ((data[i] & 0xFF) | (data[i + 1] << 8));
        }
        return sum / channels;
    }

    private void startForegroundCompat() {
        notificationManager = getSystemService(NotificationManager.class);
        notificationManager.createNotificationChannel(new NotificationChannel(
                CHANNEL, "DuoSub audio capture", NotificationManager.IMPORTANCE_LOW));
        PendingIntent stop = PendingIntent.getService(
                this, 1,
                new Intent(this, AudioCaptureService.class).setAction(ACTION_STOP),
                PendingIntent.FLAG_IMMUTABLE);
        stopAction = new Notification.Action.Builder(
                        android.graphics.drawable.Icon.createWithResource(
                                this, android.R.drawable.ic_menu_close_clear_cancel),
                        "Dừng", stop)
                .build();
        Notification notification = buildNotification("Gửi " + sourceLabel + " sang Mac để tạo phụ đề.");
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification,
                    micMode
                            ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                            : ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private Notification buildNotification(String text) {
        return new Notification.Builder(this, CHANNEL)
                .setContentTitle("DuoSub đang lấy âm thanh")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setOngoing(true)
                .addAction(stopAction)
                .build();
    }

    /** Surfaces bridge rejections (409 = no listening session) instead of dropping audio silently. */
    private void reportIngest(int code, String bridgeUrl) {
        if (code == lastIngestCode) {
            return;
        }
        lastIngestCode = code;
        String text = code >= 200 && code < 300
                ? "Gửi " + sourceLabel + " sang Mac để tạo phụ đề."
                : code == 409
                        ? "Máy tính chưa bật phiên nghe — bấm Bắt đầu phụ đề trên Mac."
                        : "Không gửi được audio tới máy tính (" + bridgeUrl + ").";
        Log.i(TAG, "ingest status " + code + ": " + text);
        notificationManager.notify(NOTIFICATION_ID, buildNotification(text));
        if (code < 200 || code >= 300) {
            // Notifications can be blocked per app; a toast still reaches the user.
            new Handler(Looper.getMainLooper()).post(
                    () -> Toast.makeText(this, text, Toast.LENGTH_LONG).show());
        }
    }

    @Override
    public void onDestroy() {
        RUNNING.set(false);
        if (thread != null) {
            try {
                thread.join(1500);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            thread = null;
        }
        if (record != null) {
            record.release();
            record = null;
        }
        if (projection != null) {
            projection.stop();
            projection = null;
        }
        super.onDestroy();
    }
}
