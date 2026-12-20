# Android screen timeout helper

`KeepAwake.java` is part of Open Mobile Use. The service loads the bundled DEX
with Android's app_process under the ADB shell user. It installs no APK. Each
host heartbeat refreshes activity only on an interactive display.

To reproduce `classes.dex`, run these commands from this directory with JDK 11
and Android SDK build tools 35.0.1. On Windows use PowerShell and replace
`$ANDROID_HOME` with `$env:ANDROID_HOME`.

```sh
javac --release 8 -classpath "$ANDROID_HOME/platforms/android-35/android.jar" KeepAwake.java
java -cp "$ANDROID_HOME/build-tools/35.0.1/lib/d8.jar" com.android.tools.r8.D8 --min-api 23 --lib "$ANDROID_HOME/platforms/android-35/android.jar" --output . KeepAwake.class
```

Remove the intermediate class file and update the SHA-256 in
`scripts/prepare-dist.mjs` after reviewing changes.
