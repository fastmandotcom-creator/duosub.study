package study.duosub.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;
import android.provider.Settings;
import android.view.View;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

/**
 * Minimal settings screen: bridge address, translation language, Accessibility link and the
 * MediaProjection audio capture that feeds the Mac's ASR. The phone never reads screen text.
 */
public class MainActivity extends Activity {
    private EditText bridgeUrl;
    private TextView bridgeState;
    private TextView status;
    private Button projectionButton;

    private static final int AUDIO_PERMISSION = 7;
    private static final int PROJECTION_REQUEST = 9;
    private static final String KEY_ONBOARDED = "onboarded";

    private final android.os.Handler poller =
            new android.os.Handler(android.os.Looper.getMainLooper());
    private boolean polling;
    /** Re-checks the bridge while this screen is visible, so a wrong address is obvious at once. */
    private final Runnable pollBridge = new Runnable() {
        @Override
        public void run() {
            if (!polling) {
                return;
            }
            checkBridgeOnce();
            poller.postDelayed(this, 3000);
        }
    };

    private void checkBridgeOnce() {
        String typed = bridgeUrl.getText().toString().trim();
        final String target = (typed.isEmpty() ? CaptionService.DEFAULT_BRIDGE : typed)
                .replaceAll("/+$", "");
        new Thread(() -> {
            boolean ok;
            boolean listening = false;
            try {
                java.net.HttpURLConnection connection = (java.net.HttpURLConnection)
                        new java.net.URL(target + "/health").openConnection();
                connection.setConnectTimeout(1500);
                connection.setReadTimeout(1500);
                ok = connection.getResponseCode() == 200;
                if (ok) {
                    // Reachable is not the same as "the Mac is listening to this phone".
                    String body = new java.util.Scanner(connection.getInputStream(),
                            "UTF-8").useDelimiter("\\A").next();
                    org.json.JSONObject session = new org.json.JSONObject(body).optJSONObject("session");
                    org.json.JSONArray sources = session == null ? null : session.optJSONArray("sources");
                    for (int i = 0; sources != null && i < sources.length(); i++) {
                        if ("phone".equals(sources.optString(i))) {
                            listening = true;
                        }
                    }
                }
                connection.disconnect();
            } catch (Exception error) {
                ok = false;
            }
            final boolean reachable = ok;
            final boolean heard = listening;
            runOnUiThread(() -> {
                if (bridgeState == null) {
                    return;
                }
                bridgeState.setText(!reachable
                        ? "● Máy tính: không tới được " + target
                        : heard
                                ? "● Máy tính đang nghe điện thoại"
                                : "● Máy tính kết nối, chưa bật nghe điện thoại");
                bridgeState.setTextColor(reachable ? (heard ? 0xFF16A34A : 0xFFB45309) : 0xFFDC2626);
            });
        }).start();
    }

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
        hint.setText("Điện thoại gửi âm thanh của app sang máy tính; Mac tạo phụ đề và gửi lại để hiện trên điện thoại.");
        hint.setPadding(0, (int) (8 * density), 0, (int) (16 * density));
        root.addView(hint);

        SharedPreferences prefs = getSharedPreferences(CaptionService.PREFS, MODE_PRIVATE);

