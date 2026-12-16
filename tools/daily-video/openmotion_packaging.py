"""Use the official OpenMotion template windows to place aligned narration."""
from dataclasses import dataclass
from decimal import Decimal, ROUND_CEILING
from html.parser import HTMLParser
import re


def fixed_opening_lines(locale):
    welcome = {"zh-CN": "欢迎收看羊毛团日报", "zh-Hant": "歡迎收看羊毛團日報"}[locale]
    summary = {"zh-CN": "以下是今天的主要内容", "zh-Hant": "以下是今天的主要內容"}[locale]
    return welcome, summary


class _Clips(HTMLParser):
    def __init__(self, path):
        super().__init__()
        self.clips = []
        self.feed(path.read_text(encoding="utf-8-sig"))

    def handle_starttag(self, tag, attrs):
        value = dict(attrs)
        if value.get("data-composition-id") and value.get("data-duration"):
            self.clips.append(value)


@dataclass(frozen=True)
class PackagingClip:
    id: str
    authored_seconds: Decimal
    frames: int
    hidden_cut_frame: int | None = None


def read_packaging(master, names):
    """Read the mounted durations from the editable master and verify their sources."""
    clips = _Clips(master).clips
    root, = (c for c in clips if "data-composition-src" not in c and "data-fps" in c)
    fps = int(root["data-fps"])
    windows = {}
    for name in dict.fromkeys(names):
        mount, = (c for c in clips if c["data-composition-id"] == name
                  and c.get("data-composition-src"))
        source_path = master.parent / mount["data-composition-src"]
        source = _Clips(source_path).clips
        native, = (c for c in source if c["data-composition-id"] == name)
        authored = Decimal(mount["data-duration"])
        if not authored.is_finite() or authored <= 0 or authored != Decimal(native["data-duration"]):
            raise ValueError(f"{name}: master mount and composition duration disagree")
        clear, hidden = authored, None
        motion = source_path.read_text(encoding="utf-8")
        cut = re.search(r"\.addLabel\('hidden-cut',([\d.]+)\)", motion)
        end = re.search(r"\.set\('" + re.escape(f"#{name}-back") + r"',\{opacity:0\},([\d.]+)\)", motion)
        if cut and end and 0 < Decimal(cut[1]) < Decimal(end[1]) < authored:
            # The tape has the covered-cut architecture: the next picture mounts
            # underneath at the hidden cut and the tape is visually complete when
            # its back paper is gone, so the dead-air tail is dropped.
            hidden, clear = Decimal(cut[1]), Decimal(end[1])
        elif name == "summary-to-body":
            raise ValueError("summary-to-body: cannot verify the covered cut and visible exit")
        frame = lambda time: int((time * fps).to_integral_value(rounding=ROUND_CEILING))
        windows[name] = PackagingClip(name, authored, frame(clear), frame(hidden) if hidden is not None else None)
    return fps, windows


