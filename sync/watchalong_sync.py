#!/usr/bin/env python3
"""
Watchalong Pause Sync Hub
=========================
Zero-dependency Python 3 local bridge that keeps play/pause state synced across:
  1. Discord Chat Replay userscript (Queue Start + Pause/Resume)
  2. Twitch VOD & YouTube Video/VOD sync userscript (browser)
  3. MPV video player (via JSON IPC socket, compatible with native & Flatpak MPV)

MPV Enrollment Workflow:
  - By default, MPV connects in STANDBY mode (not yet enrolled in synced play/pause)
    so you can pause/play the Twitch/YouTube VOD + Discord chat during the pre-movie
    intro without unpausing MPV.
  - When the movie countdown hits "PLAY", press Alt+p in MPV (via watchalong-sync.lua):
    MPV starts playing immediately AND enrolls itself into synced play/pause with
    Discord + Twitch/YouTube.
  - Press Alt+s in MPV anytime to detach/re-attach MPV from synced play/pause.

Usage:
    python3 sync/watchalong_sync.py
    python3 sync/watchalong_sync.py --port 47821 --mpv-socket /tmp/watchalong-sync-1000/mpv.sock
    python3 sync/watchalong_sync.py --mpv-auto-join
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import ctypes
import functools
import hashlib
import json
import math
import os
import re
import secrets
import signal
import socket
import stat
import struct
import sys
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Optional
from urllib.parse import parse_qs, urlparse

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 47821
MAX_WS_PAYLOAD = 65536
MAX_HTTP_POLLERS = 64
MAX_CLIENT_ID_LEN = 64
ECHO_SUPPRESS_SEC = 0.65
WS_SEND_TIMEOUT_SEC = 2.0
POLLER_TTL_SEC = 40.0

ALLOWED_REMOTE_ORIGINS = frozenset({
    "https://discord.com",
    "https://ptb.discord.com",
    "https://canary.discord.com",
    "https://www.twitch.tv",
    "https://twitch.tv",
    "https://m.twitch.tv",
    "https://www.youtube.com",
    "https://youtube.com",
    "https://m.youtube.com",
})

ALLOWED_CLIENT_KINDS = frozenset({"discord", "twitch", "youtube", "dashboard", "unknown"})
SAFE_TOKEN_RE = re.compile(r"[^a-zA-Z0-9_.-]")


def default_mpv_socket_path() -> str:
    if sys.platform == "win32":
        user = sanitize_token(os.environ.get("USERNAME", ""), fallback="", max_len=32)
        return rf"\\.\pipe\watchalong-mpv-{user}" if user else r"\\.\pipe\watchalong-mpv"
    uid = os.getuid() if hasattr(os, "getuid") else 0
    return f"/tmp/watchalong-sync-{uid}/mpv.sock"


def normalize_windows_pipe_path(path: str) -> str:
    """Normalize MPV Windows IPC path to local \\\\.\\pipe\\... and reject remote UNC pipes."""
    raw = str(path or "").strip().replace("/", "\\")
    if not raw:
        raise ValueError("Empty Windows named pipe path")
    lower = raw.lower()
    if lower.startswith("\\\\.\\pipe\\"):
        name = raw[9:]
        if not name:
            raise ValueError(f"Missing pipe name in {raw}")
        return "\\\\.\\pipe\\" + name
    if raw.startswith("\\\\"):
        raise PermissionError(f"Refusing remote UNC named pipe path: {raw}")
    name = raw.lstrip("\\")
    if not name:
        raise ValueError(f"Invalid pipe path: {raw}")
    return "\\\\.\\pipe\\" + name


def now_hms() -> str:
    return time.strftime("%H:%M:%S")


def log(msg: str) -> None:
    line = f"[{now_hms()}] [WatchalongSync] {msg}"
    try:
        print(line, flush=True)
    except UnicodeEncodeError:
        enc = getattr(sys.stdout, "encoding", None) or "utf-8"
        safe = line.encode(enc, errors="replace").decode(enc, errors="replace")
        print(safe, flush=True)


def sanitize_token(value: Any, fallback: str = "unknown", max_len: int = 32) -> str:
    cleaned = SAFE_TOKEN_RE.sub("", str(value or ""))[:max_len]
    return cleaned or fallback


def sanitize_kind(value: Any) -> str:
    k = sanitize_token(value, fallback="unknown", max_len=16).lower()
    return k if k in ALLOWED_CLIENT_KINDS else "unknown"


def allowed_local_origins(host: str, port: int) -> frozenset[str]:
    hosts = {"127.0.0.1", "localhost"}
    if host and host not in ("0.0.0.0", "::"):
        hosts.add(host.lower())
    out: set[str] = set()
    for h in hosts:
        out.add(f"http://{h}:{port}")
        if port == 80:
            out.add(f"http://{h}")
    return frozenset(out)


def allowed_host_headers(host: str, port: int) -> frozenset[str]:
    hosts = {"127.0.0.1", "localhost"}
    if host and host not in ("0.0.0.0", "::"):
        hosts.add(host.lower())
    out: set[str] = set()
    for h in hosts:
        out.add(f"{h}:{port}")
        if port == 80:
            out.add(h)
    return frozenset(out)


def validate_origin(origin: Optional[str], local_origins: frozenset[str]) -> Optional[str]:
    """Return canonical validated Origin string if allowed, None if absent, or raise ValueError if disallowed."""
    if origin is None:
        return None
    if any(ch in origin for ch in ("\r", "\n", "\x00", " ", "\t")):
        raise ValueError("invalid_origin_chars")
    parsed = urlparse(origin)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("invalid_origin_format")
    if parsed.path or parsed.params or parsed.query or parsed.fragment or parsed.username or parsed.password:
        raise ValueError("invalid_origin_components")
    canonical = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
    if canonical in ALLOWED_REMOTE_ORIGINS or canonical in local_origins:
        return canonical
    raise ValueError("origin_not_allowed")


def make_ws_frame(payload: bytes, opcode: int = 0x1) -> bytes:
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


class WebSocketProtocolError(Exception):
    def __init__(self, code: int, reason: str) -> None:
        super().__init__(reason)
        self.code = code
        self.reason = reason


async def read_single_ws_frame(reader: asyncio.StreamReader) -> tuple[bool, int, bytes]:
    """Read a single RFC 6455 frame from a client. Returns (fin, opcode, payload)."""
    hdr = await reader.readexactly(2)
    b1, b2 = hdr[0], hdr[1]
    fin = (b1 & 0x80) != 0
    rsv = b1 & 0x70
    opcode = b1 & 0x0F
    masked = (b2 & 0x80) != 0
    length = b2 & 0x7F

    if rsv != 0:
        raise WebSocketProtocolError(1002, "non-zero RSV bits")
    if not masked:
        raise WebSocketProtocolError(1002, "client frame must be masked")
    if opcode >= 0x8:
        if not fin:
            raise WebSocketProtocolError(1002, "fragmented control frame")
        if length > 125:
            raise WebSocketProtocolError(1002, "control frame payload > 125 bytes")

    if length == 126:
        (length,) = struct.unpack("!H", await reader.readexactly(2))
    elif length == 127:
        (length,) = struct.unpack("!Q", await reader.readexactly(8))

    if length > MAX_WS_PAYLOAD:
        raise WebSocketProtocolError(1009, f"frame too large: {length}")

    mask_key = await reader.readexactly(4)
    data = await reader.readexactly(length) if length else b""
    if data:
        data = bytes(b ^ mask_key[i & 3] for i, b in enumerate(data))
    return fin, opcode, data


@dataclass
class WSClient:
    client_id: str
    kind: str  # "discord", "twitch", "youtube", "dashboard", "unknown"
    writer: asyncio.StreamWriter
    connected_at: float = field(default_factory=time.time)
    write_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    closed: bool = False

    async def send_frame(self, payload: bytes, opcode: int = 0x1) -> bool:
        if self.closed:
            return False
        async with self.write_lock:
            if self.closed:
                return False
            try:
                self.writer.write(make_ws_frame(payload, opcode))
                await asyncio.wait_for(self.writer.drain(), timeout=WS_SEND_TIMEOUT_SEC)
                return True
            except Exception:
                self.closed = True
                try:
                    self.writer.close()
                except Exception:
                    pass
                return False

    async def send_json(self, obj: dict[str, Any]) -> bool:
        payload = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        return await self.send_frame(payload, 0x1)

    async def close_gracefully(self, code: Optional[int] = None) -> None:
        if not self.closed:
            payload = struct.pack("!H", code) if code is not None else b""
            try:
                async with self.write_lock:
                    if not self.closed:
                        self.closed = True
                        self.writer.write(make_ws_frame(payload, 0x8))
                        await asyncio.wait_for(self.writer.drain(), timeout=0.5)
            except Exception:
                self.closed = True
        try:
            self.writer.close()
        except Exception:
            pass


def verify_unix_socket_security(socket_path: str) -> None:
    """Verify socket exists, is a Unix socket owned by current UID, and parent dir is safe."""
    st = os.lstat(socket_path)
    if not stat.S_ISSOCK(st.st_mode):
        raise OSError(f"Not a Unix socket: {socket_path}")
    my_uid = os.getuid()
    if st.st_uid != my_uid:
        raise PermissionError(f"Refusing to connect to socket owned by uid {st.st_uid} (expected {my_uid})")
    parent = os.path.dirname(os.path.abspath(socket_path))
    pst = os.lstat(parent)
    is_sticky = bool(pst.st_mode & stat.S_ISVTX)
    is_world_writable = bool(pst.st_mode & stat.S_IWOTH)
    if is_world_writable and not is_sticky:
        raise PermissionError(f"Refusing socket in non-sticky world-writable dir: {parent}")


def verify_peer_credentials(writer: asyncio.StreamWriter) -> None:
    """On Linux, verify SO_PEERCRED UID matches current user."""
    if not hasattr(socket, "SO_PEERCRED") or not hasattr(os, "getuid"):
        return
    sock = writer.get_extra_info("socket")
    if sock is None:
        return
    try:
        creds = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        _pid, peer_uid, _gid = struct.unpack("3i", creds)
        if peer_uid != os.getuid():
            raise PermissionError(f"MPV IPC peer uid {peer_uid} != current uid {os.getuid()}")
    except OSError:
        pass


class UnixMpvConnection:
    """Async line-oriented transport over a Unix domain socket."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.reader = reader
        self.writer = writer
        self._write_lock = asyncio.Lock()

    async def readline(self) -> bytes:
        return await self.reader.readline()

    async def write_bytes(self, data: bytes, timeout: float = WS_SEND_TIMEOUT_SEC) -> bool:
        async with self._write_lock:
            try:
                self.writer.write(data)
                await asyncio.wait_for(self.writer.drain(), timeout=timeout)
                return True
            except Exception:
                return False

    def close(self) -> None:
        try:
            self.writer.close()
        except Exception:
            pass

    async def wait_closed(self) -> None:
        try:
            await self.writer.wait_closed()
        except Exception:
            pass


