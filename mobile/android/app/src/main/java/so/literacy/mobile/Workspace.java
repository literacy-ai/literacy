package so.literacy.mobile;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.*;
import android.widget.FrameLayout;
import android.widget.Toast;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Collections;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;

// Keep the remote server outside the Capacitor bridge, in its own profile.
@CapacitorPlugin(name = "Workspace")
public class Workspace extends Plugin {
    private WebView page;
    private String origin;
    private Boolean workspaceDark;
    private ValueCallback<Uri[]> picker;
    private ActivityResultLauncher<Intent> choose;
    private ActivityResultLauncher<String> save;
    private String attachment;
    private final OnBackPressedCallback back = new OnBackPressedCallback(false) {
        @Override public void handleOnBackPressed() {
            WebView view = page;
            if (view == null) return;
            view.evaluateJavascript("""
                (() => {
                  const dialog = document.querySelector('dialog[open]');
                  if (dialog) {
                    dialog.dispatchEvent(new Event('cancel', {cancelable:true}));
                    return true;
                  }
                  if (!document.querySelector('.lit-modal-backdrop,.lit-popover,.lit-confirm-backdrop,.lit-drawer-open,.lit-inbox-panel,.lit-threads,.lit-thread-sheet')) return false;
                  document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));
                  return true;
                })()
                """, handled -> {
                if (page != view || "true".equals(handled)) return;
                if (view.canGoBack()) view.goBack();
                else getActivity().moveTaskToBack(true);
            });
        }
    };

