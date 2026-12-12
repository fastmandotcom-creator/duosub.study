package study.duosub.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Bundle;
import android.provider.Settings;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Minimal settings screen: bridge URL, optional package filter, link to Accessibility settings. */
public class MainActivity extends Activity {
    private EditText bridgeUrl;
    private EditText packageFilter;
    private CheckBox bottomOnly;
    private TextView status;
    private Button micButton;
    private MicStreamer micStreamer;

    private static final int MIC_PERMISSION = 7;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        float density = getResources().getDisplayMetrics().density;
        int pad = (int) (18 * density);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("DuoSub Mobile");
        title.setTextSize(24);
        root.addView(title);

        TextView hint = new TextView(this);
        hint.setText("Điện thoại đọc phụ đề đang hiển thị và gửi sang DuoSub Bridge trên máy tính.");
        hint.setPadding(0, (int) (8 * density), 0, (int) (16 * density));
        root.addView(hint);

        SharedPreferences prefs = getSharedPreferences(CaptionService.PREFS, MODE_PRIVATE);

        root.addView(label("Bridge URL", density));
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

        Button openAccessibility = new Button(this);
        openAccessibility.setText("Mở Accessibility settings");
        openAccessibility.setOnClickListener(v ->
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        root.addView(openAccessibility);

        micButton = new Button(this);
        micButton.setText("Bắt đầu stream micro → Mac");
        micButton.setOnClickListener(v -> toggleMic());
        root.addView(micButton);

        status = new TextView(this);
        status.setText("Bật DuoSub Mobile trong Accessibility để bắt đầu đọc caption.");
        status.setPadding(0, (int) (16 * density), 0, 0);
        root.addView(status);

        setContentView(root);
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