# Win32 Named Pipe Overlapped I/O constants (zero-dependency Windows MPV IPC)
_WIN_GENERIC_READ = 0x80000000
_WIN_GENERIC_WRITE = 0x40000000
_WIN_OPEN_EXISTING = 3
_WIN_FILE_FLAG_OVERLAPPED = 0x40000000
_WIN_SECURITY_SQOS_PRESENT = 0x00100000
_WIN_SECURITY_ANONYMOUS = 0x00000000
_WIN_FILE_TYPE_PIPE = 3
_WIN_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
_WIN_ERROR_FILE_NOT_FOUND = 2
_WIN_ERROR_ACCESS_DENIED = 5
_WIN_ERROR_PIPE_BUSY = 231
_WIN_ERROR_PIPE_NOT_CONNECTED = 233
_WIN_ERROR_IO_PENDING = 997
_WIN_WAIT_OBJECT_0 = 0
_WIN_INFINITE = 0xFFFFFFFF
_MAX_MPV_LINE_BYTES = 1024 * 1024


class _WinOverlapped(ctypes.Structure):
    _fields_ = [
        ("Internal", ctypes.c_size_t),
        ("InternalHigh", ctypes.c_size_t),
        ("Offset", ctypes.c_uint32),
        ("OffsetHigh", ctypes.c_uint32),
        ("hEvent", ctypes.c_void_p),
    ]


@functools.lru_cache(maxsize=1)
def _load_win_kernel32() -> Any:
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    HANDLE = ctypes.c_void_p
    DWORD = ctypes.c_uint32
    BOOL = ctypes.c_int

    k32.CreateFileW.argtypes = [ctypes.c_wchar_p, DWORD, DWORD, ctypes.c_void_p, DWORD, DWORD, HANDLE]
    k32.CreateFileW.restype = HANDLE
    k32.WaitNamedPipeW.argtypes = [ctypes.c_wchar_p, DWORD]
    k32.WaitNamedPipeW.restype = BOOL
    k32.GetFileType.argtypes = [HANDLE]
    k32.GetFileType.restype = DWORD
    k32.CreateEventW.argtypes = [ctypes.c_void_p, BOOL, BOOL, ctypes.c_wchar_p]
    k32.CreateEventW.restype = HANDLE
    k32.SetEvent.argtypes = [HANDLE]
    k32.SetEvent.restype = BOOL
    k32.ResetEvent.argtypes = [HANDLE]
    k32.ResetEvent.restype = BOOL
    k32.CloseHandle.argtypes = [HANDLE]
    k32.CloseHandle.restype = BOOL
    k32.CancelIoEx.argtypes = [HANDLE, ctypes.c_void_p]
    k32.CancelIoEx.restype = BOOL
    k32.ReadFile.argtypes = [HANDLE, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.c_void_p]
    k32.ReadFile.restype = BOOL
    k32.WriteFile.argtypes = [HANDLE, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.c_void_p]
    k32.WriteFile.restype = BOOL
    k32.GetOverlappedResult.argtypes = [HANDLE, ctypes.c_void_p, ctypes.POINTER(DWORD), BOOL]
    k32.GetOverlappedResult.restype = BOOL
    k32.WaitForMultipleObjects.argtypes = [DWORD, ctypes.POINTER(HANDLE), BOOL, DWORD]
    k32.WaitForMultipleObjects.restype = DWORD
    return k32


