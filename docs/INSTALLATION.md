# Installation

The stable plugin provides a Homebridge GarageDoorOpener accessory, a browser setup wizard, HTTPS monitoring and MQTT control. Alpha.5 completed one owner-confirmed physical open-and-close cycle, with both movement directions and endpoints displayed in Apple Home. Alpha.6 displayed No Response during a real gate Wi-Fi outage, then eventually returned to Closed without a restart. Recovery initially failed despite resumed identity replies; its delay and cause remain unresolved because app closure and diagnostic sessions also occurred. Monitoring/control handover on alpha.6 remains to be verified. Alpha.7's Wi-Fi-address helper passed a live identity/status check without movement commands. The hardware evidence above comes from the earlier alpha builds.

## Requirements and package

- Homebridge 2.4.x, with its Homebridge UI.
- Node.js 22 or 24.
- Internet access from Homebridge to CENTSYS HTTPS and MQTT services, and GitHub for first-login bootstrap preparation.
- Homebridge storage mounted on persistent disk. For containers, persist the Homebridge storage volume, not the plugin's install directory.

From a development checkout, `npm ci`, `npm run check` and `npm pack` produce the installable tarball. Install the tarball through the same npm environment used by Homebridge (for example `npm install /absolute/path/homebridge-centsys-X.Y.Z.tgz` from the Homebridge npm project). The exact install location/global flag depends on that Homebridge deployment; do not install into a different Node environment on the host by accident. Restart Homebridge after installation, then open the plugin's settings. A dedicated child bridge has started successfully on the target iHost runtime and isolates subsequent plugin restarts.

Use `npm install homebridge-centsys@latest` in the same Homebridge npm environment. Existing installations using `@alpha` must switch to `@latest` to receive stable releases. The stable channel includes the simplified setup wizard and optional diagnostic logging while retaining the supported controller profile and command safeguards.

## Browser setup

1. Sign in with your MyCentsys phone number and the WhatsApp/SMS code.
2. Click **Find my gates** and select your gate. If none appears, follow **Gate not found? Get its details from MyCentsys Pro**.
3. For manual setup, enter the serial and **Wi-Fi MAC from Pro**, confirm the model, close Pro and Remote, and click **Verify address**. Verification does not move the gate.
4. Set the Home name and click **Save gate**. Opening and closing is on for new gates; switch it off for monitoring only. Existing saved settings are preserved.
5. Restart the CENTSYS child bridge, then pair it with Apple Home if needed.

The default address path accepts the Wi-Fi MAC copied from Pro and verifies the corresponding protocol address. **Use a protocol MAC (advanced)** is only for a discovered or previously verified protocol address. These are different addresses: do not enter Pro's Wi-Fi MAC in the advanced field.

The plugin's server prepares the pinned bootstrap credential on the first explicit code request. No shell command or token copying is required for UI setup. This remains an unofficial protocol dependency: the file hash must match the pinned source, and a vendor change can require a plugin update.

The UI process owns a short-lived login challenge, allows up to five code-verification attempts, and persists a one-minute resend cooldown. Closing the modal discards the pending challenge; a saved session remains intact. Failed login attempts do not overwrite an existing working session. The session's lifetime is not established, and no supported refresh protocol is assumed. A rejected session is shown as **Sign-in required** when settings checks it; runtime authentication failures mark gate state unavailable. No automatic code requests or gate activations occur.

## If discovery is empty or the protocol MAC is missing

An empty result does not mean the gate is offline or that sign-in failed. On the investigated account, the cloud accepted authentication and manual gate access worked while discovery returned no entries. Fixing controller MQTT authentication did not change that cloud result. Automatic filling is implemented and covered with simulated discovery responses; successful discovery has not yet been observed on this installation.

Check that the Homebridge login uses the same international phone number and datacentre as **MyCentsys Remote**. Australian and New Zealand accounts live on the Australian datacentre; everyone else uses South Africa. If sign-in works but no gates appear, try the other datacentre. In **MyCentsys Pro**, connect to the operator and open **Users → MyCentsys Remote**. Confirm the number is present and enabled; the adjacent **Operator Admins** list is a separate role. In Remote, locate **SMART Settings → SMART Plus Retrieval**, run it, and try **Find my gates** again. This retrieval screen and the two user lists were observed in the supplied app screenshots. Retrieval may still return nothing even when a manually added gate works. Do not delete and re-add a working gate just to follow this guide.

### Copy the serial from MyCentsys Pro

These screen labels were observed in Pro **1.5.0.213**; navigation can differ by version.

