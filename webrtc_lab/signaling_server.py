#!/usr/bin/env python3
"""Zero-dependency HTTP + RFC 6455 WebSocket signaling server for WebRTC Lab."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import logging
import mimetypes
import signal
import socket
import ssl
import struct
import sys
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OPCODE_CONT = 0x0
OPCODE_TEXT = 0x1
OPCODE_BINARY = 0x2
OPCODE_CLOSE = 0x8
OPCODE_PING = 0x9
OPCODE_PONG = 0xA

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("webrtc_lab")

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")


@dataclass
class Peer:
    """Connected WebSocket participant."""

    peer_id: str
    writer: asyncio.StreamWriter
    name: str = "Anonymous"
    room: str | None = None
    write_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    closed: bool = False


class WebSocketClosed(Exception):
    """Raised when the WebSocket stream is closed cleanly or unexpectedly."""


class SignalingHub:
    """Manages rooms, peers, and WebRTC signaling message routing."""

    def __init__(self) -> None:
        self.rooms: dict[str, dict[str, Peer]] = {}

    def get_room_summary(self) -> dict[str, int]:
        return {room: len(peers) for room, peers in self.rooms.items()}

    async def handle_message(self, peer: Peer, raw_text: str) -> None:
        try:
            data: dict[str, Any] = json.loads(raw_text)
        except json.JSONDecodeError:
            await self.send_json(peer, {"type": "error", "message": "Invalid JSON payload."})
            return

        msg_type = data.get("type")
        if not isinstance(msg_type, str):
            await self.send_json(peer, {"type": "error", "message": "Missing message type."})
            return

        if msg_type == "ping":
            await self.send_json(peer, {"type": "pong", "ts": data.get("ts")})
            return

        if msg_type == "join":
            room = str(data.get("room", "")).strip()[:64] or "lab-room"
            name = str(data.get("name", "")).strip()[:40] or f"Peer-{peer.peer_id[:4]}"
            await self.join_room(peer, room, name)
            return

        if msg_type == "leave":
            await self.leave_room(peer)
            return

        if peer.room is None:
            await self.send_json(peer, {"type": "error", "message": "Join a room before signaling."})
            return

        if msg_type in {"offer", "answer", "ice-candidate"}:
            target_id = data.get("target")
            if not isinstance(target_id, str):
                return
            target_peer = self.rooms.get(peer.room, {}).get(target_id)
            if target_peer is None:
                return
            payload = dict(data)
            payload["from"] = peer.peer_id
            payload["fromName"] = peer.name
            await self.send_json(target_peer, payload)
            return

        if msg_type in {"media-state", "chat"}:
            payload = dict(data)
            payload["from"] = peer.peer_id
            payload["fromName"] = peer.name
            target_id = data.get("target")
            if isinstance(target_id, str):
                target_peer = self.rooms.get(peer.room, {}).get(target_id)
                if target_peer:
                    await self.send_json(target_peer, payload)
            else:
                await self.broadcast_room(peer.room, payload, exclude=peer.peer_id)
            return

        await self.send_json(peer, {"type": "error", "message": f"Unknown message type: {msg_type}"})

    async def join_room(self, peer: Peer, room: str, name: str) -> None:
        if peer.room and peer.room != room:
            await self.leave_room(peer)

        peer.name = name
        peer.room = room
        room_peers = self.rooms.setdefault(room, {})

        existing_peers = [
            {"peerId": p.peer_id, "name": p.name}
            for p in room_peers.values()
            if p.peer_id != peer.peer_id
        ]
        room_peers[peer.peer_id] = peer

        logger.info("Peer %s (%s) joined room '%s' (%d peers)", peer.peer_id, name, room, len(room_peers))

        await self.send_json(
            peer,
            {
                "type": "joined",
                "peerId": peer.peer_id,
                "name": peer.name,
                "room": room,
                "peers": existing_peers,
            },
        )
        await self.broadcast_room(
            room,
            {
                "type": "peer-joined",
                "peerId": peer.peer_id,
                "name": peer.name,
            },
            exclude=peer.peer_id,
        )

    async def leave_room(self, peer: Peer) -> None:
        room = peer.room
        if not room:
            return
        peer.room = None
        room_peers = self.rooms.get(room)
        if not room_peers:
            return

        removed = room_peers.pop(peer.peer_id, None)
        if removed is not None:
            logger.info("Peer %s (%s) left room '%s'", peer.peer_id, peer.name, room)
            await self.broadcast_room(
                room,
                {
                    "type": "peer-left",
                    "peerId": peer.peer_id,
                    "name": peer.name,
                },
            )
        if not room_peers:
            self.rooms.pop(room, None)

    async def broadcast_room(self, room: str, payload: dict[str, Any], exclude: str | None = None) -> None:
        room_peers = list(self.rooms.get(room, {}).values())
        for target in room_peers:
            if exclude and target.peer_id == exclude:
                continue
            await self.send_json(target, payload)

    async def send_json(self, peer: Peer, payload: dict[str, Any]) -> None:
        if peer.closed:
            return
        await send_ws_frame(peer, OPCODE_TEXT, json.dumps(payload).encode("utf-8"))


def build_ws_frame(opcode: int, payload: bytes) -> bytes:
    """Encode an unmasked server-to-client RFC 6455 WebSocket frame."""
    header = bytearray([0x80 | (opcode & 0x0F)])
    length = len(payload)
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    return bytes(header) + payload


async def send_ws_frame(peer: Peer, opcode: int, payload: bytes = b"") -> None:
    if peer.closed:
        return
    frame = build_ws_frame(opcode, payload)
    async with peer.write_lock:
        if peer.closed:
            return
        try:
            peer.writer.write(frame)
            await peer.writer.drain()
        except (ConnectionError, OSError):
            peer.closed = True


async def read_exact(reader: asyncio.StreamReader, n: int) -> bytes:
    try:
        return await reader.readexactly(n)
    except asyncio.IncompleteReadError as exc:
        raise WebSocketClosed() from exc


async def read_ws_message(peer: Peer, reader: asyncio.StreamReader) -> tuple[int, bytes]:
    """Read a complete WebSocket message (handling fragmentation and control frames)."""
    fragments: list[bytes] = []
    message_opcode: int | None = None

    while True:
        first_two = await read_exact(reader, 2)
        b1, b2 = first_two[0], first_two[1]
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        payload_len = b2 & 0x7F

        if payload_len == 126:
            payload_len = struct.unpack("!H", await read_exact(reader, 2))[0]
        elif payload_len == 127:
            payload_len = struct.unpack("!Q", await read_exact(reader, 8))[0]

        if payload_len > 8 * 1024 * 1024:
            raise WebSocketClosed("Frame exceeds 8 MiB limit.")

        mask_key = await read_exact(reader, 4) if masked else b""
        payload = await read_exact(reader, payload_len) if payload_len else b""

        if masked:
            payload = bytes(payload[i] ^ mask_key[i % 4] for i in range(payload_len))

        if opcode == OPCODE_CLOSE:
            await send_ws_frame(peer, OPCODE_CLOSE, payload[:2])
            raise WebSocketClosed()
        if opcode == OPCODE_PING:
            await send_ws_frame(peer, OPCODE_PONG, payload)
            continue
        if opcode == OPCODE_PONG:
            continue

        if opcode != OPCODE_CONT:
            message_opcode = opcode
            fragments = [payload]
        else:
            if message_opcode is None:
                raise WebSocketClosed("Unexpected continuation frame.")
            fragments.append(payload)

        if fin and message_opcode is not None:
            return message_opcode, b"".join(fragments)


def http_response(
    status: str,
    body: bytes,
    content_type: str = "text/plain; charset=utf-8",
    extra_headers: dict[str, str] | None = None,
) -> bytes:
    headers = {
        "Content-Type": content_type,
        "Content-Length": str(len(body)),
        "Connection": "close",
        "Cache-Control": "no-store",
    }
    if extra_headers:
        headers.update(extra_headers)
    head = f"HTTP/1.1 {status}\r\n" + "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + "\r\n"
    return head.encode("ascii") + body


def resolve_static_file(request_path: str) -> Path | None:
    if request_path in ("/", "/index.html"):
        candidate = BASE_DIR / "index.html"
        return candidate if candidate.is_file() else None

    if request_path.startswith("/static/"):
        rel = unquote(request_path[len("/static/") :]).lstrip("/")
        candidate = (STATIC_DIR / rel).resolve()
        try:
            candidate.relative_to(STATIC_DIR.resolve())
        except ValueError:
            return None
        return candidate if candidate.is_file() else None

    return None


async def handle_client(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    hub: SignalingHub,
) -> None:
    peer: Peer | None = None
    try:
        raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=15.0)
    except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError):
        writer.close()
        return

    try:
        lines = raw_head.decode("iso-8859-1").split("\r\n")
        request_line = lines[0].split(" ")
        if len(request_line) < 2:
            writer.write(http_response("400 Bad Request", b"Bad Request"))
            await writer.drain()
            writer.close()
            return

        method, raw_target = request_line[0].upper(), request_line[1]
        parsed = urlparse(raw_target)
        path = parsed.path

        headers: dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        upgrade = headers.get("upgrade", "").lower()
        ws_key = headers.get("sec-websocket-key")

        if path == "/ws" and upgrade == "websocket" and ws_key:
            accept_raw = (ws_key + WS_GUID).encode("ascii")
            accept_val = base64.b64encode(hashlib.sha1(accept_raw).digest()).decode("ascii")
            handshake = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept_val}\r\n\r\n"
            ).encode("ascii")
            writer.write(handshake)
            await writer.drain()

            peer = Peer(peer_id=uuid.uuid4().hex[:8], writer=writer)
            logger.info("WebSocket connected: %s", peer.peer_id)

            while True:
                opcode, payload = await read_ws_message(peer, reader)
                if opcode == OPCODE_TEXT:
                    await hub.handle_message(peer, payload.decode("utf-8", errors="replace"))
        elif method in ("GET", "HEAD"):
            if path == "/health":
                body = json.dumps({"status": "ok", "rooms": hub.get_room_summary()}).encode("utf-8")
                writer.write(http_response("200 OK", b"" if method == "HEAD" else body, "application/json; charset=utf-8"))
                await writer.drain()
            else:
                target_file = resolve_static_file(path)
                if target_file is None:
                    writer.write(http_response("404 Not Found", b"Not Found"))
                else:
                    mime, _ = mimetypes.guess_type(str(target_file))
                    content_type = mime or "application/octet-stream"
                    if content_type.startswith("text/") or content_type == "application/javascript":
                        content_type += "; charset=utf-8"
                    data = b"" if method == "HEAD" else target_file.read_bytes()
                    writer.write(http_response("200 OK", data, content_type))
                await writer.drain()
        else:
            writer.write(http_response("405 Method Not Allowed", b"Method Not Allowed"))
            await writer.drain()
    except (WebSocketClosed, ConnectionError, OSError):
        pass
    except Exception:
        logger.exception("Unhandled error in client handler")
    finally:
        if peer is not None:
            peer.closed = True
            await hub.leave_room(peer)
            logger.info("WebSocket disconnected: %s", peer.peer_id)
        if not writer.is_closing():
            writer.close()
            try:
                await writer.wait_closed()
            except (ConnectionError, OSError):
                pass


def build_ssl_context(cert: str | None, key: str | None) -> ssl.SSLContext | None:
    """Validate TLS certificate/key arguments and construct an SSLContext."""
    if not cert and not key:
        return None
    if not cert or not key:
        raise SystemExit("Error: Both --cert and --key must be provided together.")

    cert_path = Path(cert)
    key_path = Path(key)
    if not cert_path.is_file():
        raise SystemExit(
            f"Error: TLS certificate file not found: '{cert_path}'. "
            "Generate cert.pem/key.pem (see README.md) or pass valid paths."
        )
    if not key_path.is_file():
        raise SystemExit(
            f"Error: TLS private key file not found: '{key_path}'. "
            "Generate cert.pem/key.pem (see README.md) or pass valid paths."
        )

    ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    try:
        ssl_ctx.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))
    except ssl.SSLError as exc:
        raise SystemExit(f"Error: Failed to load TLS cert/key ('{cert_path}', '{key_path}'): {exc}") from exc
    return ssl_ctx


def get_lan_ipv4_addresses() -> list[str]:
    """Return non-loopback IPv4 addresses for display when binding to all interfaces."""
    try:
        _, _, ips = socket.gethostbyname_ex(socket.gethostname())
        return [ip for ip in ips if not ip.startswith("127.")]
    except OSError:
        return []


async def serve(host: str, port: int, ssl_ctx: ssl.SSLContext | None = None) -> None:
    hub = SignalingHub()
    server = await asyncio.start_server(
        lambda r, w: handle_client(r, w, hub),
        host=host,
        port=port,
        ssl=ssl_ctx,
    )
    scheme = "https" if ssl_ctx else "http"
    ws_scheme = "wss" if ssl_ctx else "ws"
    display_host = "localhost" if host in ("0.0.0.0", "::") else host
    logger.info("WebRTC Lab server running at %s://%s:%d (WS: %s://%s:%d/ws)", scheme, display_host, port, ws_scheme, display_host, port)
    if host in ("0.0.0.0", "::"):
        for lan_ip in get_lan_ipv4_addresses():
            logger.info("LAN access URL: %s://%s:%d (WS: %s://%s:%d/ws)", scheme, lan_ip, port, ws_scheme, lan_ip, port)

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                loop.add_signal_handler(sig, stop_event.set)
            except NotImplementedError:
                pass

    async with server:
        try:
            await stop_event.wait()
        except asyncio.CancelledError:
            pass


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run the WebRTC Lab HTTP + WebSocket signaling server.")
    parser.add_argument("--host", default="0.0.0.0", help="Bind address (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=8080, help="Listen port (default: 8080)")
    parser.add_argument("--cert", default=None, help="Optional TLS certificate path for HTTPS/WSS")
    parser.add_argument("--key", default=None, help="Optional TLS private key path for HTTPS/WSS")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    ssl_ctx = build_ssl_context(args.cert, args.key)
    try:
        asyncio.run(serve(args.host, args.port, ssl_ctx))
    except KeyboardInterrupt:
        logger.info("Server stopped.")


if __name__ == "__main__":
    main()
