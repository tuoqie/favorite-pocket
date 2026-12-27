"""离线跑手动分享链接解析、图片筛选和写盘，禁止下载媒体或调用云服务。"""
import runpy
from pathlib import Path
runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "test-sandbox.py"))

import io
import json
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch


class ManualImages(unittest.TestCase):
    def test_manual_share(self):
        video_id = "7000000000000000101"
        images = [{"url_list": [f"https://invalid.test/{i}.jpg"]} for i in range(1, 8)]
        images[0]["url_list"] = ["https://invalid.test/1.heic", "https://invalid.test/1.webp"]
        item = {"images": images, "desc": "配文 #话题", "author": {"nickname": "测试作者"}}
        page = {"loaderData": {"note_(id)/page": {"videoInfoRes": {"item_list": [item]}}}}
        requested = []

        def get(url, **kwargs):
            if url == f"https://www.iesdouyin.com/share/video/{video_id}/":
                return Mock(text=f"window._ROUTER_DATA = {json.dumps(page)}</script>")
            requested.append(url)
            data = b"not an image" if url.endswith("2.jpg") else b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
            return Mock(status_code=200, content=data)

        http = Mock()
        http.post.return_value.cookies = {}
        http.get.side_effect = get
        script = Path(__file__).resolve().parents[1] / "src" / "main" / "transcribe-audio.py"
        with patch.dict(sys.modules, {"requests": http, "imageio_ffmpeg": Mock()}):
            main = runpy.run_path(str(script))["main"]
        with tempfile.TemporaryDirectory(prefix="pocket-test-manual-") as root:
            cfg = {"shareUrl": f"https://www.douyin.com/note/{video_id}",
                   "imagesDir": root, "workDir": str(Path(root) / "work")}
            output = io.StringIO()
            output.reconfigure = Mock()
            speech = Mock(side_effect=AssertionError("图文不应转写"))
            with patch.dict(main.__globals__, _cleanup_stale_asr_temp_dirs=lambda: None,
                            extract_audio_segments=speech, transcribe_segments=speech), \
                    patch("signal.signal"), patch("atexit.register"), \
                    patch.object(sys, "stdin", io.StringIO(json.dumps(cfg))), patch.object(sys, "stdout", output):
                main()
            result = json.loads(output.getvalue())
            self.assertTrue(result["ok"] and result["isImagePost"])
            self.assertEqual(result["videoId"], video_id)
            self.assertEqual((result["title"], result["author"], result["imageCount"]), ("配文", "测试作者", 7))
            self.assertEqual(requested, [urls["url_list"][-1] for urls in images[:6]])
            self.assertEqual([Path(p) for p in result["savedImagePaths"]],
                             [Path(root) / f"dy-{video_id}-{i}.png" for i in (1, 3, 4, 5, 6)])
            self.assertTrue(all(Path(p).is_file() for p in result["savedImagePaths"]))
            speech.assert_not_called()


if __name__ == "__main__":
    unittest.main()