class WinNamedPipeMpvConnection:
    """Full-duplex async Win32 Named Pipe transport using overlapped I/O (zero dependencies)."""

    def __init__(
        self,
        pipe_handle: int,
        k32: Any,
        get_last_error_fn: Any = None,
    ) -> None:
        self._k32 = k32
        self._get_last_error = get_last_error_fn or ctypes.get_last_error
        self._handle = pipe_handle
        self._read_event = k32.CreateEventW(None, 1, 0, None)
        self._write_event = k32.CreateEventW(None, 1, 0, None)
        self._close_event = k32.CreateEventW(None, 1, 0, None)
        if not self._read_event or not self._write_event or not self._close_event:
            for h in (self._read_event, self._write_event, self._close_event, self._handle):
                if h and h != _WIN_INVALID_HANDLE_VALUE:
                    k32.CloseHandle(h)
            raise OSError("Failed to create Win32 overlapped I/O events")

        self._buf = bytearray()
        self._write_lock = asyncio.Lock()
        self._read_io_lock = threading.Lock()
        self._write_io_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._closed = False
        self._handles_closed = False
        self._active_ops = 0

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    @classmethod
    def connect(
        cls,
        pipe_path: str,
        k32: Any = None,
        get_last_error_fn: Any = None,
    ) -> "WinNamedPipeMpvConnection":
        norm_path = normalize_windows_pipe_path(pipe_path)
        api = k32 or _load_win_kernel32()
        err_fn = get_last_error_fn or ctypes.get_last_error
        flags = _WIN_FILE_FLAG_OVERLAPPED | _WIN_SECURITY_SQOS_PRESENT | _WIN_SECURITY_ANONYMOUS

        handle = api.CreateFileW(
            norm_path,
            _WIN_GENERIC_READ | _WIN_GENERIC_WRITE,
            0,
            None,
            _WIN_OPEN_EXISTING,
            flags,
            None,
        )
        if (not handle or handle == _WIN_INVALID_HANDLE_VALUE) and err_fn() == _WIN_ERROR_PIPE_BUSY:
            if api.WaitNamedPipeW(norm_path, 500):
                handle = api.CreateFileW(
                    norm_path,
                    _WIN_GENERIC_READ | _WIN_GENERIC_WRITE,
                    0,
                    None,
                    _WIN_OPEN_EXISTING,
                    flags,
                    None,
                )

        if not handle or handle == _WIN_INVALID_HANDLE_VALUE:
            err = err_fn()
            if err == _WIN_ERROR_FILE_NOT_FOUND:
                raise FileNotFoundError(f"MPV named pipe not found: {norm_path}")
            if err == _WIN_ERROR_ACCESS_DENIED:
                raise PermissionError(
                    f"Access denied opening MPV named pipe {norm_path} "
                    "(Win32 error 5; check if MPV is running as Administrator or another user)"
                )
            if err in (_WIN_ERROR_PIPE_BUSY, _WIN_ERROR_PIPE_NOT_CONNECTED):
                raise ConnectionRefusedError(f"MPV named pipe busy/unavailable (err={err}): {norm_path}")
            raise OSError(f"CreateFileW failed for {norm_path} (Win32 error {err})")

        if api.GetFileType(handle) != _WIN_FILE_TYPE_PIPE:
            api.CloseHandle(handle)
            raise OSError(f"Target path is not a Win32 named pipe: {norm_path}")

        return cls(handle, api, get_last_error_fn=err_fn)

    def _close_handles_locked(self) -> None:
        if self._handles_closed:
            return
        self._handles_closed = True
        for h in (self._handle, self._read_event, self._write_event, self._close_event):
            if h and h != _WIN_INVALID_HANDLE_VALUE:
                try:
                    self._k32.CloseHandle(h)
                except Exception:
                    pass

    def _enter_io(self) -> bool:
        with self._state_lock:
            if self._closed or self._handles_closed:
                return False
            self._active_ops += 1
            return True

    def _leave_io(self) -> None:
        with self._state_lock:
            self._active_ops = max(0, self._active_ops - 1)
            if self._closed and self._active_ops == 0:
                self._close_handles_locked()

    def _read_chunk_blocking(self) -> bytes:
        with self._read_io_lock:
            if not self._enter_io():
                return b""
            try:
                self._k32.ResetEvent(self._read_event)
                ov = _WinOverlapped()
                ov.hEvent = self._read_event
                buf = ctypes.create_string_buffer(4096)
                nread = ctypes.c_uint32(0)

                ok = self._k32.ReadFile(self._handle, buf, 4096, None, ctypes.byref(ov))
                if ok:
                    if not self._k32.GetOverlappedResult(self._handle, ctypes.byref(ov), ctypes.byref(nread), 0):
                        return b""
                else:
                    err = self._get_last_error()
                    if err != _WIN_ERROR_IO_PENDING:
                        return b""
                    wait_handles = (ctypes.c_void_p * 2)(self._read_event, self._close_event)
                    wait_res = self._k32.WaitForMultipleObjects(2, wait_handles, 0, _WIN_INFINITE)
                    if wait_res != _WIN_WAIT_OBJECT_0:
                        self._k32.CancelIoEx(self._handle, ctypes.byref(ov))
                        self._k32.GetOverlappedResult(self._handle, ctypes.byref(ov), ctypes.byref(nread), 1)
                        return b""
                    if not self._k32.GetOverlappedResult(self._handle, ctypes.byref(ov), ctypes.byref(nread), 1):
                        return b""
                return buf.raw[: nread.value]
            finally:
                self._leave_io()

    def _write_all_blocking(self, data: bytes, timeout_ms: int) -> bool:
        with self._write_io_lock:
            if not self._enter_io():
                return False
            partial_failure = False
            try:
                offset = 0
                total = len(data)
                deadline = time.monotonic() + (timeout_ms / 1000.0)
                while offset < total:
                    if self._closed:
                        partial_failure = offset > 0
                        return False
                    rem_ms = int((deadline - time.monotonic()) * 1000)
                    if rem_ms <= 0:
                        partial_failure = offset > 0
                        return False

                    self._k32.ResetEvent(self._write_event)
                    ov = _WinOverlapped()
                    ov.hEvent = self._write_event
                    chunk = data[offset:]
                    cbuf = ctypes.create_string_buffer(chunk, len(chunk))
                    nwritten = ctypes.c_uint32(0)

                    ok = self._k32.WriteFile(self._handle, cbuf, len(chunk), None, ctypes.byref(ov))
                    if ok:
                        if not self._k32.GetOverlappedResult(self._handle, ctypes.byref(ov), ctypes.byref(nwritten), 0):
                            partial_failure = offset > 0
                            return False
                    else:
                        err = self._get_last_error()
                        if err != _WIN_ERROR_IO_PENDING:
                            partial_failure = offset > 0
                            return False
                        wait_handles = (ctypes.c_void_p * 2)(self._write_event, self._close_event)
                        wait_res = self._k32.WaitForMultipleObjects(2, wait_handles, 0, rem_ms)
                        if wait_res != _WIN_WAIT_OBJECT_0:
                            self._k32.CancelIoEx(self._handle, ctypes.byref(ov))
                            completed = self._k32.GetOverlappedResult(
                                self._handle, ctypes.byref(ov), ctypes.byref(nwritten), 1
                            )
                            if not (completed and nwritten.value > 0 and not self._closed):
                                partial_failure = offset > 0
                                return False
                        else:
                            if not self._k32.GetOverlappedResult(
                                self._handle, ctypes.byref(ov), ctypes.byref(nwritten), 1
                            ):
                                partial_failure = offset > 0
                                return False

                    if nwritten.value == 0:
                        partial_failure = offset > 0
                        return False
                    offset += nwritten.value
                return True
            finally:
                self._leave_io()
                if partial_failure:
                    # Avoid leaving a truncated JSON line on the pipe
                    self.close()

    async def readline(self) -> bytes:
        while True:
            idx = self._buf.find(b"\n")
            if idx != -1:
                line = bytes(self._buf[: idx + 1])
                del self._buf[: idx + 1]
                return line
            if len(self._buf) > _MAX_MPV_LINE_BYTES:
                self._buf.clear()
                return b""
            chunk = await asyncio.to_thread(self._read_chunk_blocking)
            if not chunk:
                if self._buf:
                    rem = bytes(self._buf)
                    self._buf.clear()
                    return rem
                return b""
            self._buf.extend(chunk)

    async def write_bytes(self, data: bytes, timeout: float = WS_SEND_TIMEOUT_SEC) -> bool:
        timeout_ms = max(100, int(timeout * 1000))
        async with self._write_lock:
            return await asyncio.to_thread(self._write_all_blocking, data, timeout_ms)

    def close(self) -> None:
        with self._state_lock:
            if self._closed:
                return
            self._closed = True
            if not self._handles_closed:
                try:
                    self._k32.SetEvent(self._close_event)
                except Exception:
                    pass
                try:
                    self._k32.CancelIoEx(self._handle, None)
                except Exception:
                    pass
                if self._active_ops == 0:
                    self._close_handles_locked()

    async def wait_closed(self) -> None:
        self.close()
        for _ in range(40):
            with self._state_lock:
                if self._handles_closed or self._active_ops == 0:
                    self._close_handles_locked()
                    return
            await asyncio.sleep(0.05)


