"""Feed synchronized MuseTalk frames to Diana's existing RTSP publisher."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import queue
import re
import shutil
import socket
import struct
import subprocess
from tempfile import TemporaryDirectory, TemporaryFile
import threading
import textwrap
import time
import wave

FPS = 25
FRAME_SAMPLES = 48000 // FPS
PCM_BYTES = FRAME_SAMPLES * 2
TIMER_SECONDS = 4
START_BUFFER = 30
PREFILL_FRAMES = 60 * FPS
RENDER_BLOCK_SAMPLES = 75 * 48000


@contextmanager
def renderer(helper, work, python):
    import yaml

    config = helper.HOST / "renderer" / "realtime.yaml"
    installed = helper.MUSE / "scripts" / "odd_live_stream.py"
    saved_config = yaml.safe_load(config.read_text())
    if not isinstance(saved_config, dict) or len(saved_config) != 1:
        raise ValueError("REALTIME_AVATAR_CONFIGURATION")
    avatar, settings = next(iter(saved_config.items()))
    private_config = work / "realtime.yaml"
    private_config.write_text(yaml.safe_dump({avatar: dict(settings, preparation=False, audio_clips={})}))
    raw_renderer = work / "raw_renderer.py"
    raw_renderer.write_text(helper.replace_encoder(
        installed.read_text(), pad_final_batch=True, channels_last=True, tensorrt=True, overlap=True,
    ))
    jobs = work / "queue"
    (jobs / "inbox").mkdir(parents=True)
    (jobs / "out").mkdir()
    env = dict(os.environ, PYTHONPATH=str(helper.MUSE), TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD="1",
               ODD_PRIVATE_FRAME_PROBE=str(work / "frames.sock"), ODD_PRIVATE_CHANNELS_LAST="1",
               ODD_PRIVATE_TENSORRT="1", ODD_PRIVATE_TENSORRT_VAE_ONLY="1",
               ODD_PRIVATE_UNET_FP32="0", ODD_PRIVATE_VAE_FP32="0")
    for secret in ("AZURE_SPEECH_KEY", "ODD_LIVE_WORKER_KEY"):
        env.pop(secret, None)
    command = [str(python), "-u", str(raw_renderer), "--inference_config", str(private_config),
               "--unet_model_path", "models/musetalkV15/unet.pth",
               "--unet_config", "models/musetalkV15/musetalk.json", "--version", "v15",
               "--fps", str(FPS), "--batch_size", "8", "--daemon", "--daemon-queue", str(jobs)]
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(env["ODD_PRIVATE_FRAME_PROBE"])
        listener.listen(1)
        listener.settimeout(0.25)
        process = subprocess.Popen(command, cwd=helper.MUSE, env=env, stdin=subprocess.DEVNULL)
        try:
            yield listener, jobs, process
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def render_phrase(helper, runtime, wav, label, send=None):
    sent = 0
    with wave.open(str(wav), "rb") as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (48000, 1, 2):
            raise ValueError("REALTIME_AUDIO_FORMAT")
        expected = math.ceil(audio.getnframes() / FRAME_SAMPLES)

        def push(width, height, pixels):
            nonlocal sent
            if sent >= expected:
                raise ValueError("REALTIME_EXCESS_FRAMES")
            pcm = audio.readframes(FRAME_SAMPLES).ljust(PCM_BYTES, b"\0")
            if send is not None:
                send(width, height, pixels, pcm, sent, expected)
            sent += 1

        helper.probe(*runtime, wav, FPS, label, cold_timeout=900, on_frame=push)
        if sent != expected:
            raise ValueError(f"REALTIME_FRAME_COUNT {label} {sent}/{expected}")


def generate_timer(synthesize, scripted, work, seconds):
    minutes, remaining = divmod(max(5, round(seconds / 5) * 5), 60)
    parts = []
    if minutes:
        parts.append(f"{minutes} minute" + ("" if minutes == 1 else "s"))
    if remaining:
        parts.append(f"{remaining} seconds")
    caption = "We have about " + " and ".join(parts) + " left."
    wav = work / "timer.wav"
    scripted.retry_script_request(lambda: synthesize(caption, wav), "REALTIME_TIMER_RETRY", "timer",
                                  retry_rate_limit=True)
    with wave.open(str(wav), "rb") as audio:
        samples = audio.getnframes()
    fitted = work / "timer-synced.wav"
    target = TIMER_SECONDS * 48000
    rate = max(1.0, samples / target)
    if not 0 < samples <= target * 1.25:
        raise ValueError("REALTIME_TIMER_LENGTH")
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(wav),
                    "-af", f"atempo={rate:.8f},apad,atrim=end_sample={target}",
                    "-c:a", "pcm_s16le", str(fitted)], check=True, timeout=30)
    return fitted, caption


def timer_marks(rotation):
    return (0.5, 0.8, 0.9) if rotation else (0.5,)


def timer_cues(speech, duration, marks):
    cues = {}
    elapsed = 0
    next_mark = 0
    for index, (_, samples) in enumerate(speech):
        elapsed += samples / (FRAME_SAMPLES * FPS)
        while next_mark < len(marks) and (elapsed >= marks[next_mark] * duration or index == len(speech) - 1):
            cues.setdefault(index, []).append((next_mark, duration - elapsed))
            next_mark += 1
            elapsed += TIMER_SECONDS
    return cues


def render_show(helper, runtime, speech, phrases, synthesize, scripted, timer_dir, duration, send, marks):
    last_frame = None

    def send_block(parts, wav, label):
        from functools import lru_cache
        import numpy as np

        boundaries = []
        frame_end = 0
        with wave.open(str(wav), "wb") as block:
            block.setparams((1, 2, 48000, 0, "NONE", "not compressed"))
            for source, samples, caption in parts:
                with wave.open(str(source), "rb") as audio:
                    if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth(), audio.getnframes()) != (48000, 1, 2, samples):
                        raise ValueError("REALTIME_AUDIO_FORMAT")
                    pcm = audio.readframes(samples)
                if len(pcm) != samples * 2 or samples % FRAME_SAMPLES:
                    raise ValueError("REALTIME_BLOCK_AUDIO_ALIGNMENT")
                block.writeframes(pcm)
                frame_end += samples // FRAME_SAMPLES
                boundaries.append((frame_end, caption))
        caption_index = 0
        frame_start = 0

        @lru_cache(maxsize=1)
        def overlays(width, height, caption):
            return tuple(scripted.scripted_caption_overlays(width, height, caption))

        # Keep the audio slice paired with the very frame generated from it.
        def send_pair(width, height, pixels, pcm, offset, _):
            nonlocal last_frame, caption_index, frame_start
            if offset == boundaries[caption_index][0]:
                frame_start = offset
                caption_index += 1
            caption_end, caption = boundaries[caption_index]
            frame = np.frombuffer(pixels, dtype=np.uint8).reshape(height, width, 3).copy()
            for fraction, apply in overlays(width, height, caption):
                if offset - frame_start < round(fraction * (caption_end - frame_start)):
                    apply(frame)
                    break
            header = helper.HEADER.pack(width, height, 3)
            last_frame = (header, memoryview(frame).cast("B"))
            send(header + pcm, last_frame[1])

        render_phrase(helper, runtime, wav, label, send_pair)

    cues = timer_cues(speech, duration, marks)
    with ThreadPoolExecutor(max_workers=2) as executor:
        timers = {}
        for group in cues.values():
            for cue, remaining in group:
                folder = timer_dir / f"timer-{cue}"
                folder.mkdir()
                timers[cue] = executor.submit(generate_timer, synthesize, scripted, folder, remaining)
                print("REALTIME_TIMER_REQUEST", cue+1, flush=True)
        parts = []
        queued_samples = 0
        block_number = 0
        for index, ((wav, samples), caption) in enumerate(zip(speech, phrases, strict=True)):
            parts.append((wav, samples, caption))
            queued_samples += samples
            if queued_samples < RENDER_BLOCK_SAMPLES and index not in cues and index + 1 < len(speech):
                continue
            label = "cold" if block_number == 0 else f"live_{block_number}"
            send_block(parts, timer_dir / f"narration-{block_number}.wav", label)
            block_number += 1
            parts = []
            queued_samples = 0
            for cue, _ in cues.get(index, ()):
                try:
                    wav, caption = timers[cue].result(timeout=2)
                except Exception as error:
                    # Keep the reserved airtime and finish this product if TTS fails.
                    header, pixels = last_frame
                    for _ in range(TIMER_SECONDS*FPS):
                        send(header + bytes(PCM_BYTES), pixels)
                    print("REALTIME_TIMER_SKIPPED", cue+1, type(error).__name__, flush=True)
                    continue
                timer_samples = TIMER_SECONDS * 48000
                send_block([(wav, timer_samples, caption)], timer_dir / f"timer-block-{cue}.wav", f"live_timer_{cue}")
                print("REALTIME_TIMER_SENT", cue+1, flush=True)
    send(helper.HEADER.pack(0, 0, 0), b"")


@contextmanager
def buffered_show(render, directory):
    """Keep bounded frame lookahead on disk while the script is rendered live."""
    frames = queue.Queue()
    free = queue.Queue()
    for slot in range(PREFILL_FRAMES):
        free.put(slot)
    ready = threading.Event()
    stopping = threading.Event()
    packet_size = None
    count = 0

    with TemporaryFile(dir=directory) as spool, ThreadPoolExecutor(max_workers=1) as executor:
        fd = spool.fileno()

        def send(header, pixels):
            nonlocal count, packet_size
            if not pixels:
                frames.put((None, header))
                ready.set()
                return
            if packet_size is None:
                packet_size = len(pixels)
                spool_bytes = packet_size * PREFILL_FRAMES
                available_bytes = shutil.disk_usage(directory).free
                print(f"REALTIME_BUFFER_DISK frames={PREFILL_FRAMES} required_bytes={spool_bytes} "
                      f"available_bytes={available_bytes}", flush=True)
                if available_bytes < spool_bytes:
                    raise OSError("REALTIME_BUFFER_DISK_FULL: insufficient free space on the project disk")
                os.posix_fallocate(fd, 0, spool_bytes)
            if len(pixels) != packet_size:
                raise ValueError("REALTIME_FRAME_GEOMETRY_CHANGED")
            while not stopping.is_set():
                try:
                    slot = free.get(timeout=0.2)
                    break
                except queue.Empty:
                    continue
            else:
                raise RuntimeError("REALTIME_RENDER_CANCELLED")
            offset = slot * packet_size
            pending = memoryview(pixels)
            while pending:
                written = os.pwrite(fd, pending, offset)
                if written <= 0:
                    raise OSError("REALTIME_BUFFER_WRITE_FAILED")
                pending = pending[written:]
                offset += written
            frames.put((slot, header))
            count += 1
            if count == PREFILL_FRAMES:
                ready.set()

        job = executor.submit(render, send)
        try:
            while not ready.wait(0.2):
                if job.done():
                    job.result()
                    raise RuntimeError("REALTIME_RENDER_NO_FRAMES")
            if job.done():
                job.result()
            if count == 0:
                raise RuntimeError("REALTIME_RENDER_NO_FRAMES")

            def publish(wire):
                while True:
                    try:
                        slot, header = frames.get(timeout=0.2)
                    except queue.Empty:
                        if job.done():
                            job.result()
                            raise RuntimeError("REALTIME_RENDER_NO_END_MARKER")
                        continue
                    if slot is None:
                        job.result()
                        wire.sendall(header)
                        return
                    pixels = os.pread(fd, packet_size, slot * packet_size)
                    if len(pixels) != packet_size:
                        raise EOFError("REALTIME_BUFFER_READ_FAILED")
                    free.put(slot)
                    wire.sendall(header)
                    wire.sendall(pixels)

            yield publish
        finally:
            stopping.set()


def render_rotation_file(spool, directory, expected, render, cancelled):
    """Write one complete presentation before exposing it to the player."""
    count = 0
    packet_size = None
    ended = False

    def send(header, pixels):
        nonlocal count, packet_size, ended
        if cancelled.is_set():
            raise RuntimeError("REALTIME_RENDER_CANCELLED")
        if ended:
            raise ValueError("REALTIME_PACKET_AFTER_END")
        if not pixels:
            if count != expected:
                raise ValueError(f"REALTIME_FULL_SHOW_FRAME_COUNT {count}/{expected}")
            spool.write(header)
            ended = True
            return
        if count >= expected:
            raise ValueError("REALTIME_EXCESS_FRAMES")
        size = len(header) + len(pixels)
        if packet_size is None:
            packet_size = size
            required_bytes = size * expected + struct.calcsize("!III")
            free_bytes = shutil.disk_usage(directory).free
            print(f"REALTIME_FULL_SHOW_DISK frames={expected} required_bytes={required_bytes} "
                  f"available_bytes={free_bytes}", flush=True)
            if free_bytes < required_bytes:
                raise OSError("REALTIME_FULL_SHOW_DISK_FULL")
            os.posix_fallocate(spool.fileno(), 0, required_bytes)
        if size != packet_size:
            raise ValueError("REALTIME_FRAME_GEOMETRY_CHANGED")
        spool.write(header)
        spool.write(pixels)
        count += 1

    render(send)
    if not ended:
        raise ValueError("REALTIME_RENDER_NO_END_MARKER")
    if spool.tell() != packet_size * expected + struct.calcsize("!III"):
        raise OSError("REALTIME_FULL_SHOW_FILE_SIZE")


@contextmanager
def ready_rotation_show(path, work, expected, render, cancelled):
    cached = path.is_file()
    with (path.open("rb") if cached else TemporaryFile(dir=work)) as spool:
        if cached:
            path.unlink()
            print("REALTIME_NEXT_PRESENTATION_USED", flush=True)
        else:
            render_rotation_file(spool, work, expected, render, cancelled)
            spool.seek(0)

        def publish(wire):
            while chunk := spool.read(1024 * 1024):
                wire.sendall(chunk)

        yield publish


def await_release(post, base, key, show_id, scripted, process):
    """Keep the model warm while the operator is on the Go live screen."""
    while process.poll() is None:
        state = scripted.retry_script_request(
            lambda: post(base, "/api/odd-tv/worker/control", key, {}), "REALTIME_CONTROL_RETRY", show_id)
        if state.get("desired_state") != "running" or state.get("show_id") != show_id:
            return None
        payload = {"scripted_presentation": True, "scripted_render_version": 2,
                   "adaptive_qna_version": 1, "prepare_only_version": 1, "realtime_presentation_version": 1,
                   "request_id": os.urandom(12).hex()}
        released = scripted.retry_script_request(
            lambda: post(base, "/api/odd-tv/worker/next", key, payload), "REALTIME_RELEASE_RETRY", show_id)
        if released.get("lease_token"):
            if (released.get("show_id") == show_id and not released.get("hold_for_release")
                    and released.get("reuse_prepared_clips")):
                return released["lease_token"]
            # A changed show must be processed through the normal worker entry point.
            post(base, "/api/odd-tv/worker/ack", key, {
                "drop_key": released["drop_key"], "lease_token": released["lease_token"], "aired": False,
            })
            if released.get("show_id") != show_id:
                return None
        time.sleep(2)
    raise RuntimeError("REALTIME_RENDERER_EXITED_WHILE_READY")


def presentation_phrases(scripted, text):
    combined = scripted.combine_short_sentences(re.split(r"(?<=[.!?])\s+|\n+", text.strip()))
    return [part for phrase in combined
            for part in textwrap.wrap(phrase, width=190, break_long_words=False, break_on_hyphens=False)]


def speech_key(text, target_ms):
    return sha256(f"natural-v2\n{target_ms}\n{text}".encode()).hexdigest()


def take_prefetched_speech(cache, work, text, target_ms, phrase_count):
    try:
        metadata = json.loads((cache / "speech.json").read_text())
        if (metadata["key"] != speech_key(text, target_ms) or
                len(metadata["samples"]) != phrase_count):
            return None
        speech = work / "prefetched"
        for index, count in enumerate(metadata["samples"]):
            with wave.open(str(cache / f"{index}.wav"), "rb") as audio:
                if (audio.getnframes() != count or count <= 0
                        or (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (48000, 1, 2)):
                    return None
        cache.rename(speech)
        parts = [(speech / f"{index}.wav", count) for index, count in enumerate(metadata["samples"])]
        return parts, metadata.get("fitted") is True
    except (OSError, ValueError, KeyError, TypeError, EOFError, wave.Error):
        return None


def prefetch_next_speech(post, base, key, show_id, scripted, synthesize, output, stopping, helper, runtime):
    try:
        for _ in range(8):
            try:
                reply = post(base, "/api/odd-tv/worker/rotation-next", key, {"show_id": show_id})
            except OSError:
                reply = {}
            next_show = reply.get("next")
            if next_show:
                break
            if stopping.wait(12):
                return
        else:
            return
        text = next_show["script_text"]
        target_ms = next_show["presentation_target_ms"]
        narration_ms = target_ms - len(timer_marks(True))*TIMER_SECONDS*1000
        phrases = presentation_phrases(scripted, text)
        if not 2 <= len(phrases) <= 420 or narration_ms <= 0:
            return
        with TemporaryDirectory(prefix="rotation-prefetch-", dir=output) as directory:
            work = Path(directory)
            natural = scripted.synthesize_script(synthesize, phrases, work)
            try:
                speech, _, _ = scripted.rotation_speech(
                    synthesize, text, lambda value: phrases, work, narration_ms, natural_speech=natural,
                )
                fitted = True
            except scripted.ScriptLengthError:
                # Keep the measured take so the opening job can revise the
                # text immediately if the next product needs a different read.
                speech = natural
                fitted = False
            if stopping.is_set():
                return
            staged = work / "ready"
            staged.mkdir(mode=0o700)
            for index, (wav, _) in enumerate(speech):
                wav.rename(staged / f"{index}.wav")
            (staged / "speech.json").write_text(json.dumps({
                "key": speech_key(text, narration_ms), "samples": [count for _, count in speech], "fitted": fitted,
            }))
            cache = output / "rotation-next-speech"
            if cache.exists():
                shutil.rmtree(cache)
            staged.rename(cache)
            print("REALTIME_NEXT_SPEECH_READY" if fitted else "REALTIME_NEXT_SPEECH_MEASURED", show_id, flush=True)
            if fitted:
                cached_speech = [(cache / f"{index}.wav", count) for index, (_, count) in enumerate(speech)]
                pending = output / "rotation-next-presentation.pending"
                try:
                    with pending.open("xb") as spool:
                        render_rotation_file(spool, output, target_ms * FPS // 1000, lambda send: render_show(
                            helper, runtime, cached_speech, phrases, synthesize, scripted, work,
                            target_ms / 1000, send, timer_marks(True),
                        ), stopping)
                    pending.rename(cache / "presentation.raw")
                finally:
                    pending.unlink(missing_ok=True)
                print("REALTIME_NEXT_PRESENTATION_READY", show_id, flush=True)
    except Exception as error:
        print("REALTIME_NEXT_SPEECH_FAILED", show_id, type(error).__name__, flush=True)


def prepare_realtime(worker, base, key, response):
    import odd_live_raw_renderer as helper
    import odd_live_scripted as scripted

    post = worker["post_json"]
    output = worker["OUTPUT"]
    ready = output / "ready"
    show_id = response["show_id"]
    target_ms = response["presentation_target_ms"]
    lease = {name: response[name] for name in ("drop_key", "lease_token")}

    public_timing_set = False
    pending = ready / f"raw-{show_id}.ready.json"
    ready.mkdir(parents=True, exist_ok=True, mode=0o700)
    text = response["script_text"]
    phrases = presentation_phrases(scripted, text)
    stopping_prefetch = threading.Event()
    marks = timer_marks(response.get("rotation_prefetch"))
    narration_ms = target_ms - len(marks)*TIMER_SECONDS*1000
    try:
        (output / "rotation-next-presentation.pending").unlink(missing_ok=True)
        if not 2 <= len(phrases) <= 420 or narration_ms <= 0:
            raise ValueError("REALTIME_SCRIPT_SEGMENT_LIMIT")
        with TemporaryDirectory(prefix="rt-", dir=output) as root, TemporaryDirectory(prefix="odd-gpu-") as scratch:
            work = Path(root)
            speech = None
            natural = None
            revision = None
            rotation = response.get("rotation_prefetch") is True
            if rotation:
                prefetched = take_prefetched_speech(output / "rotation-next-speech", work, text, narration_ms, len(phrases))
                if prefetched is not None:
                    parts, fitted = prefetched
                    if fitted:
                        speech = parts
                    else:
                        natural = parts
                    print("REALTIME_PREFETCHED_SPEECH_USED", show_id, flush=True)
            if speech is None and rotation:
                def revise(words, measured_ms):
                    return scripted.request_rotation_revision(base, key, lease, narration_ms, words, measured_ms)

                speech, phrases, revision = scripted.rotation_speech(
                    worker["synthesize_azure"], text, lambda value: presentation_phrases(scripted, value),
                    work, narration_ms, revise, natural_speech=natural,
                )
            elif speech is None:
                speech = scripted.timed_script(worker["synthesize_azure"], phrases, work, narration_ms)
            python = helper.ROOT / ".venv-tensorrt-test/bin/python"
            with renderer(helper, Path(scratch), python) as runtime, socket.socket(socket.AF_UNIX) as listener, \
                    ThreadPoolExecutor(max_workers=1) as prefetch:
                def render(send):
                    render_show(helper, runtime, speech, phrases, worker["synthesize_azure"],
                                scripted, work, target_ms / 1000, send, marks)

                rotation_file = work / "prefetched" / "presentation.raw"
                presentation = (ready_rotation_show(rotation_file, work, target_ms * FPS // 1000, render, stopping_prefetch)
                                if rotation else buffered_show(render, work))
                with presentation as publish:
                    print("REALTIME_FULL_SHOW_READY" if rotation else "REALTIME_PREFILL_READY", show_id, flush=True)
                    if response.get("hold_for_release"):
                        scripted.retry_script_request(
                            lambda: post(base, "/api/odd-tv/worker/prepared", key,
                                         {**lease, "presentation_duration_ms": target_ms, "hold_for_release": True}),
                            "REALTIME_HOLD_RETRY", show_id,
                        )
                        print("REALTIME_READY_FOR_RELEASE", show_id, flush=True)
                        token = await_release(post, base, key, show_id, scripted, runtime[2])
                        if token is None:
                            return
                        lease["lease_token"] = token
                    sock = work / "tv.sock"
                    listener.bind(str(sock))
                    listener.listen(1)
                    prepared = {**lease, "presentation_duration_ms": target_ms}
                    if revision is not None:
                        prepared["rotation_script"] = revision
                    timing = scripted.retry_script_request(
                        lambda: post(base, "/api/odd-tv/worker/prepared", key, prepared),
                        "REALTIME_PREPARE_RETRY", show_id,
                    )
                    public_timing_set = True
                    start = datetime.fromisoformat(timing["play_after"].replace("Z", "+00:00")).timestamp()
                    end = datetime.fromisoformat(timing["end_at"].replace("Z", "+00:00")).timestamp()
                    staging = work / "job.json"
                    staging.write_text(json.dumps({
                        **lease, "scripted_show": show_id, "question_id": None, "raw_socket": str(sock),
                        "play_after": start, "lease_expires_at": end, "frame_count": target_ms * FPS // 1000,
                    }))
                    staging.replace(pending)
                    print("REALTIME_PLAYER_QUEUED", show_id, flush=True)
                    now = time.time()
                    listener.settimeout(max(1, min(end, max(start + 10, now + 20)) - now))
                    try:
                        wire, _ = listener.accept()
                    except socket.timeout as error:
                        raise TimeoutError(f"REALTIME_LOCAL_PLAYER_TIMEOUT show={show_id}") from error
                    try:
                        with wire:
                            print("REALTIME_PLAYER_CONNECTED", show_id, flush=True)
                            wire.settimeout(12)
                            if rotation:
                                prefetch.submit(prefetch_next_speech, post, base, key, show_id, scripted,
                                                worker["synthesize_azure"], output, stopping_prefetch, helper, runtime)
                            publish(wire)
                    except BaseException:
                        stopping_prefetch.set()
                        raise
                    print("REALTIME_PRESENTATION_SENT", show_id, flush=True)
    except Exception as error:
        try:
            post(base, "/api/odd-tv/worker/ack", key, {**lease, "aired": False,
                 "script_preparation_failed": True, "stream_delivery_failed": public_timing_set,
                 "script_error": "script_length" if isinstance(error, scripted.ScriptLengthError) else "render_failed",
                 "script_measured_ms": getattr(error, "measured_ms", None)})
        except Exception as ack_error:
            print("REALTIME_FAILURE_ACK", type(ack_error).__name__, flush=True)
        raise
    finally:
        stopping_prefetch.set()
        pending.unlink(missing_ok=True)


class LiveFrames:
    """Read ahead on a background thread and take complete A/V pairs at 25 FPS."""
    def __init__(self, path, expected, compose, width, height):
        self.frames = queue.Queue(maxsize=START_BUFFER)
        self.ready = threading.Event()
        self.closed = threading.Event()
        self.error = None
        self.last_frame = None
        self.wire = socket.socket(socket.AF_UNIX)
        self.wire.settimeout(15)
        try:
            self.wire.connect(str(path))
        except BaseException:
            self.wire.close()
            raise
        reader = threading.Thread(target=self.read, args=(expected, compose, width, height), daemon=True)
        reader.start()
        if not self.ready.wait(timeout=6) or self.error:
            self.close()
            raise RuntimeError("REALTIME_START_BUFFER_FAILED") from self.error

    def read(self, expected, compose, width, height):
        import numpy as np
        from odd_live_raw_renderer import HEADER, read_exact

        try:
            with self.wire.makefile("rb") as stream:
                for offset in range(expected):
                    w, h, channels = HEADER.unpack(read_exact(stream, HEADER.size))
                    if not 0 < w <= 4096 or not 0 < h <= 4096 or channels != 3:
                        raise ValueError("REALTIME_INVALID_FRAME")
                    pcm = read_exact(stream, PCM_BYTES)
                    pixels = read_exact(stream, w * h * channels)
                    frame = np.frombuffer(pixels, dtype=np.uint8).reshape(h, w, channels)
                    if frame.shape[:2] != (height, width):
                        frame = compose(frame, width, height)
                    if offset == 0:
                        self.last_frame = frame
                    if offset == expected - 1 and HEADER.unpack(read_exact(stream, HEADER.size)) != (0, 0, 0):
                        raise ValueError("REALTIME_MISSING_END_MARKER")
                    while not self.closed.is_set():
                        try:
                            self.frames.put((frame, pcm), timeout=0.2)
                            break
                        except queue.Full:
                            continue
                    else:
                        return
                    if offset + 1 == min(START_BUFFER, expected):
                        self.ready.set()
        except Exception as error:
            self.error = error
        finally:
            self.close()
            self.ready.set()

    def take(self):
        try:
            frame, pcm = self.frames.get(timeout=0.2)
        except queue.Empty:
            if self.error:
                raise RuntimeError("REALTIME_STREAM_FAILED") from self.error
            raise
        self.last_frame = frame
        return frame, pcm

    def close(self):
        self.closed.set()
        try:
            self.wire.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.wire.close()
