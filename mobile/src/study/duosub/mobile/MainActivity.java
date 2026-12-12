package study.duosub.mobile;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.os.Bundle;
import android.provider.Settings;
import android.view.View;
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

        status = new TextView(this);
        status.setText("Bật DuoSub Mobile trong Accessibility để bắt đầu đọc caption.");
        status.setPadding(0, (int) (16 * density), 0, 0);
        root.addView(status);

        setContentView(root);
    }

    private TextView label(String text, float density) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextColor(Color.DKGRAY);
        view.setPadding(0, (int) (12 * density), 0, (int) (4 * density));
        return view;
    }
}