    @Override public void load() {
        save = bridge.registerForActivityResult(new ActivityResultContracts.CreateDocument("application/octet-stream"), dest -> {
            String url = attachment;
            attachment = null;
            if (dest == null || url == null || page == null || !matches(url) || !"content".equals(dest.getScheme())) return;
            String cookies = WebViewCompat.getProfile(page).getCookieManager().getCookie(url);
            new Thread(() -> saveAttachment(url, cookies, dest)).start();
        });
        choose = bridge.registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
            if (picker == null) return;
            Uri[] files = WebChromeClient.FileChooserParams.parseResult(result.getResultCode(), result.getData());
            if (files != null) {
                for (Uri file : files) {
                    if (!"content".equals(file.getScheme()) || getContext().getPackageName().concat(".fileprovider").equals(file.getAuthority())) {
                        files = null;
                        break;
                    }
                }
            }
            picker.onReceiveValue(files);
            picker = null;
        });
    }

    // Save through the system picker, without giving another app the session
    // cookie or a URL with credentials. Never forward cookies on redirects.
    private void saveAttachment(String url, String cookies, Uri dest) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(30000);
            connection.setInstanceFollowRedirects(false);
            if (cookies != null) connection.setRequestProperty("Cookie", cookies);
            if (connection.getResponseCode() != 200) throw new IOException();
            try (InputStream body = connection.getInputStream();
                 OutputStream file = getContext().getContentResolver().openOutputStream(dest)) {
                if (file == null) throw new IOException();
                byte[] buffer = new byte[32768];
                int n;
                while ((n = body.read(buffer)) != -1) file.write(buffer, 0, n);
            }
        } catch (IOException | SecurityException error) {
            getActivity().runOnUiThread(() -> Toast.makeText(getContext(), "Couldn’t save file", Toast.LENGTH_LONG).show());
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private boolean matches(String url) {
        return url != null && url.startsWith(origin + "/");
    }

    // Android 15+ draws the bars over the activity. The launcher follows
    // the device theme, but the workspace may have a different preference.
    private void updateBars() {
        Window window = getActivity().getWindow();
        View decor = window.getDecorView();
        boolean dark = workspaceDark != null ? workspaceDark :
            (getActivity().getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        int color = dark ? 0xff191919 : Color.WHITE;
        decor.setBackgroundColor(color);
        if (Build.VERSION.SDK_INT < 35) {
            window.setStatusBarColor(color);
            // Before Android 8, navigation icons are always white.
            window.setNavigationBarColor(Build.VERSION.SDK_INT < 26 ? Color.BLACK : color);
        }
        if (Build.VERSION.SDK_INT >= 29) window.setNavigationBarContrastEnforced(false);
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, decor);
        bars.setAppearanceLightStatusBars(!dark);
        bars.setAppearanceLightNavigationBars(!dark);
    }

    @Override protected void handleOnConfigurationChanged(Configuration config) {
        // Run after Capacitor's SystemBars plugin reapplies the device defaults.
        getActivity().getWindow().getDecorView().post(this::updateBars);
    }

    private void observeTheme(WebView view) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return;
        // Only the chosen server's main frame can request light or dark bars.
        // No return channel, cookies, native commands or Capacitor bridge.
        WebViewCompat.addWebMessageListener(view, "literacyTheme", Collections.singleton(origin),
            (sender, message, source, mainFrame, reply) -> {
                if (!mainFrame || sender != page || message.getType() != WebMessageCompat.TYPE_STRING) return;
                String theme = message.getData();
                if (!"light".equals(theme) && !"dark".equals(theme)) return;
                workspaceDark = "dark".equals(theme);
                updateBars();
            });
        WebViewCompat.addDocumentStartJavaScript(view, """
            if (window === window.top) document.addEventListener('DOMContentLoaded', () => {
              const root = document.documentElement;
              const send = () => window.literacyTheme.postMessage(root.dataset.theme || '');
              new MutationObserver(send).observe(root, {attributeFilter: ['data-theme']});
              send();
            }, {once: true});
            """, Collections.singleton(origin));
    }

    private void action(String name) {
        JSObject event = new JSObject();
        event.put("action", name);
        notifyListeners("action", event);
    }

    private void dismiss(String reason) {
        WebView view = page;
        page = null;
        workspaceDark = null;
        updateBars();
        attachment = null;
        back.setEnabled(false);
        back.remove();
        if (picker != null) picker.onReceiveValue(null);
        picker = null;
        view.setWebViewClient(new WebViewClient());
        view.setWebChromeClient(null);
        ((ViewGroup) view.getParent()).removeView(view);
        view.destroy();
        action(reason);
    }

    @PluginMethod public void close(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (page != null && !back.isEnabled()) dismiss("failure");
            call.resolve();
        });
    }

    @PluginMethod public void deliver(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (page == null || !origin.equals(call.getString("origin")) || !matches(page.getUrl())) {
                call.reject("Server changed");
                return;
            }
            page.evaluateJavascript("if(location.origin===" + JSONObject.quote(origin) +
                ")window.dispatchEvent(new CustomEvent('literacy:mobile-sign-in',{detail:" + call.getObject("detail") + "}))", null);
            call.resolve();
        });
    }

    @PluginMethod public void open(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            String server = call.getString("origin", "");
            Uri uri = Uri.parse(server);
            boolean debug = (getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            boolean local = debug && "http".equals(uri.getScheme()) &&
                ("localhost".equals(uri.getHost()) || "127.0.0.1".equals(uri.getHost()));
            if (page != null || (!local && !"https".equals(uri.getScheme())) || uri.getHost() == null ||
                uri.getUserInfo() != null || uri.getFragment() != null || uri.getQuery() != null ||
                !"".equals(uri.getPath()) || !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                call.reject("Invalid server or outdated Android WebView");
                return;
            }
            origin = server;
            WebView view = new WebView(getActivity());
            WebViewCompat.setProfile(view, "literacy-" + Uri.encode(server));
            page = view;
            WebSettings settings = view.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            settings.setUserAgentString(settings.getUserAgentString() + " LiteracyMobile/1.0");
            observeTheme(view);
            view.setWebViewClient(new Client());
            view.setDownloadListener((url, userAgent, disposition, mime, length) -> {
                if (view != page || attachment != null || !url.startsWith(origin + "/uploads/")) return;
                Uri source = Uri.parse(url);
                if (!source.getEncodedPath().matches("/uploads/[a-zA-Z0-9_-]+([.][a-zA-Z0-9_-]+)?")) return;
                String name = source.getQueryParameter("filename");
                if (name == null || name.trim().isEmpty()) name = URLUtil.guessFileName(url, disposition, mime);
                attachment = url;
                save.launch(name.replace('/', '_'));
            });
            view.setWebChromeClient(new WebChromeClient() {
                @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback, FileChooserParams params) {
                    if (v != page || !matches(v.getUrl()) || picker != null) return false;
                    picker = callback;
                    Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                    String[] types = params.getAcceptTypes();
                    if (types.length > 0 && types[0].contains("/")) pick.putExtra(Intent.EXTRA_MIME_TYPES, types);
                    try { choose.launch(pick); }
                    catch (ActivityNotFoundException ex) { picker = null; callback.onReceiveValue(null); }
                    return true;
                }
            });
            view.setVisibility(View.INVISIBLE);
            // Capacitor already sizes the whole activity for system bars and the IME.
            getActivity().addContentView(view, new FrameLayout.LayoutParams(-1, -1));
            // Register after Capacitor's launcher handler so Back reaches the drawer first.
            getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), back);
            view.loadUrl(server + "/");
            call.resolve();
        });
    }

    private class Client extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            if (!req.isForMainFrame()) return false;
            if (view != page) return true;
            Uri url = req.getUrl();
            if (!matches(url.toString())) {
                if (req.hasGesture() && ("https".equals(url.getScheme()) || "http".equals(url.getScheme()) ||
                    "mailto".equals(url.getScheme()) || "tel".equals(url.getScheme()))) {
                    try { getActivity().startActivity(new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE)); }
                    catch (ActivityNotFoundException ignored) {}
                }
                return true;
            }
            if (matches(view.getUrl())) {
                switch (url.getPath()) {
                    case "/auth/mobile/connect": action("connect"); return true;
                    case "/auth/mobile/cancel": action("cancel"); return true;
                    case "/auth/mobile/settings": view.post(() -> { if (page == view) dismiss("settings"); }); return true;
                }
            }
            return false;
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (page != view) return;
            view.evaluateJavascript("document.documentElement.dataset.literacyMobile === '1'", value -> {
                if (page != view) return;
                if (!matches(view.getUrl()) || !"true".equals(value)) { dismiss("failure"); return; }
                view.setVisibility(View.VISIBLE);
                back.setEnabled(true);
                action("ready");
            });
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError error) {
            if (page == view && req.isForMainFrame()) view.post(() -> { if (view == page) dismiss("failure"); });
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (page == view) dismiss("failure");
            return true;
        }
    }
}
