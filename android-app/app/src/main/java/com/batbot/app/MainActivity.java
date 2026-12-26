package com.batbot.app;

import android.app.Activity;
import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.IntentFilter;
import android.provider.Settings;
import android.os.Bundle;
import android.content.Context;
import android.content.Intent;
import android.content.ClipData;
import android.content.ActivityNotFoundException;
import android.net.Uri;
import android.os.Environment;
import android.webkit.WebChromeClient;
import android.webkit.ValueCallback;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient.FileChooserParams;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.DownloadListener;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.WebSettings;
import android.webkit.WebResourceRequest;
import android.os.Message;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Toast;
import com.google.firebase.messaging.FirebaseMessaging;

public class MainActivity extends Activity {

    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private Uri selectedCaptureUri;
    private static final int FILE_CHOOSER_REQUEST_CODE = 7401;
    private static final int UNKNOWN_APK_REQUEST_CODE = 7402;
    private static final String APK_DOWNLOAD_PREFS = "batbot_apk_update";
    private static final String APK_DOWNLOAD_ID_KEY = "download_id";
    private static final String APK_INSTALL_STARTED_KEY = "install_started";
    private long apkDownloadId = -1L;
    private BroadcastReceiver apkDownloadReceiver;
    private boolean apkReceiverRegistered = false;

