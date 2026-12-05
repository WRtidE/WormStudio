"""Display-only JPEG previews for video navigation."""
from concurrent.futures import ThreadPoolExecutor
from threading import Lock

import cv2


def jpeg_preview(image, limit, quality, *, width_only=False):
    height, width = image.shape[:2]
    scale = limit / (width if width_only else max(width, height))
    if scale < 1:
        size = (max(1, round(width * scale)), max(1, round(height * scale)))
        image = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
    ok, data = cv2.imencode('.jpg', image, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise ValueError('无法生成视频预览')
    return data.tobytes()


def scrub_jpeg(image, crop):
    x, y, x1, y1 = crop
    return jpeg_preview(image[y:y1, x:x1], 720, 75)


class ScrubPreviews:
    """Warm a bounded window sequentially with a decoder private to the worker."""
    WINDOW = 192

    def __init__(self):
        self.lock = Lock()
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='scrub-preview')
        self.job = None
        self.source = None
        self.window = range(0)
        self.frames = {}

    def lookup(self, video, stamp, crop, count, frame):
        source = (video, stamp, tuple(crop), count)
        with self.lock:
            if self.source != source or frame not in self.window:
                start = min(max(0, frame - self.WINDOW // 4), max(0, count - self.WINDOW))
                self.window = range(start, min(start + self.WINDOW, count))
                self.source = source
                self.frames = {}
                if self.job:
                    self.job.cancel()
                self.job = self.pool.submit(self._fill, video, tuple(crop), self.window, self.frames)
            return self.frames.get(frame)

    def _fill(self, video, crop, window, frames):
        capture = cv2.VideoCapture(str(video), cv2.CAP_FFMPEG, [cv2.CAP_PROP_N_THREADS, 2])
        try:
            if not capture.isOpened() and not capture.open(str(video)):
                return
            if window.start and not capture.set(cv2.CAP_PROP_POS_FRAMES, window.start):
                return  # The requested frame can still use the regular video reader.
            for frame in window:
                with self.lock:
                    if frames is not self.frames:
                        return
                ok, image = capture.read()
                if not ok:
                    return
                data = scrub_jpeg(image, crop)
                with self.lock:
                    frames[frame] = data
        finally:
            capture.release()

    def close(self):
        with self.lock:
            self.frames = {}
        self.pool.shutdown(wait=True, cancel_futures=True)
