package com.xiaoai.jukebox.tv;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

/**
 * 小爱点歌台 · 电视端
 * ------------------------------------------------------------------
 * 一个「薄壳」：全屏 WebView 打开服务端的 /tv 页面，界面逻辑全在网页里，
 * 这里只负责电视盒子才需要的四件事：
 *   1. 常亮 + 沉浸式全屏（彻底藏掉状态栏/导航栏，遥控器不会误触）
 *   2. 断网自动重连（原生遮罩 + 5 秒重试，比网页里的重连更可靠）
 *   3. 开机自启（BootReceiver → 直接拉起本页）
 *   4. 地址可改（首次启动要求填一次，之后记住；长按「确定」随时改）
 *
 * 遥控器按键约定：
 *   · 返回 ×2（2 秒内）→ 退出应用
 *   · 长按确定 / 按菜单键 → 修改点歌台地址
 */
public class MainActivity extends Activity {

    /** 首次启动给用户看的地址示例。不预填、不默认连接 —— 每台电视指向的 NAS 都不一样。 */
    static final String SAMPLE_URL = "http://192.168.1.100:58092/tv";

    private static final String PREFS = "tv_settings";
    private static final String KEY_URL = "url";
    private static final long RETRY_MS = 5000;

    private WebView web;
    private View offline;
    private TextView offlineMsg;
    private Handler ui;
    private String url;
    private long lastBackAt = 0;

    private Runnable retryTask;
    /** 主文档这一轮加载是否失败过：失败页也会触发 onPageFinished，不能用它判断「连上了」 */
    private boolean mainError = false;

    /* ================= 生命周期 ================= */

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        ui = new Handler(Looper.getMainLooper());
        // 注意：这个 Runnable 必须在方法里创建。d8 8.2（build-tools 34）处理
        // 「字段初始化器里的匿名类」会因 EnclosingMethod 为 null 而内部报错。
        retryTask = new Runnable() {
            @Override
            public void run() {
                if (web != null && url != null) web.loadUrl(url);
            }
        };
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setBackgroundDrawable(new ColorDrawable(0xFF05060B));