1. Stand near the gate, open Pro and enable phone Bluetooth if required for a direct connection.
2. Select and connect to the operator. Open its settings and locate **Operator Information**.
3. Find **Serial Number** and tap the copy icon next to it. Copy the entire **24-character** value, including leading zeroes.
4. Paste it into **Controller serial number** in Homebridge. The operator name, model, IP address and short device labels are not substitutes.
5. Continue with Wi-Fi address verification below. A cloud status response alone does not validate the MAC or establish live connectivity.

### Verify a Wi-Fi MAC from Pro

1. In Pro's **Operator Information**, confirm the exact model is **D5 Evo SMART+**. This helper currently supports that model only. The +2/byte-reversal conversion was observed on one South African installation; it has not been confirmed on other units.
2. While connected in Pro, open **Wi-Fi Settings**. Scroll to **Advanced Wi-Fi Information → MAC Address** and copy the six hexadecimal byte pairs.
3. In Homebridge, leave **Set up the gate address** on **Use Wi-Fi MAC from MyCentsys Pro** and paste this into **Wi-Fi MAC from Pro**. Do not use the advanced protocol-address option for this value.
4. Confirm the model checkbox. Keep the gate's Wi-Fi enabled and connected to the cloud, then close Pro and Remote. If upgrading an existing installation, restart the child bridge after installing alpha.7 or later before using the helper.
5. Click **Verify address**. The helper tries one candidate and waits up to 30 seconds for accepted controller identity authentication and fresh, non-retained live status. It sends no time-sync or open/close command.
6. On success, the wizard stores the verified address in the form and shows the live state. Click **Save gate**, then restart the child bridge. Verification preserves your control choice; new gates default to control on.

This candidate calculation adds two to the full Wi-Fi address and reverses its byte order. It is based on the address relationship observed on one installation, not a universal CENTSYS rule. The helper only returns the candidate after live verification succeeds; it does not scan alternatives, save unverified candidates or retry automatically. Changing the serial, Wi-Fi MAC or model confirmation invalidates a result generated by the helper.

A timeout does not establish that the address is wrong: controller reconnection or a competing official-app session may delay telemetry. Check the copied values, leave gate Wi-Fi connected, close the official apps and allow reconnection time before retrying manually. A **busy** result means this Homebridge installation already holds a gate session; retry after it finishes. If verification continues to fail, record app versions, model and firmware from **Operator Information** and request setup assistance. Share identifiers and screenshots privately when needed, rather than in a public issue. Other controller models need a discovery-supplied or independently validated protocol address.

