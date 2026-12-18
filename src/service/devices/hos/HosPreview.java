import com.huawei.hosscrcpy.api.HosRemoteConfig;
import com.huawei.hosscrcpy.api.HosRemoteDevice;
import com.huawei.hosscrcpy.api.ScreenCapCallback;
import java.io.DataOutputStream;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CountDownLatch;
import java.util.stream.Collectors;

// Run in Java source-file mode with a locally installed HOScrcpy SDK.
final class HosPreview implements ScreenCapCallback {
    private final DataOutputStream video = new DataOutputStream(new FileOutputStream(FileDescriptor.out));
    private final CountDownLatch done = new CountDownLatch(1);
    private final HosRemoteDevice device;
    private final String extension;

    public static void main(String[] args) {
        // SDK diagnostics must never be interleaved with the binary stream.
        System.setOut(System.err);
        // The SDK can retain non-daemon worker threads even after failed starts.
        try {
            UUID session = args.length == 4 ? UUID.fromString(args[3]) : null;
            new HosPreview(args[0], args[1], Integer.parseInt(args[2]), session).run();
            System.exit(0);
        } catch (Exception | LinkageError error) {
            System.err.println(error);
            System.exit(1);
        }
    }

    private HosPreview(String serial, String hdc, int port, UUID touchSession) {
        UUID session = touchSession == null ? UUID.randomUUID() : touchSession;
        extension = "libomu_" + session.toString().replace("-", "") + ".z.so";
        HosRemoteConfig config = new HosRemoteConfig(serial);
        config.setHdcPath(hdc);
        String serverPort = System.getenv("OHOS_HDC_SERVER_PORT");
        if (serverPort != null && !serverPort.isEmpty()) {
            int value = Integer.parseInt(serverPort);
            if (value < 1 || value > 65535) throw new IllegalArgumentException("Invalid HDC port");
            config.setHdcPort(Integer.toString(value));
        }
        // HOScrcpy 1.0.20 waits for a UI control agent when reusing a cached
        // extension. Use a private video extension for this session only.
        config.setExtensionName(extension, port);
        config.setScale(2);
        config.setFrameRate(30);
        config.setBitRate(4); // SDK unit is Mbit/s
        config.setIFrameInterval(1000);
        device = new HosRemoteDevice(config) {
            @Override public String executeShellCommand(String command, int timeout) {
                // The SDK requests "power-shell wakeup" on connection, even
                // before onReady. A preview must not change the phone's state.
                if (command.contains("power-shell") || command.contains("uiInput")) return "";
                // Never let the SDK replace a shared agent or stop its daemon.
                // By this point it has extracted the matching local library.
                if (command.contains("/data/local/tmp/agent.so")) {
                    if (touchSession != null && command.startsWith("cat ")) stageTouchAgent();
                    throw new CancellationException();
                }
                if (command.contains("start-daemon singleness")) {
                    if (!command.contains("--extension-name " + extension)) return "";
                    if (done.getCount() == 0) throw new CancellationException();
                }
                String result = super.executeShellCommand(command, timeout);
                // The SDK looks up PIDs to stop. Hide other viewers' daemons.
                if (command.contains("ps -ef")) {
                    return result.lines().filter(line -> line.contains("--extension-name " + extension))
                        .collect(Collectors.joining("\n"));
                }
                return result;
            }
        };
    }

    private static void stageTouchAgent() {
        // 1.2.3 uses a device-local abstract socket. Older agents open a
        // fixed TCP listener on the phone and are deliberately left disabled.
        Path dir = Path.of(System.getProperty("java.io.tmpdir"));
        try (var entries = Files.list(dir)) {
            Path file = entries.filter(p -> p.getFileName().toString().matches("uitest_agent_1\\.2\\.3\\.so[0-9]+"))
                .findFirst().orElse(null);
            if (file != null) Files.move(file, dir.resolve("touch.so"));
        } catch (IOException ignored) {
            // The independent video session remains available.
        }
    }

    private void run() throws InterruptedException {
        Thread parent = new Thread(() -> {
            try {
                while (System.in.read() != -1) { /* wait for the parent to close stdin */ }
            } catch (IOException ignored) {
                // A broken pipe also means the preview was closed.
            }
            done.countDown();
        });
        parent.setDaemon(true);
        parent.start();
        try {
            device.startCaptureScreen(this);
            done.await();
        } finally {
            try {
                device.stopCaptureScreen();
            } finally {
                device.executeShellCommand("rm -f /data/local/tmp/" + extension, 2);
            }
        }
    }

    @Override public void onReady() {
        if (done.getCount() == 0) return;
        send(new byte[0]); // A static screen may not have produced a frame yet.
        device.requestIDRFrame();
    }

    @Override public void onData(ByteBuffer data) {
        if (!data.hasRemaining() || done.getCount() == 0) return;
        byte[] bytes = new byte[data.remaining()];
        data.duplicate().get(bytes);
        send(bytes);
    }

    // Each SDK callback is one big-endian length followed by its payload.
    private synchronized void send(byte[] bytes) {
        try {
            video.writeInt(bytes.length);
            video.write(bytes);
            video.flush();
        } catch (IOException closed) {
            done.countDown();
        }
    }

    @Override public void onException(Throwable error) {
        System.err.println(error);
        done.countDown();
    }
}