class MpvIpcClient:
    """Persistent async client for MPV's JSON IPC (Unix domain sockets + Windows Named Pipes)."""

    def __init__(
        self,
        hub: "SyncHub",
        socket_path: str,
        show_osd: bool = True,
        auto_join: bool = False,
    ) -> None:
        self.hub = hub
        self.socket_path = socket_path
        self.show_osd = show_osd
        self.auto_join = auto_join

        self.conn: Optional[Any] = None
        self.connected = False
        self.enrolled = auto_join
        self.idle_active = True
        self.current_paused: Optional[bool] = None

        self._initial_pause_seen = False
        self._expected_pause: Optional[bool] = None
        self._suppress_until: float = 0.0
        self._req_id = 100
        self._join_play_initialized = False
        self._last_join_play_seq: int = 0
        self._toggle_initialized = False
        self._last_toggle_seq: int = 0
        self._stop_event = asyncio.Event()

    def _clear_suppression(self) -> None:
        self._expected_pause = None
        self._suppress_until = 0.0

    def _ensure_default_socket_dir(self) -> None:
        if sys.platform == "win32":
            return
        default_dir = os.path.dirname(default_mpv_socket_path())
        target_dir = os.path.dirname(os.path.abspath(self.socket_path))
        if target_dir == default_dir and not os.path.exists(target_dir):
            try:
                os.makedirs(target_dir, mode=0o700, exist_ok=True)
                os.chmod(target_dir, 0o700)
            except OSError:
                pass

    async def _connect_transport(self) -> Any:
        if sys.platform == "win32":
            loop = asyncio.get_running_loop()
            fut = loop.run_in_executor(None, WinNamedPipeMpvConnection.connect, self.socket_path)
            try:
                return await fut
            except BaseException:
                def _cleanup_orphaned(done_fut: asyncio.Future[Any]) -> None:
                    try:
                        conn = done_fut.result()
                        if conn is not None:
                            conn.close()
                    except Exception:
                        pass

                fut.add_done_callback(_cleanup_orphaned)
                raise
        verify_unix_socket_security(self.socket_path)
        reader, writer = await asyncio.open_unix_connection(self.socket_path)
        verify_peer_credentials(writer)
        return UnixMpvConnection(reader, writer)

    async def run(self) -> None:
        is_windows = sys.platform == "win32"
        if not is_windows and not hasattr(asyncio, "open_unix_connection"):
            log("MPV IPC is not available on this platform; running browser-only sync mode.")
            await self._stop_event.wait()
            return

        self._ensure_default_socket_dir()
        was_waiting_logged = False
        while not self._stop_event.is_set():
            if not is_windows and not os.path.exists(self.socket_path):
                if not was_waiting_logged:
                    log(f"Waiting for MPV IPC socket at {self.socket_path}...")
                    was_waiting_logged = True
                try:
                    await asyncio.wait_for(self._stop_event.wait(), timeout=1.0)
                except asyncio.TimeoutError:
                    pass
                continue

            try:
                self.conn = await self._connect_transport()

                was_waiting_logged = False
                self.connected = True
                self.enrolled = self.auto_join
                self.idle_active = True
                self.current_paused = None
                self._initial_pause_seen = False
                self._clear_suppression()
                self._join_play_initialized = False
                self._last_join_play_seq = 0
                self._toggle_initialized = False
                self._last_toggle_seq = 0

                # Register idle-active and hotkey properties BEFORE pause so MPV drains them first
                await self._send_cmd(["observe_property", 1, "idle-active"])
                await self._send_cmd(["observe_property", 2, "user-data/watchalong-join-play-seq"])
                await self._send_cmd(["observe_property", 3, "user-data/watchalong-toggle-seq"])
                await self._send_cmd(["observe_property", 4, "pause"])
                await self._sync_lua_user_data()

                mode_note = "SYNCED (auto-join)" if self.enrolled else "STANDBY (press Alt+p in MPV to play & join sync)"
                log(f"Connected to MPV IPC ({self.socket_path}) - {mode_note}")
                await self.hub.on_clients_changed()

                await self._read_loop()
            except PermissionError as exc:
                if not was_waiting_logged:
                    log(f"Security/permission check rejected MPV IPC: {exc}")
                    was_waiting_logged = True
            except (ConnectionRefusedError, FileNotFoundError):
                if not was_waiting_logged:
                    log(f"Waiting for active MPV instance on {self.socket_path}...")
                    was_waiting_logged = True
            except OSError as exc:
                if not was_waiting_logged:
                    log(f"MPV IPC OS error ({self.socket_path}): {exc}")
                    was_waiting_logged = True
            except asyncio.CancelledError:
                break
            except Exception as exc:
                log(f"MPV IPC error: {exc}")
            finally:
                was_connected = self.connected
                if was_connected:
                    log("Disconnected from MPV IPC")
                self.connected = False
                self.enrolled = self.auto_join
                self.idle_active = True
                self.current_paused = None
                self._clear_suppression()
                if self.conn is not None:
                    try:
                        self.conn.close()
                        await asyncio.shield(self.conn.wait_closed())
                    except BaseException:
                        pass
                self.conn = None
                if was_connected and not self._stop_event.is_set() and not self.hub.shutting_down:
                    await self.hub.on_clients_changed()

            if not self._stop_event.is_set():
                try:
                    await asyncio.wait_for(self._stop_event.wait(), timeout=1.0)
                except asyncio.TimeoutError:
                    pass

    async def stop(self) -> None:
        # Send user-data reset commands BEFORE setting _stop_event so _read_loop doesn't close conn mid-flush
        if self.connected and self.conn is not None:
            try:
                await self._send_cmd(["set_property", "user-data/watchalong-hub-connected", False], timeout=0.4)
                await self._send_cmd(["set_property", "user-data/watchalong-enrolled", False], timeout=0.4)
            except Exception:
                pass
        self._stop_event.set()
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:
                pass

    async def _send_cmd(self, command: list[Any], timeout: float = WS_SEND_TIMEOUT_SEC) -> bool:
        if not self.connected or self.conn is None:
            return False
        self._req_id += 1
        msg = json.dumps({"command": command, "request_id": self._req_id}, separators=(",", ":")) + "\n"
        try:
            return await self.conn.write_bytes(msg.encode("utf-8"), timeout=timeout)
        except Exception:
            return False

    async def _sync_lua_user_data(self) -> None:
        await self._send_cmd(["set_property", "user-data/watchalong-hub-connected", True])
        await self._send_cmd(["set_property", "user-data/watchalong-enrolled", bool(self.enrolled)])

    async def show_osd_text(self, text: str, duration_ms: int = 1600) -> None:
        if self.connected and self.show_osd:
            await self._send_cmd(["show-text", text, duration_ms])

    async def set_paused(self, paused: bool, origin: str, force: bool = False) -> None:
        if not self.connected or self.idle_active:
            return
        if not self.enrolled and not force:
            return
        target = bool(paused)
        if self.current_paused is target:
            return
        self._expected_pause = target
        self._suppress_until = time.monotonic() + ECHO_SUPPRESS_SEC
        ok = await self._send_cmd(["set_property", "pause", target])
        if ok:
            self.current_paused = target
            label = "Paused" if target else "Playing"
            await self.show_osd_text(f"Watchalong Sync: {label} (from {origin})", 1500)
        else:
            self._clear_suppression()

    async def set_enrolled(self, enrolled: bool, play_now: bool = False, origin: str = "mpv") -> None:
        if not self.connected:
            return
        enrolled = bool(enrolled)
        origin = sanitize_token(origin, fallback="mpv")

        if enrolled and play_now:
            if self.idle_active:
                await self.show_osd_text("Watchalong: Load a video in MPV first", 1800)
                return

            self.enrolled = True
            await self._sync_lua_user_data()

            # Arm echo suppression only if we expect a pause->false event
            if self.current_paused is not False:
                self._expected_pause = False
                self._suppress_until = time.monotonic() + ECHO_SUPPRESS_SEC
                ok = await self._send_cmd(["set_property", "pause", False])
                if ok:
                    self.current_paused = False
                else:
                    self._clear_suppression()

            msg = f"MPV PLAY & JOINED SYNC (via {origin})"
            log(msg)
            self.hub._record_log(msg)

            force_broadcast = origin == "dashboard"
            if self.hub.sync_enabled or force_broadcast:
                await self.show_osd_text("Watchalong: Playing & Synced", 1800)
            else:
                await self.show_osd_text("Watchalong: Playing (MPV joined - Global Sync is OFF)", 2200)

            await self.hub.on_clients_changed()
            await self.hub.handle_pause_change(
                paused=False,
                origin=origin if origin == "dashboard" else "mpv",
                force=force_broadcast,
                skip_mpv=True,
            )
            # Refresh suppression window if a pause->false event is still queued in socket buffer
            if self._expected_pause is False:
                self._suppress_until = time.monotonic() + ECHO_SUPPRESS_SEC
            return

        changed = self.enrolled != enrolled
        self.enrolled = enrolled
        if changed:
            await self._sync_lua_user_data()
            status = "JOINED" if enrolled else "DETACHED (standby)"
            msg = f"MPV sync {status} (via {origin})"
            log(msg)
            self.hub._record_log(msg)
            await self.show_osd_text(f"Watchalong MPV Sync: {'ON' if enrolled else 'OFF (standby)'}", 1800)
            await self.hub.on_clients_changed()

    async def notify_sync_enabled(self, enabled: bool) -> None:
        status = "ON" if enabled else "OFF"
        await self.show_osd_text(f"Watchalong Global Sync: {status}", 1800)

    async def _read_loop(self) -> None:
        assert self.conn is not None
        while not self._stop_event.is_set():
            line = await self.conn.readline()
            if not line:
                break
            try:
                msg = json.loads(line.decode("utf-8", errors="replace"))
            except json.JSONDecodeError:
                continue

            if not isinstance(msg, dict) or msg.get("event") != "property-change":
                continue

            name = msg.get("name")
            data = msg.get("data")

            if name == "idle-active":
                self.idle_active = bool(data)
            elif name == "user-data/watchalong-join-play-seq":
                seq_val = int(data) if isinstance(data, (int, float)) and math.isfinite(data) else 0
                if not self._join_play_initialized:
                    self._join_play_initialized = True
                    self._last_join_play_seq = seq_val
                elif seq_val != self._last_join_play_seq:
                    self._last_join_play_seq = seq_val
                    await self.set_enrolled(True, play_now=True, origin="mpv-hotkey")
            elif name == "user-data/watchalong-toggle-seq":
                seq_val = int(data) if isinstance(data, (int, float)) and math.isfinite(data) else 0
                if not self._toggle_initialized:
                    self._toggle_initialized = True
                    self._last_toggle_seq = seq_val
                elif seq_val != self._last_toggle_seq:
                    self._last_toggle_seq = seq_val
                    await self.set_enrolled(not self.enrolled, play_now=False, origin="mpv-hotkey")
            elif name == "pause":
                if not isinstance(data, bool):
                    continue
                self.current_paused = data
                if not self._initial_pause_seen:
                    self._initial_pause_seen = True
                    continue
                if self.idle_active or not self.enrolled:
                    continue
                if time.monotonic() < self._suppress_until and data == self._expected_pause:
                    # Consume suppression on the first matching echo so rapid subsequent user toggles pass
                    self._clear_suppression()
                    continue
                self._clear_suppression()
                await self.hub.handle_pause_change(paused=data, origin="mpv", skip_mpv=True)


