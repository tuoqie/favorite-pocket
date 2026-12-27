# -*- coding: utf-8 -*-
"""
解析抖音/网页视频流 -> 下载低码率媒体流 -> 按统一策略抽离切片 -> 调用配置的语音识别服务生成中文逐字稿。
不使用个人抖音账号 Cookie，按需获取匿名游客 ttwid。任务结束时尝试清理本次临时目录。
"""

from concurrent.futures import ThreadPoolExecutor, as_completed
import atexit
import glob
import json
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import requests
import imageio_ffmpeg

MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1"
)

DIRECT_PROXIES = {"http": None, "https": None}
_PROGRESS_LOCK = threading.Lock()
_FFMPEG_LOCK = threading.Lock()
_ACTIVE_FFMPEG_PROC = None


class TranscriptionFailure(RuntimeError):
    def __init__(self, message: str, code: str, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.retryable = retryable


def get_douyin_resolve_response(url: str, **kwargs):
    """地址解析阶段的请求分类；不用于已有独立重试机制的云 ASR 请求。"""
    try:
        response = requests.get(url, **kwargs)
        response.raise_for_status()
        return response
    except (requests.Timeout, requests.ConnectionError) as exc:
        raise TranscriptionFailure(
            "解析抖音作品地址时网络暂时不可用",
            "VIDEO_MEDIA_RESOLVE_FAILED",
            retryable=True,
        ) from exc
    except requests.HTTPError as exc:
        status_code = int(getattr(getattr(exc, "response", None), "status_code", 0) or 0)
        if status_code in {429, 500, 502, 503, 504}:
            raise TranscriptionFailure(
                f"解析抖音作品地址暂时失败 (HTTP {status_code})",
                "VIDEO_MEDIA_RESOLVE_FAILED",
                retryable=True,
            ) from exc
        if status_code in {401, 403}:
            raise TranscriptionFailure(
                f"解析抖音作品访问授权失败 (HTTP {status_code})",
                "VIDEO_MEDIA_ACCESS_DENIED",
            ) from exc
        raise


def emit_progress(msg: str) -> None:
    """线程安全地向 stderr 输出结构化进度行，严禁污染 stdout 的纯净 JSON 输出"""
    clean = str(msg or "").replace("\r", " ").replace("\n", " ").strip()
    if not clean:
        return
    with _PROGRESS_LOCK:
        try:
            sys.stderr.write(f"PROGRESS:{clean}\n")
            sys.stderr.flush()
        except Exception:
            pass


def emit_meta(**payload) -> None:
    """向 stderr 输出机读实质进度元数据（供 Node 步进看门狗与动态时长预算使用，不污染 stdout）"""
    if not payload:
        return
    with _PROGRESS_LOCK:
        try:
            sys.stderr.write("PROGRESS_META:" + json.dumps(payload, ensure_ascii=False) + "\n")
            sys.stderr.flush()
        except Exception:
            pass


def _kill_active_ffmpeg() -> None:
    global _ACTIVE_FFMPEG_PROC
    with _FFMPEG_LOCK:
        proc = _ACTIVE_FFMPEG_PROC
        _ACTIVE_FFMPEG_PROC = None
    if proc is not None and proc.poll() is None:
        try:
            proc.kill()
            proc.wait(timeout=3)
        except Exception:
            pass


def _cleanup_stale_asr_temp_dirs(max_age_sec: int = 3600) -> None:
    """启动时顺手清理超过 1 小时的历史遗留 pocket_asr_* 目录兜底"""
    now = time.time()
    tmp_root = tempfile.gettempdir()
    try:
        for entry in os.listdir(tmp_root):
            if not entry.startswith("pocket_asr_"):
                continue
            full_path = os.path.join(tmp_root, entry)
            if not os.path.isdir(full_path):
                continue
            try:
                if now - os.path.getmtime(full_path) > max_age_sec:
                    shutil.rmtree(full_path, ignore_errors=True)
            except OSError:
                pass
    except OSError:
        pass


def clean_sensevoice_text(raw: str) -> str:
    # 剥离 SenseVoice 可能附带的 <|zh|><|NEUTRAL|><|Speech|><|withitn|> 及音乐符号标记
    cleaned = re.sub(r"<\|[^|>]+?\|>", "", raw or "")
    cleaned = cleaned.replace("🎼", "").replace("🎵", "").replace("🎶", "")
    return re.sub(r"[ \t]+", " ", cleaned).strip()


def fetch_anonymous_ttwid() -> str:
    """获取字节公开匿名游客 ttwid（无需个人账号登录，仅作为移动端网页访问通行证）"""
    url = "https://ttwid.bytedance.com/ttwid/union/register/"
    payload = {
        "region": "cn",
        "aid": 1768,
        "needFid": False,
        "service": "www.ixigua.com",
        "migrate_info": {"ticket": "", "source": "node"},
        "cbUrlProtocol": "https",
        "union": True,
    }
    resp = requests.post(url, json=payload, timeout=10, proxies=DIRECT_PROXIES)
    return resp.cookies.get("ttwid", "")


def extract_douyin_item_id(url: str) -> str:
    m = re.search(r"(?:/(?:video|note)/|[?&]modal_id=)(\d{10,24})", url or "")
    return m.group(1) if m else ""


def detect_image_ext_by_magic_bytes(data: bytes) -> str:
    """根据前 12 字节文件头识别受支持的真实图片格式，拦截伪装后缀的 HEIC/AVIF"""
    if not data or len(data) < 12:
        return ""
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:4] == b"\x89PNG":
        return ".png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data[:4] == b"GIF8":
        return ".gif"
    return ""