Remote **2.1.0.38** gate settings showed only Customise Device, Customise Actions, View Device Admins and Remove Device, with no identifier lookup. Pro **1.5.0.213** supplies the serial and Wi-Fi MAC through the screenshot-confirmed paths above; no direct Pro protocol-MAC lookup has been established. The discovery protocol field is grounded in the pinned [Home Assistant reference's device model](https://github.com/Lex-campbell/centsys_remote/blob/4d6daab50e4305fe2d3ea2c0d2df6e65737e1dba/custom_components/centsys_remote/api/models.py).

The helper and its error paths have automated coverage and a local browser preview. On alpha.7 installed on iHost, the wizard successfully verified the Pro-derived candidate against the physical controller, received fresh Closed status and filled the already validated protocol address. The form was closed without saving, preserving the existing control configuration. This validates one installation; first-time saving with the helper and other controllers remain untested.

### Concurrent sessions during setup

Alpha.7 coordinates the setup helper and runtime MQTT sessions through a shared lock in Homebridge's auth directory. A competing session fails busy instead of being queued or replayed. Runtime monitoring can temporarily report unavailable or enter retry backoff during verification. Prefer completing setup before enabling the accessory.

Both UI and child bridge must run the updated package and use the same storage directory. The lock does not coordinate older plugin versions, official apps, other Homebridge hosts or standalone diagnostic scripts. After an abnormal process exit, the lock can remain busy for approximately two minutes before becoming recoverable. Do not delete an active lock to bypass it.

## Storage and updates

Private files live under `<Homebridge storage>/centsys/auth/`, directory 0700 and files 0600. The token and bootstrap are plaintext protected by filesystem permissions, not encryption against the Homebridge host administrator. They are not returned to the browser or written into the plugin configuration, accessory cache, logs or npm package. OTPs are never persisted. Standard Homebridge backups may include the persistent storage directory, so treat them as sensitive.

The normal configuration contains gate names, serials, protocol MAC addresses and optional control profiles. Those are device identifiers: avoid posting your real config publicly. The browser backend and runtime use the same Homebridge storage path. Package upgrades do not remove that path. The research CLI's `.local/auth` is separate and is not silently imported into a deployed Homebridge installation.

Signing out removes this Homebridge's local session, not the official app's login and not a remotely revoked vendor token. Monitoring notices the missing session on its next poll; an in-flight command rechecks the saved account immediately before activation. Restart after changing accounts or gates to apply configuration changes.

## Diagnostic logging

For intermittent errors, open the CENTSYS plugin settings, enable **Troubleshooting → Diagnostic logging**, click **Save logging settings**, and restart the CENTSYS child bridge. This setting is off by default. In JSON configuration, set `"diagnosticLogging": true` at the platform level alongside `pollInterval` and `gates`.

With diagnostics enabled, warnings include the cloud operation or MQTT session stage, a fixed validation reason, and relevant field names, packet lengths or HTTP status codes. For example:

```text
Gate 1 status unavailable: The service response did not match the expected protocol. [operation=GetOperatorOverview, reason=expected-integer, field=operatorStatus]
Gate 1 status recovered after 30s.
```

Gate numbers follow the saved gate order. Consecutive failures with the same category, operation, stage, reason and field are suppressed; a changed failure or recovery is logged. Recovery duration measures the time since the first reported unavailability, not the age of the controller's measurement. Command failures are labelled separately. The startup line includes the plugin version and confirms when diagnostics are enabled.

MQTT session stages follow the order `connect` (broker connection), `subscribe`, `gate-reply`, `identity`, `telemetry`, then `time`, `activating` and `ack` for commands. A failure at `connect` or `subscribe` is between Homebridge and the CENTSYS broker. This warning means the broker accepted the connection but the gate itself stayed silent:

```text
Gate 1 status unavailable: Connected to CENTSYS, but the gate did not respond. Check its power and Wi-Fi. [operation=mqtt, stage=gate-reply]
```

Check that the gate has power, that its Wi-Fi network is up, and that MyCentsys Pro reports **Connected to Cloud: Yes**. In version 1.2.0 and earlier this was reported as a deadline error at `stage=connect`. Monitoring retries automatically with a delay of up to five minutes; restart the child bridge to retry immediately.

Each open or close request also logs when HomeKit asked for it and where the time went. For example:

```text
Gate 1 open requested from HomeKit.
Gate 1 open timing: trigger sent after 0.85s (stop-monitoring=0.05s, certificate=0.00s, connect=0.40s, subscribe=0.04s, gate-reply=0.15s, identity=0.10s, telemetry=0.00s, time=0.10s, activating=0.01s, ack=0.10s).
```

`telemetry` is the wait for a usable gate state. It is near zero when the plugin could trigger immediately, and about 12 seconds when it had to wait for the gate's next live status broadcast. `ack` is the gate's reply after the trigger was sent.

These diagnostics exclude credentials, phone numbers, gate names, serials, MAC addresses, request URLs, raw responses and nested exceptions. They do not change polling, response validation or command retries. Capture the next warning and recovery along with the startup line, then turn the setting off and restart when troubleshooting is complete.

## Monitoring and HomeKit state

The accessory maps Open/Closed/Opening/Closing to HomeKit door states and partly-open/partly-closed to Stopped. Alpha.6 additionally requires a verified live MQTT identity and non-retained telemetry before it exposes an available state. The last live verification expires after 45 seconds, independently of successful HTTPS responses. An expiry timer marks the HomeKit characteristics with communication failure even if cloud polling keeps returning a cached Closed value. This is not a 45-second guarantee for Apple Home's visible tile: the real outage test showed Closed after the plugin reported unavailability, then No Response on a later observation. Missing protocol addresses remain unavailable; the cloud-preview button and research CLI can still show explicitly labelled cloud-reported status.

The default idle poll is 15 seconds. A newly observed moving state or control request enables a bounded 60-second observation period with nominal two-second delays. Live verification is renewed when its age reaches 20 seconds, including when a longer idle poll interval is configured. A newly renewed live state takes precedence over the HTTP state for that read. Subsequent HTTP reads can update position but never extend the live-verification timestamp. Probe latency adds to these timings; failed reads back off up to five minutes. Recovery may therefore wait for the next retry. Monitoring sends connection, identity and disconnect packets only. Before control connects, it cancels and awaits any monitoring session teardown to avoid overlapping the shared account client ID. Multiple configured gates are verified sequentially; timing and long-running load have only been evaluated for one gate. Vendor rate limits and battery impact remain unvalidated.

Obstruction remains **unknown internally** unless fresh MQTT telemetry supports a known result. HomeKit requires a Boolean: the plugin reports `true` only for a detected obstruction, otherwise `false` means **no obstruction reported**, not a confirmed clear path. Disabled or missing beam feedback is not a safety measurement. Actual unavailable/stale gate state still returns a communication error. Alpha.0 incorrectly returned that error for missing obstruction feedback even while the gate state was readable, producing an Apple Home No Response report; alpha.1 corrects this presentation mapping without changing command checks. See [Apple’s obstruction characteristic definition](https://developer.apple.com/documentation/homekit/hmcharacteristictypeobstructiondetected).

## Open/close control

New gates configured through the wizard default to control on. Existing saved off settings, including legacy configurations with no enableControl value, remain off. The UI saves enableControl explicitly and selects the supported control profile. There is no TRG confirmation checkbox; the page explains that control uses the normal open/close trigger. Control requires a D5 Evo SMART+ and its protocol MAC address. It works with either datacentre; the Australian path is experimental until validated on hardware. The installed TRG mode must open a fully closed gate and close a fully open one. Use the cloud device listing's `macAddress`, an address verified by the helper above, or an independently validated protocol address. The Wi-Fi MAC displayed by MyCentsys Pro was not the correct key source on the investigated installation; do not assume the two addresses are interchangeable or apply the observed conversion to every controller. Other motor families are not supported for activation in this release.

Before each activation the plugin sends the controller a time sync containing local wall-clock time. It uses **Advanced settings → Gate time zone** (an IANA name such as `Australia/Perth`) when set, otherwise the Homebridge host's time zone. A host reporting UTC, common in containers, falls back to `Africa/Johannesburg` for the South African datacentre and `Australia/Sydney` for the Australian one. Set the time zone explicitly if your gate is elsewhere, for example Perth, Adelaide, Brisbane or New Zealand.

Each request obtains a new MQTT identity challenge over verified mutual TLS. The gate takes about 12 seconds to broadcast live status to a new session, so the plugin does not wait for it when it already knows enough: the position comes from the cloud, fetched during the same handshake, and obstruction and lockout conditions come from a live reading no more than 90 seconds old. If any of these is missing, or does not call for a trigger, the request waits for live telemetry instead. This happens for the first seconds after a restart, for example.

TRG is a single pulse that reverses the gate's direction, so this speed has a cost: if another remote or app moves the gate just before your request and the cloud position has not caught up, the trigger can do the opposite of what you asked. Matching endpoints/directions are no-ops; opposing motion, intermediate/unknown state, known obstruction or reported inhibiting conditions reject the request. Unknown obstruction is not proof of a clear driveway; enabling control does not establish the installation's safety equipment or suitability for unattended closing.

Before each TRG publish, the session rechecks the state, using live telemetry if it has arrived, and the locally saved account. The first packet uses configuration version 0. Only an explicit code-7 configuration mismatch with a different returned version permits one corrected-version retry, matching the pinned Home Assistant reference. A second mismatch, another rejection, an uncertain reply, timeout or disconnect stops the request. Logs retain only the numeric response code, configuration version and attempt number. Commands are serialized per account, and shutdown cancels outstanding work. HomeKit acknowledges an accepted command promptly; that acknowledgement means queued, not physically activated. One command job, including certificate retrieval, has a 30-second overall deadline and a 25-second MQTT-session limit. This accommodates the observed roughly 14-second wait for initial telemetry. Busy, disabled and invalid requests are rejected immediately. Later failures update the accessory state and logs, and do not trigger retries. The displayed current state is never changed to Opening merely because a request was queued. A command can therefore begin moving the gate several seconds after the HomeKit request; keep the path clear throughout the attempt. With the corrected protocol address, alpha.5 completed one owner-confirmed physical HomeKit open-and-close cycle. Both replies were success code 1 on their first attempt with configuration version 0. Corrected-version negotiation is covered by simulated protocol tests; it was not needed in this cycle. Arrange an observed test for each installation before routine control.

A successful activation acknowledgement is not proof that the gate moved or reached the target. The coordinator keeps polling actual state; it never invents Closed from a travel timer.

A real Wi-Fi outage on alpha.5 confirmed that the vendor can keep reporting Closed while the gate is disconnected. In the repeated owner-assisted outage on alpha.6, Apple Home eventually displayed No Response. The exact visible transition latency was not measured. Plugin availability is bounded by the last live observation; Apple Home display refresh can add delay.
