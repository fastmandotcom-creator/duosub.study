package study.duosub.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.MediaPlayer;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;
import android.provider.Settings;
import android.view.View;
import android.view.WindowManager;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

/** Minimal settings screen: bridge URL, optional package filter, link to Accessibility settings. */
public class MainActivity extends Activity {
    private EditText bridgeUrl;
    private EditText packageFilter;
    private CheckBox bottomOnly;
    private TextView status;
    private Button micButton;
    private Button projectionButton;
    private MicStreamer micStreamer;
    private MediaPlayer testPlayer;

    private static final int MIC_PERMISSION = 7;
    private static final int PROJECTION_REQUEST = 9;
    private static final String KEY_ONBOARDED = "onboarded";

    private boolean accessibilityEnabled() {
        String enabled = Settings.Secure.getString(
                getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        return enabled != null && enabled.contains(getPackageName() + "/" + CaptionService.class.getName());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handlePairing(intent);
    }

    /** `duosub://pair?url=http://<lan>:4499` arrives when the desktop QR is scanned. */
    private void handlePairing(Intent intent) {
        if (intent == null || intent.getData() == null) {
            return;
        }
        android.net.Uri data = intent.getData();
        if (!"duosub".equals(data.getScheme()) || !"pair".equals(data.getHost())) {
            return;
        }
        String url = data.getQueryParameter("url");
        if (url == null || !url.startsWith("http")) {
            return;
        }
        bridgeUrl.setText(url);
        getSharedPreferences(CaptionService.PREFS, MODE_PRIVATE)
                .edit()
                .putString(CaptionService.KEY_BRIDGE, url)
                .apply();
        Toast.makeText(this, "Đã ghép nối: " + url, Toast.LENGTH_LONG).show();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        float density = getResources().getDisplayMetrics().density;
        int pad = (int) (18 * density);

        // Small screens cut the bottom controls off without a scroll container.
        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("DuoSub Mobile");
        title.setTextSize(24);
        root.addView(title);

        TextView hint = new TextView(this);
        hint.setText("Điện thoại đọc phụ đề đang hiển thị và gửi sang máy tính của bạn qua DuoSub.");
        hint.setPadding(0, (int) (8 * density), 0, (int) (16 * density));
        root.addView(hint);

        SharedPreferences prefs = getSharedPreferences(CaptionService.PREFS, MODE_PRIVATE);

        // First run: the order matters (connect → accessibility → audio permissions).
        if (!prefs.getBoolean(KEY_ONBOARDED, false)) {
            LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setBackgroundColor(0xFFFFF3CD);
            int cardPad = (int) (12 * density);
            card.setPadding(cardPad, cardPad, cardPad, cardPad);
            TextView cardTitle = new TextView(this);
            cardTitle.setText("Bắt đầu trong 3 bước");
            cardTitle.setTextSize(16);
            cardTitle.setTextColor(0xFF1F2937);
            card.addView(cardTitle);
            TextView steps = new TextView(this);
            steps.setText(
                    "1. Ghép nối với máy tính: trên Mac mở Cài đặt → Ghép nối điện thoại rồi quét QR, hoặc nhập địa chỉ.\n"
                            + "2. Bật Accessibility cho DuoSub Mobile để đọc phụ đề trên màn hình.\n"
                            + "3. Cấp quyền micro / ghi màn hình khi bạn muốn gửi âm thanh.");
            steps.setTextColor(0xFF1F2937);
            steps.setPadding(0, (int) (6 * density), 0, (int) (6 * density));
            card.addView(steps);
            Button understood = new Button(this);
            understood.setText("Đã hiểu");
            understood.setOnClickListener(v -> {
                prefs.edit().putBoolean(KEY_ONBOARDED, true).apply();
                card.setVisibility(View.GONE);
            });
            card.addView(understood);
            root.addView(card);
        }

        root.addView(label("Địa chỉ kết nối tới máy tính (Bridge URL)", density));
        bridgeUrl = new EditText(this);
        bridgeUrl.setHint(CaptionService.DEFAULT_BRIDGE);
        bridgeUrl.setText(prefs.getString(CaptionService.KEY_BRIDGE, CaptionService.DEFAULT_BRIDGE));
        root.addView(bridgeUrl);

        root.addView(label("Chỉ đọc từ các package này (phẩy, để trống = tất cả)", density));
        packageFilter = new EditText(this);
        packageFilter.setHint("com.google.android.apps.miphone.aiai.captions");
        packageFilter.setText(prefs.getString(CaptionService.KEY_PACKAGES, ""));
        root.addView(packageFilter);

        bottomOnly = new CheckBox(this);
        bottomOnly.setText("Chỉ đọc phụ đề ở nửa dưới màn hình");
        bottomOnly.setChecked(prefs.getBoolean(CaptionService.KEY_BOTTOM_ONLY, true));
        root.addView(bottomOnly);

        root.addView(label("Ngôn ngữ dịch overlay", density));
        Spinner targetSpinner = new Spinner(this);
        final String[] targetCodes = {"vi", "ja", "en", "ko", "zh"};
        String[] targetNames = {"Tiếng Việt", "日本語", "English", "한국어", "中文"};
        ArrayAdapter<String> targetAdapter = new ArrayAdapter<>(
                this, android.R.layout.simple_spinner_item, targetNames);
        targetAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        targetSpinner.setAdapter(targetAdapter);
        String savedTarget = prefs.getString(CaptionService.KEY_TARGET_LANG, CaptionService.DEFAULT_TARGET_LANG);
        for (int i = 0; i < targetCodes.length; i++) {
            if (targetCodes[i].equals(savedTarget)) {
                targetSpinner.setSelection(i);
            }
        }
        targetSpinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int position, long id) {
                prefs.edit().putString(CaptionService.KEY_TARGET_LANG, targetCodes[position]).apply();
            }

            @Override
            public void onNothingSelected(AdapterView<?> parent) {
            }
        });
        root.addView(targetSpinner);

        Button save = new Button(this);
        save.setText("Lưu");
        save.setOnClickListener(v -> {
            prefs.edit()
                    .putString(CaptionService.KEY_BRIDGE, bridgeUrl.getText().toString().trim())
                    .putString(CaptionService.KEY_PACKAGES, packageFilter.getText().toString().trim())
                    .putBoolean(CaptionService.KEY_BOTTOM_ONLY, bottomOnly.isChecked())
                    .apply();
            status.setText("Đã lưu.");
        });
        root.addView(save);

        Button testConnection = new Button(this);
        testConnection.setText("Kiểm tra kết nối tới máy tính");
        testConnection.setOnClickListener(v -> testBridgeConnection(
                prefs.getString(CaptionService.KEY_BRIDGE, CaptionService.DEFAULT_BRIDGE)));
        root.addView(testConnection);

        Button openAccessibility = new Button(this);
        openAccessibility.setText("Mở Accessibility settings");
        openAccessibility.setOnClickListener(v ->
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        root.addView(openAccessibility);

        micButton = new Button(this);
        micButton.setText("Bắt đầu stream micro → Mac");
        micButton.setOnClickListener(v -> toggleMic());
        root.addView(micButton);

        projectionButton = new Button(this);
        projectionButton.setOnClickListener(v -> toggleProjection());
        root.addView(projectionButton);

        Button testAudio = new Button(this);
        testAudio.setText("Phát audio test");
        testAudio.setOnClickListener(v -> playTestAudio());
        root.addView(testAudio);

        status = new TextView(this);
        status.setText("Bật DuoSub Mobile trong Accessibility để bắt đầu đọc caption.");
        status.setPadding(0, (int) (16 * density), 0, 0);
        root.addView(status);

        scroll.addView(root);
        setContentView(scroll);
        handlePairing(getIntent());
    }

    /** GET /health off the UI thread so a first-time user can verify the bridge address. */
    private void testBridgeConnection(String base) {
        status.setText("Đang kiểm tra " + base + " …");
        new Thread(() -> {
            String message;
            try {
                java.net.HttpURLConnection connection = (java.net.HttpURLConnection)
                        new java.net.URL(base.replaceAll("/+$", "") + "/health").openConnection();
                connection.setConnectTimeout(3000);
                connection.setReadTimeout(3000);
                int code = connection.getResponseCode();
                message = code == 200
                        ? "Kết nối tốt tới máy tính: " + base
                        : "Máy tính trả lời HTTP " + code + " tại " + base;
                connection.disconnect();
            } catch (Exception error) {
                message = "Không kết nối được tới máy tính (" + base + "): " + error.getMessage();
            }
            final String text = message;
            runOnUiThread(() -> status.setText(text));
        }).start();
    }

    /** Mic PCM goes to the bridge's ASR; the Mac transcribes, the phone only captures. */
    private void toggleMic() {
        if (micStreamer != null && micStreamer.isRunning()) {
            micStreamer.stop();
            micStreamer = null;
            micButton.setText("Bắt đầu stream micro → Mac");
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            status.setText("Đã dừng stream micro.");
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MIC_PERMISSION);
            return;
        }
        startMic();
    }

    private void startMic() {
        SharedPreferences prefs = getSharedPreferences(CaptionService.PREFS, MODE_PRIVATE);
        micStreamer = new MicStreamer(prefs.getString(CaptionService.KEY_BRIDGE, CaptionService.DEFAULT_BRIDGE));
        micStreamer.start();
        micButton.setText("Dừng stream micro");
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        status.setText("Đang stream micro sang Mac…");
    }

    /** Plays a pushed mp3 from the app's own files dir, to verify playback capture offline. */
    private void playTestAudio() {
        try {
            if (testPlayer != null) {
                testPlayer.release();
            }
            java.io.File file = new java.io.File(getExternalFilesDir(null), "test.mp3");
            testPlayer = new MediaPlayer();
            testPlayer.setDataSource(file.getAbsolutePath());
            testPlayer.prepare();
            testPlayer.start();
            status.setText("Đang phát audio test…");
        } catch (Exception error) {
            status.setText("Không phát được audio test: " + error.getMessage());
        }
    }

    /** MediaProjection captures what other apps play (Android 10+; apps may opt out). */
    private void toggleProjection() {
        if (AudioCaptureService.RUNNING.get()) {
            startService(new Intent(this, AudioCaptureService.class)
                    .setAction(AudioCaptureService.ACTION_STOP));
            status.setText("Đã dừng stream app audio.");
            return;
        }
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        startActivityForResult(manager.createScreenCaptureIntent(), PROJECTION_REQUEST);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == PROJECTION_REQUEST) {
            if (resultCode == RESULT_OK && data != null) {
                Intent service = new Intent(this, AudioCaptureService.class)
                        .setAction(AudioCaptureService.ACTION_START)
                        .putExtra(AudioCaptureService.EXTRA_RESULT_CODE, resultCode)
                        .putExtra(AudioCaptureService.EXTRA_DATA, data);
                startForegroundService(service);
                status.setText("Đang stream app audio sang Mac…");
            }
            syncProjectionButton();
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void syncProjectionButton() {
        projectionButton.setText(AudioCaptureService.RUNNING.get()
                ? "Dừng stream app audio (MediaProjection)"
                : "Bắt đầu stream app audio (MediaProjection)");
    }

    @Override
    protected void onResume() {
        super.onResume();
        syncProjectionButton();
        // Coming back from the Accessibility settings: say plainly whether the service is on.
        if (status != null && !accessibilityEnabled()) {
            status.setText("Accessibility CHƯA bật cho DuoSub Mobile — bấm “Mở Accessibility settings”.");
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == MIC_PERMISSION && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            startMic();
        }
    }

    @Override
    protected void onDestroy() {
        if (micStreamer != null) {
            micStreamer.stop();
            micStreamer = null;
        }
        if (testPlayer != null) {
            testPlayer.release();
            testPlayer = null;
        }
        super.onDestroy();
    }

    private TextView label(String text, float density) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextColor(Color.DKGRAY);
        view.setPadding(0, (int) (12 * density), 0, (int) (4 * density));
        return view;
    }
}
