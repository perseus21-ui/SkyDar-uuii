// Adds permissions, the background service and its bridge to the generated Android project.
const fs = require('fs');
const dir = 'android/app/src/main/java/com/skydar2test/app/';
const head = 'package com.skydar2test.app;\n';
const files = {};
files.MainActivity = String.raw`
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
public class MainActivity extends BridgeActivity {
  @Override public void onCreate(Bundle b) { registerPlugin(AlertsPlugin.class); super.onCreate(b); }
}
`;
files.AlertsPlugin = String.raw`
import android.content.*;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.provider.Settings;
import android.database.Cursor;
import androidx.core.app.ActivityCompat;
import java.util.ArrayList;
import androidx.core.content.ContextCompat;
import com.getcapacitor.*;
import com.getcapacitor.annotation.CapacitorPlugin;
@CapacitorPlugin(name = "Alerts")
public class AlertsPlugin extends Plugin {
  @PluginMethod public void camera(PluginCall call) {
    if (!Settings.canDrawOverlays(getContext())) {
      getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getContext().getPackageName())));
      call.reject("Allow display over other apps, then tap Open camera again.");
      return;
    }
    getContext().startService(new Intent(getContext(), AlertService.class).setAction("bubble").putExtra("target", call.getData().toString()));
    getActivity().startActivity(new Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA));
    call.resolve();
  }
  @PluginMethod public void hide(PluginCall call) {
    if (AlertService.showing) getContext().startService(new Intent(getContext(), AlertService.class).setAction("hide"));
    call.resolve();
  }
  @PluginMethod public void tidy(PluginCall call) {
    if (Build.VERSION.SDK_INT < 29) { call.reject("The album needs Android 10 or newer."); return; }
    String perm = Build.VERSION.SDK_INT >= 33 ? "android.permission.READ_MEDIA_IMAGES" : "android.permission.READ_EXTERNAL_STORAGE";
    if (ContextCompat.checkSelfPermission(getContext(), perm) != 0) {
      ActivityCompat.requestPermissions(getActivity(), new String[]{perm}, 8);
      call.reject("Allow photo access so pictures can be moved.");
      return;
    }
    try {
      ContentResolver cr = getContext().getContentResolver();
      Uri all = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
      ArrayList<Uri> blocked = new ArrayList<>();
      try (Cursor c = cr.query(all, new String[]{"_id"}, "date_added >= ? AND relative_path LIKE 'DCIM/Camera%'",
          new String[]{String.valueOf(call.getData().getLong("since"))}, null)) {
        while (c.moveToNext()) {
          Uri u = ContentUris.withAppendedId(all, c.getLong(0));
          ContentValues v = new ContentValues();
          v.put("relative_path", "DCIM/SkyDar 2.0 Test/");
          try { cr.update(u, v, null, null); } catch (SecurityException e) { blocked.add(u); }
        }
      }
      if (!blocked.isEmpty() && Build.VERSION.SDK_INT >= 30)
        getActivity().startIntentSenderForResult(MediaStore.createWriteRequest(cr, blocked).getIntentSender(), 7, null, 0, 0, 0);
      call.resolve(new JSObject().put("pending", blocked.size()));
    } catch (Exception e) { call.reject("Could not move the photos."); }
  }
  @PluginMethod public void start(PluginCall call) {
    Intent i = new Intent(getContext(), AlertService.class).putExtra("cfg", call.getData().toString());
    ContextCompat.startForegroundService(getContext(), i);
    call.resolve();
  }
  @PluginMethod public void stop(PluginCall call) {
    getContext().stopService(new Intent(getContext(), AlertService.class));
    call.resolve();
  }
}
`;
files.AlertService = String.raw`
import android.app.*;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.hardware.*;
import android.view.*;
import android.widget.TextView;
import android.location.*;
import android.speech.tts.TextToSpeech;
import android.media.*;
import android.os.*;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

public class AlertService extends Service {
  static class Plane { String id, name, type; boolean watch; double x, y, vx, vy, alt; long t0; }
  private volatile JSONObject cfg = new JSONObject();
  private volatile List<Plane> planes = new ArrayList<>();
  private final Set<String> seen = new HashSet<>();
  private final Map<String, Integer> marks = new HashMap<>();
  private ScheduledExecutorService pool;
  private long lastFetch;
  private LocationManager lm;
  private volatile double dlat = Double.NaN, dlon = Double.NaN, olat, olon;
  private TextToSpeech tts;
  private boolean ttsOk;
  private final LocationListener loc = new LocationListener() {
    public void onLocationChanged(Location l) { dlat = l.getLatitude(); dlon = l.getLongitude(); }
    public void onStatusChanged(String p, int s, Bundle b) {}
    public void onProviderEnabled(String p) {}
    public void onProviderDisabled(String p) {}
  };
  private static boolean inList(String list, String v) {
    if (v.isEmpty()) return false;
    for (String s : list.split(",")) if (s.equals(v)) return true;
    return false;
  }
  private PowerManager.WakeLock wake;
  static volatile boolean showing;
  private TextView bubble;
  private WindowManager.LayoutParams lp;
  private JSONObject target;
  private double az, el;
  private long bright, buzzed;
  private final Handler ui = new Handler(Looper.getMainLooper());
  private final SensorEventListener compass = new SensorEventListener() {
    public void onAccuracyChanged(Sensor s, int a) {}
    public void onSensorChanged(SensorEvent e) {
      float[] m = new float[9];
      SensorManager.getRotationMatrixFromVector(m, e.values);
      az = Math.toDegrees(Math.atan2(-m[2], -m[5]));
      el = Math.toDegrees(Math.asin(Math.max(-1, Math.min(1, -m[8]))));
    }
  };
  private final Runnable draw = new Runnable() {
    public void run() {
      if (bubble == null) return;
      long now = System.currentTimeMillis();
      String text = "Lost aircraft";
      for (Plane p : planes) {
        if (!p.id.equals(target.optString("id"))) continue;
        double age = (now - p.t0) / 1000.0, lat = olat, lon = olon;
        double x = p.x + p.vx * age - (target.optDouble("olon") - lon) * 111.32 * Math.cos(Math.toRadians(lat));
        double y = p.y + p.vy * age - (target.optDouble("olat") - lat) * 110.57;
        double turn = ((Math.toDegrees(Math.atan2(x, y)) - az - target.optDouble("azOff")) % 360 + 540) % 360 - 180;
        double tilt = Double.isNaN(p.alt) ? 0 : Math.toDegrees(Math.atan2(p.alt - target.optDouble("ground", 900), Math.hypot(x, y) * 1000)) - el - target.optDouble("elOff");
        double off = Math.hypot(turn, tilt);
        text = off < 11 ? "ON TARGET" : (turn > 0 ? "→ " : "← ") + Math.round(Math.abs(turn)) + "°\n" + (tilt > 0 ? "↑ " : "↓ ") + Math.round(Math.abs(tilt)) + "°";
        if (off < 45 && now - buzzed > 300 + off * 25) { buzzed = now; getSystemService(Vibrator.class).vibrate(50); }
      }
      bubble.setText(text);
      float want = now < bright ? 1f : -1f;
      if (lp.screenBrightness != want) { lp.screenBrightness = want; getSystemService(WindowManager.class).updateViewLayout(bubble, lp); }
      ui.postDelayed(this, 250);
    }
  };

  private void showBubble() {
    hideBubble();
    bubble = new TextView(this);
    bubble.setTextSize(22); bubble.setTextColor(0xffffffff); bubble.setBackgroundColor(0xdd132635); bubble.setPadding(32, 20, 32, 20);
    lp = new WindowManager.LayoutParams(-2, -2, Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE, PixelFormat.TRANSLUCENT);
    lp.gravity = Gravity.TOP | Gravity.LEFT; lp.y = 200;
    bright = System.currentTimeMillis() + 120000;
    final float[] down = new float[4];
    bubble.setOnTouchListener((v, e) -> {
      if (e.getAction() == MotionEvent.ACTION_DOWN) { down[0] = e.getRawX(); down[1] = e.getRawY(); down[2] = lp.x; down[3] = lp.y; }
      float dx = e.getRawX() - down[0], dy = e.getRawY() - down[1];
      if (e.getAction() == MotionEvent.ACTION_MOVE) { lp.x = (int) (down[2] + dx); lp.y = (int) (down[3] + dy); getSystemService(WindowManager.class).updateViewLayout(bubble, lp); }
      if (e.getAction() == MotionEvent.ACTION_UP && Math.hypot(dx, dy) < 20) {
        if (e.getEventTime() - e.getDownTime() > 600) hideBubble(); else bright = System.currentTimeMillis() + 120000;
      }
      return true;
    });
    getSystemService(WindowManager.class).addView(bubble, lp);
    SensorManager sm = getSystemService(SensorManager.class);
    sm.registerListener(compass, sm.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR), SensorManager.SENSOR_DELAY_UI);
    showing = true;
    ui.post(draw);
  }

  private void hideBubble() {
    ui.removeCallbacks(draw);
    if (bubble != null) {
      getSystemService(WindowManager.class).removeView(bubble);
      getSystemService(SensorManager.class).unregisterListener(compass);
      bubble = null;
    }
    showing = false;
  }

  @Override public IBinder onBind(Intent i) { return null; }

  @Override public int onStartCommand(Intent i, int flags, int startId) {
    if (i == null || "stop".equals(i.getAction())) { stopSelf(); return START_NOT_STICKY; }
    if ("hide".equals(i.getAction())) { hideBubble(); return START_NOT_STICKY; }
    if ("bubble".equals(i.getAction())) {
      try { target = new JSONObject(i.getStringExtra("target")); showBubble(); } catch (Exception e) {}
      return START_NOT_STICKY;
    }
    try { cfg = new JSONObject(i.getStringExtra("cfg")); } catch (Exception e) {}
    NotificationManager nm = getSystemService(NotificationManager.class);
    if (Build.VERSION.SDK_INT >= 26) {
      nm.createNotificationChannel(new NotificationChannel("watch", "Watching", NotificationManager.IMPORTANCE_LOW));
      NotificationChannel c = new NotificationChannel("alerts", "Aircraft alerts", NotificationManager.IMPORTANCE_HIGH);
      c.setSound(null, null);
      nm.createNotificationChannel(c);
    }
    PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, AlertService.class).setAction("stop"), PendingIntent.FLAG_IMMUTABLE);
    Notification n = new NotificationCompat.Builder(this, "watch").setSmallIcon(android.R.drawable.ic_menu_compass)
      .setContentTitle("SkyDar 2.0 Test is watching the sky").addAction(0, "Stop", stop).build();
    int ft = 0;
    boolean gps = checkSelfPermission("android.permission.ACCESS_FINE_LOCATION") == 0 || checkSelfPermission("android.permission.ACCESS_COARSE_LOCATION") == 0;
    if (Build.VERSION.SDK_INT >= 34) { ft = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE; if (gps) ft |= ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION; }
    ServiceCompat.startForeground(this, 1, n, ft);
    if (cfg.optBoolean("dynamic") && gps && lm == null) {
      try {
        lm = getSystemService(LocationManager.class);
        boolean sv = cfg.optBoolean("saver");
        lm.requestLocationUpdates(sv ? LocationManager.NETWORK_PROVIDER : LocationManager.GPS_PROVIDER, sv ? 60000 : 10000, sv ? 500 : 50, loc, Looper.getMainLooper());
      } catch (Exception e) { lm = null; }
    } else if (!cfg.optBoolean("dynamic") && lm != null) { lm.removeUpdates(loc); lm = null; }
    if (cfg.optBoolean("speak") && tts == null) tts = new TextToSpeech(this, st -> ttsOk = st == TextToSpeech.SUCCESS);
    if (pool == null) {
      wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "skydar:watch");
      wake.acquire();
      pool = Executors.newScheduledThreadPool(2);
      pool.scheduleWithFixedDelay(this::poll, 0, 1, TimeUnit.SECONDS);
      pool.scheduleWithFixedDelay(this::tick, 1, 1, TimeUnit.SECONDS);
    }
    return START_NOT_STICKY;
  }

  @Override public void onDestroy() {
    if (lm != null) lm.removeUpdates(loc);
    if (tts != null) tts.shutdown();
    hideBubble();
    if (pool != null) pool.shutdownNow();
    if (wake != null && wake.isHeld()) wake.release();
    super.onDestroy();
  }

  private String get(String url) throws IOException {
    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
    c.setConnectTimeout(8000); c.setReadTimeout(8000);
    c.setRequestProperty("User-Agent", "SkyDar 2.0 Test/1.0");
    if (c.getResponseCode() != 200) throw new IOException("bad status");
    try (Scanner s = new Scanner(c.getInputStream(), "UTF-8").useDelimiter("\\A")) { return s.hasNext() ? s.next() : ""; }
  }

  private void poll() {
    long now = System.currentTimeMillis();
    if (now - lastFetch < cfg.optInt("interval", 5) * 1000L) return;
    lastFetch = now;
    fetch();
  }

  private void fetch() {
    try {
      double lat = cfg.getDouble("lat"), lon = cfg.getDouble("lon");
      if (cfg.optBoolean("dynamic") && !Double.isNaN(dlat)) { lat = dlat; lon = dlon; }
      olat = lat; olon = lon;
      int nm = (int) Math.min(250, Math.ceil((cfg.getDouble("radius") * 1.5 + 30) / 1.852));
      String body;
      try { body = get("https://opendata.adsb.fi/api/v2/lat/" + lat + "/lon/" + lon + "/dist/" + nm); }
      catch (IOException e) { body = get("https://api.adsb.lol/v2/point/" + lat + "/" + lon + "/" + nm); }
      JSONObject j = new JSONObject(body);
      JSONArray a = j.has("ac") ? j.getJSONArray("ac") : j.getJSONArray("aircraft");
      List<Plane> next = new ArrayList<>();
      for (int k = 0; k < a.length(); k++) {
        JSONObject o = a.getJSONObject(k);
        if (!o.has("lat") || "ground".equals(o.optString("alt_baro")) || !wanted(o)) continue;
        Plane p = new Plane();
        p.id = o.optString("hex");
        p.name = o.optString("flight", o.optString("r", p.id)).trim();
        p.type = o.optString("t");
        p.watch = inList(cfg.optString("watch"), p.type) || inList(cfg.optString("watch"), o.optString("r").replaceAll("[^A-Za-z0-9]", "").toUpperCase());
        p.x = (o.getDouble("lon") - lon) * 111.32 * Math.cos(Math.toRadians(lat));
        p.y = (o.getDouble("lat") - lat) * 110.57;
        double v = o.has("track") ? o.optDouble("gs", 0) * 0.000514 : 0, h = Math.toRadians(o.optDouble("track", 0));
        p.vx = v * Math.sin(h); p.vy = v * Math.cos(h);
        boolean blr = Math.hypot(lat - 12.97, lon - 77.59) < 2.7;
        p.alt = blr && o.has("alt_geom") ? o.optDouble("alt_geom") * 0.3048 + 86 : o.optDouble("alt_baro") * 0.3048;
        p.t0 = System.currentTimeMillis() - (long) (o.optDouble("seen_pos", 0) * 1000);
        next.add(p);
      }
      planes = next;
    } catch (Exception e) {}
  }

  private boolean wanted(JSONObject o) {
    if (inList(cfg.optString("watch"), o.optString("t")) || inList(cfg.optString("watch"), o.optString("r").replaceAll("[^A-Za-z0-9]", "").toUpperCase())) return true;
    boolean mil = (o.optInt("dbFlags", 0) & 1) == 1 || Arrays.asList(cfg.optString("milTypes").split(",")).contains(o.optString("t"));
    String f = cfg.optString("mil", "all"), c = o.optString("category");
    if (f.equals("civ") && mil || f.equals("mil") && !mil) return false;
    String kind = c.matches("A[345]") ? "big" : c.matches("A[12]") ? "small" : c.equals("A7") ? "heli" : c.matches("B[146]") ? "glide" : "other";
    return Arrays.asList(cfg.optString("types").split(",")).contains(kind);
  }

  private void tick() {
    try {
      long now = System.currentTimeMillis();
      if (now < cfg.optLong("muteUntil", 0)) return;
      double R = cfg.getDouble("radius"), nearKm = 1e9;
      String near = null;
      Set<String> hot = new HashSet<>();
      boolean fresh = false, watchFresh = false;
      for (Plane p : planes) {
        double age = (now - p.t0) / 1000.0;
        if (age > 60) continue;
        double ux = 0, uy = 0;
        if (cfg.optBoolean("dynamic") && !Double.isNaN(dlat)) { ux = (dlon - olon) * 111.32 * Math.cos(Math.toRadians(olat)); uy = (dlat - olat) * 110.57; }
        double x = p.x + p.vx * age - ux, y = p.y + p.vy * age - uy, km = Math.hypot(x, y), dot = x * p.vx + y * p.vy;
        boolean closing = dot < 0;
        double tc = closing ? Math.min(180, -dot / (p.vx * p.vx + p.vy * p.vy)) : 0;
        boolean alert = (p.watch && km <= R) || (cfg.optBoolean("toward", true) ? closing && Math.hypot(x + p.vx * tc, y + p.vy * tc) <= R : km <= R);
        if (!alert) continue;
        hot.add(p.id);
        if (closing && km < nearKm) { nearKm = km; near = p.id; }
        if (!seen.contains(p.id)) {
          fresh = true;
          String[] dirs = {"N", "NE", "E", "SE", "S", "SW", "W", "NW"};
          String dir = dirs[(int) Math.round((Math.toDegrees(Math.atan2(x, y)) + 360) / 45) % 8];
          Notification n = new NotificationCompat.Builder(this, "alerts").setSmallIcon(android.R.drawable.ic_menu_compass)
            .setContentTitle("Aircraft alert").setContentText(p.name + ": look " + dir + ", " + Math.round(km) + " km")
            .setPriority(NotificationCompat.PRIORITY_HIGH).setAutoCancel(true).build();
          getSystemService(NotificationManager.class).notify(p.id.hashCode(), n);
          if (p.watch) watchFresh = true;
          if (ttsOk && cfg.optBoolean("speak")) tts.speak(p.name + " " + p.type + ", " + dir + ", " + Math.round(km) + " kilometres" + (closing ? ", heading towards you" : ""), TextToSpeech.QUEUE_ADD, null, p.id);
        }
      }
      seen.addAll(hot);
      int m = near == null ? 99 : Math.max(1, (int) Math.ceil(nearKm));
      if (watchFresh) { tone(1200); pool.schedule(() -> tone(1200), 350, TimeUnit.MILLISECONDS); }
      else if (!cfg.optBoolean("saver") && m <= 10 && m < marks.getOrDefault(near, 99)) { marks.put(near, m); tone(500 + (10 - m) * 100); }
      else if (fresh && !cfg.optBoolean("saver")) tone(440);
    } catch (Exception e) {}
  }

  private void tone(int hz) {
    int rate = 22050;
    short[] s = new short[rate / 4];
    for (int i = 0; i < s.length; i++) s[i] = (short) (Math.sin(2 * Math.PI * hz * i / rate) * 12000);
    AudioTrack t = new AudioTrack(
      new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION).build(),
      new AudioFormat.Builder().setSampleRate(rate).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
      s.length * 2, AudioTrack.MODE_STATIC, AudioManager.AUDIO_SESSION_ID_GENERATE);
    t.write(s, 0, s.length);
    t.play();
    pool.schedule(t::release, 600, TimeUnit.MILLISECONDS);
  }
}
`;
for (const [name, src] of Object.entries(files)) fs.writeFileSync(dir + name + '.java', head + src);

const file = 'android/app/src/main/AndroidManifest.xml';
let xml = fs.readFileSync(file, 'utf8');
const perms = ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'VIBRATE', 'WAKE_LOCK', 'POST_NOTIFICATIONS',
  'FOREGROUND_SERVICE', 'SYSTEM_ALERT_WINDOW', 'FOREGROUND_SERVICE_LOCATION', 'READ_MEDIA_IMAGES', 'READ_EXTERNAL_STORAGE', 'FOREGROUND_SERVICE_SPECIAL_USE']
  .map(p => `    <uses-permission android:name="android.permission.${p}" />\n`).join('');
const service = `    <service android:name=".AlertService" android:exported="false" android:foregroundServiceType="specialUse|location">
            <property android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" android:value="aircraft proximity alerts" />
        </service>
    </application>`;
if (!xml.includes('AlertService')) fs.writeFileSync(file, xml.replace('</application>', service).replace('</manifest>', perms + '</manifest>'));
