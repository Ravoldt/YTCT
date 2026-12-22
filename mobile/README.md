# YTCT Remote · 4.7.0

The companion is optional. PM2 keeps a Node helper running on the PC. YTCT still needs its Chromium browser running in a normal profile to collect YouTube data and use the LLM. The side panel can stay closed. The PC must be awake.

## Set up on Windows

If the [pairing page](http://127.0.0.1:47821/) already opens on this PC, the helper is running. Skip to **Connect your browser**.

For a fresh installation, install Node.js 24 or later, PM2 and Tailscale. Sign in to the same Tailscale network on the PC and phone. From the repository root in PowerShell, run the following commands.

```powershell
npm.cmd ci --prefix mobile --ignore-scripts
pm2.cmd start mobile/start.mjs --name ytct-mobile --wait-ready --listen-timeout 12000 --restart-delay 3000
```

You can also run `npm.cmd start --prefix mobile` in a terminal to test locally without PM2. The [PC web app](http://127.0.0.1:47820/) uses the same phone pairing code. Keep both listeners bound to loopback. Never proxy port 47821 or expose the extension, LLM, or pairing page to the public internet.

## Connect your browser

1. In the desktop browser's extensions manager, load the unpacked `extension` folder or click **Reload** for the existing installation. Verify version **4.7.0**. Reload open YouTube tabs. If needed, save and test a model in **Settings → LLM**.
2. Open **Extension options**, or open YTCT on a YouTube video and choose **Settings → General → Mobile access**.
3. Select **Open pairing codes and phone QR**. From the local page, copy the eight-digit **PC extension** code. Choose only the profiles you want to make available, enter the code and select **Connect**. Accept the browser's permission prompt for those model endpoints if needed.
4. Wait for **Connected**. The PC codes are single-use and expire after ten minutes. Refresh the pairing page to get current codes. If you change a model, endpoint or web-tools permission, review and save that profile again in Mobile access.

## Install on Android

For an existing HTTP preview, scan the QR on the PC and paste a YouTube link to test immediately. The private preview uses Tailscale's encrypted network. A browser still needs a secure HTTPS origin for installation as a share target, service workers and notifications.

1. From the repository root run [Enable YTCT HTTPS.cmd](../Enable%20YTCT%20HTTPS.cmd). It displays the machine name, asks for confirmation and starts [private Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve). Follow any Tailscale approval link shown. The [certificate process](https://tailscale.com/docs/how-to/set-up-https-certificates) records that machine's DNS name in public certificate logs. The site stays private. The launcher checks for a conflict on port 443, verifies HTTPS before retiring the dedicated preview, restarts only the YTCT helper and saves the PM2 process list.
2. Refresh the [PC pairing page](http://127.0.0.1:47821/). With Tailscale connected on your phone, scan the **Phone** QR and open the HTTPS address in Chrome. Alternatively type the address and enter the separate phone code. The HTTPS origin has its own installation and preferences.
3. In Chrome, choose **Add to Home screen → Install**, or use **Install YTCT** in the app settings if available. Wait for installation to finish. A home-screen shortcut may lack sharing support. See [Android installation types](https://web.dev/learn/pwa/installation) and [Chrome's Web Share Target guide](https://developer.chrome.com/docs/capabilities/web-apis/web-share-target).
4. In YouTube, choose **Share → More → YTCT**. The Android share sheet controls which targets appear. If Chrome only offers a shortcut or YTCT is missing, open the site and paste a video link. You can also visit the site to resume a chat or change settings.

## Ask

- A share in either the text or URL field opens the video and starts collecting comments. A shared timestamp is carried into the prompt. YTCT only knows the position if the link includes it. A short link is converted to the regular watch page. Shorts and live links depend on that page providing comments.
- Type while the PC collects. Tap the arrow to send, or tap a quick question to send it immediately. Edit or hide quick questions in Settings. The default transcript setting is off. The phone remembers your profile and transcript settings separately from desktop Ask.
- The lower sheet is part of the web app. Android decides whether the original YouTube app keeps playing. Tap the preview to play an embeddable video here, or use Android split screen or picture-in-picture when available. Tap the video title to open the original video. **Hide video** stops the embedded player.
- The PC waits for collection to finish. The app flags missing captions, partial results and prompt truncation. The configured desktop collection limit applies. An available partial collection is used automatically. The helper processes one request at a time.
- Leave the page after sending. Return to the conversation to catch up, or enable **Answer notifications** on HTTPS in a supported browser. Tapping an alert opens the chat. The PC stores partial output during generation. A browser or helper failure during generation requires an explicit retry to avoid duplicate requests and charges.
- Tap a comment citation, such as **[C3]**, or its matching **Sources** button to fetch the original text and available parent comment from the PC. Follow-ups use earlier successful turns with the same authorized profile. Switching profiles excludes other profiles' turns. No voice processing is included.

## Privacy, storage and operation

- The desktop helper stores mobile chats and cited comments in `mobile/data/ytct.sqlite`. This unencrypted local directory also contains pairing, push and session data. It is excluded from Git. Keep it private. All paired phones can see the same mobile history. Desktop chats and saved exports remain separate.
- Phone sessions last up to 90 days. **Unpair this device** removes one session. **Disconnect all phones** on the PC pairing page revokes all phone sessions. To stop browser work, disconnect in extension options. To delete mobile chats, use the trash buttons or change retention. The default is 30 days from the last update. Unsubmitted drafts are pruned after an hour. A submitted question may reach a paid provider. Stopping cannot reverse work already performed.
- The extension caches the most recent mobile collection in memory for up to ten minutes after use. It can recollect on a later follow-up. It sends only cited comments and their available parents to the PC helper. YouTube sees normal watch-page requests. Opening a video may affect history or recommendations. See the [privacy policy](../extension/privacy.html).
- Check status with `pm2.cmd list` and `tailscale serve status`. Restart the helper with `pm2.cmd restart ytct-mobile`. After installing updates, restart it and reload the extension. On Windows, `pm2.cmd save` records the current process list. Windows also needs a PM2 startup task or launcher that runs `pm2 resurrect` at sign-in.
- To take YTCT offline, disconnect in extension options, stop the helper with `pm2.cmd stop ytct-mobile` and remove only its proxy. Check that the matching Serve port still points to `http://127.0.0.1:47820` before using `tailscale serve --https=443 off` or `tailscale serve --http=47820 off`. If removing permanently, use `pm2.cmd delete ytct-mobile` and `pm2.cmd save`. Stored history remains on disk.
- **Browser offline** means the helper has no active browser connection. Check that the correct browser profile is open and Mobile access says **Connected**. If necessary disconnect and pair that browser again. With no helper running the private address is unavailable.

## Verify from the repository root

```powershell
node --test tests/extension.test.mjs tests/reliability.test.mjs tests/mobile.test.mjs
python tests/mobile-browser.py
```

The optional second test requires Python Playwright and its Chromium build, or set `YTCT_CHROMIUM` to a Chromium executable that supports unpacked extensions. It uses isolated temporary ports and a temporary profile, pregrants the fixture model's localhost permission and simulates YouTube and the model. It does not use your real browser profile, phone or LLM keys.