def pick_ordered_image_candidates(url_list: list) -> list:
    """按兼容性优先级排序图片候选 URL：① jpeg/jpg/png -> ② webp -> ③ 排除 .heic/.heif/.avif"""
    if not isinstance(url_list, list):
        return []
    unsupported_re = re.compile(r"\.(?:heic|heif|avif)(?:$|[?#&])|[:.=](?:heic|heif|avif)\b", re.IGNORECASE)
    tier1, tier2, tier3 = [], [], []
    for raw in url_list:
        if not isinstance(raw, str):
            continue
        u = raw.strip()
        if not u.lower().startswith(("http://", "https://")):
            continue
        if unsupported_re.search(u):
            continue
        if re.search(r"(?:jpe?g|png)", u, re.IGNORECASE):
            tier1.append(u)
        elif re.search(r"webp", u, re.IGNORECASE):
            tier2.append(u)
        else:
            tier3.append(u)
    return tier1 + tier2 + tier3


def download_post_images(video_id: str, image_url_lists: list, images_dir: str, referer: str = "https://www.douyin.com/") -> list:
    """免代理直连下载图文贴最多前 6 张图片到 images_dir，并做 Magic Bytes 校验"""
    if not images_dir or not image_url_lists:
        return []
    os.makedirs(images_dir, exist_ok=True)
    saved_paths = []
    safe_vid = re.sub(r"[^0-9a-zA-Z_-]", "", str(video_id or "")) or uuid.uuid4().hex[:10]

    for idx, url_list in enumerate(image_url_lists[:6], start=1):
        base_name = f"dy-{safe_vid}-{idx}"
        reused = ""
        for ext in (".jpg", ".png", ".webp", ".gif"):
            cand_path = os.path.join(images_dir, f"{base_name}{ext}")
            if os.path.exists(cand_path):
                try:
                    with open(cand_path, "rb") as f_chk:
                        if detect_image_ext_by_magic_bytes(f_chk.read(16)):
                            reused = cand_path
                            break
                except OSError:
                    pass
        if reused:
            saved_paths.append(reused)
            continue

        for candidate_url in pick_ordered_image_candidates(url_list):
            try:
                resp = requests.get(
                    candidate_url,
                    headers={
                        "User-Agent": MOBILE_UA,
                        "Referer": referer,
                        "Accept": "image/jpeg,image/png,image/webp,image/*;q=0.8",
                    },
                    allow_redirects=True,
                    timeout=15,
                    proxies=DIRECT_PROXIES,
                )
                if resp.status_code != 200 or not resp.content:
                    continue
                real_ext = detect_image_ext_by_magic_bytes(resp.content)
                if not real_ext:
                    continue
                out_path = os.path.join(images_dir, f"{base_name}{real_ext}")
                with open(out_path, "wb") as f_out:
                    f_out.write(resp.content)
                saved_paths.append(out_path)
                break
            except Exception:
                continue

    return saved_paths