    public class AndroidBridge {
        @JavascriptInterface
        public void shareCapture(final String platform, final String message) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    shareWithPlatform(platform, message, true);
                }
            });
        }

        @JavascriptInterface
        public void shareText(final String platform, final String message) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    shareWithPlatform(platform, message, false);
                }
            });
        }

        @JavascriptInterface
        public String getFcmToken() {
            return getSharedPreferences("batbot_device", MODE_PRIVATE)
                .getString("fcm_token", "");
        }

        @JavascriptInterface
        public String getDeviceId() {
            android.content.SharedPreferences prefs =
                getSharedPreferences("batbot_device", MODE_PRIVATE);

            String deviceId = prefs.getString("device_id", null);

            if (deviceId == null || deviceId.trim().isEmpty()) {
                deviceId = java.util.UUID.randomUUID().toString();

                prefs.edit()
                    .putString("device_id", deviceId)
                    .apply();
            }

            return deviceId;
        }

        @JavascriptInterface
        public void requestNotificationPermissionAfterLogin() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    requestNotificationPermission();
                }
            });
        }

        @JavascriptInterface
        public void registerPushTokenAfterLogin() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    registerPushTokenInWebView();
                }
            });
        }
    }

    private void shareWithPlatform(String platform, String message, boolean includeImage) {
        Uri imageUri = includeImage ? selectedCaptureUri : null;

        if (includeImage && imageUri == null) {
            Toast.makeText(this, "Aucune capture sélectionnée. Réessayez.", Toast.LENGTH_LONG).show();
            return;
        }

        Intent intent = new Intent(Intent.ACTION_SEND);
        intent.putExtra(Intent.EXTRA_TEXT, message);

        if (imageUri != null) {
            intent.setType("image/*");
            intent.putExtra(Intent.EXTRA_STREAM, imageUri);
            intent.setClipData(ClipData.newUri(getContentResolver(), "Capture BATBOT PRO", imageUri));
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } else {
            intent.setType("text/plain");
        }

        String packageName = "whatsapp".equalsIgnoreCase(platform)
            ? "com.whatsapp"
            : "org.telegram.messenger";

        try {
            intent.setPackage(packageName);
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            intent.setPackage(null);
            try {
                startActivity(Intent.createChooser(intent,
                    "whatsapp".equalsIgnoreCase(platform)
                        ? "Partager avec WhatsApp"
                        : "Partager avec Telegram"));
            } catch (Exception error) {
                Toast.makeText(this, "Impossible d'ouvrir le partage.", Toast.LENGTH_LONG).show();
            }
        } catch (Exception e) {
            Toast.makeText(this, "Erreur lors du partage.", Toast.LENGTH_LONG).show();
        }
    }

    private boolean isInternalUrl(Uri uri) {
        if (uri == null) return false;

        String scheme = uri.getScheme();
        String host = uri.getHost();

        if (scheme == null || host == null
                || !scheme.equalsIgnoreCase("https")) {
            return false;
        }

        if (uri.getPort() != -1 && uri.getPort() != 443) {
            return false;
        }

        host = host.toLowerCase(java.util.Locale.ROOT);

        return host.equals("batbot.pro")
                || host.endsWith(".batbot.pro");
    }

    private boolean openExternalUrl(String url) {
        if (url == null || url.trim().isEmpty()) return true;

        try {
            Uri uri = Uri.parse(url);
            String scheme = uri.getScheme();

            if (scheme == null) return true;

            if (scheme.equalsIgnoreCase("http")
                    || scheme.equalsIgnoreCase("https")) {
                Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                startActivity(intent);
                return true;
            }

            if (scheme.equalsIgnoreCase("intent")) {
                try {
                    Intent intent = Intent.parseUri(
                        url, Intent.URI_INTENT_SCHEME
                    );
                    intent.setComponent(null);
                    intent.setSelector(null);
                    startActivity(intent);
                    return true;
                } catch (ActivityNotFoundException e) {
                    Intent parsed = Intent.parseUri(
                        url, Intent.URI_INTENT_SCHEME
                    );
                    String fallback = parsed.getStringExtra(
                        "browser_fallback_url"
                    );
                    if (fallback != null && !fallback.isEmpty()) {
                        return openExternalUrl(fallback);
                    }
                    Toast.makeText(this,
                        "Application non installée.",
                        Toast.LENGTH_SHORT).show();
                    return true;
                }
            }

            if (scheme.equalsIgnoreCase("whatsapp")
                    || scheme.equalsIgnoreCase("tg")
                    || scheme.equalsIgnoreCase("mailto")
                    || scheme.equalsIgnoreCase("tel")
                    || scheme.equalsIgnoreCase("sms")) {
                Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                startActivity(intent);
                return true;
            }

            Toast.makeText(this,
                "Type de lien non pris en charge.",
                Toast.LENGTH_SHORT).show();
            return true;

        } catch (ActivityNotFoundException e) {
            // Repli HTTPS pour certains liens de réseaux sociaux.
            try {
                Uri uri = Uri.parse(url);
                String scheme = uri.getScheme();

                if ("tg".equalsIgnoreCase(scheme)) {
                    String domain = uri.getQueryParameter("domain");
                    if (domain != null && !domain.isEmpty()) {
                        startActivity(new Intent(
                            Intent.ACTION_VIEW,
                            Uri.parse("https://t.me/" + domain)
                        ));
                        return true;
                    }
                }

                if ("whatsapp".equalsIgnoreCase(scheme)) {
                    String phone = uri.getQueryParameter("phone");
                    if (phone != null && !phone.isEmpty()) {
                        startActivity(new Intent(
                            Intent.ACTION_VIEW,
                            Uri.parse("https://wa.me/" + phone)
                        ));
                        return true;
                    }
                }
            } catch (Exception ignored) {
            }

            Toast.makeText(this,
                "Impossible d'ouvrir ce lien. Vérifie l'application installée.",
                Toast.LENGTH_LONG).show();
            return true;

        } catch (Exception e) {
            Toast.makeText(this,
                "Erreur lors de l'ouverture du lien.",
                Toast.LENGTH_SHORT).show();
            return true;
        }
    }

    private boolean handleNavigation(String url) {
        if (url == null) return true;

        Uri uri = Uri.parse(url);

        if (isInternalUrl(uri)) {
            return false;
        }

        return openExternalUrl(url);
    }


    private String getNotificationDestination(Intent intent) {
        if (intent == null || intent.getData() == null) {
            return null;
        }

        Uri uri = intent.getData();

        if (!isInternalUrl(uri)) {
            return null;
        }

        return uri.toString();
    }

    private void openNotificationDestination(Intent intent) {
        String destination = getNotificationDestination(intent);

        if (destination != null && webView != null) {
            webView.loadUrl(destination);
        }
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {

            android.content.SharedPreferences prefs =
                getSharedPreferences("batbot_device", MODE_PRIVATE);

            if (prefs.getBoolean("notification_permission_requested", false)) {
                return;
            }

            prefs.edit()
                .putBoolean("notification_permission_requested", true)
                .apply();

            requestPermissions(
                new String[]{Manifest.permission.POST_NOTIFICATIONS},
                1001
            );
        }
    }

    private void refreshPushTokenAndRegister() {
        FirebaseMessaging.getInstance().getToken()
            .addOnSuccessListener(token -> {
                if (token == null || token.trim().isEmpty()) return;

                getSharedPreferences("batbot_device", MODE_PRIVATE)
                    .edit()
                    .putString("fcm_token", token)
                    .apply();

                if (webView != null) {
                    registerPushTokenInWebView();
                }
            })
            .addOnFailureListener(error ->
                android.util.Log.w("BATBOT_PUSH",
                    "Impossible de récupérer le token FCM.", error)
            );
    }

    private void registerPushTokenInWebView() {
        if (webView == null) return;

        String token = getSharedPreferences("batbot_device", MODE_PRIVATE)
            .getString("fcm_token", "");

        if (token == null || token.trim().isEmpty()) return;

        String safeToken = org.json.JSONObject.quote(token);

        String script =
            "fetch('/api/push/register', {" +
            "method: 'POST'," +
            "credentials: 'include'," +
            "headers: {'Content-Type': 'application/json'}," +
            "body: JSON.stringify({token: " + safeToken + ", platform: 'android'})" +
            "})" +
            ".then(async response => {" +
            "const data = await response.json().catch(() => ({}));" +
            "if (!response.ok) throw new Error('HTTP ' + response.status);" +
            "console.info('BATBOT_PUSH: appareil enregistré.');" +
            "})" +
            ".catch(error => console.warn('BATBOT_PUSH: échec de synchronisation.', error));";

        webView.evaluateJavascript(script, null);
    }

    private WebViewClient createWebViewClient() {
        return new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(
                    WebView view, String url) {
                return handleNavigation(url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (isInternalUrl(Uri.parse(url))) {
                    registerPushTokenInWebView();
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(
                    WebView view, WebResourceRequest request) {
                return handleNavigation(
                    request.getUrl().toString()
                );
            }
        };
    }

    private void registerApkDownloadReceiver() {
        if (apkDownloadReceiver != null) return;

        apkDownloadReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (!DownloadManager.ACTION_DOWNLOAD_COMPLETE.equals(intent.getAction())) {
                    return;
                }

                long completedId = intent.getLongExtra(
                    DownloadManager.EXTRA_DOWNLOAD_ID, -1L
                );

                long savedId = getSharedPreferences(APK_DOWNLOAD_PREFS, MODE_PRIVATE)
                    .getLong(APK_DOWNLOAD_ID_KEY, -1L);

                if (completedId == savedId && completedId != -1L) {
                    handleApkDownloadCompletion(completedId);
                }
            }
        };

        IntentFilter filter = new IntentFilter(
            DownloadManager.ACTION_DOWNLOAD_COMPLETE
        );

        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(apkDownloadReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(apkDownloadReceiver, filter);
        }

        apkReceiverRegistered = true;
    }

    private void handleApkDownloadCompletion(long downloadId) {
        DownloadManager manager =
            (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);

        if (manager == null) return;

        DownloadManager.Query query = new DownloadManager.Query();
        query.setFilterById(downloadId);

        try (android.database.Cursor cursor = manager.query(query)) {
            if (cursor == null || !cursor.moveToFirst()) return;

            int statusIndex = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS);
            if (statusIndex < 0) return;

            int status = cursor.getInt(statusIndex);

            if (status == DownloadManager.STATUS_PENDING
                    || status == DownloadManager.STATUS_RUNNING
                    || status == DownloadManager.STATUS_PAUSED) {
                return;
            }

            if (status == DownloadManager.STATUS_FAILED) {
                getSharedPreferences(APK_DOWNLOAD_PREFS, MODE_PRIVATE)
                    .edit()
                    .remove(APK_DOWNLOAD_ID_KEY)
                    .apply();
                apkDownloadId = -1L;

                Toast.makeText(
                    this,
                    "Le téléchargement de BATBOT PRO a échoué.",
                    Toast.LENGTH_LONG
                ).show();
                return;
            }

            if (status != DownloadManager.STATUS_SUCCESSFUL) return;

            Uri apkUri = manager.getUriForDownloadedFile(downloadId);

            if (apkUri == null) {
                Toast.makeText(
                    this,
                    "Fichier APK introuvable après téléchargement.",
                    Toast.LENGTH_LONG
                ).show();
                return;
            }

            installDownloadedApk(apkUri);

        } catch (Exception e) {
            Toast.makeText(
                this,
                "Impossible de vérifier le téléchargement.",
                Toast.LENGTH_LONG
            ).show();
        }
    }

    private void installDownloadedApk(Uri apkUri) {
        android.content.SharedPreferences prefs =
            getSharedPreferences(APK_DOWNLOAD_PREFS, MODE_PRIVATE);

        if (prefs.getBoolean(APK_INSTALL_STARTED_KEY, false)) return;

        try {
            if (Build.VERSION.SDK_INT >= 26
                    && !getPackageManager().canRequestPackageInstalls()) {

                prefs.edit()
                    .putBoolean(APK_INSTALL_STARTED_KEY, true)
                    .apply();

                Intent settingsIntent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getPackageName())
                );

                startActivityForResult(settingsIntent, UNKNOWN_APK_REQUEST_CODE);

                Toast.makeText(
                    this,
                    "Autorisez BATBOT PRO à installer la mise à jour.",
                    Toast.LENGTH_LONG
                ).show();
                return;
            }

            prefs.edit()
                .putBoolean(APK_INSTALL_STARTED_KEY, true)
                .remove(APK_DOWNLOAD_ID_KEY)
                .apply();

            apkDownloadId = -1L;

            Intent installIntent = new Intent(Intent.ACTION_INSTALL_PACKAGE);
            installIntent.setData(apkUri);
            installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            startActivity(installIntent);

        } catch (ActivityNotFoundException e) {
            prefs.edit().putBoolean(APK_INSTALL_STARTED_KEY, false).apply();
            Toast.makeText(
                this,
                "Aucun installateur Android disponible.",
                Toast.LENGTH_LONG
            ).show();
        } catch (Exception e) {
            prefs.edit().putBoolean(APK_INSTALL_STARTED_KEY, false).apply();
            Toast.makeText(
                this,
                "Impossible d'ouvrir l'installateur Android.",
                Toast.LENGTH_LONG
            ).show();
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        requestWindowFeature(Window.FEATURE_NO_TITLE);
        getWindow().setFlags(
            WindowManager.LayoutParams.FLAG_FULLSCREEN,
            WindowManager.LayoutParams.FLAG_FULLSCREEN
        );

        FirebaseMessaging.getInstance().getToken()
            .addOnSuccessListener(token -> {
                getSharedPreferences("batbot_device", MODE_PRIVATE)
                    .edit()
                    .putString("fcm_token", token)
                    .apply();
                if (webView != null) {
                    registerPushTokenInWebView();
                }
            });

        webView = new WebView(this);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        webView.addJavascriptInterface(new AndroidBridge(), "BatBotAndroid");
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setSupportMultipleWindows(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);

        webView.setWebViewClient(createWebViewClient());

        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            try {
                Uri downloadUri = Uri.parse(url);
                String host = downloadUri.getHost();
                String path = downloadUri.getPath();

                if (!"https".equalsIgnoreCase(downloadUri.getScheme())
                        || host == null
                        || !host.equalsIgnoreCase("www.batbot.pro")
                        && !host.equalsIgnoreCase("batbot.pro")
                        || path == null
                        || !path.toLowerCase().endsWith(".apk")) {
                    Toast.makeText(this, "Lien de téléchargement non pris en charge.", Toast.LENGTH_LONG).show();
                    return;
                }

                String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
                if (fileName == null || fileName.trim().isEmpty()) {
                    fileName = "batbot-pro.apk";
                }

                DownloadManager.Request request = new DownloadManager.Request(downloadUri);
                request.setMimeType("application/vnd.android.package-archive");
                if (userAgent != null && !userAgent.isEmpty()) {
                    request.addRequestHeader("User-Agent", userAgent);
                }
                String cookies = CookieManager.getInstance().getCookie(url);
                if (cookies != null && !cookies.isEmpty()) {
                    request.addRequestHeader("Cookie", cookies);
                }
                request.setTitle("BATBOT PRO");
                request.setDescription("Téléchargement de l'application BATBOT PRO...");
                request.setNotificationVisibility(
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                );
                request.setDestinationInExternalFilesDir(
                        this, Environment.DIRECTORY_DOWNLOADS, fileName
                );

                DownloadManager manager =
                        (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (manager == null) {
                    Toast.makeText(this, "Service de téléchargement indisponible.", Toast.LENGTH_LONG).show();
                    return;
                }

                long downloadId = manager.enqueue(request);
                apkDownloadId = downloadId;

                getSharedPreferences(APK_DOWNLOAD_PREFS, MODE_PRIVATE)
                    .edit()
                    .putLong(APK_DOWNLOAD_ID_KEY, downloadId)
                    .putBoolean(APK_INSTALL_STARTED_KEY, false)
                    .apply();

                Toast.makeText(this, "Téléchargement de BATBOT PRO lancé.", Toast.LENGTH_LONG).show();
            } catch (Exception e) {
                Toast.makeText(this, "Impossible de lancer le téléchargement.", Toast.LENGTH_LONG).show();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView view,
                    ValueCallback<Uri[]> filePathCallback,
                    FileChooserParams fileChooserParams) {

                if (MainActivity.this.filePathCallback != null) {
                    MainActivity.this.filePathCallback.onReceiveValue(null);
                }

                MainActivity.this.filePathCallback = filePathCallback;

                try {
                    Intent intent = fileChooserParams.createIntent();
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST_CODE);
                    return true;
                } catch (Exception e) {
                    if (MainActivity.this.filePathCallback != null) {
                        MainActivity.this.filePathCallback.onReceiveValue(null);
                        MainActivity.this.filePathCallback = null;
                    }
                    Toast.makeText(
                        MainActivity.this,
                        "Impossible d'ouvrir la galerie. Réessayez.",
                        Toast.LENGTH_LONG
                    ).show();
                    return false;
                }
            }

            @Override
            public boolean onCreateWindow(
                    WebView view,
                    boolean isDialog,
                    boolean isUserGesture,
                    Message resultMsg) {

                WebView popupWebView = new WebView(MainActivity.this);

                popupWebView.getSettings().setJavaScriptEnabled(true);
                popupWebView.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(
                            WebView view, String url) {
                        boolean handled = handleNavigation(url);
                        if (handled) view.destroy();
                        return handled;
                    }

                    @Override
                    public boolean shouldOverrideUrlLoading(
                            WebView view, WebResourceRequest request) {
                        boolean handled = handleNavigation(
                            request.getUrl().toString()
                        );
                        if (handled) view.destroy();
                        return handled;
                    }
                });

                WebView.WebViewTransport transport =
                    (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(popupWebView);
                resultMsg.sendToTarget();
                return true;
            }
        });

        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);

        setContentView(webView);
        registerApkDownloadReceiver();

        if (savedInstanceState == null) {
            String notificationUrl = getNotificationDestination(getIntent());

            if (notificationUrl != null) {
                webView.loadUrl(notificationUrl);
            } else {
                webView.loadUrl("https://www.batbot.pro/");
            }
        } else {
            webView.restoreState(savedInstanceState);

            String notificationUrl = getNotificationDestination(getIntent());
            if (notificationUrl != null) {
                webView.loadUrl(notificationUrl);
            }
        }
    }

    @Override
    protected void onResume() {
        super.onResume();

        refreshPushTokenAndRegister();

        android.content.SharedPreferences prefs =
            getSharedPreferences(APK_DOWNLOAD_PREFS, MODE_PRIVATE);

        apkDownloadId = prefs.getLong(APK_DOWNLOAD_ID_KEY, -1L);

        boolean installationStarted =
            prefs.getBoolean(APK_INSTALL_STARTED_KEY, false);

        if (apkDownloadId != -1L && !installationStarted) {
            handleApkDownloadCompletion(apkDownloadId);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openNotificationDestination(intent);
    }

    @Override
    protected void onActivityResult(
            int requestCode,
            int resultCode,
            Intent data) {
        super.onActivityResult(requestCode, resultCode, data);

        if (requestCode == UNKNOWN_APK_REQUEST_CODE) {
            boolean allowed = Build.VERSION.SDK_INT < 26
                || getPackageManager().canRequestPackageInstalls();

            if (allowed) {
                getSharedPreferences(APK_DOWNLOAD_PREFS, MODE_PRIVATE)
                    .edit()
                    .putBoolean(APK_INSTALL_STARTED_KEY, false)
                    .apply();

                apkDownloadId = getSharedPreferences(APK_DOWNLOAD_PREFS, MODE_PRIVATE)
                    .getLong(APK_DOWNLOAD_ID_KEY, -1L);

                if (apkDownloadId != -1L) {
                    handleApkDownloadCompletion(apkDownloadId);
                }
            } else {
                Toast.makeText(
                    this,
                    "Autorisation refusée. La mise à jour reste disponible.",
                    Toast.LENGTH_LONG
                ).show();
            }
        }

        if (requestCode == FILE_CHOOSER_REQUEST_CODE) {
            selectedCaptureUri = null;
            if (filePathCallback != null) {
                Uri[] results = null;

                if (resultCode == RESULT_OK && data != null) {
                    Uri selectedUri = data.getData();
                    selectedCaptureUri = selectedUri;
                    if (selectedUri != null) {
                        results = new Uri[]{selectedUri};
                    }
                }

                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        if (webView != null) {
            webView.saveState(outState);
        }
        super.onSaveInstanceState(outState);
    }

    @Override
    protected void onDestroy() {
        if (apkReceiverRegistered && apkDownloadReceiver != null) {
            try {
                unregisterReceiver(apkDownloadReceiver);
            } catch (IllegalArgumentException ignored) {
            }
            apkReceiverRegistered = false;
            apkDownloadReceiver = null;
        }

        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
