#!/usr/bin/env python3
"""
Persistent yt-dlp metadata & stream URL extraction worker.
Imports yt_dlp once at startup and processes newline-delimited JSON requests
over stdin/stdout to eliminate Python cold-start latency per track.
"""

import json
import os
import sys
import traceback

try:
    import yt_dlp
except ImportError as exc:
    sys.stderr.write(f"Failed to import yt_dlp: {exc}\n")
    sys.stderr.flush()
    sys.exit(2)


class _SilentLogger:
    def debug(self, msg):
        pass

    def info(self, msg):
        pass

    def warning(self, msg):
        # Suppress noisy warnings unless they indicate auth/cookie issues
        if msg and ("cookie" in msg.lower() or "sign in" in msg.lower()):
            sys.stderr.write(f"[yt-dlp warn] {msg}\n")
            sys.stderr.flush()

    def error(self, msg):
        if msg:
            sys.stderr.write(f"[yt-dlp error] {msg}\n")
            sys.stderr.flush()


FORMAT_SELECTOR = (
    "bestaudio[acodec^=mp4a][ext=m4a]/"
    "bestaudio[ext=m4a]/"
    "bestaudio/best"
)


def build_ydl(cookies_file=None):
    data_dir = os.environ.get("DATA_DIR", "").strip()
    opts = {
        "format": FORMAT_SELECTOR,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "logger": _SilentLogger(),
        "socket_timeout": 15,
        "retries": 2,
        # Enable Node.js (v22+ in container) for yt-dlp EJS signature/n-challenge solving
        "js_runtimes": {
            "node": {}
        },
    }
    if data_dir:
        opts["cachedir"] = os.path.join(data_dir, "ytdlp-cache")

    has_cookies = bool(cookies_file and os.path.isfile(cookies_file))
    if has_cookies:
        # Query only web_music (not multiple clients sequentially) so yt-dlp doesn't
        # run the JS solver 3x per track; fallback to unauthenticated android if needed.
        opts["cookiefile"] = cookies_file
        opts["extractor_args"] = {
            "youtube": {
                "player_client": ["web_music"]
            }
        }
    else:
        opts["extractor_args"] = {
            "youtube": {
                "player_client": ["android"]
            }
        }

    return yt_dlp.YoutubeDL(opts), has_cookies


def extract_meta(ydl, video_id):
    url = f"https://www.youtube.com/watch?v={video_id}"
    info = ydl.extract_info(url, download=False)
    if not info:
        raise RuntimeError("yt-dlp returned empty info")

    # Handle playlist/entries wrapper defensively
    if "entries" in info and info["entries"]:
        info = info["entries"][0]

    stream_url = info.get("url")
    http_headers = info.get("http_headers") or {}
    ext = info.get("ext") or ""
    acodec = info.get("acodec") or ""
    abr = info.get("abr") or info.get("tbr") or 0
    filesize = info.get("filesize") or info.get("filesize_approx") or 0
    format_id = info.get("format_id") or ""

    # If top-level url is missing, check requested_formats
    if not stream_url and info.get("requested_formats"):
        fmt = info["requested_formats"][0]
        stream_url = fmt.get("url")
        http_headers = fmt.get("http_headers") or http_headers
        ext = fmt.get("ext") or ext
        acodec = fmt.get("acodec") or acodec
        abr = fmt.get("abr") or fmt.get("tbr") or abr
        filesize = fmt.get("filesize") or fmt.get("filesize_approx") or filesize
        format_id = fmt.get("format_id") or format_id

    return {
        "id": info.get("id") or video_id,
        "title": info.get("title") or "Unknown Title",
        "artist": info.get("artist") or info.get("uploader") or info.get("channel") or "Unknown Artist",
        "album": info.get("album") or "",
        "duration": int(info.get("duration") or 0),
        "thumbnail": info.get("thumbnail") or "",
        "streamUrl": stream_url or "",
        "httpHeadersObj": http_headers,
        "ext": ext,
        "acodec": acodec,
        "abr": round(abr) if isinstance(abr, (int, float)) else 0,
        "filesize": int(filesize) if isinstance(filesize, (int, float)) else 0,
        "formatId": str(format_id),
    }


def main():
    cookies_file = os.environ.get("COOKIES_FILE", "").strip() or None
    ydl, has_cookies = build_ydl(cookies_file)
    ydl_fallback = build_ydl(None)[0] if has_cookies else None

    # Signal readiness to parent Node process
    sys.stdout.write(json.dumps({
        "ready": True,
        "version": getattr(yt_dlp.version, "__version__", "unknown"),
        "cookiesLoaded": has_cookies,
    }) + "\n")
    sys.stdout.flush()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue

        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("reqId")
            video_id = req.get("videoId")
            if not video_id:
                raise ValueError("Missing videoId")

            try:
                meta = extract_meta(ydl, video_id)
            except Exception as primary_exc:
                if ydl_fallback is not None:
                    sys.stderr.write(
                        f"[yt-dlp warn] Authenticated extraction failed for {video_id} "
                        f"({primary_exc}); falling back to unauthenticated android client\n"
                    )
                    sys.stderr.flush()
                    meta = extract_meta(ydl_fallback, video_id)
                else:
                    raise

            resp = {"reqId": req_id, "ok": True, "meta": meta}
        except Exception as exc:
            resp = {
                "reqId": req_id,
                "ok": False,
                "error": str(exc) or traceback.format_exc().splitlines()[-1],
            }

        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