class SyncHub:
    """Central play/pause state coordinator for Discord, Twitch VOD, YouTube, and MPV."""

    def __init__(
        self,
        mpv_socket: str,
        show_osd: bool = True,
        start_sync_enabled: bool = True,
        mpv_auto_join: bool = False,
    ) -> None:
        self.hub_id: str = secrets.token_hex(8)
        self.shutting_down: bool = False
        self.seq: int = 0
        self.action_seq: int = 0
        self.paused: Optional[bool] = None
        self.sync_enabled: bool = start_sync_enabled
        self.action_origin: str = "hub"
        self.action_forced: bool = False
        self.origin_client_id: Optional[str] = None
        self.updated_at: float = time.time()
        self.action_updated_at: Optional[float] = None

        self.ws_clients: dict[str, WSClient] = {}
        self.http_pollers: dict[str, tuple[str, float]] = {}  # id -> (kind, last_seen)
        self.poll_waiters: list[asyncio.Event] = []
        self.event_log: list[dict[str, Any]] = []
        self._client_counter = 0

        self.mpv = MpvIpcClient(
            self,
            mpv_socket,
            show_osd=show_osd,
            auto_join=mpv_auto_join,
        )

    def next_client_id(self, kind: str) -> str:
        self._client_counter += 1
        return f"{kind}-{self._client_counter}"

    def prune_stale_pollers(self) -> bool:
        cutoff = time.time() - POLLER_TTL_SEC
        stale = [cid for cid, (_, ts) in self.http_pollers.items() if ts < cutoff]
        for cid in stale:
            self.http_pollers.pop(cid, None)
        return bool(stale)

    async def poller_reaper_loop(self) -> None:
        while not self.shutting_down:
            try:
                await asyncio.sleep(10.0)
            except asyncio.CancelledError:
                break
            if self.shutting_down:
                break
            if self.prune_stale_pollers():
                await self.on_clients_changed()

    def client_counts(self) -> dict[str, int]:
        self.prune_stale_pollers()
        counts = {
            "discord": 0,
            "twitch": 0,
            "youtube": 0,
            "mpv": 1 if self.mpv.connected else 0,
            "dashboard": 0,
        }
        seen_ids: set[str] = set()
        for cid, c in self.ws_clients.items():
            seen_ids.add(cid)
            if c.kind in counts:
                counts[c.kind] += 1
        for cid, (kind, _) in self.http_pollers.items():
            if cid in seen_ids:
                continue
            if kind in counts:
                counts[kind] += 1
        return counts

    def snapshot(
        self,
        event_type: str = "state",
        broadcast_action: bool = False,
        client_id: Optional[str] = None,
    ) -> dict[str, Any]:
        snap: dict[str, Any] = {
            "type": event_type,
            "hubId": self.hub_id,
            "seq": self.seq,
            "actionSeq": self.action_seq,
            "paused": self.paused,
            "syncEnabled": self.sync_enabled,
            "mpvConnected": self.mpv.connected,
            "mpvEnrolled": self.mpv.enrolled,
            "origin": self.action_origin,
            "forced": self.action_forced if broadcast_action else False,
            "originClientId": self.origin_client_id,
            "apply": broadcast_action,
            "updatedAt": self.updated_at,
            "actionUpdatedAt": self.action_updated_at,
            "clients": self.client_counts(),
        }
        if client_id is not None:
            snap["clientId"] = client_id
        return snap

    def _record_log(self, summary: str) -> None:
        self.event_log.append({"time": now_hms(), "msg": summary})
        if len(self.event_log) > 80:
            self.event_log = self.event_log[-80:]

    def wake_pollers(self) -> None:
        for ev in list(self.poll_waiters):
            ev.set()

    async def broadcast(self, payload: dict[str, Any], exclude_client_id: Optional[str] = None) -> None:
        self.wake_pollers()
        targets = [
            (cid, client)
            for cid, client in list(self.ws_clients.items())
            if not (exclude_client_id and cid == exclude_client_id)
        ]
        if not targets:
            return

        results = await asyncio.gather(
            *(client.send_json(payload) for _, client in targets),
            return_exceptions=True,
        )
        for (cid, client), res in zip(targets, results):
            if res is not True:
                self.ws_clients.pop(cid, None)
                try:
                    client.writer.close()
                except Exception:
                    pass

    async def close_all_clients(self) -> None:
        self.shutting_down = True
        self.wake_pollers()
        clients = list(self.ws_clients.values())
        self.ws_clients.clear()
        if clients:
            await asyncio.gather(*(c.close_gracefully(1001) for c in clients), return_exceptions=True)

    async def on_clients_changed(self, exclude_client_id: Optional[str] = None) -> None:
        if self.shutting_down:
            return
        self.seq += 1
        self.updated_at = time.time()
        await self.broadcast(
            self.snapshot(event_type="clients", broadcast_action=False),
            exclude_client_id=exclude_client_id,
        )

    async def set_sync_enabled(self, enabled: bool, origin: str = "hub") -> None:
        enabled = bool(enabled)
        if self.sync_enabled == enabled:
            return
        origin = sanitize_token(origin, fallback="hub")
        self.sync_enabled = enabled
        self.seq += 1
        self.updated_at = time.time()
        status = "ENABLED" if enabled else "DISABLED"
        msg = f"Global Sync {status} (by {origin})"
        log(msg)
        self._record_log(msg)
        await asyncio.gather(
            self.mpv.notify_sync_enabled(enabled),
            self.broadcast(self.snapshot(event_type="sync", broadcast_action=False)),
            return_exceptions=True,
        )

    async def handle_pause_change(
        self,
        paused: bool,
        origin: str,
        exclude_client_id: Optional[str] = None,
        force: bool = False,
        skip_mpv: bool = False,
    ) -> None:
        paused = bool(paused)
        origin = sanitize_token(origin, fallback="unknown")
        if not self.sync_enabled and not force:
            log(f"Ignored {'pause' if paused else 'play'} from {origin} (sync is OFF)")
            return

        self.seq += 1
        self.action_seq += 1
        self.paused = paused
        self.action_origin = origin
        self.action_forced = bool(force)
        self.origin_client_id = exclude_client_id
        now = time.time()
        self.updated_at = now
        self.action_updated_at = now

        label = "PAUSED" if paused else "PLAYING"
        msg = f"{label} <- {origin}"
        log(msg)
        self._record_log(msg)

        payload = self.snapshot(event_type="state", broadcast_action=True)

        tasks = [self.broadcast(payload, exclude_client_id=exclude_client_id)]
        if not skip_mpv:
            # Dashboard Pause All pauses even standby MPV; Play All keeps standby MPV parked until Alt+p
            mpv_force = bool(force and paused)
            tasks.append(self.mpv.set_paused(paused, origin=origin, force=mpv_force))
        await asyncio.gather(*tasks, return_exceptions=True)

    async def wait_for_event(self, since_seq: int, since_action_seq: int, timeout: float = 25.0) -> dict[str, Any]:
        if self.shutting_down:
            return self.snapshot(event_type="heartbeat", broadcast_action=False)
        if self.seq > since_seq:
            should_apply = self.action_seq > since_action_seq and self.paused is not None
            return self.snapshot(event_type="state", broadcast_action=should_apply)
        ev = asyncio.Event()
        self.poll_waiters.append(ev)
        try:
            await asyncio.wait_for(ev.wait(), timeout=timeout)
            if self.shutting_down:
                return self.snapshot(event_type="heartbeat", broadcast_action=False)
            should_apply = self.action_seq > since_action_seq and self.paused is not None
            return self.snapshot(event_type="state", broadcast_action=should_apply)
        except asyncio.TimeoutError:
            return self.snapshot(event_type="heartbeat", broadcast_action=False)
        finally:
            if ev in self.poll_waiters:
                self.poll_waiters.remove(ev)