        SharedPreferences sp = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        url = sp.getString(KEY_URL, "");
        // adb shell am start -n com.xiaoai.jukebox.tv/.MainActivity -e url http://x.x.x.x:58092/tv
        String fromIntent = readUrlFromIntent(getIntent());
        if (fromIntent != null) {
            url = fromIntent;
            sp.edit().putString(KEY_URL, url).commit();
        }

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF05060B);

        web = new WebView(this);
        web.setBackgroundColor(0xFF05060B);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        setupWeb();
        buildOfflineView(root);

        setContentView(root);
        if (url != null && url.length() > 0) {
            web.loadUrl(url);
        } else {
            // 首次启动：还没存过地址，先让用户填一次。
            // 用 post 而不是直接调，保证对话框弹在 setContentView 之后。
            ui.post(new Runnable() {
                @Override
                public void run() {
                    showFirstRun();
                }
            });
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        String v = readUrlFromIntent(intent);
        if (v != null) {
            url = v;
            getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_URL, url).commit();
            hideOffline();
            if (web != null) web.loadUrl(url);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        goImmersive();
        if (web != null) web.onResume();
    }

    @Override
    protected void onPause() {
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacksAndMessages(null);
        if (web != null) {
            web.stopLoading();
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) goImmersive();
    }

    /* ================= WebView ================= */

    private void setupWeb() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        try {
            // 页面本身没有音视频，但万一以后加了试听，别被「需要用户手势」卡住
            s.setMediaPlaybackRequiresUserGesture(false);
        } catch (Throwable ignored) {
        }
        try {
            // 老盒子常见「http 页面里加载 http 资源」，放宽限制避免白屏
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        } catch (Throwable ignored) {
        }
        s.setUserAgentString(s.getUserAgentString() + " XiaoaiJukeboxTV/1.0");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String u) {
                return handleUrl(u);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return handleUrl(req.getUrl().toString());
            }

            @Override
            public void onPageStarted(WebView view, String u, android.graphics.Bitmap favicon) {
                mainError = false;
            }

            @Override
            public void onPageFinished(WebView view, String u) {
                // 出错时 WebView 也会回调 onPageFinished（它显示自己的英文报错页），
                // 这时候不能把我们的断线提示藏起来，否则用户什么也看不见。
                if (!mainError) hideOffline();
            }

            @Override
            public void onReceivedError(WebView view, int code, String desc, String failingUrl) {
                if (isMainFrame(failingUrl)) {
                    mainError = true;
                    showOffline();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) {
                    mainError = true;
                    showOffline();
                }
            }
        });
    }

    /** 站内链接留在 WebView，其它协议交给系统（正常情况下用不到，电视端是只读的）。 */
    private boolean handleUrl(String u) {
        if (u == null) return true;
        if (u.startsWith("http://") || u.startsWith("https://") || u.startsWith("file://")) {
            return false;
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(u)));
        } catch (Throwable ignored) {
        }
        return true;
    }

    private boolean isMainFrame(String u) {
        if (u == null || url == null) return true;
        // 主文档失败才提示；封面/二维码这类子资源失败不该弹「断线」
        String a = u.replaceAll("[?#].*$", "");
        String b = url.replaceAll("[?#].*$", "");
        return a.equals(b) || a.equals(url) || url.startsWith(a);
    }

    /* ================= 断线遮罩 ================= */

    private void buildOfflineView(FrameLayout root) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(0xFF05060B);
        box.setVisibility(View.GONE);

        ProgressBar pb = new ProgressBar(this);
        box.addView(pb);

        TextView title = new TextView(this);
        title.setText("正在连接点歌台…");
        title.setTextColor(0xFFEEF1FB);
        title.setTextSize(30);
        title.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams p1 = new LinearLayout.LayoutParams(-1, -2);
        p1.topMargin = 30;
        box.addView(title, p1);

        offlineMsg = new TextView(this);
        offlineMsg.setTextColor(0xFFA3ADC8);
        offlineMsg.setTextSize(18);
        offlineMsg.setGravity(Gravity.CENTER);
        offlineMsg.setLineSpacing(10, 1f);
        LinearLayout.LayoutParams p2 = new LinearLayout.LayoutParams(-1, -2);
        p2.topMargin = 18;
        box.addView(offlineMsg, p2);

        TextView tip = new TextView(this);
        tip.setText("会自动重试 · 检查电视和 NAS 是否在同一个局域网\n长按「确定」可修改地址 · 连按两次返回退出");
        tip.setTextColor(0xFF6A7594);
        tip.setTextSize(15);
        tip.setGravity(Gravity.CENTER);
        tip.setLineSpacing(8, 1f);
        LinearLayout.LayoutParams p3 = new LinearLayout.LayoutParams(-1, -2);
        p3.topMargin = 28;
        box.addView(tip, p3);

        root.addView(box, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        offline = box;
    }

    private void showOffline() {
        if (offline == null) return;
        offlineMsg.setText(url + "\n\n连不上，5 秒后自动重试");
        offline.setVisibility(View.VISIBLE);
        ui.removeCallbacks(retryTask);
        ui.postDelayed(retryTask, RETRY_MS);
    }

    private void hideOffline() {
        ui.removeCallbacks(retryTask);
        if (offline != null && offline.getVisibility() != View.GONE) {
            offline.setVisibility(View.GONE);
        }
    }

    /* ================= 全屏 ================= */

    private void goImmersive() {
        View d = getWindow().getDecorView();
        d.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
    }

    /* ================= 遥控器 ================= */

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (event.getRepeatCount() == 0) {
                long now = System.currentTimeMillis();
                if (now - lastBackAt < 2000) {
                    finish();
                    return true;
                }
                lastBackAt = now;
                Toast.makeText(this, "再按一次返回键退出", Toast.LENGTH_SHORT).show();
            }
            return true;   // 拦掉返回键，避免误触直接退出
        }
        if (keyCode == KeyEvent.KEYCODE_MENU) {
            showSettings();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_CENTER || keyCode == KeyEvent.KEYCODE_ENTER) {
            event.startTracking();
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public boolean onKeyLongPress(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_DPAD_CENTER || keyCode == KeyEvent.KEYCODE_ENTER) {
            showSettings();
            return true;
        }
        return super.onKeyLongPress(keyCode, event);
    }

    /* ================= 修改地址 ================= */

    private void showSettings() { showSettings(false); }

    private void showFirstRun() { showSettings(true); }

    private void showSettings(final boolean firstRun) {
        final EditText et = new EditText(this);
        et.setSingleLine(true);
        et.setText(url == null ? "" : url);
        et.setSelection(et.getText().length());
        et.setHint(SAMPLE_URL);
        et.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);

        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("点歌台地址")
                .setMessage(firstRun ? "填一次就好，之后会记住。例如：\n" + SAMPLE_URL : null)
                .setView(et)
                .setPositiveButton("保存并重连", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface d, int w) {
                        String v = et.getText().toString().trim();
                        if (v.length() == 0) {
                            Toast.makeText(MainActivity.this, "地址不能为空", Toast.LENGTH_SHORT).show();
                            showSettings(firstRun);
                            return;
                        }
                        if (!v.startsWith("http://") && !v.startsWith("https://")) v = "http://" + v;
                        url = v;
                        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_URL, url).commit();
                        hideOffline();
                        if (web != null) web.loadUrl(url);
                    }
                })
                .setNegativeButton(firstRun ? "退出" : "取消", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface d, int w) {
                        if (firstRun) finish();
                    }
                });
        if (firstRun) {
            // 遥控器按返回键 = 取消对话框，同样直接退出，避免留下黑屏
            b.setOnCancelListener(new DialogInterface.OnCancelListener() {
                @Override
                public void onCancel(DialogInterface d) {
                    finish();
                }
            });
        }
        b.show();
    }

    private static String readUrlFromIntent(Intent it) {
        if (it == null) return null;
        String v = it.getStringExtra("url");
        if (v == null) return null;
        v = v.trim();
        if (v.length() == 0) return null;
        if (!v.startsWith("http://") && !v.startsWith("https://")) v = "http://" + v;
        return v;
    }
}
