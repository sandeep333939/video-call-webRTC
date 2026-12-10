# WebRTC Lab — Video Call Component

A self-contained WebRTC peer-to-peer video, audio, screen-sharing, and `RTCDataChannel` chat component backed by a zero-dependency Python `asyncio` HTTP + RFC 6455 WebSocket signaling server.

## Project Structure

```text
.
├── .venv/                  # Python virtual environment
├── requirements.txt        # Python dependency manifest (stdlib-only)
├── README.md               # Setup and usage instructions
└── webrtc_lab/
    ├── signaling_server.py # HTTP static server + WebSocket signaling hub (/ws)
    ├── index.html          # Video call UI, device bar, and Lab Panel
    └── static/
        ├── styles.css      # Responsive dark theme and video grid styling
        └── app.js          # WebRTC peer mesh, polite negotiation, stats & chat
```

## Features

- **Zero-dependency signaling server**: Pure Python `asyncio` HTTP + RFC 6455 WebSocket server (`webrtc_lab/signaling_server.py`).
- **Polite-peer WebRTC mesh**: Deterministic glare-free offer/answer negotiation, ICE candidate queuing, and automatic ICE restart on failure.
- **Media controls**: Camera/microphone device selection, mute/unmute, camera toggle, and live screen sharing via `getDisplayMedia` + `RTCRtpSender.replaceTrack()`.
- **Synthetic test stream**: Built-in animated canvas + Web Audio fallback (`Use Test Stream`) for testing without a physical camera or across multiple browser tabs on one machine.
- **Lab Panel**:
  - **Chat**: Peer-to-peer messaging over `RTCDataChannel` (with signaling fallback).
  - **RTC Stats**: Live `getStats()` inspector showing ICE candidate pair type, RTT, inbound/outbound bitrate, resolution, FPS, and packet loss.
  - **Signal Log**: Timestamped log of WebSocket signaling, SDP, and ICE events.

## Prerequisites

- Python 3.10+ (tested with Python 3.14)
- A modern browser (Chrome, Edge, Firefox, or Safari)

## Setup & Running

### 1. Create and activate the virtual environment

On Windows (PowerShell):

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
```

On Windows (Command Prompt):

```cmd
python -m venv .venv
.venv\Scripts\activate.bat
```

On macOS / Linux:

```bash
python3 -m venv .venv
source .venv/bin/activate
```

### 2. Install requirements

```bash
pip install -r requirements.txt
```

*(Note: `webrtc_lab` uses only the Python standard library, so no external runtime packages are needed.)*

### 3. Start the signaling server

```bash
python webrtc_lab/signaling_server.py --host 0.0.0.0 --port 8080
```

Available CLI options:

- `--host`: Bind address (default: `0.0.0.0`)
- `--port`: Listen port (default: `8080`)
- `--cert` / `--key`: Optional TLS certificate and private key paths to serve HTTPS/WSS (useful when testing across separate LAN devices, since browsers require a secure context for `getUserMedia` on non-localhost origins).

### Optional: Running over HTTPS / WSS (for LAN multi-device calls)

If `cert.pem` and `key.pem` are not yet present in the project root, generate a self-signed pair before starting with `--cert` / `--key`:

On Windows (using Git's OpenSSL):

```powershell
& "C:\Program Files\Git\usr\bin\openssl.exe" req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 365 -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
```

On macOS / Linux:

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 365 -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
```

*(Add your LAN IP, e.g. `,IP:192.168.1.50`, to `subjectAltName` when connecting from another device.)*

Then run:

```powershell
python webrtc_lab/signaling_server.py --host 0.0.0.0 --port 8443 --cert cert.pem --key key.pem
```

### 4. Test a video call

1. Open `http://localhost:8080` in two browser tabs (or two browser windows).
2. Enter different display names (e.g., `Alice` and `Bob`) and the same Room ID (e.g., `lab-room`).
3. Click **Join Call** in both tabs.
   - If your webcam is already in use by the first tab, click **Use Test Stream** in the second tab (or allow automatic fallback) to stream a live animated test video.
4. Use **Copy Link** to share a pre-filled `?room=...` URL, or open the **Lab Panel** to test `RTCDataChannel` chat, live `RTC Stats`, and the `Signal Log`.
