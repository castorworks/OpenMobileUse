# scrcpy server 5.1

Open Mobile Use distributes the unmodified [Android server from scrcpy 5.1](https://github.com/Genymobile/scrcpy/releases/download/v5.1/scrcpy-server-v5.1).
The [upstream release script](https://github.com/Genymobile/scrcpy/blob/v5.1/install_release.sh) publishes the SHA-256 checked by our build.
Source and notices are available in [Genymobile/scrcpy at v5.1](https://github.com/Genymobile/scrcpy/tree/v5.1).
The accompanying [Apache License 2.0](LICENSE) applies to this component.

The host runs the server through ADB with audio, clipboard synchronization and wake-up disabled.
Authorized desktop viewers may also open the v5.1 control socket for single-pointer touch events.
No host-specific scrcpy executable is required.
