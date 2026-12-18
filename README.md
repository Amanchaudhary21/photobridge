# PhotoBridge – Laptop ⇄ iPhone photo transfer

A tiny web app that sends photos and videos **directly** from a Windows laptop (e.g. Dell) to any iPhone,
and the other way too. No app install, no cable, no iCloud. Works in Safari on any iPhone (iOS 15+).

## How to use
1. On the **laptop**, open the website in Chrome/Edge. You'll see a QR code and a 6‑digit code.
2. On the **iPhone**, scan the QR code with the Camera to open the site, then **type the 6‑digit code** shown on the laptop (scanning alone does not connect, for security). Both devices must be on the same Wi‑Fi.
   Both devices must be on the **same Wi‑Fi**.
3. On the laptop, click **Choose photos**, or **Choose folders**: pick the folder that holds them (e.g. Pictures), tick the folders you want, press **Send**.
4. On the iPhone, tap **Save to Photos** → choose **Save N Images** in the share sheet. Done – they're in the Photos app.

Tap any single photo to save just that one. Sending from iPhone to laptop works the same way (laptop gets downloads).

> “Move” = after the photos are saved on the iPhone, delete them from the laptop yourself. A website can't delete files on your laptop.

## How it works
- Plain static site (index.html, app.js, style.css at the repo root), no build step. Deployed on GitHub Pages.
- Devices connect peer‑to‑peer with WebRTC (PeerJS). The free PeerJS cloud server only introduces the two devices;
  the photos never touch any server and are encrypted in transit (DTLS).
- Files are sent in 16 KB chunks with flow control; the receiver confirms each file before the next one starts.

## Run locally
```
cd photobridge
python -m http.server 8080
```
(For the iPhone to reach it, use the deployed HTTPS URL – Safari needs HTTPS for some features.)

## Tips / troubleshooting
- Keep both pages open and the iPhone screen on during the transfer.
- “Could not connect”: put both devices on the same Wi‑Fi (not guest Wi‑Fi, no VPN), then retry.
- If saving many photos at once fails on an old iPhone, tap the photos one by one.

## Big transfers (e.g. 20 GB)
Safari on iPhone keeps received photos in memory until you save them. To avoid crashing,
the iPhone pauses the laptop after about 40 photos / 400 MB. Tap **Save to Photos → Save Images**
and the transfer continues automatically. Make sure the iPhone has enough free storage.
Very large single videos (over ~1 GB) may still crash Safari; send those with a cable instead.