DASHBOARD_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Watchalong Pause Sync</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #111214;
    --card: #1e1f22;
    --border: #2e3035;
    --text: #f2f3f5;
    --muted: #949ba4;
    --brand: #5865f2;
    --green: #23a55a;
    --amber: #f0b232;
    --red: #da373c;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px;
    font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
  }
  .wrap { max-width: 720px; margin: 0 auto; display: grid; gap: 16px; }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px 20px;
  }
  h1 { margin: 0 0 6px; font-size: 20px; }
  .sub { color: var(--muted); font-size: 13px; margin: 0; }
  .peers { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-top: 14px; }
  @media (max-width: 640px) { .peers { grid-template-columns: repeat(2, 1fr); } }
  .peer {
    background: #141518;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: #4e5058; flex-shrink: 0; }
  .dot.on { background: var(--green); box-shadow: 0 0 8px rgba(35,165,90,0.6); }
  .dot.standby { background: var(--amber); box-shadow: 0 0 8px rgba(240,178,50,0.5); }
  .peer-name { font-weight: 600; font-size: 14px; }
  .peer-meta { font-size: 11px; color: var(--muted); }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; }
  button {
    border: none;
    border-radius: 8px;
    padding: 9px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    color: #fff;
    background: var(--brand);
    transition: opacity .15s ease;
  }
  button:hover { opacity: 0.9; }
  button.secondary { background: #35373c; }
  button.on { background: var(--green); }
  button.off { background: var(--red); }
  button.amber { background: #b58118; }
  .status-line { margin-top: 12px; font-size: 13px; color: var(--muted); }
  .status-line strong { color: var(--text); }
  .log {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    background: #141518;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    max-height: 220px;
    overflow-y: auto;
    color: #dbdee1;
  }
  .log div { padding: 2px 0; }
  .log span { color: var(--muted); margin-right: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>Watchalong Pause Sync</h1>
    <p class="sub">Syncs Discord Chat Replay (Queue Start), Twitch VOD, YouTube Video/VOD, and MPV.</p>
    <div class="peers">
      <div class="peer"><div id="d-discord" class="dot"></div><div><div class="peer-name">Discord</div><div id="m-discord" class="peer-meta">Waiting...</div></div></div>
      <div class="peer"><div id="d-twitch" class="dot"></div><div><div class="peer-name">Twitch</div><div id="m-twitch" class="peer-meta">Waiting...</div></div></div>
      <div class="peer"><div id="d-youtube" class="dot"></div><div><div class="peer-name">YouTube</div><div id="m-youtube" class="peer-meta">Waiting...</div></div></div>
      <div class="peer"><div id="d-mpv" class="dot"></div><div><div class="peer-name">MPV</div><div id="m-mpv" class="peer-meta">Waiting...</div></div></div>
    </div>
    <div class="controls">
      <button id="btn-play" title="Starts synced peers (keeps standby MPV parked)">Play Synced</button>
      <button id="btn-pause" class="secondary" title="Pauses all connected players including MPV">Pause All</button>
      <button id="btn-mpv-join" class="amber">MPV: Play &amp; Join Sync</button>
      <button id="btn-sync" class="on">Sync: ON</button>
    </div>
    <div class="status-line">
      State: <strong id="state-label">Connecting...</strong> &middot;
      Last origin: <strong id="origin-label">-</strong> &middot;
      MPV hotkeys: <strong>Alt+p</strong> (play + join sync), <strong>Alt+s</strong> (toggle MPV sync)
    </div>
  </div>
  <div class="card">
    <div style="font-weight:600;margin-bottom:8px;font-size:14px;">Recent Events</div>
    <div id="log" class="log"></div>
  </div>
</div>
<script>
let ws = null;
let lastState = null;
let refreshReqSeq = 0;

function renderOffline() {
  lastState = null;
  for (const k of ['discord', 'twitch', 'youtube', 'mpv']) {
    document.getElementById('d-' + k).className = 'dot';
    document.getElementById('m-' + k).textContent = 'Hub offline';
  }
  document.getElementById('state-label').textContent = 'Disconnected';
  document.getElementById('origin-label').textContent = '-';
}

function render(s) {
  if (!s || typeof s !== 'object') return;
  if (lastState && s.hubId === lastState.hubId && typeof s.seq === 'number' && typeof lastState.seq === 'number' && s.seq < lastState.seq) {
    return;
  }
  lastState = s;
  const c = s.clients || {};
  for (const k of ['discord', 'twitch', 'youtube']) {
    const n = c[k] || 0;
    document.getElementById('d-' + k).className = 'dot' + (n > 0 ? ' on' : '');
    document.getElementById('m-' + k).textContent = n > 0 ? (n + ' tab' + (n > 1 ? 's' : '')) : 'Waiting...';
  }
  const mpvDot = document.getElementById('d-mpv');
  const mpvMeta = document.getElementById('m-mpv');
  const mpvBtn = document.getElementById('btn-mpv-join');
  if (!s.mpvConnected) {
    mpvDot.className = 'dot';
    mpvMeta.textContent = 'Waiting...';
    mpvBtn.textContent = 'MPV: Offline';
    mpvBtn.className = 'secondary';
  } else if (s.mpvEnrolled) {
    mpvDot.className = 'dot on';
    mpvMeta.textContent = 'Synced ✓';
    mpvBtn.textContent = 'Detach MPV from Sync';
    mpvBtn.className = 'secondary';
  } else {
    mpvDot.className = 'dot standby';
    mpvMeta.textContent = 'Standby (Alt+p)';
    mpvBtn.textContent = 'MPV: Play & Join Sync';
    mpvBtn.className = 'amber';
  }
  const syncBtn = document.getElementById('btn-sync');
  syncBtn.textContent = s.syncEnabled ? 'Sync: ON' : 'Sync: OFF';
  syncBtn.className = s.syncEnabled ? 'on' : 'off';
  document.getElementById('state-label').textContent = s.paused === null ? 'Idle' : (s.paused ? 'Paused' : 'Playing');
  document.getElementById('origin-label').textContent = s.origin || '-';
}

function renderLogEntries(entries) {
  const el = document.getElementById('log');
  el.textContent = '';
  const list = Array.isArray(entries) && entries.length ? entries.slice().reverse() : [{ time: '--', msg: 'No events yet' }];
  for (const x of list) {
    const row = document.createElement('div');
    const ts = document.createElement('span');
    ts.textContent = String(x.time || '--');
    row.appendChild(ts);
    row.appendChild(document.createTextNode(String(x.msg || '')));
    el.appendChild(row);
  }
}

async function refreshLog() {
  const reqId = ++refreshReqSeq;
  try {
    const r = await fetch('/state');
    if (!r.ok) return;
    const data = await r.json();
    if (reqId !== refreshReqSeq) return;
    render(data);
    renderLogEntries(data.log);
  } catch {}
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(proto + '//' + location.host + '/ws?client=dashboard');
  ws.onmessage = (e) => {
    try {
      render(JSON.parse(e.data));
      refreshLog();
    } catch {}
  };
  ws.onclose = () => {
    renderOffline();
    setTimeout(connect, 1500);
  };
}

async function post(path, body) {
  await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  refreshLog();
}

document.getElementById('btn-pause').onclick = () => post('/state', { paused: true, origin: 'dashboard', force: true });
document.getElementById('btn-play').onclick = () => post('/state', { paused: false, origin: 'dashboard', force: true });
document.getElementById('btn-mpv-join').onclick = () => {
  if (!lastState || !lastState.mpvConnected) return;
  if (lastState.mpvEnrolled) {
    post('/mpv/sync', { enrolled: false, play: false, origin: 'dashboard' });
  } else {
    post('/mpv/sync', { enrolled: true, play: true, origin: 'dashboard' });
  }
};
document.getElementById('btn-sync').onclick = () => {
  if (!lastState || typeof lastState.syncEnabled !== 'boolean') {
    post('/sync', { origin: 'dashboard' });
  } else {
    post('/sync', { syncEnabled: !lastState.syncEnabled, origin: 'dashboard' });
  }
};

connect();
refreshLog();
</script>
</body>
</html>
"""


class SyncServer:
    """Combined HTTP + WebSocket server on a single localhost port."""

    def __init__(self, hub: SyncHub, host: str, port: int) -> None:
        self.hub = hub
        self.host = host
        self.port = port
        self.local_origins = allowed_local_origins(host, port)
        self.valid_hosts = allowed_host_headers(host, port)
        self.server: Optional[asyncio.AbstractServer] = None
        self._active_writers: set[asyncio.StreamWriter] = set()

    async def start(self) -> None:
        self.server = await asyncio.start_server(self.handle_connection, self.host, self.port)
        log(f"Listening on http://{self.host}:{self.port} (WebSocket: ws://{self.host}:{self.port}/ws)")

    async def stop(self) -> None:
        if self.server is None:
            return
        self.server.close()
        for w in list(self._active_writers):
            try:
                w.close()
            except Exception:
                pass
        if hasattr(self.server, "close_clients"):
            self.server.close_clients()
        try:
            await asyncio.wait_for(self.server.wait_closed(), timeout=2.0)
        except asyncio.TimeoutError:
            if hasattr(self.server, "abort_clients"):
                self.server.abort_clients()
            try:
                await asyncio.wait_for(self.server.wait_closed(), timeout=1.0)
            except Exception:
                pass

    def _cors_headers(self, validated_origin: Optional[str]) -> list[str]:
        headers = [
            "Access-Control-Allow-Methods: GET, POST, OPTIONS",
            "Access-Control-Allow-Headers: Content-Type",
            "Access-Control-Max-Age: 600",
        ]
        if validated_origin:
            headers.append(f"Access-Control-Allow-Origin: {validated_origin}")
            headers.append("Vary: Origin")
        return headers

    async def _send_http(
        self,
        writer: asyncio.StreamWriter,
        status: str,
        body: bytes,
        content_type: str = "application/json; charset=utf-8",
        validated_origin: Optional[str] = None,
        extra_headers: Optional[list[str]] = None,
    ) -> bool:
        lines = [
            f"HTTP/1.1 {status}",
            f"Content-Type: {content_type}",
            f"Content-Length: {len(body)}",
            "Cache-Control: no-store",
            "X-Content-Type-Options: nosniff",
            "Connection: close",
            *self._cors_headers(validated_origin),
            *(extra_headers or []),
            "",
            "",
        ]
        try:
            writer.write("\r\n".join(lines).encode("utf-8") + body)
            await asyncio.wait_for(writer.drain(), timeout=WS_SEND_TIMEOUT_SEC)
            return True
        except Exception:
            return False

    def _parse_json_dict(self, body: bytes) -> dict[str, Any]:
        if not body:
            return {}
        try:
            text = body.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("invalid_utf8") from exc
        try:
            obj = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError("invalid_json") from exc
        if not isinstance(obj, dict):
            raise ValueError("json_object_required")
        return obj

    async def handle_connection(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._active_writers.add(writer)
        try:
            try:
                raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
            except Exception:
                writer.close()
                return

            head_text = raw_head.decode("utf-8", errors="replace")
            lines = head_text.split("\r\n")
            if not lines or len(lines[0].split(" ")) < 2:
                writer.close()
                return

            method, raw_target = lines[0].split(" ")[:2]
            headers: dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            # Host validation (defends against DNS rebinding)
            host_hdr = headers.get("host", "").lower()
            if host_hdr and host_hdr not in self.valid_hosts:
                await self._send_http(writer, "403 Forbidden", b'{"error":"host_not_allowed"}')
                writer.close()
                return

            # Strict Origin validation
            raw_origin = headers.get("origin")
            try:
                validated_origin = validate_origin(raw_origin, self.local_origins)
            except ValueError:
                await self._send_http(writer, "403 Forbidden", b'{"error":"origin_not_allowed"}')
                writer.close()
                return

            # Reject cross-site page GET/subresource requests when no allowlisted Origin was sent
            sec_fetch_site = headers.get("sec-fetch-site", "").lower()
            if sec_fetch_site == "cross-site" and validated_origin is None:
                await self._send_http(writer, "403 Forbidden", b'{"error":"cross_site_blocked"}')
                writer.close()
                return

            parsed = urlparse(raw_target)
            path = parsed.path
            query = parse_qs(parsed.query)

            if method == "GET" and path == "/ws" and headers.get("upgrade", "").lower() == "websocket":
                await self._handle_websocket(reader, writer, headers, query)
                return

            await self._handle_http_request(method, path, query, headers, validated_origin, reader, writer)
        finally:
            self._active_writers.discard(writer)

    async def _handle_http_request(
        self,
        method: str,
        path: str,
        query: dict[str, list[str]],
        headers: dict[str, str],
        validated_origin: Optional[str],
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:

        try:
            if method == "OPTIONS":
                await self._send_http(
                    writer,
                    "204 No Content",
                    b"",
                    content_type="text/plain",
                    validated_origin=validated_origin,
                )
                return

            raw_cl = headers.get("content-length")
            content_length = 0
            if raw_cl is not None:
                try:
                    content_length = int(raw_cl)
                except ValueError:
                    await self._send_http(
                        writer, "400 Bad Request", b'{"error":"invalid_content_length"}', validated_origin=validated_origin
                    )
                    return
                if content_length < 0:
                    await self._send_http(
                        writer, "400 Bad Request", b'{"error":"invalid_content_length"}', validated_origin=validated_origin
                    )
                    return
                if content_length > MAX_WS_PAYLOAD:
                    await self._send_http(
                        writer, "413 Payload Too Large", b'{"error":"too_large"}', validated_origin=validated_origin
                    )
                    return

            body = b""
            if content_length > 0:
                body = await asyncio.wait_for(reader.readexactly(content_length), timeout=5.0)

            if method == "GET" and path == "/":
                await self._send_http(
                    writer,
                    "200 OK",
                    DASHBOARD_HTML.encode("utf-8"),
                    content_type="text/html; charset=utf-8",
                    validated_origin=validated_origin,
                    extra_headers=[
                        "X-Frame-Options: DENY",
                        "Content-Security-Policy: default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'",
                    ],
                )
            elif method == "GET" and path == "/state":
                snap = self.hub.snapshot(event_type="state", broadcast_action=False)
                snap["log"] = self.hub.event_log
                await self._send_http(writer, "200 OK", json.dumps(snap).encode("utf-8"), validated_origin=validated_origin)
            elif method == "GET" and path == "/events":
                kind = sanitize_kind(query.get("client", ["unknown"])[0])
                poller_id = sanitize_token(
                    query.get("id", [f"{kind}-http"])[0],
                    fallback=f"{kind}-http",
                    max_len=MAX_CLIENT_ID_LEN,
                )
                req_hub_id = query.get("hubId", [None])[0]
                try:
                    since_seq = int(query.get("since", ["0"])[0] or "0")
                    since_action_seq = int(query.get("actionSince", [str(self.hub.action_seq)])[0] or "0")
                    raw_timeout = float(query.get("timeout", ["25"])[0] or "25")
                except ValueError:
                    await self._send_http(
                        writer, "400 Bad Request", b'{"error":"invalid_query_params"}', validated_origin=validated_origin
                    )
                    return
                if not math.isfinite(raw_timeout):
                    await self._send_http(
                        writer, "400 Bad Request", b'{"error":"invalid_timeout"}', validated_origin=validated_origin
                    )
                    return
                timeout = min(max(raw_timeout, 1.0), 30.0)

                if poller_id not in self.hub.http_pollers and len(self.hub.http_pollers) >= MAX_HTTP_POLLERS:
                    self.hub.prune_stale_pollers()
                    if len(self.hub.http_pollers) >= MAX_HTTP_POLLERS:
                        await self._send_http(
                            writer, "429 Too Many Requests", b'{"error":"too_many_pollers"}', validated_origin=validated_origin
                        )
                        return

                was_present = poller_id in self.hub.http_pollers
                self.hub.http_pollers[poller_id] = (kind, time.time())

                # Detect hub restart or stale cursor -> immediately resync poller cleanly
                hub_mismatch = bool(req_hub_id and req_hub_id != self.hub.hub_id)
                cursor_out_of_range = since_seq > self.hub.seq or since_action_seq > self.hub.action_seq
                if hub_mismatch or cursor_out_of_range:
                    if not was_present:
                        await self.hub.on_clients_changed()
                    resync = self.hub.snapshot(event_type="welcome", broadcast_action=False, client_id=poller_id)
                    ok = await self._send_http(writer, "200 OK", json.dumps(resync).encode("utf-8"), validated_origin=validated_origin)
                    if ok:
                        self.hub.http_pollers[poller_id] = (kind, time.time())
                    else:
                        self.hub.http_pollers.pop(poller_id, None)
                    return

                effective_since_seq = since_seq
                if not was_present:
                    seq_before = self.hub.seq
                    await self.hub.on_clients_changed()
                    # Advance past only our own registration bump if no concurrent change happened
                    if since_seq >= seq_before and self.hub.seq == seq_before + 1 and self.hub.action_seq <= since_action_seq:
                        effective_since_seq = self.hub.seq

                event = await self.hub.wait_for_event(
                    since_seq=effective_since_seq,
                    since_action_seq=since_action_seq,
                    timeout=timeout,
                )
                sent = await self._send_http(writer, "200 OK", json.dumps(event).encode("utf-8"), validated_origin=validated_origin)
                if sent:
                    self.hub.http_pollers[poller_id] = (kind, time.time())
                else:
                    if self.hub.http_pollers.pop(poller_id, None) is not None and not self.hub.shutting_down:
                        await self.hub.on_clients_changed()
            elif method == "POST" and path in ("/state", "/sync", "/mpv/sync"):
                ctype = headers.get("content-type", "").lower()
                if not ctype.startswith("application/json"):
                    await self._send_http(
                        writer, "415 Unsupported Media Type", b'{"error":"json_content_type_required"}', validated_origin=validated_origin
                    )
                    return
                try:
                    data = self._parse_json_dict(body)
                except ValueError as exc:
                    await self._send_http(
                        writer, "400 Bad Request", json.dumps({"error": str(exc)}).encode("utf-8"), validated_origin=validated_origin
                    )
                    return

                if path == "/state":
                    if "paused" not in data:
                        await self._send_http(
                            writer, "400 Bad Request", b'{"error":"missing_paused"}', validated_origin=validated_origin
                        )
                        return
                    req_cid = data.get("clientId")
                    clean_cid = sanitize_token(req_cid, fallback="", max_len=MAX_CLIENT_ID_LEN) if req_cid else None
                    await self.hub.handle_pause_change(
                        paused=bool(data["paused"]),
                        origin=sanitize_token(data.get("origin", "http"), fallback="http"),
                        exclude_client_id=clean_cid or None,
                        force=bool(data.get("force", False)),
                    )
                    snap = self.hub.snapshot(event_type="state", broadcast_action=False)
                    await self._send_http(writer, "200 OK", json.dumps(snap).encode("utf-8"), validated_origin=validated_origin)
                elif path == "/sync":
                    origin_lbl = sanitize_token(data.get("origin", "http"), fallback="http")
                    if "syncEnabled" in data:
                        await self.hub.set_sync_enabled(bool(data["syncEnabled"]), origin=origin_lbl)
                    else:
                        await self.hub.set_sync_enabled(not self.hub.sync_enabled, origin=origin_lbl)
                    snap = self.hub.snapshot(event_type="sync", broadcast_action=False)
                    await self._send_http(writer, "200 OK", json.dumps(snap).encode("utf-8"), validated_origin=validated_origin)
                elif path == "/mpv/sync":
                    enrolled = bool(data["enrolled"]) if "enrolled" in data else (not self.hub.mpv.enrolled)
                    play_now = bool(data.get("play", False))
                    origin_lbl = sanitize_token(data.get("origin", "http"), fallback="http")
                    await self.hub.mpv.set_enrolled(
                        enrolled=enrolled,
                        play_now=play_now,
                        origin=origin_lbl,
                    )
                    snap = self.hub.snapshot(event_type="clients", broadcast_action=False)
                    await self._send_http(writer, "200 OK", json.dumps(snap).encode("utf-8"), validated_origin=validated_origin)
            else:
                await self._send_http(writer, "404 Not Found", b'{"error":"not_found"}', validated_origin=validated_origin)
        except asyncio.IncompleteReadError:
            await self._send_http(writer, "400 Bad Request", b'{"error":"incomplete_body"}', validated_origin=validated_origin)
        except Exception as exc:
            log(f"HTTP handler error on {method} {path}: {exc}")
            await self._send_http(writer, "500 Internal Server Error", b'{"error":"internal_error"}', validated_origin=validated_origin)
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def _handle_websocket(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        headers: dict[str, str],
        query: dict[str, list[str]],
    ) -> None:
        ws_key = headers.get("sec-websocket-key")
        if not ws_key:
            await self._send_http(writer, "400 Bad Request", b'{"error":"missing_ws_key"}')
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass
            return

        kind = sanitize_kind(query.get("client", ["unknown"])[0])
        raw_id = query.get("id", [None])[0]
        candidate_id = sanitize_token(raw_id, fallback="", max_len=MAX_CLIENT_ID_LEN) if raw_id else ""
        client_id = candidate_id if (candidate_id and candidate_id not in self.hub.ws_clients) else self.hub.next_client_id(kind)
        client = WSClient(client_id=client_id, kind=kind, writer=writer)
        registered = False

        try:
            accept = base64.b64encode(hashlib.sha1((ws_key + WS_GUID).encode("utf-8")).digest()).decode("ascii")
            resp = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            )
            writer.write(resp.encode("utf-8"))
            await asyncio.wait_for(writer.drain(), timeout=WS_SEND_TIMEOUT_SEC)

            # Remove any stale HTTP poller entry for the same tab transitioning to WS
            self.hub.http_pollers.pop(client_id, None)
            self.hub.ws_clients[client_id] = client
            registered = True
            log(f"Client connected: {client_id}")

            await client.send_json(self.hub.snapshot(event_type="welcome", broadcast_action=False, client_id=client_id))
            await self.hub.on_clients_changed(exclude_client_id=client_id)

            frag_opcode: Optional[int] = None
            frag_parts: list[bytes] = []
            frag_size = 0

            while not self.hub.shutting_down:
                fin, opcode, payload = await read_single_ws_frame(reader)

                # Control frames may be interleaved inside fragmented data messages (RFC 6455 §5.4)
                if opcode == 0x8:  # Close
                    await client.close_gracefully(1000)
                    break
                if opcode == 0x9:  # Ping
                    await client.send_frame(payload, 0xA)
                    continue
                if opcode == 0xA:  # Pong
                    continue

                if opcode == 0x0:  # Continuation
                    if frag_opcode is None:
                        raise WebSocketProtocolError(1002, "unexpected continuation frame")
                elif opcode in (0x1, 0x2):
                    if frag_opcode is not None:
                        raise WebSocketProtocolError(1002, "new data frame during fragmentation")
                    frag_opcode = opcode
                    frag_parts = []
                    frag_size = 0
                else:
                    raise WebSocketProtocolError(1002, f"unsupported opcode {opcode}")

                frag_size += len(payload)
                if frag_size > MAX_WS_PAYLOAD:
                    raise WebSocketProtocolError(1009, "message exceeds max payload")
                frag_parts.append(payload)

                if not fin:
                    continue

                msg_opcode = frag_opcode
                full_payload = b"".join(frag_parts)
                frag_opcode = None
                frag_parts = []
                frag_size = 0

                if msg_opcode != 0x1:
                    continue

                try:
                    text = full_payload.decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise WebSocketProtocolError(1007, "invalid UTF-8 text frame") from exc

                try:
                    msg = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue

                mtype = msg.get("type")
                if mtype == "hello":
                    new_kind = sanitize_kind(msg.get("client", kind))
                    if new_kind != client.kind:
                        client.kind = new_kind
                        await self.hub.on_clients_changed()
                elif mtype == "ping":
                    await client.send_json({
                        "type": "pong",
                        "hubId": self.hub.hub_id,
                        "seq": self.hub.seq,
                        "syncEnabled": self.hub.sync_enabled,
                        "mpvConnected": self.hub.mpv.connected,
                        "mpvEnrolled": self.hub.mpv.enrolled,
                        "clients": self.hub.client_counts(),
                    })
                elif mtype == "set_paused" and "paused" in msg:
                    await self.hub.handle_pause_change(
                        paused=bool(msg["paused"]),
                        origin=sanitize_token(msg.get("origin") or client.kind, fallback=client.kind),
                        exclude_client_id=client_id,
                        force=bool(msg.get("force", False)),
                    )
                elif mtype == "set_sync":
                    enabled = bool(msg["syncEnabled"]) if "syncEnabled" in msg else (not self.hub.sync_enabled)
                    await self.hub.set_sync_enabled(
                        enabled,
                        origin=sanitize_token(msg.get("origin") or client.kind, fallback=client.kind),
                    )
                elif mtype == "set_mpv_sync":
                    enrolled = bool(msg["enrolled"]) if "enrolled" in msg else (not self.hub.mpv.enrolled)
                    play_now = bool(msg.get("play", False))
                    await self.hub.mpv.set_enrolled(
                        enrolled=enrolled,
                        play_now=play_now,
                        origin=sanitize_token(msg.get("origin") or client.kind, fallback=client.kind),
                    )
        except WebSocketProtocolError as exc:
            log(f"WebSocket protocol error ({client_id}): {exc.reason}")
            await client.close_gracefully(exc.code)
        except (asyncio.IncompleteReadError, ConnectionError, asyncio.CancelledError):
            pass
        except Exception as exc:
            log(f"WebSocket error ({client_id}): {exc}")
        finally:
            if registered:
                self.hub.ws_clients.pop(client_id, None)
                log(f"Client disconnected: {client_id}")
            client.closed = True
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass
            if registered and not self.hub.shutting_down:
                await self.hub.on_clients_changed()


async def main_async(args: argparse.Namespace) -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(errors="replace")
            except Exception:
                pass

    hub = SyncHub(
        mpv_socket=args.mpv_socket,
        show_osd=not args.no_osd,
        start_sync_enabled=not args.start_disabled,
        mpv_auto_join=args.mpv_auto_join,
    )
    server = SyncServer(hub, host=args.host, port=args.port)
    await server.start()

    mpv_task = asyncio.create_task(hub.mpv.run())
    reaper_task = asyncio.create_task(hub.poller_reaper_loop())

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()

    def _on_signal(sig_num: signal.Signals) -> None:
        stop_event.set()
        try:
            loop.remove_signal_handler(sig_num)
        except Exception:
            pass

    windows_signal_fallback = False
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _on_signal, sig)
        except NotImplementedError:
            windows_signal_fallback = True

    prev_win_handlers: dict[int, Any] = {}
    if windows_signal_fallback:
        win_sigs = [signal.SIGINT]
        if hasattr(signal, "SIGBREAK"):
            win_sigs.append(signal.SIGBREAK)

        def _win_sig_handler(signum: int, _frame: Any) -> None:
            # Restore previous handler immediately so a second Ctrl+C forces exit
            prev = prev_win_handlers.get(signum, signal.SIG_DFL)
            try:
                signal.signal(signum, prev)
            except Exception:
                pass
            if not loop.is_closed():
                loop.call_soon_threadsafe(stop_event.set)

        for s in win_sigs:
            prev_win_handlers[s] = signal.getsignal(s)
            signal.signal(s, _win_sig_handler)

    log(f"Dashboard: http://{args.host}:{args.port}/ (hubId: {hub.hub_id})")
    log(f"MPV socket: {args.mpv_socket} (auto-join: {args.mpv_auto_join})")
    log("MPV hotkeys (watchalong-sync.lua): Alt+p = Start Playing + Join Sync | Alt+s = Toggle MPV Sync")
    log("Press Ctrl+C to stop.")

    try:
        try:
            if windows_signal_fallback:
                while not stop_event.is_set():
                    try:
                        await asyncio.wait_for(stop_event.wait(), timeout=0.5)
                    except asyncio.TimeoutError:
                        pass
            else:
                await stop_event.wait()
        except (asyncio.CancelledError, KeyboardInterrupt):
            pass

        log("Shutting down...")
        await hub.close_all_clients()
        await hub.mpv.stop()
        # Let mpv_task finish its own finally/wait_closed briefly before cancelling
        try:
            await asyncio.wait_for(asyncio.shield(mpv_task), timeout=0.5)
        except Exception:
            mpv_task.cancel()
        reaper_task.cancel()
        await asyncio.gather(mpv_task, reaper_task, return_exceptions=True)
        await server.stop()
    finally:
        for s, prev in prev_win_handlers.items():
            try:
                signal.signal(s, prev)
            except Exception:
                pass


def parse_args() -> argparse.Namespace:
    default_sock = default_mpv_socket_path()
    env_port = os.environ.get("WATCHALONG_SYNC_PORT") or str(DEFAULT_PORT)
    env_sock = os.environ.get("WATCHALONG_MPV_SOCKET") or default_sock
    parser = argparse.ArgumentParser(
        description="Watchalong Pause Sync Hub (Discord Chat Replay + Twitch VOD + YouTube + MPV)"
    )
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"Bind address (default: {DEFAULT_HOST})")
    parser.add_argument(
        "--port",
        type=int,
        default=int(env_port),
        help=f"Port (default: {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--mpv-socket",
        default=env_sock,
        help=f"MPV IPC socket path (default: {default_sock})",
    )
    parser.add_argument("--no-osd", action="store_true", help="Disable MPV OSD status messages")
    parser.add_argument(
        "--start-disabled",
        action="store_true",
        help="Start with global sync toggled OFF until enabled in UI",
    )
    parser.add_argument(
        "--mpv-auto-join",
        action="store_true",
        help="Enroll MPV into synced play/pause immediately on connect instead of waiting for Alt+p",
    )
    return parser.parse_args()


if __name__ == "__main__":
    try:
        asyncio.run(main_async(parse_args()))
    except KeyboardInterrupt:
        pass