def resolve_douyin_video_stream(share_or_video_url: str) -> dict:
    """
    从任意格式的抖音链接（短链 v.douyin.com / 分享链 iesdouyin.com / 电脑链 douyin.com?modal_id=...）
    免登录提取真实视频无水印播放流、标题与作者。
    """
    ttwid = fetch_anonymous_ttwid()
    headers = {
        "User-Agent": MOBILE_UA,
        "Accept-Language": "zh-CN,zh;q=0.9",
    }
    if ttwid:
        headers["Cookie"] = f"ttwid={ttwid}"

    item_id = extract_douyin_item_id(share_or_video_url)
    if not item_id:
        r_short = get_douyin_resolve_response(
            share_or_video_url,
            headers=headers,
            allow_redirects=True,
            timeout=12,
            proxies=DIRECT_PROXIES,
        )
        item_id = extract_douyin_item_id(r_short.url)
        if not item_id:
            tail = r_short.url.split("?")[0].strip("/").split("/")[-1]
            if re.fullmatch(r"\d{10,24}", tail):
                item_id = tail

    if not item_id:
        raise RuntimeError("未能从抖音链接中识别出作品 ID")

    page_url = f"https://www.iesdouyin.com/share/video/{item_id}/"
    resp = get_douyin_resolve_response(page_url, headers=headers, timeout=15, proxies=DIRECT_PROXIES)

    m = re.search(r"window\._ROUTER_DATA\s*=\s*(.*?)</script>", resp.text, re.DOTALL)
    if not m or not m.group(1):
        raise RuntimeError("未能从分享页提取 _ROUTER_DATA 数据")

    router_data = json.loads(m.group(1).strip())
    loader = router_data.get("loaderData") or {}
    page_data = loader.get("video_(id)/page") or loader.get("note_(id)/page") or {}
    video_info_res = page_data.get("videoInfoRes") or {}
    item_list = video_info_res.get("item_list") or []
    if not item_list:
        filter_list = video_info_res.get("filter_list") or []
        if filter_list:
            reason = filter_list[0].get("detail_msg") or filter_list[0].get("filter_reason") or ""
            if not reason:
                raise RuntimeError("无法读取该作品：平台未提供具体原因")
            message = f"无法读取该作品：{reason}"
            if re.search(r"私密|删除|下架|不存在|已失效", str(reason), re.IGNORECASE):
                raise TranscriptionFailure(message, "VIDEO_MEDIA_UNAVAILABLE")
            raise RuntimeError(message)
        raise RuntimeError("分享页未返回作品详情（可能作品已下架或仅限 App 内查看）")

    item = item_list[0]
    raw_desc = str(item.get("desc") or "").strip()
    clean_title = re.sub(r"#[^\s#]+", "", raw_desc).strip() or raw_desc
    author_nick = str((item.get("author") or {}).get("nickname") or "").strip()

    images = item.get("images")
    if isinstance(images, list) and len(images) > 0:
        image_url_lists = []
        for img_entry in images:
            if isinstance(img_entry, str) and img_entry.startswith("http"):
                image_url_lists.append([img_entry])
            elif isinstance(img_entry, dict):
                u_list = img_entry.get("url_list") or img_entry.get("UrlList") or img_entry.get("urlList") or []
                if isinstance(u_list, list) and u_list:
                    image_url_lists.append(u_list)
        return {
            "videoId": str(item_id),
            "title": clean_title[:70],
            "author": author_nick,
            "durationSec": 0,
            "isImagePost": True,
            "imageCount": len(images),
            "imageUrlLists": image_url_lists,
            "rawDesc": raw_desc,
            "mediaUrls": [],
            "referer": page_url,
        }

    raw_duration_ms = (item.get("video") or {}).get("duration", 0)
    try:
        duration_sec = max(0, int(round(float(raw_duration_ms) / 1000.0)))
    except (TypeError, ValueError):
        duration_sec = 0

    if duration_sec > 60:
        approx_min = max(1, int(round(duration_sec / 60.0)))
        emit_progress(f"正在准备音轨（视频约 {approx_min} 分钟）…")

    url_list = ((item.get("video") or {}).get("play_addr") or {}).get("url_list") or []
    base_urls = [u.replace("playwm", "play") for u in url_list if isinstance(u, str) and u.startswith("http")]
    if not base_urls:
        raise TranscriptionFailure(
            "作品详情中未找到可用的视频播放流地址",
            "VIDEO_MEDIA_RESOLVE_FAILED",
            retryable=True,
        )

    # 优先尝试 360p 极速小体积流（画面缩小 80%，人声音轨完全无损，下载快且绝不断流），回退原流
    media_urls = []
    for u in base_urls:
        if "ratio=720p" in u or "ratio=1080p" in u:
            low_u = re.sub(r"ratio=\d+p", "ratio=360p", u)
            if low_u not in media_urls:
                media_urls.append(low_u)
        if u not in media_urls:
            media_urls.append(u)

    return {
        "videoId": str(item_id),
        "title": clean_title[:70],
        "author": author_nick,
        "durationSec": duration_sec,
        "isImagePost": False,
        "rawDesc": raw_desc,
        "mediaUrls": media_urls,
        "referer": page_url,
    }


