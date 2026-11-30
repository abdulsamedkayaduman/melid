package dev.melid.app;

import android.app.Application;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import dev.melid.core.Forwards;
import dev.melid.core.Host;
import dev.melid.core.Sftp;
import dev.melid.core.SshCore;
import dev.melid.core.SyncCore;

/**
 * Süreç boyunca yaşayan nesneler: veri deposu ve SSH çekirdeği. Bağlantılar Activity'den bağımsızdır;
 * SshService (ön plan servisi) açık bağlantı varken sürecin öldürülmesini engeller.
 */
public class App extends Application implements Host {
    static App I;

    /** Arayüz dili İngilizce mi (ayar language: auto | tr | en; auto = telefonun dili). Yerel metinler için: App.tr("Türkçe", "English") */
    public static boolean english() {
        String l = "auto";
        try { if (I != null && I.store != null) l = I.store.language(); } catch (Exception ignored) { }
        if ("tr".equals(l)) return false;
        if ("en".equals(l)) return true;
        return !"tr".equals(java.util.Locale.getDefault().getLanguage());
    }
    public static String tr(String tr, String en) { return english() ? en : tr; }

    Store store;
    SshCore core;
    Sftp sftp;
    Forwards fwd;
    AccountSync sync;
    AppLock lock;
    UsageStats usage;
    volatile Bridge bridge;
    final Handler main = new Handler(Looper.getMainLooper());

    final AtomicLong askSeq = new AtomicLong();
    final Map<String, ArrayBlockingQueue<JSONObject>> asks = new ConcurrentHashMap<>();
    static final JSONObject CANCEL = new JSONObject();

    @Override public void onCreate() {
        super.onCreate();
        I = this;
        store = new Store(this);
        try { applyProxy(); } catch (Exception ignored) { }
        usage = new UsageStats(this);
        lock = new AppLock(this);
        core = new SshCore(this);
        sftp = new Sftp(core);
        fwd = new Forwards(core);
        String ver = "?";
        try { ver = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception ignored) { }
        sync = new AccountSync(this, ver);
        sync.start();
        watchNetwork();
        try { Updater.schedule(this); } catch (Exception ignored) { }
    }

    /** Varsayılan ağ değişince açık bağlantıları yokla (ölü TCP'yi keepalive'ı beklemeden yakala). */
    void watchNetwork() {
        try {
            android.net.ConnectivityManager cm = getSystemService(android.net.ConnectivityManager.class);
            cm.registerDefaultNetworkCallback(new android.net.ConnectivityManager.NetworkCallback() {
                android.net.Network last;

                @Override public void onAvailable(android.net.Network n) {
                    if (last != null && !n.equals(last)) core.probeAll(8000);
                    last = n;
                    main.postDelayed(sync::maybeSync, 3000);
                }
            });
        } catch (Exception ignored) { }
    }

    // ------------------------------------------------------------------ Host
    @Override public void emit(String type, JSONObject data) {
        try { usage.onEvent(type, data); } catch (Exception ignored) { }
        Bridge b = bridge;
        if (b != null) b.emit(type, data);
        if (type.equals("closed")) updateService();
    }

    @Override public JSONObject ask(String kind, JSONObject payload) throws InterruptedException {
        Bridge b = bridge;
        if (b == null) return null;
        String id = "a" + askSeq.incrementAndGet();
        ArrayBlockingQueue<JSONObject> q = new ArrayBlockingQueue<>(1);
        asks.put(id, q);
        try {
            payload.put("askId", id);
            payload.put("kind", kind);
            b.emit("ask", payload);
            // kullanıcı uzun süre yanıt vermezse (10 dk) vazgeçilmiş say
            JSONObject r = q.poll(10, TimeUnit.MINUTES);
            return r == null || r == CANCEL ? null : r;
        } catch (org.json.JSONException e) {
            return null;
        } finally {
            asks.remove(id);
        }
    }

    void answer(String askId, JSONObject value) {
        ArrayBlockingQueue<JSONObject> q = asks.get(askId);
        if (q != null) q.offer(value == null ? CANCEL : value);
    }

    /** Arayüz yeniden yüklendiğinde bekleyen soruları iptal et. */
    void cancelAsks() {
        for (ArrayBlockingQueue<JSONObject> q : asks.values()) q.offer(CANCEL);
    }

    @Override public JSONObject resolveSession(String id) { return store.resolveSession(id); }
    @Override public JSONObject proxyFor(JSONObject s) { return "none".equals(s.optString("proxyMode")) ? null : store.proxy(); }

    /** Eşitleme ve güncelleme istekleri (HttpURLConnection) genel proxy'den geçsin */
    public void applyProxy() {
        JSONObject p = store.proxy();
        if (p == null) { SyncCore.httpProxy = null; java.net.Authenticator.setDefault(null); return; }
        java.net.InetSocketAddress addr = java.net.InetSocketAddress.createUnresolved(p.optString("host"), p.optInt("port"));
        SyncCore.httpProxy = new java.net.Proxy(p.optString("type").equals("http") ? java.net.Proxy.Type.HTTP : java.net.Proxy.Type.SOCKS, addr);
        final String user = p.optString("username"), pw = p.optString("password");
        java.net.Authenticator.setDefault(user.isEmpty() ? null : new java.net.Authenticator() {
            @Override protected java.net.PasswordAuthentication getPasswordAuthentication() {
                return getRequestorType() == RequestorType.PROXY ? new java.net.PasswordAuthentication(user, pw.toCharArray()) : null;
            }
        });
    }
    @Override public JSONObject getKnownHost(String hp) { return store.getKnownHost(hp); }
    @Override public void putKnownHost(String hp, JSONObject e) { store.putKnownHost(hp, e); }
    @Override public void saveCredentials(String id, JSONObject c) {
        store.saveCredentials(id, c);
        Bridge b = bridge;
        if (b != null) b.emit("stateChanged", new JSONObject());
    }
    @Override public List<JSONObject> privateKeys() { return store.privateKeys(); }

    // ------------------------------------------------------------------ service
    void updateService() {
        main.post(() -> {
            int n = core.count();
            Intent i = new Intent(this, SshService.class);
            SshService svc = SshService.instance;
            if (n > 0 && svc != null) {
                svc.refresh(n);
            } else if (n > 0) {
                i.putExtra("count", n);
                try { startForegroundService(i); } catch (Exception ignored) { }
            } else if (SshService.running) {
                stopService(i);
            }
        });
    }
}