        // First run: the order matters (connect → overlay permission → audio permission).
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
                            + "2. (Tuỳ chọn) Bật trợ năng cho DuoSub Mobile nếu muốn thấy overlay phụ đề nổi ngay trên điện thoại.\n"
                            + "3. Bấm “Bắt đầu chia sẻ âm thanh” và đồng ý quyền ghi âm thanh.");
            steps.setTextColor(0xFF1F2937);
            steps.setPadding(0, (int) (6 * density), 0, (int) (6 * density));
            card.addView(steps);
            Button understood = new Button(this);
            understood.setText("Đã hiểu");
            understood.setAllCaps(false);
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

        bridgeState = new TextView(this);
        bridgeState.setTextSize(12);
        bridgeState.setPadding(0, (int) (4 * density), 0, 0);
        root.addView(bridgeState);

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

        bridgeUrl.addTextChangedListener(new android.text.TextWatcher() {
            public void beforeTextChanged(CharSequence s, int a, int b, int c) {
            }

            public void onTextChanged(CharSequence s, int a, int b, int c) {
            }

            public void afterTextChanged(android.text.Editable s) {
                prefs.edit().putString(CaptionService.KEY_BRIDGE, s.toString().trim()).apply();
            }
        });

        Button testConnection = new Button(this);
        testConnection.setText("Kiểm tra kết nối tới máy tính");
        testConnection.setAllCaps(false);
        testConnection.setOnClickListener(v ->
                testBridgeConnection(bridgeUrl.getText().toString().trim()));
        root.addView(testConnection);

        Button openAccessibility = new Button(this);
        openAccessibility.setText("Mở cài đặt trợ năng");
        openAccessibility.setAllCaps(false);
        openAccessibility.setOnClickListener(v ->
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        root.addView(openAccessibility);

        projectionButton = new Button(this);
        projectionButton.setAllCaps(false);
        projectionButton.setOnClickListener(v -> toggleProjection());
        root.addView(projectionButton);

        Button callButton = new Button(this);
        callButton.setText("Phụ đề cuộc gọi (micro điện thoại)");
        callButton.setAllCaps(false);
        callButton.setOnClickListener(v -> startMicCaptions());
        root.addView(callButton);

        status = new TextView(this);
        status.setPadding(0, (int) (16 * density), 0, 0);
        root.addView(status);

        scroll.addView(root);
        setContentView(scroll);
        handlePairing(getIntent());
        testBridgeConnection(bridgeUrl.getText().toString().trim());
    }

    /**
     * GET /health off the UI thread so a first-time user can verify the bridge address.
     * Reachability and "the Mac is listening to this phone" are different things: the bridge
     * answers /health even when the session has no phone source, which used to read as
     * "kết nối tốt" and made people think the phone was being heard.
     */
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
                if (code == 200) {
                    String body = new java.util.Scanner(connection.getInputStream(),
                            "UTF-8").useDelimiter("\\A").next();
                    org.json.JSONObject session = new org.json.JSONObject(body).optJSONObject("session");
                    boolean listening = false;
                    if (session != null) {
                        org.json.JSONArray sources = session.optJSONArray("sources");
                        for (int i = 0; sources != null && i < sources.length(); i++) {
                            if ("phone".equals(sources.optString(i))) {
                                listening = true;
                            }
                        }
                    }
                    message = listening
                            ? "Máy tính đang nghe điện thoại: " + base
                            : "Đã kết nối máy tính, nhưng Mac chưa bật nghe điện thoại (" + base + ").";
                } else {
                    message = "Máy tính trả lời HTTP " + code + " tại " + base;
                }
                connection.disconnect();
            } catch (Exception error) {
                message = "Không kết nối được tới máy tính (" + base + "): " + error.getMessage();
            }
            final String text = message;
            runOnUiThread(() -> status.setText(text));
        }).start();
    }

    /** MediaProjection captures what other apps play (Android 10+; apps may opt out). */
    private void toggleProjection() {
        if (AudioCaptureService.RUNNING.get()) {
            startService(new Intent(this, AudioCaptureService.class)
                    .setAction(AudioCaptureService.ACTION_STOP));
            status.setText("Đã dừng chia sẻ âm thanh.");
            syncProjectionButton();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, AUDIO_PERMISSION);
            return;
        }
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        startActivityForResult(manager.createScreenCaptureIntent(), PROJECTION_REQUEST);
    }

    /**
     * Captions a call answered on this phone. Android never exposes call audio to apps, so the
     * microphone is the only legal source: on speakerphone it hears both sides.
     */
    private void startMicCaptions() {
        if (AudioCaptureService.RUNNING.get()) {
            status.setText("Đang chạy — bấm “Dừng chia sẻ âm thanh” trước.");
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, AUDIO_PERMISSION);
            return;
        }
        startForegroundService(new Intent(this, AudioCaptureService.class)
                .setAction(AudioCaptureService.ACTION_START)
                .putExtra(AudioCaptureService.EXTRA_MODE, AudioCaptureService.MODE_MIC));
        status.setText("Đang nghe micro để tạo phụ đề cuộc gọi — bật loa ngoài để nghe cả hai bên.");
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
                status.setText("Đang chia sẻ âm thanh sang Mac…");
                if (!accessibilityEnabled()) {
                    Toast.makeText(this, "Bật trợ năng để thấy phụ đề trên điện thoại.",
                            Toast.LENGTH_LONG).show();
                }
            }
            syncProjectionButton();
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void syncProjectionButton() {
        projectionButton.setText(AudioCaptureService.RUNNING.get()
                ? "Dừng chia sẻ âm thanh"
                : "Bắt đầu chia sẻ âm thanh");
    }

    @Override
    protected void onResume() {
        super.onResume();
        syncProjectionButton();
        polling = true;
        poller.removeCallbacks(pollBridge);
        poller.post(pollBridge);
        // Coming back from the Accessibility settings: say plainly whether the service is on.
        if (status != null) {
            if (!accessibilityEnabled()) {
                status.setText("Chưa bật trợ năng cho DuoSub Mobile — bấm “Mở cài đặt trợ năng”.");
            } else if (status.getText().length() == 0
                    || status.getText().toString().startsWith("Chưa bật trợ năng")) {
                status.setText("Trợ năng đã bật.");
            }
        }
    }

    @Override
    protected void onPause() {
        polling = false;
        poller.removeCallbacks(pollBridge);
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == AUDIO_PERMISSION && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            toggleProjection();
        }
    }

    private TextView label(String text, float density) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextColor(Color.DKGRAY);
        view.setPadding(0, (int) (12 * density), 0, (int) (4 * density));
        return view;
    }
}