def quiet_resume_frame(pcm, cut_frame, *, fps, sample_rate=48000):
    """End source headroom at a frame boundary without cutting active samples.

    Search the actual PCM around an editorial cut; the caller still supplies the
    verified separation between sections. A return of cut_frame leaves the source
    untouched at that cut.
    """
    import numpy as np

    if sample_rate % fps or sample_rate % 100:
        raise ValueError("Use a sample rate aligned to frames and 10 ms PCM windows")
    samples_per_frame = sample_rate // fps
    width = sample_rate // 100
    channel_pcm = np.asarray(pcm)
    if channel_pcm.ndim == 1:
        channel_pcm = channel_pcm[:, None]
    start = cut_frame * samples_per_frame
    window = channel_pcm[start:start+120*width]
    bins = window[:len(window)//width*width].astype(np.float64).reshape(-1, width, channel_pcm.shape[1])
    rms = np.sqrt(np.mean(bins**2, axis=(1, 2)))
    floor = 32768*10**(-50/20)
    hits = np.flatnonzero(rms > floor)
    if not len(hits):
        raise ValueError(f"No verified voice onset after source frame {cut_frame}")
    # Distinguish speech from the quiet breathy noise stitched synthesis sometimes
    # leaves before a line: the voice onset is where energy rises to a fraction of
    # the local speech peak, then walks back to the end of the last truly quiet gap.
    # The breathy lead-in stays inside the replaced wipe span: the wipe is itself
    # the pause, and speech must begin on the first clear frame.
    peak = float(np.max(rms))
    thresh = max(floor, peak / 20)
    onset_bin = int(np.flatnonzero(rms >= thresh)[0])
    while onset_bin > 0 and rms[onset_bin - 1] >= floor:
        onset_bin -= 1
    resume = (start + onset_bin * width) // samples_per_frame
    return resume


@dataclass(frozen=True)
class PackagingWindow:
    clip: PackagingClip
    source_frame: int
    resume_frame: int
    start_frame: int
    clear_frame: int


class NarrationClock:
    """Immutable clock for clip mounts, narration samples, captions and picture cues."""

    def __init__(self, fps, clips, cuts):
        self.fps = fps
        self.windows = {}
        elapsed = 0
        previous = -1
        for name, source_frame, resume_frame in cuts:
            if (source_frame <= previous or resume_frame < source_frame
                    or (previous == -1 and (name != "opening-animation" or source_frame != 0))):
                raise ValueError("Packaging starts with the opener at frame zero; section cuts must follow in order")
            if name in self.windows:
                raise ValueError(f"Duplicate packaging window: {name}")
            clip = clips[name]
            start = source_frame + elapsed
            clear = start + clip.frames
            elapsed = clear - resume_frame
            self.windows[name] = PackagingWindow(clip, source_frame, resume_frame, start, clear)
            previous = resume_frame
        if not self.windows:
            raise ValueError("An opening clip is required")

    def seconds(self, frames):
        return frames / self.fps

    def frame(self, seconds):
        return round(seconds * self.fps)

    def mapped(self, seconds, *, before_window=False):
        offset = 0
        for window in self.windows.values():
            cut = self.seconds(window.source_frame)
            if seconds < cut:
                break
            resume = self.seconds(window.resume_frame)
            if (seconds == cut and before_window) or seconds < resume:
                return self.seconds(window.start_frame if before_window else window.clear_frame)
            offset = window.clear_frame - window.resume_frame
        return seconds + self.seconds(offset)

    def caption(self, start, end, *, starts_after=None):
        crossed = [w for w in self.windows.values() if start < self.seconds(w.source_frame) <= end + 0.0005]
        start = self.mapped(start) if starts_after is None else self.seconds(self.windows[starts_after].clear_frame)
        end = self.seconds(crossed[0].start_frame) if crossed else self.mapped(end, before_window=True)
        a, b = self.frame(start), self.frame(end)
        if b <= a:
            raise ValueError(f"Caption crosses packaging or has no readable frame: {a}–{b}")
        return self.seconds(a), self.seconds(b)

    def audio_parts(self, sample_rate):
        """Yield source spans followed by exact counts of silent samples.

        Only caller-verified headroom from each cut to its resume is replaced."""
        if sample_rate % self.fps:
            raise ValueError("Choose a sample rate divisible by the video frame rate")
        samples_per_frame = sample_rate // self.fps
        from_sample = 0
        for w in self.windows.values():
            to_sample = w.source_frame * samples_per_frame
            yield from_sample, to_sample, w.clip.frames * samples_per_frame
            from_sample = w.resume_frame * samples_per_frame
        yield from_sample, None, 0

    def place_welcome(self, pcm, sample_rate):
        """Fit the separately recorded welcome at frame zero without trimming speech."""
        import numpy as np

        if sample_rate % self.fps:
            raise ValueError("Choose a sample rate divisible by the video frame rate")
        frames = self.windows["opening-animation"].clear_frame
        samples = frames * (sample_rate // self.fps)
        take = np.asarray(pcm)
        if not 0 < len(take) <= samples:
            raise ValueError("The welcome take must fit inside the approved opener")
        if not take[:sample_rate // self.fps].any():
            raise ValueError("Trim leading silence so the welcome starts in the first frame")
        track = np.zeros((samples, *take.shape[1:]), dtype=take.dtype)
        track[:len(take)] = take
        return track
