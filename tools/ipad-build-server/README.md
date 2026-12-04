# Shared BellBot iPad builds

On the same Wi-Fi as the build Mac, open the HTTPS address printed by `scripts/start-ipad-build-server.sh`. The operator supplies the certificate fingerprint and team password privately. Compare the certificate’s SHA-256 fingerprint before accepting the self-signed certificate, then sign in as **team**.

1. Select **Build with web UI** for **BellBot Web** or **Build with native UI** for **BellBot**. Both apps can be installed together. Each has its own guest data and operator settings. The page refreshes during the build.
2. Select **Download signed IPA**. The page lists the commit, interface and build time. The download is about 1 GB because it includes the offline models.
3. Connect a registered iPad to a Mac, unlock it, and enable Developer Mode. Open Apple Configurator, select the iPad, and drag `BellBot.ipa` onto it.

## Run the build Mac

Use a logged-in Mac with full Xcode, an Apple Development signing identity and provisioning for the intended iPads. Pair and register each additional iPad in Xcode before building for it. The native bundle identifier defaults to the same team-specific one as `scripts/install-ipad.sh`. BellBot Web adds `.web` to that identifier.

Run from the checkout containing the code the team wants to build. Prepare the dependencies after cloning or changing their versions.

For live Google walking directions and an interactive street map, enable **Routes API** and **Maps SDK for iOS** in the Google Cloud project. Set `GOOGLE_MAPS_IOS_KEY` in the build Mac’s environment or its ignored repository-root `.env`, then rebuild and install the app. Restrict the key to those two APIs and the iOS bundle identifiers you build. For this team these are `ch.maisonlimmat.concierge.demo.4l6u97bvmp` and `ch.maisonlimmat.concierge.demo.4l6u97bvmp.web`. An override through `CONCIERGE_BUNDLE_ID` changes both identifiers. The signed app contains the key. Builds without it retain the saved Basel guide.

```sh
scripts/prepare-model.sh
scripts/prepare-runtime.sh
scripts/prepare-speech.sh
if [ -f scripts/prepare-voice-bench.sh ]; then bash scripts/prepare-voice-bench.sh; fi
scripts/start-ipad-build-server.sh
```

Keep the Mac awake and connected to the team network. To keep the server running after closing Terminal, start it in a detached session with `screen -dmS bellbot-ipad "$PWD/scripts/start-ipad-build-server.sh"`. After a logout or restart, run the same command again. To stop it, use `screen -S bellbot-ipad -X quit`.

The server binds to the current LAN IPv4 address on port 8767. Set `BUILD_HOST` or `BUILD_PORT` to override these. After a network change, restart the server and use the Mac’s `.local` hostname. Networks with client isolation can block connections between devices.

The generated password, TLS key and certificate live in the owner-only, git-ignored `.build-ipad-server/` directory. Share the contents of `token` and the public `cert.pem` with teammates through a private channel. To rotate the password, stop the server, move `token` aside and restart. The Apple signing key stays in the Mac’s keychain.

The server runs one build at a time and streams the IPA directly from the signed output. A new build can start when all downloads finish. Failures are logged to `.build-ipad-server/build.log`. The signed app is in `.build-ipad-server/DerivedData/Build/Products/Release-iphoneos/Concierge.app`. Set `BUILD_DERIVED_DATA` before starting the server to use another build volume.