def extract_audio_segments(
    media_urls,
    work_dir: str,
    referer: str = "https://www.iesdouyin.com/",
    duration_sec: int = 0,
    policy: dict = None,
) -> list:
    """
    先完整拉取轻量媒体流到临时文件（避免 FFmpeg 直拉 HTTP 长视频被 CDN 中途断流截断），
    再用 FFmpeg 抽离 16kHz 单声道人声并按配置秒数切分，不截断 90 分钟以上超长视频，
    同时检查系统临时盘空余空间与单流体积上限（超限时显式报错，绝不静默截半截）。
    """
    if isinstance(media_urls, str):
        media_urls = [media_urls]
    # 独立调用和 Node 共用默认值。允许 stdin 覆盖单项，安全下限由本地策略决定。
    with open(os.path.join(os.path.dirname(__file__), "transcription-policy.json"), encoding="utf-8") as f:
        defaults = json.load(f)
    overrides = policy if isinstance(policy, dict) else {}

    def setting(key):
        return int(overrides.get(key) or defaults[key])

    max_stream_bytes = max(64 * 1024 * 1024, setting("maxTempStreamBytes"))
    min_free_disk_bytes = max(256 * 1024 * 1024, setting("minFreeDiskBytes"))
    segment_seconds = max(15, setting("segmentSeconds"))
    ffmpeg_base_timeout = max(defaults["ffmpegMinBaseSec"], setting("ffmpegBaseTimeoutSec"))
    ffmpeg_per_min_timeout = max(defaults["ffmpegMinPerMinuteSec"], setting("ffmpegPerMinuteTimeoutSec"))

    try:
        free_bytes = shutil.disk_usage(work_dir).free
    except OSError:
        free_bytes = max_stream_bytes + min_free_disk_bytes

    if free_bytes <= min_free_disk_bytes:
        need_gb = min_free_disk_bytes / (1024 ** 3)
        raise TranscriptionFailure(
            f"系统临时磁盘可用空间不足（需至少保留 {need_gb:.1f} GB 空余空间），已暂停下载视频音轨",
            "TRANSCRIPTION_DISK_SPACE_LOW",
            retryable=False,
        )
    allowed_bytes = min(max_stream_bytes, free_bytes - min_free_disk_bytes)

    ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
    tmp_vid = os.path.join(work_dir, "stream.mp4")
    seg_pattern = os.path.join(work_dir, "seg_%03d.mp3")

    def _clean_old_segments() -> None:
        for old_seg in glob.glob(os.path.join(work_dir, "seg_*.mp3")):
            try:
                os.remove(old_seg)
            except OSError:
                pass

    last_err = ""
    exceeded_cap_count = 0
    for attempt_idx, media_url in enumerate(media_urls, start=1):
        _clean_old_segments()
        emit_meta(kind="download_attempt", attempt=attempt_idx)
        try:
            with requests.get(
                media_url,
                headers={"User-Agent": MOBILE_UA, "Referer": referer},
                stream=True,
                allow_redirects=True,
                timeout=(15, 120),
                proxies=DIRECT_PROXIES,
            ) as resp:
                if resp.status_code != 200:
                    last_err = f"HTTP {resp.status_code}"
                    continue
                try:
                    content_length = int(resp.headers.get("Content-Length") or 0)
                except (TypeError, ValueError):
                    content_length = 0
                if content_length > allowed_bytes:
                    exceeded_cap_count += 1
                    cap_mb = allowed_bytes / (1024 * 1024)
                    actual_mb = content_length / (1024 * 1024)
                    last_err = f"视频流体积（{actual_mb:.0f} MB）超过本地保护上限（{cap_mb:.0f} MB）"
                    continue
                progress_step = defaults["downloadProgressBytes"]
                next_report = progress_step
                last_report_ts = time.monotonic()
                last_reported_bytes = 0
                written = 0
                stream_exceeded = False
                with open(tmp_vid, "wb") as f:
                    for chunk in resp.iter_content(chunk_size=131072):
                        if chunk:
                            if written + len(chunk) > allowed_bytes:
                                stream_exceeded = True
                                break
                            f.write(chunk)
                            written += len(chunk)
                            now_ts = time.monotonic()
                            due_first_write = (last_reported_bytes == 0) and (written > 0)
                            due_by_bytes = written >= next_report
                            due_by_time = (now_ts - last_report_ts >= defaults["downloadProgressSec"]) and (written > last_reported_bytes)
                            if due_first_write or due_by_bytes or due_by_time:
                                mb = written / (1024 * 1024)
                                mb_label = f"{mb:.1f}" if mb < 1.0 else f"{mb:.0f}"
                                if content_length > 0:
                                    pct = min(99, int(written * 100 / content_length))
                                    emit_progress(f"正在拉取轻量音轨（已接收 {mb_label} MB，{pct}%）…")
                                else:
                                    emit_progress(f"正在拉取轻量音轨（已接收 {mb_label} MB）…")
                                emit_meta(kind="advance", phase="download", attempt=attempt_idx, bytes=written)
                                last_report_ts = now_ts
                                last_reported_bytes = written
                                if due_by_bytes:
                                    next_report = ((written // progress_step) + 1) * progress_step

                if stream_exceeded:
                    exceeded_cap_count += 1
                    cap_mb = allowed_bytes / (1024 * 1024)
                    last_err = f"视频流体积超过本地保护上限（{cap_mb:.0f} MB）"
                    try:
                        os.remove(tmp_vid)
                    except OSError:
                        pass
                    continue

            if not os.path.exists(tmp_vid) or os.path.getsize(tmp_vid) < 4096:
                last_err = "下载到的媒体流为空"
                continue

            vid_size_mb = os.path.getsize(tmp_vid) / (1024 * 1024)
            est_minutes = max(float(duration_sec or 0) / 60.0, vid_size_mb / defaults["ffmpegMiBPerMinute"])
            ffmpeg_timeout = max(
                ffmpeg_base_timeout,
                int(round(ffmpeg_base_timeout + est_minutes * ffmpeg_per_min_timeout)),
            )

            emit_progress("正在剥离画面并切分人声片段…")
            emit_meta(kind="advance", phase="ffmpeg", bytes=os.path.getsize(tmp_vid))
            cmd = [
                ffmpeg_exe,
                "-y",
                "-i", tmp_vid,
                "-vn",
                "-ac", "1",
                "-ar", "16000",
                "-b:a", "32k",
                "-f", "segment",
                "-segment_time", str(segment_seconds),
                seg_pattern,
            ]
            stop_hb = threading.Event()

            def _ffmpeg_heartbeat():
                while not stop_hb.wait(30.0):
                    emit_progress("正在剥离画面并切分人声片段（处理中）…")

            hb_thread = threading.Thread(target=_ffmpeg_heartbeat, daemon=True)
            hb_thread.start()
            global _ACTIVE_FFMPEG_PROC
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            with _FFMPEG_LOCK:
                _ACTIVE_FFMPEG_PROC = proc
            try:
                _stdout_b, stderr_b = proc.communicate(timeout=ffmpeg_timeout)
            except subprocess.TimeoutExpired:
                _kill_active_ffmpeg()
                raise RuntimeError(f"FFmpeg 抽离音轨超过 {ffmpeg_timeout} 秒超时")
            finally:
                with _FFMPEG_LOCK:
                    if _ACTIVE_FFMPEG_PROC is proc:
                        _ACTIVE_FFMPEG_PROC = None
                stop_hb.set()
                hb_thread.join(timeout=0.5)

            try:
                os.remove(tmp_vid)
            except OSError:
                pass

            segs = sorted(glob.glob(os.path.join(work_dir, "seg_*.mp3")))
            segs = [s for s in segs if os.path.getsize(s) > 512]
            if proc.returncode == 0 and segs:
                emit_meta(kind="segments", totalSegments=len(segs), durationSec=int(duration_sec or 0))
                return segs
            err_tail = (stderr_b or b"").decode("utf-8", errors="ignore")[-260:]
            _clean_old_segments()
            last_err = err_tail
        except TranscriptionFailure:
            _clean_old_segments()
            raise
        except RuntimeError:
            _clean_old_segments()
            raise
        except Exception as exc:
            _clean_old_segments()
            last_err = str(exc)
        finally:
            if os.path.exists(tmp_vid):
                try:
                    os.remove(tmp_vid)
                except OSError:
                    pass

    if exceeded_cap_count > 0 and exceeded_cap_count >= len(media_urls):
        max_gb = max_stream_bytes / (1024 ** 3)
        free_gb = min_free_disk_bytes / (1024 ** 3)
        raise TranscriptionFailure(
            f"该视频媒体流体积过大（超过单条 {max_gb:.1f} GB 上限或不足以保留 {free_gb:.1f} GB 磁盘空余），为避免静默截断丢失后半截内容已停止转写",
            "VIDEO_STREAM_TOO_LARGE",
            retryable=False,
        )
    raise RuntimeError(f"音频抽离失败: {last_err}")


def transcribe_one_siliconflow(
    mp3_path: str,
    api_key: str,
    model: str,
    abort_event: threading.Event = None,
) -> str:
    url = "https://api.siliconflow.cn/v1/audio/transcriptions"
    use_model = model or "FunAudioLLM/SenseVoiceSmall"
    max_attempts = 5
    backoff_delays = (2, 4, 8, 12)
    retryable_statuses = {429, 500, 502, 503, 504}

    def _wait_or_abort(seconds: float) -> bool:
        jittered = max(0.5, float(seconds) + random.uniform(0.0, 0.6))
        if abort_event is not None:
            return abort_event.wait(jittered)
        time.sleep(jittered)
        return False

    for attempt in range(max_attempts):
        if abort_event is not None and abort_event.is_set():
            raise RuntimeError("转写任务已中止")
        try:
            with open(mp3_path, "rb") as audio_file:
                resp = requests.post(
                    url,
                    headers={"Authorization": f"Bearer {api_key}"},
                    files={"file": (os.path.basename(mp3_path), audio_file, "audio/mpeg")},
                    data={"model": use_model},
                    timeout=60,
                    proxies=DIRECT_PROXIES,
                )
        except requests.RequestException as exc:
            if attempt >= max_attempts - 1:
                raise RuntimeError("硅基流动语音识别网络请求失败") from exc
            wait_sec = float(backoff_delays[min(attempt, len(backoff_delays) - 1)])
            emit_progress(f"正在重连语音识别接口（等待 {int(round(wait_sec))} 秒后重试）…")
            if _wait_or_abort(wait_sec):
                raise RuntimeError("转写任务已中止")
            continue

        if resp.status_code == 200:
            try:
                data = resp.json()
                if not isinstance(data, dict) or not isinstance(data.get("text"), str):
                    raise RuntimeError("硅基流动语音识别响应异常：缺少字符串类型的 text 字段")
                return clean_sensevoice_text(data["text"])
            except ValueError as json_exc:
                if attempt >= max_attempts - 1:
                    raise RuntimeError("硅基流动返回非 JSON 内容") from json_exc
                wait_sec = float(backoff_delays[min(attempt, len(backoff_delays) - 1)])
                emit_progress(f"正在重试语音识别片段（响应解析异常，等待 {int(round(wait_sec))} 秒）…")
                if _wait_or_abort(wait_sec):
                    raise RuntimeError("转写任务已中止")
                continue

        if resp.status_code in (401, 403):
            raise TranscriptionFailure(
                f"硅基流动语音识别密钥鉴权失败 ({resp.status_code})",
                "ASR_AUTH_FAILED",
            )

        if resp.status_code in retryable_statuses:
            if attempt >= max_attempts - 1:
                raise RuntimeError(f"硅基流动语音识别返回 {resp.status_code}")
            retry_after_raw = resp.headers.get("Retry-After")
            wait_sec = None
            if retry_after_raw is not None:
                try:
                    parsed_ra = float(str(retry_after_raw).strip())
                    wait_sec = max(2.0, min(20.0, parsed_ra))
                except (TypeError, ValueError):
                    wait_sec = None
            if wait_sec is None:
                wait_sec = float(backoff_delays[min(attempt, len(backoff_delays) - 1)])
            if resp.status_code == 429:
                emit_progress(f"正在避让语音接口限流（等待 {int(round(wait_sec))} 秒后重试）…")
            else:
                emit_progress(f"正在重试语音识别片段（服务临时波动，等待 {int(round(wait_sec))} 秒）…")
            if _wait_or_abort(wait_sec):
                raise RuntimeError("转写任务已中止")
            continue

        raise RuntimeError(f"硅基流动语音识别返回 {resp.status_code}")
    return ""


def transcribe_segments(seg_paths: list, provider: str, api_key: str, model: str) -> str:
    total = len(seg_paths)
    if total == 0:
        return ""

    if provider == "dashscope":
        import dashscope
        dashscope.api_key = api_key
        emit_progress(f"正在识别视频人声（已完成 0/{total} 段）…")
        parts = []
        for idx, p in enumerate(seg_paths, start=1):
            audio_uri = f"file://{os.path.abspath(p)}"
            try:
                response = dashscope.MultiModalConversation.call(
                    api_key=api_key,
                    model="qwen3-asr-flash",
                    messages=[
                        {"role": "system", "content": [{"text": ""}]},
                        {"role": "user", "content": [{"audio": audio_uri}]},
                    ],
                    result_format="message",
                    asr_options={"enable_lid": True, "enable_itn": True, "language": "zh"},
                )
                status_code = response.get("status_code") if isinstance(response, dict) else getattr(response, "status_code", None)
                if status_code != 200:
                    raise RuntimeError("服务返回异常状态")
                output = response.get("output") if isinstance(response, dict) else getattr(response, "output", None)
                choices = output.get("choices") if isinstance(output, dict) else getattr(output, "choices", None)
                if not isinstance(choices, (list, tuple)) or not choices:
                    raise RuntimeError("响应协议异常: 缺少 choices")
                choice = choices[0]
                message = choice.get("message") if isinstance(choice, dict) else getattr(choice, "message", None)
                content = message.get("content") if isinstance(message, dict) else getattr(message, "content", None)
                if not isinstance(content, (list, tuple)) or not content:
                    raise RuntimeError("响应协议异常: 缺少 content")
                first_content = content[0]
                text_value = first_content.get("text") if isinstance(first_content, dict) else getattr(first_content, "text", None)
                if not isinstance(text_value, str):
                    raise RuntimeError("响应协议异常: 缺少字符串类型的 text 字段")
            except Exception as exc:
                raise RuntimeError(f"百炼语音识别第 {idx}/{total} 段失败，请检查授权与服务状态") from exc
            cleaned_piece = clean_sensevoice_text(text_value)
            if cleaned_piece:
                parts.append(cleaned_piece)
            emit_progress(f"正在识别视频人声（已完成 {idx}/{total} 段）…")
            emit_meta(kind="advance", phase="asr", doneSegments=idx, totalSegments=total)
        return " ".join(x for x in parts if x).strip()

    if total == 1:
        emit_progress("正在识别视频人声（已完成 0/1 段）…")
        txt = transcribe_one_siliconflow(seg_paths[0], api_key, model)
        emit_progress("正在识别视频人声（已完成 1/1 段）…")
        emit_meta(kind="advance", phase="asr", doneSegments=1, totalSegments=1)
        return txt

    # 常规视频最多 3 并发，超过 10 段时降为 2 并发，减少触发语音识别接口限流的情况
    max_workers = 2 if total > 10 else min(3, total)
    emit_progress(f"正在识别视频人声（已完成 0/{total} 段）…")

    results = [""] * total
    progress_lock = threading.Lock()
    abort_event = threading.Event()
    done_count = 0

    def _run_one(idx: int, seg_path: str) -> str:
        nonlocal done_count
        if abort_event.is_set():
            return ""
        txt = transcribe_one_siliconflow(seg_path, api_key, model, abort_event=abort_event)
        with progress_lock:
            results[idx] = txt
            done_count += 1
            emit_progress(f"正在识别视频人声（已完成 {done_count}/{total} 段）…")
            emit_meta(kind="advance", phase="asr", doneSegments=done_count, totalSegments=total)
        return txt

    pool = ThreadPoolExecutor(max_workers=max_workers)
    futures = [pool.submit(_run_one, i, p) for i, p in enumerate(seg_paths)]
    try:
        for fut in as_completed(futures):
            fut.result()
    except Exception:
        abort_event.set()
        for fut in futures:
            fut.cancel()
        pool.shutdown(wait=False, cancel_futures=True)
        raise
    else:
        pool.shutdown(wait=True)
    return " ".join(x for x in results if x).strip()


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
    _cleanup_stale_asr_temp_dirs()
    raw_in = sys.stdin.read()
    cfg = json.loads(raw_in)
    share_url = cfg.get("shareUrl", "").strip()
    media_url = cfg.get("mediaUrl", "").strip()
    images_dir = cfg.get("imagesDir", "").strip()
    api_key = cfg.get("apiKey", "").strip()
    provider = cfg.get("provider", "siliconflow").strip().lower()
    model = cfg.get("model", "FunAudioLLM/SenseVoiceSmall").strip()
    referer = cfg.get("referer", "https://www.iesdouyin.com/").strip()
    provided_work_dir = cfg.get("workDir", "").strip()
    policy = cfg.get("policy") if isinstance(cfg.get("policy"), dict) else {}

    video_id = ""
    title = ""
    author = ""
    try:
        duration_sec = max(0, int(round(float(cfg.get("durationSec") or 0))))
    except (TypeError, ValueError):
        duration_sec = 0
    media_urls = [media_url] if media_url else []
    work_dir = provided_work_dir or os.path.join(tempfile.gettempdir(), f"pocket_asr_{uuid.uuid4().hex[:10]}")
    os.makedirs(work_dir, exist_ok=True)

    def cleanup_work_dir():
        _kill_active_ffmpeg()
        if work_dir and os.path.exists(work_dir):
            shutil.rmtree(work_dir, ignore_errors=True)

    atexit.register(cleanup_work_dir)

    def _handle_termination(signum, _frame):
        cleanup_work_dir()
        sys.exit(128 + signum)

    for _sig_name in ("SIGTERM", "SIGINT"):
        _sig = getattr(signal, _sig_name, None)
        if _sig is not None:
            try:
                signal.signal(_sig, _handle_termination)
            except (ValueError, OSError):
                pass

    try:
        if share_url and not media_urls:
            info = resolve_douyin_video_stream(share_url)
            video_id = info.get("videoId", "")
            title = info.get("title", "")
            author = info.get("author", "")
            resolved_dur = int(info.get("durationSec") or 0)
            if resolved_dur > 0:
                duration_sec = resolved_dur
            if duration_sec > 0:
                emit_meta(kind="duration", durationSec=duration_sec)
            referer = info.get("referer", referer)
            if info.get("isImagePost"):
                saved_image_paths = download_post_images(
                    video_id=video_id,
                    image_url_lists=info.get("imageUrlLists", []),
                    images_dir=images_dir,
                    referer=referer,
                )
                print(json.dumps({
                    "ok": True,
                    "isImagePost": True,
                    "videoId": video_id,
                    "durationSec": 0,
                    "imageCount": info.get("imageCount", len(saved_image_paths)),
                    "savedImagePaths": saved_image_paths,
                    "rawDesc": info.get("rawDesc", ""),
                    "title": title,
                    "author": author,
                    "text": "",
                    "reason": f"该收藏为抖音图文作品（共 {info.get('imageCount', 1)} 张图片）。"
                }, ensure_ascii=False))
                return
            media_urls = info.get("mediaUrls", [])

        if not media_urls:
            print(json.dumps({
                "ok": False,
                "videoId": video_id,
                "durationSec": duration_sec,
                "error": "缺少视频媒体流地址"
            }, ensure_ascii=False))
            return
        if not api_key:
            print(json.dumps({
                "ok": False,
                "missingAsrKey": True,
                "errorCode": "ASR_AUTH_FAILED",
                "retryable": False,
                "videoId": video_id,
                "title": title,
                "author": author,
                "durationSec": duration_sec,
                "error": "尚未配置硅基流动语音识别 API Key"
            }, ensure_ascii=False))
            return

        seg_paths = extract_audio_segments(
            media_urls,
            work_dir=work_dir,
            referer=referer,
            duration_sec=duration_sec,
            policy=policy,
        )
        text = transcribe_segments(seg_paths, provider=provider, api_key=api_key, model=model)

        print(json.dumps({
            "ok": True,
            "videoId": video_id,
            "title": title,
            "author": author,
            "durationSec": duration_sec,
            "text": text
        }, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({
            "ok": False,
            "videoId": video_id,
            "title": title,
            "author": author,
            "durationSec": duration_sec,
            "error": str(exc),
            "errorCode": getattr(exc, "code", ""),
            "retryable": getattr(exc, "retryable", False),
        }, ensure_ascii=False))
    finally:
        cleanup_work_dir()


if __name__ == "__main__":
    main()
