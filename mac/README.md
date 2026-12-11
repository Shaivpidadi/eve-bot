# eve for Mac

eve for Mac lives in the menu bar, with no Dock icon: your hub and its
charms, **Add a charm…**, **Open the console**, and, when the companion runs
on this Mac ([docs/mac.md](../docs/mac.md)), what eve does here, with Pause.
The console in the browser is the one full UI; this is the quiet helper.

It sets charms up over Bluetooth and pairs them with your hub
([decision 0006](../docs/decisions/0006-charm-setup-app.md)), so nobody joins
a charm's Wi-Fi. It needs a charm running eve's build
([firmware/charm](../firmware/charm/README.md)); stock xiaozhi firmware keeps
the hotspot.

## Build and run

```sh
mac/scripts/build-app.sh      # Swift 5.9+, macOS 13+ → mac/.build/eve.app
open mac/.build/eve.app
```

The first time you add a charm, macOS asks whether eve may use Bluetooth:
allow it (System Settings → Privacy & Security → Bluetooth, if you said no).

Connect it to your hub once: in the console, Settings → API clients →
**Connect the Mac app**, then paste the code into eve. The code holds a
client that may only set up and pair charms (`charms:write`); eve keeps its
secret in your Keychain. Disable the client in the console to disconnect
the Mac.

## What is inside

- `EveSetupKit`: the set-up client. protocomm's Security 2 (SRP6a with the
  code on the charm's screen as the password, then AES-256-GCM), the charm's
  endpoints (`eve-hub`, `eve-scan`, `eve-wifi`), Bluetooth and USB
  transports, and the hub's pairing API.
- `Eve`: the app (SwiftUI). `eve --snapshot <dir>` draws its screens to PNGs
  off-screen.
- `eve-setup`: the same set-up over the charm's USB console, to test the
  protocol on a board without Bluetooth:

  ```sh
  swift run eve-setup --serial /dev/cu.usbmodem101 --code 123456 \
    --hub-code-file hub-code.txt scan wifi "Home" --password-stdin done
  ```

  The code is the one the charm logs and shows after `wifisetup` on its QA
  console; the hub code and the Wi-Fi password come from a file and stdin,
  never the command line.

`swift test` runs the unit tests (protobuf, SRP against the device's side,
the encrypted session's counter, the hub code).
