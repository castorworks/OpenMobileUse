import android.content.Context;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;

// Run under adb shell using app_process. User activity only refreshes an
// interactive display. It cannot turn the screen on or dismiss the keyguard.
public final class KeepAwake {
    @SuppressWarnings("deprecation")
    public static void main(String[] args) throws Exception {
        Looper.prepareMainLooper();
        Class<?> thread = Class.forName("android.app.ActivityThread");
        Object main = thread.getMethod("systemMain").invoke(null);
        Context context = (Context) thread.getMethod("getSystemContext").invoke(main);
        PowerManager power = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        java.lang.reflect.Method activity = PowerManager.class.getMethod("userActivity", long.class, boolean.class);
        // One refresh per host heartbeat. Even a stalled or disconnected host
        // cannot leave the phone awake or change its timeout.
        while (System.in.read() == 1) {
            boolean awake = power.isInteractive();
            if (awake) activity.invoke(power, SystemClock.uptimeMillis(), false);
            System.out.println(awake ? "active" : "asleep");
            System.out.flush();
        }
    }
}
