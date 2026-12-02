"""Measure Diana's raw MuseTalk frame stream without rendering a video file."""
import argparse
import ast
from collections import deque
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import signal
import socket
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory, TemporaryFile
import time
import wave

ROOT = Path.home() / "odd-ai-humans"
MUSE = ROOT / "MuseTalk"
HOST = ROOT / "output" / "odd-live-host"
HEADER = struct.Struct("!III")

RAW_ENCODER = '''
from concurrent.futures import ThreadPoolExecutor as _RawGPUExecutor

# The raw renderer handles one job at a time. Keep that job's GPU work on
# the same thread across phrases so warmed GPU-library state is reusable.
_raw_gpu_executor = _RawGPUExecutor(max_workers=1, thread_name_prefix="odd-live-gpu")


def _raw_prefetch_batches(batches):
    from contextlib import suppress

    def fetch():
        with torch.no_grad():
            return next(batches, None)

    pending = _raw_gpu_executor.submit(fetch)
    try:
        while True:
            decoded = pending.result()
            if decoded is None:
                return
            pending = _raw_gpu_executor.submit(fetch)
            yield decoded
    finally:
        # If a viewer disconnects, drain an already-running batch before
        # the renderer starts the next request. Preserve the original error.
        if not pending.cancel():
            with suppress(Exception):
                pending.result()


def encode_speech_clip(avatar, audio_path, output_path, fps):
    import os
    import socket
    import struct
    import traceback
    import warnings

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as wire:
        wire.connect(os.environ["ODD_PRIVATE_FRAME_PROBE"])
        if not getattr(avatar, "_raw_probe_gpu_configured", False):
            channels_last = os.environ.get("ODD_PRIVATE_CHANNELS_LAST") == "1"
            tensorrt = os.environ.get("ODD_PRIVATE_TENSORRT") == "1"
            vae_only = os.environ.get("ODD_PRIVATE_TENSORRT_VAE_ONLY") == "1"
            if os.environ.get("ODD_PRIVATE_UNET_FP32") == "1":
                unet.model.to(dtype=torch.float32)
            if os.environ.get("ODD_PRIVATE_VAE_FP32") == "1":
                vae.vae.to(dtype=torch.float32)
            if channels_last:
                unet.model.to(memory_format=torch.channels_last)
                vae.vae.to(memory_format=torch.channels_last)
            avatar._raw_probe_unet = unet.model
            if tensorrt:
                import torch_tensorrt

                if not vae_only:
                    avatar._raw_probe_unet = torch.compile(unet.model, backend="torch_tensorrt", dynamic=False)
                vae.vae.decoder = torch.compile(vae.vae.decoder, backend="torch_tensorrt", dynamic=False)
                print(f"RAW_TENSORRT_BUILD torch={torch.__version__} "
                      f"torch_tensorrt={torch_tensorrt.__version__} "
                      f"unet_backend={'pytorch' if vae_only else 'tensorrt'} vae_backend=tensorrt", flush=True)
            print(f"RAW_GPU_CONFIG channels_last={channels_last} tensorrt={tensorrt} "
                  f"unet_dtype={unet.model.dtype} vae_dtype={vae.vae.dtype} "
                  f"cudnn={torch.backends.cudnn.version()} "
                  f"cudnn_benchmark={torch.backends.cudnn.benchmark}", flush=True)
            avatar._raw_probe_gpu_configured = True

        def send_frame(frame, _audio):
            height, width, channels = frame.shape
            if channels != 3 or str(frame.dtype) != "uint8":
                raise ValueError("Expected BGR24 frames.")
            wire.sendall(struct.pack("!III", width, height, channels))
            wire.sendall(frame.tobytes())

        with warnings.catch_warnings():
            warnings.filterwarnings("error", message="invalid value encountered in cast",
                                    category=RuntimeWarning, module="musetalk[.]models[.]vae$")
            try:
                avatar.inference_stream(audio_path, fps, send_frame)
            except RuntimeWarning as error:
                print(f"RAW_LIVE_QUALITY_FAILED stage=VAE_PIXELS reason={error}", flush=True)
                raise
            except Exception:
                traceback.print_exc()
                raise
        wire.sendall(struct.pack("!III", 0, 0, 0))
'''


def instrument_gpu_batches(source, pad_final_batch, channels_last=False, tensorrt=False, overlap=False):
    import textwrap
    stream_methods = [node for node in ast.walk(ast.parse(source))
                      if isinstance(node, ast.FunctionDef) and node.name == "inference_stream"]
    if len(stream_methods) != 1:
        raise ValueError("Expected exactly one MuseTalk inference_stream method.")
    [method] = stream_methods
    batches = [node for node in method.body if isinstance(node, ast.For)
               and isinstance(node.iter, ast.Call) and isinstance(node.iter.func, ast.Name)
               and node.iter.func.id == "datagen"]
    if len(batches) != 1:
        raise ValueError("Expected exactly one MuseTalk frame batch loop.")
    [batch] = batches
    original = ast.get_source_segment(source, batch)
    start = "            if torch.cuda.is_available():"
    end = "            vae_seconds += time.perf_counter() - stage_start\n"
    guard = "if frame_index >= total_frames:\n                    break"
    if original.count(end) != 1 or guard not in original or start not in original:
        raise ValueError("MuseTalk batch timers or frame limit changed.")
    before = """            input_batch_size = len(latent_batch)
            previous_unet = unet_seconds
            previous_vae = vae_seconds
"""
    if pad_final_batch:
        before += """            missing = self.batch_size - input_batch_size
            if missing > 0:
                whisper_batch = torch.cat((whisper_batch, whisper_batch[-1:].expand(missing, *whisper_batch.shape[1:])))
                latent_batch = torch.cat((latent_batch, latent_batch[-1:].expand(missing, *latent_batch.shape[1:])))
"""
    after = """            unet_batch_seconds = unet_seconds - previous_unet
            vae_batch_seconds = vae_seconds - previous_vae
            if input_batch_size != len(latent_batch) or unet_batch_seconds + vae_batch_seconds >= 0.75:
                print(f"RAW_GPU_BATCH offset={frame_index} input={input_batch_size} "
                      f"gpu={len(latent_batch)} unet_s={unet_batch_seconds:.3f} "
                      f"vae_s={vae_batch_seconds:.3f}", flush=True)
"""
    replacement = original.replace(start, before + start, 1).replace(end, end + after, 1)
    if tensorrt:
        unet_call = "pred_latents = unet.model("
        if replacement.count(unet_call) != 1:
            raise ValueError("MuseTalk UNet call changed.")
        replacement = replacement.replace(unet_call,
                                           "audio_feature_batch = audio_feature_batch.to(dtype=unet.model.dtype)\n"
                                           "            pred_latents = self._raw_probe_unet(", 1)
        convert_latents = "            pred_latents = pred_latents.to("
        if replacement.count(convert_latents) != 1:
            raise ValueError("MuseTalk VAE input conversion changed.")
        replacement = replacement.replace(convert_latents, """            if not torch.isfinite(pred_latents).all().item():
                print("RAW_LIVE_QUALITY_FAILED stage=UNET_LATENTS reason=nonfinite", flush=True)
                raise ValueError("MuseTalk UNet produced nonfinite latents.")
""" + convert_latents, 1)
        decode_call = "            recon = vae.decode_latents(pred_latents)"
        if replacement.count(decode_call) != 1:
            raise ValueError("MuseTalk VAE call changed.")
        replacement = replacement.replace(decode_call, """            if vae.vae.dtype != unet.model.dtype and not torch.isfinite(pred_latents).all().item():
                print("RAW_LIVE_QUALITY_FAILED stage=VAE_INPUT reason=nonfinite_after_cast", flush=True)
                raise ValueError("MuseTalk latents overflowed when converted to the VAE dtype.")
""" + decode_call, 1)
    if channels_last:
        for variable in ("latent_batch", "pred_latents"):
            conversions = [node for node in batch.body if isinstance(node, ast.Assign)
                           and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name)
                           and node.targets[0].id == variable and isinstance(node.value, ast.Call)
                           and isinstance(node.value.func, ast.Attribute) and node.value.func.attr == "to"
                           and isinstance(node.value.func.value, ast.Name) and node.value.func.value.id == variable]
            if len(conversions) != 1:
                raise ValueError(f"MuseTalk {variable} conversion changed.")
            conversion = ast.get_source_segment(source, conversions[0])
            replacement = replacement.replace(conversion,
                                               conversion[:-1] + ", memory_format=torch.channels_last)", 1)
    lines = source.splitlines(keepends=True)
    indent = " " * batch.col_offset
    replacement = indent + replacement
    if overlap:
        boundary = "            for res_frame in recon:\n"
        if replacement.count(boundary) != 1:
            raise ValueError("MuseTalk frame blending loop changed.")
        gpu, cpu = replacement.split(boundary, 1)
        gpu = gpu.replace("offset={frame_index}", "offset={batch_offset}")
        replacement = (
            indent + "def decode_batches():\n"
            + indent + "    nonlocal unet_seconds, vae_seconds\n"
            + indent + "    batch_offset = 0\n"
            + textwrap.indent(gpu, "    ")
            + indent + "        batch_offset += input_batch_size\n"
            + indent + "        yield recon\n\n"
            + indent + "for recon in _raw_prefetch_batches(decode_batches()):\n"
            + boundary + cpu
        )
    return "".join(lines[:batch.lineno - 1]) + replacement + "\n" + "".join(lines[batch.end_lineno:])


def replace_encoder(source, *, pad_final_batch=False, trace_batches=False, channels_last=False, tensorrt=False,
                    overlap=False):
    original = [node for node in ast.parse(source).body
                if isinstance(node, ast.FunctionDef) and node.name == "encode_speech_clip"]
    if len(original) != 1 or "avatar.inference_stream" not in ast.get_source_segment(source, original[0]):
        raise ValueError("Diana's direct MuseTalk renderer was not found.")
    [encoder] = original
    lines = source.splitlines(keepends=True)
    updated = "".join(lines[:encoder.lineno - 1]) + RAW_ENCODER + "".join(lines[encoder.end_lineno:])
    if pad_final_batch or trace_batches or channels_last or tensorrt or overlap:
        updated = instrument_gpu_batches(updated, pad_final_batch, channels_last, tensorrt, overlap)
    compile(updated, "private-raw-renderer", "exec")
    return updated


def wav_duration(path):
    with wave.open(str(path), "rb") as audio:
        return audio.getnframes() / audio.getframerate()


def select_audio(count=1, maximum_seconds=18):
    paths = list(HOST.glob("script-*/part-*/synced.wav")) + list(HOST.glob("turn-*/part-*/speech.wav"))
    selected = []
    for path in sorted(paths, key=lambda item: item.stat().st_mtime, reverse=True):
        try:
            if 4 <= wav_duration(path) <= maximum_seconds:
                selected.append(path)
                if len(selected) == count:
                    return selected
        except (OSError, EOFError, wave.Error):
            continue
    raise ValueError(f"Found {len(selected)} recent speech WAVs of 4–{maximum_seconds:g} seconds; need {count}.")


def pad_audio(path, destination, seconds):
    with wave.open(str(path), "rb") as source:
        params = source.getparams()
        target = round(seconds * params.framerate)
        if params.sampwidth != 2 or params.nframes > target:
            raise ValueError("Fixed-duration probe requires 16-bit PCM and an input that fits.")
        samples = source.readframes(params.nframes)
    with wave.open(str(destination), "wb") as output:
        output.setparams(params)
        output.writeframes(samples.ljust(target * params.nchannels * params.sampwidth, b"\0"))
    return destination


def read_exact(stream, size):
    block = stream.read(size)
    if len(block) != size:
        raise EOFError("MuseTalk stopped sending frames.")
    return block


def frame_metrics(stream, fps, started, duration, on_first_frame, on_frame=None):
    arrivals = []
    while True:
        width, height, channels = HEADER.unpack(read_exact(stream, HEADER.size))
        if (width, height, channels) == (0, 0, 0):
            break
        if not 0 < width <= 4096 or not 0 < height <= 4096 or channels != 3:
            raise ValueError("MuseTalk sent invalid frame geometry.")
        pixels = read_exact(stream, width * height * channels)
        arrivals.append(time.monotonic() - started)
        if len(arrivals) == 1:
            on_first_frame(arrivals[0])
        if on_frame is not None:
            on_frame(width, height, pixels)
    if not arrivals:
        raise ValueError("MuseTalk did not produce frames.")
    minimum_frames = int(duration * fps) - 1
    if len(arrivals) < minimum_frames:
        raise ValueError(f"MuseTalk sent {len(arrivals)} frames, expected at least {minimum_frames}.")
    return {
        "frames": len(arrivals),
        "first_frame_s": round(arrivals[0], 2),
        "total_s": round(arrivals[-1], 2),
        "throughput_fps": round((len(arrivals) - 1) / max(0.001, arrivals[-1] - arrivals[0]), 2),
        "minimum_start_buffer_s": round(max(at - index / fps for index, at in enumerate(arrivals)), 2),
        "audio_s": round(duration, 2),
    }


def probe(listener, queue_path, process, audio, fps, label, *, cold_timeout=180, on_frame=None):
    target = queue_path / "inbox" / f"raw-probe-{label}.json"
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps({"job_id": target.stem, "audio_path": str(audio)}))
    started = time.monotonic()
    temporary.replace(target)
    print(f"RAW_LIVE_WAIT phase={label} stage=renderer_connect", flush=True)
    while time.monotonic() - started < 180:
        try:
            connection, _ = listener.accept()
            break
        except TimeoutError:
            result = queue_path / "out" / target.name
            if process.poll() is not None or result.is_file():
                raise RuntimeError(f"{label}: MuseTalk exited or finished the job before connecting.")
    else:
        raise TimeoutError(f"{label}: MuseTalk did not connect within 180s.")
    with connection:
        first_frame_timeout = cold_timeout if label == "cold" else 45
        connection.settimeout(first_frame_timeout)
        print(f"RAW_LIVE_WAIT phase={label} stage=first_frame timeout_s={first_frame_timeout}", flush=True)

        def first_frame(elapsed):
            print(f"RAW_LIVE_FIRST_FRAME phase={label} seconds={elapsed:.2f}", flush=True)
            connection.settimeout(30)

        with connection.makefile("rb") as stream:
            try:
                metrics = frame_metrics(stream, fps, started, wav_duration(audio), first_frame, on_frame)
            except TimeoutError as error:
                raise TimeoutError(f"{label}: MuseTalk stopped responding while reading frames.") from error
    print(f"RAW_LIVE_{label.upper()} fps={fps} " + " ".join(f"{key}={value}" for key, value in metrics.items()), flush=True)
    return started, metrics


def probe_sequence(listener, queue_path, process, audio, fps, max_buffer=None):
    origin = time.monotonic()
    audio_elapsed = 0.0
    buffer_seconds = 0.0
    frames = 0
    frame_count_ok = True
    for index, sample in enumerate(audio, start=1):
        started, metrics = probe(listener, queue_path, process, sample, fps, f"phrase_{index}")
        buffer_seconds = max(buffer_seconds, started - origin + metrics["minimum_start_buffer_s"] - audio_elapsed)
        duration = wav_duration(sample)
        audio_elapsed += duration
        frames += metrics["frames"]
        frame_count_ok &= metrics["frames"] >= round(duration * fps)
    wall_seconds = time.monotonic() - origin
    print(f"RAW_LIVE_SEQUENCE fps={fps} phrases={len(audio)} audio_s={audio_elapsed:.2f} "
          f"wall_s={wall_seconds:.2f} minimum_start_buffer_s={buffer_seconds:.2f}", flush=True)
    if max_buffer is not None:
        passed = frame_count_ok and buffer_seconds <= max_buffer and wall_seconds <= audio_elapsed
        print(f"RAW_LIVE_TIMING_GATE result={'pass' if passed else 'fail'} "
              f"target_fps={fps} delivered_frames={frames} frames_on_count={frame_count_ok} "
              f"max_buffer_s={max_buffer:g} render_to_audio={wall_seconds / audio_elapsed:.3f}", flush=True)


def write_preview_audio(samples, destination, fps):
    expected = []
    frame_samples = 48000 // fps
    with wave.open(str(destination), "wb") as output:
        output.setparams((1, 2, 48000, 0, "NONE", "not compressed"))
        for sample in samples:
            with wave.open(str(sample), "rb") as source:
                if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, 48000):
                    raise ValueError("Preview requires mono 48 kHz PCM16 speech.")
                count = source.getnframes()
                frames = (count + frame_samples - 1) // frame_samples
                pcm = source.readframes(count)
                if len(pcm) != count * 2:
                    raise ValueError("Preview speech is truncated.")
                output.writeframes(pcm.ljust(frames * frame_samples * 2, b"\0"))
                expected.append(frames)
    return expected


@contextmanager
def browser_preview(audio, fps, port, *, rehearsal=None, captions=None):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from queue import Empty, Full, Queue
    from threading import Condition, Thread

    encoder = None
    geometry = None
    reader = None
    audio_writer = None
    audio_queue = Queue(maxsize=fps * 2)
    changed = Condition()
    video_size = 0
    finished = False
    errors = []
    buffer_limit = (1024 if rehearsal else 128) * 1024 * 1024

    class PreviewHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/":
                page = (b'<!doctype html><meta charset="utf-8"><title>Chloe preview</title>'
                        b'<body style="background:#111;color:#fff;font:16px sans-serif;text-align:center">'
                        b'<h1>Chloe preview</h1><video controls autoplay playsinline '
                        b'style="width:min(96vw,1100px)" src="/chloe.webm"></video></body>')
                if rehearsal:
                    page += """
<div id="offer"></div><div id="clock"></div>
<script>
const player=document.querySelector('video');
const track=player.addTextTrack('captions','English','en');
track.mode='showing';
let next=0;
async function update(){
  try{
    const reply=await fetch('/rehearsal.json?after='+next,{cache:'no-store'});
    const {product,scheduled_at,end_at,cues}=await reply.json();
    if(product){
      const price=product.price_verified&&product.currency?
        new Intl.NumberFormat('en-US',{style:'currency',currency:product.currency}):null;
      const label=document.querySelector('#offer');
      label.textContent=product.title+' · '+(product.retailer_name||'Featured find');
      if(price){
        label.append(' · '+price.format(product.price));
        if(product.reference_price){
          const old=document.createElement('s');
          old.textContent=price.format(product.reference_price);
          label.append(' · Seller list ',old,' · Save '+price.format(product.reference_price-product.price));
        }
      }
    }
    const start=Date.parse(scheduled_at), end=Date.parse(end_at), now=Date.now();
    const left=Math.max(0,Math.ceil(((start>now?start:end)-now)/1000));
    document.querySelector('#clock').textContent=
      (start>now?'Starts in ':end?'Time left ':'')+
      (end||start?[Math.floor(left/60),left%60].map(n=>String(n).padStart(2,'0')).join(':'):'');
    for(const cue of cues){track.addCue(new VTTCue(cue[0],cue[1],cue[2]));next++;}
  }catch{}
}
update();setInterval(update,1000);
</script>""".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(page)))
                self.end_headers()
                self.wfile.write(page)
            elif rehearsal and self.path.startswith("/rehearsal.json?after="):
                try:
                    offset=max(0,int(self.path.rsplit("=",1)[1]))
                except ValueError:
                    self.send_error(400)
                    return
                payload=json.dumps({**rehearsal,"cues":captions[offset:]}).encode()
                self.send_response(200)
                self.send_header("Content-Type","application/json")
                self.send_header("Cache-Control","no-store")
                self.send_header("Content-Length",str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            elif self.path == "/chloe.webm":
                self.send_response(200)
                self.send_header("Content-Type", "video/webm")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                offset = 0
                try:
                    while True:
                        with changed:
                            changed.wait_for(lambda: offset < video_size or finished)
                            available = min(65536, video_size - offset)
                        chunk = os.pread(spool.fileno(), available, offset) if available else b""
                        if not chunk:
                            return
                        self.wfile.write(chunk)
                        offset += len(chunk)
                except (OSError, ValueError):
                    return
            else:
                self.send_error(404)

    def read_output():
        nonlocal finished, video_size
        try:
            with encoder.stdout as stream:
                while chunk := stream.read1(65536):
                    with changed:
                        if video_size + len(chunk) > buffer_limit:
                            raise ValueError("Preview exceeded its memory buffer.")
                        spool.write(chunk)
                        video_size += len(chunk)
                        changed.notify_all()
        except (OSError, ValueError) as error:
            errors.append(error)
            encoder.kill()
        finally:
            with changed:
                finished = True
                changed.notify_all()

    def write_audio(fd):
        try:
            with os.fdopen(fd, "wb") as stream:
                while (chunk := audio_queue.get()) is not None:
                    stream.write(chunk)
        except OSError as error:
            errors.append(error)

    def queue_audio(chunk):
        while encoder.poll() is None and not errors:
            try:
                audio_queue.put(chunk, timeout=0.25)
                return
            except Full:
                continue
        raise RuntimeError("Preview audio pipe failed.") from (errors[0] if errors else None)

    server = ThreadingHTTPServer(("127.0.0.1", port), PreviewHandler)
    spool = TemporaryFile(buffering=0)
    server_thread = Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    def send(width, height, pixels, pcm=None):
        nonlocal encoder, geometry, reader, audio_writer
        if audio is None and (pcm is None or len(pcm) != (48000 // fps) * 2):
            raise ValueError("Preview needs one matching audio slice per frame.")
        if encoder is None:
            geometry = (width, height)
            audio_input = ["-i", str(audio)]
            read_fd = write_fd = None
            if audio is None:
                read_fd, write_fd = os.pipe()
                audio_input = ["-thread_queue_size", "32", "-probesize", "32", "-analyzeduration", "0",
                               "-f", "s16le", "-ar", "48000", "-ac", "1", "-i", f"pipe:{read_fd}"]
            command = [
                "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning",
                "-thread_queue_size", "16", "-probesize", "32", "-analyzeduration", "0",
                "-readrate", "1", "-f", "rawvideo", "-pixel_format", "bgr24",
                "-video_size", f"{width}x{height}", "-framerate", str(fps), "-i", "pipe:0",
                *audio_input, "-map", "0:v:0", "-map", "1:a:0",
                "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-threads", "4",
                "-pix_fmt", "yuv420p", "-g", str(fps), "-lag-in-frames", "0", "-b:v", "4M",
                "-c:a", "libopus", "-f", "webm", "-live", "1", "-flush_packets", "1",
                "pipe:1",
            ]
            try:
                encoder = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                           pass_fds=() if read_fd is None else (read_fd,))
            except OSError:
                if write_fd is not None:
                    os.close(write_fd)
                raise
            finally:
                if read_fd is not None:
                    os.close(read_fd)
            if write_fd is not None:
                audio_writer = Thread(target=write_audio, args=(write_fd,), daemon=True)
                audio_writer.start()
            reader = Thread(target=read_output, daemon=True)
            reader.start()
        if (width, height) != geometry:
            raise ValueError("Preview frame dimensions changed.")
        if audio is None:
            queue_audio(pcm)
        encoder.stdin.write(pixels)

    try:
        print(f"RAW_LIVE_PREVIEW open=http://127.0.0.1:{port}/", flush=True)
        yield send
        if encoder is None:
            raise RuntimeError("Preview encoder received no frames.")
        if audio_writer is not None:
            queue_audio(None)
        encoder.stdin.close()
        if encoder.wait(timeout=20) != 0:
            raise RuntimeError("Preview encoder failed.") from (errors[0] if errors else None)
        reader.join(timeout=5)
        if errors or reader.is_alive() or not video_size:
            raise RuntimeError("Preview video was not collected.") from (errors[0] if errors else None)
        print("RAW_LIVE_PREVIEW_DONE replay_available_s=120", flush=True)
        time.sleep(120)
    finally:
        if encoder is not None and encoder.poll() is None:
            encoder.kill()
            encoder.wait()
        if audio_writer is not None and audio_writer.is_alive():
            try:
                while True:
                    audio_queue.get_nowait()
            except Empty:
                pass
            audio_queue.put_nowait(None)
            audio_writer.join(timeout=1)
        if encoder is not None and not encoder.stdin.closed:
            try:
                encoder.stdin.close()
            except BrokenPipeError:
                pass
        with changed:
            finished = True
            changed.notify_all()
        server.shutdown()
        server.server_close()
        spool.close()


def preview_with_timer(listener, queue_path, process, samples, fps, port, work, synthesize, *,
                       rehearsal=None, narration=None):
    from concurrent.futures import ThreadPoolExecutor
    from math import ceil
    from datetime import datetime, timezone
    from textwrap import wrap

    frame_samples = 48000 // fps
    audio_seconds = sum(wav_duration(sample) for sample in samples)
    timer_wav = work / "live-timer.wav"
    timer = None
    timer_inserted = False
    show_started = None
    cues = []
    frames_sent = 0
    timer_text = ""
    request_at = audio_seconds / 2 if rehearsal else 0

    def render(path, label, send, caption=""):
        nonlocal frames_sent
        with wave.open(str(path), "rb") as audio:
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 48000):
                raise ValueError("Preview requires mono 48 kHz PCM16 speech.")
            count = ceil(audio.getnframes() / frame_samples)
            sent = 0
            lines = wrap(caption, width=78)
            for index, line in enumerate(lines):
                cues.append(((frames_sent+count*index/len(lines))/fps,
                             (frames_sent+count*(index+1)/len(lines))/fps,line))

            def push(width, height, pixels):
                nonlocal sent, show_started
                if show_started is None:
                    show_started = time.monotonic()
                if sent < count:
                    pcm = audio.readframes(frame_samples).ljust(frame_samples * 2, b"\0")
                    send(width, height, pixels, pcm)
                    sent += 1

            probe(listener, queue_path, process, path, fps, label, on_frame=push)
            if sent != count:
                raise ValueError(f"{label} has {sent} frames; expected {count}.")
            frames_sent += sent

    with ThreadPoolExecutor(max_workers=1) as executor, browser_preview(
            None, fps, port, rehearsal=rehearsal, captions=cues) as send:
        if rehearsal:
            scheduled = rehearsal["scheduled_at"]
            start_at = datetime.fromisoformat(scheduled.replace("Z","+00:00")).timestamp() if scheduled else time.time()
            wait = start_at - time.time()
            if scheduled and wait < -2:
                raise RuntimeError("Scheduled rehearsal start passed while Diana was preparing.")
            if wait > 3600:
                raise ValueError("Start the rehearsing worker within one hour of the scheduled time.")
            end_at = start_at + rehearsal["presentation_target_ms"]/1000
            rehearsal["end_at"] = datetime.fromtimestamp(end_at, timezone.utc).isoformat()
            if wait > 0:
                print(f"RAW_REHEARSAL_SCHEDULED start={scheduled} wait_s={wait:.1f}",flush=True)
                time.sleep(wait)
            print(f"RAW_REHEARSAL_STARTED show_id={rehearsal['show_id']}",flush=True)
        for index, sample in enumerate(samples, start=1):
            if (timer is None and show_started is not None and index < len(samples)
                    and frames_sent/fps + wav_duration(sample) >= request_at):
                remaining = end_at-time.time() if rehearsal else show_started+audio_seconds-time.monotonic()
                seconds = max(5, round(remaining / 5) * 5)
                timer_text = f"We have about {seconds} seconds left. Let's keep going."
                timer = executor.submit(synthesize, timer_text, timer_wav)
                print(f"RAW_LIVE_TIMER_REQUEST seconds_remaining_estimate={seconds}", flush=True)
            render(sample, f"preview_{index}", send, narration[index-1] if narration else "")
            if index >= 2 and index < len(samples) and not timer_inserted and timer is not None and timer.done():
                timer.result()
                print(f"RAW_LIVE_TIMER_INSERTED after_phrase={index} "
                      f"elapsed_s={time.monotonic() - show_started:.2f}", flush=True)
                render(timer_wav, "preview_live_timer", send, timer_text if rehearsal else "")
                timer_inserted = True
        if not timer_inserted:
            raise RuntimeError("The timer reply was not ready before the final narration phrase.")
        if rehearsal:
            print(f"RAW_REHEARSAL_NARRATION_DONE frames={frames_sent} audio_s={frames_sent/fps:.2f}",flush=True)


def load_rehearsal(show_id):
    import runpy
    supervisor = runpy.run_path(str(ROOT / "gpu-worker" / "odd_live_supervisor.py"))
    base, key = supervisor["load_worker_config"]()
    data = supervisor["post_json"](base, "/api/odd-tv/worker/rehearsal", key, {"show_id":show_id})
    if data.get("show_id") != show_id or not isinstance(data.get("script_text"), str):
        raise ValueError("Invalid rehearsal received from OneDailyDrop.")
    return data


def prepare_rehearsal_audio(rehearsal, work, synthesize):
    import re
    import runpy
    from textwrap import wrap
    scripted = runpy.run_path(str(ROOT / "gpu-worker" / "odd_live_scripted.py"))
    sentences = re.split(r"(?<=[.!?])\s+|\n+", rehearsal["script_text"].strip())
    phrases = [part for sentence in sentences for part in wrap(sentence, width=170)]
    phrases = scripted["combine_short_sentences"](phrases)
    if not 3 <= len(phrases) <= 420:
        raise ValueError("The rehearsal script needs between 3 and 420 spoken phrases.")
    audio = scripted["timed_script"](synthesize, phrases, work, rehearsal["presentation_target_ms"]-4000)
    return [path for path, _ in audio], phrases


def main():
    import runpy
    import yaml

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audio", type=Path)
    parser.add_argument("--fps", type=int, choices=(8, 10, 12, 15, 25), default=10)
    parser.add_argument("--sequence", type=int, choices=range(2, 13),
                        help="After warming up, measure consecutive jobs using this many existing speech WAVs.")
    parser.add_argument("--fixed-seconds", type=float,
                        help="Pad sequence WAVs to the same length to isolate effects of changing tensor shapes.")
    parser.add_argument("--max-buffer", type=float,
                        help="Check sustained sequence speed and frame delivery within this startup buffer in seconds.")
    parser.add_argument("--pad-final-batch", action="store_true",
                        help="Use a full GPU batch for the tail; keep the original speech and output frame count.")
    parser.add_argument("--trace-batches", action="store_true",
                        help="Log GPU timings for slow batches without padding the tail.")
    parser.add_argument("--channels-last", action="store_true",
                        help="Test a different GPU memory layout with the same models and numerical precision.")
    parser.add_argument("--tensorrt", action="store_true",
                        help="Compile UNet and the VAE decoder with an installed Torch-TensorRT backend.")
    parser.add_argument("--tensorrt-vae-only", action="store_true",
                        help="Keep UNet in PyTorch and compile just the VAE decoder with TensorRT.")
    parser.add_argument("--vae-fp32", action="store_true",
                        help="Run the VAE in FP32 during the TensorRT probe.")
    parser.add_argument("--unet-fp32", action="store_true",
                        help="Run the UNet and its input features in FP32 during the TensorRT probe.")
    parser.add_argument("--overlap", action="store_true",
                        help="Decode the next GPU batch while blending and sending the current one.")
    parser.add_argument("--preview-port", type=int,
                        help="Play the sequence as live WebM on localhost without saving a video.")
    parser.add_argument("--preview-timer", action="store_true",
                        help="Synthesize and insert a countdown while the private preview runs.")
    parser.add_argument("--preview-script", type=Path,
                        help="Read a private draft with one narration paragraph per line.")
    parser.add_argument("--rehearsal-show", type=int,
                        help="Read a private rehearsal saved in the OneDailyDrop admin.")
    options = parser.parse_args()
    if options.rehearsal_show is not None:
        if (options.rehearsal_show<1 or options.preview_port is None or options.fps!=25
                or any((options.preview_script,options.audio,options.fixed_seconds,options.max_buffer,options.sequence))):
            parser.error("--rehearsal-show requires a positive ID, --fps 25 and --preview-port.")
        options.preview_timer = True
    if options.tensorrt_vae_only and not options.tensorrt:
        parser.error("--tensorrt-vae-only requires --tensorrt.")
    if (options.vae_fp32 or options.unet_fp32) and not options.tensorrt:
        parser.error("FP32 overrides require --tensorrt.")
    if options.fixed_seconds is not None and (
            not options.sequence or options.audio or not 4 <= options.fixed_seconds <= 18):
        parser.error("--fixed-seconds needs --sequence, accepts 4–18, and cannot be used with --audio.")
    if options.max_buffer is not None and (not options.sequence or not 0 < options.max_buffer <= 15):
        parser.error("--max-buffer needs --sequence and a value greater than zero and at most 15.")
    if options.preview_port is not None and (
            not (options.sequence or options.rehearsal_show) or not 1024 <= options.preview_port <= 65535
            or options.max_buffer is not None):
        parser.error("--preview-port requires --sequence, a port from 1024 to 65535, and no --max-buffer.")
    if options.preview_timer and not options.rehearsal_show and (
            options.preview_port is None or (options.sequence or 0) < 3 or options.fixed_seconds):
        parser.error("--preview-timer needs --preview-port and at least three unpadded phrases.")
    if options.preview_script and (not options.preview_timer or options.audio):
        parser.error("--preview-script requires --preview-timer and cannot use --audio.")
    if options.tensorrt:
        if not options.pad_final_batch:
            parser.error("--tensorrt requires --pad-final-batch to keep the engine inputs the same shape.")
        if importlib.util.find_spec("torch_tensorrt") is None:
            import torch
            print(f"RAW_TENSORRT_UNAVAILABLE python={sys.version.split()[0]} "
                  f"torch={torch.__version__} cuda={torch.version.cuda}", flush=True)
            raise SystemExit("Torch-TensorRT is missing from this environment.")
    samples = (select_audio(options.sequence, options.fixed_seconds or 18)
               if options.sequence and not options.preview_script else [])
    audio = None
    if not options.preview_script and not options.rehearsal_show:
        audio = options.audio.expanduser().resolve(strict=True) if options.audio else (samples or select_audio())[0]
        if not 4 <= wav_duration(audio) <= 18:
            parser.error("Choose a speech WAV between 4 and 18 seconds.")
    busy = subprocess.run(["pgrep", "-f", r"[o]dd_live_stream(\.py)?([[:space:]]|$).*--daemon"],
                          stdout=subprocess.DEVNULL, check=False)
    if busy.returncode != 1:
        raise SystemExit("The live renderer is running. Wait until the stream is stopped before running the private GPU probe.")

    config = HOST / "renderer" / "realtime.yaml"
    renderer = MUSE / "scripts" / "odd_live_stream.py"
    log_path = HOST / "renderer" / f"raw-live-probe-{os.getpid()}.log"
    saved_config = yaml.safe_load(config.read_text())
    if not isinstance(saved_config, dict) or len(saved_config) != 1:
        raise ValueError("Expected one avatar in Diana's renderer configuration.")
    avatar, settings = next(iter(saved_config.items()))
    avatar_cache = MUSE / "results" / "v15" / "avatars" / avatar
    if not all((avatar_cache / filename).is_file()
               for filename in ("avator_info.json", "latents.pt", "coords.pkl", "mask_coords.pkl")):
        raise ValueError("Diana's warmed avatar cache is missing files.")
    with TemporaryDirectory(prefix="odd-live-probe-") as root:
        work = Path(root)
        rehearsal = None
        narration = None
        if options.preview_timer:
            speech_worker = runpy.run_path(str(ROOT / "gpu-worker" / "odd_live_host_worker.py"))
            speech_worker["load_speech_config"]()
            synthesize = speech_worker["synthesize_azure"]
        if options.rehearsal_show:
            draft = load_rehearsal(options.rehearsal_show)
            print(f"RAW_REHEARSAL_PREPARING show_id={options.rehearsal_show}",flush=True)
            samples, narration = prepare_rehearsal_audio(draft,work,synthesize)
            rehearsal = {field:draft[field] for field in ("show_id","scheduled_at","presentation_target_ms")}
            rehearsal["product"] = {field:draft["product"].get(field) for field in
                                    ("title","retailer_name","price_verified","price","reference_price","currency")}
            audio = samples[0]
        if options.preview_script:
            lines = [line.strip() for line in options.preview_script.read_text(encoding="utf-8").splitlines()
                     if line.strip()]
            if len(lines) != options.sequence or any(len(line) > 350 for line in lines):
                parser.error("Draft must have one narration line per phrase, each no longer than 350 characters.")
            for index, line in enumerate(lines, start=1):
                sample = work / f"narration-{index}.wav"
                synthesize(line, sample)
                samples.append(sample)
            audio = samples[0]
        if options.fixed_seconds is not None:
            samples = [pad_audio(sample, work / f"fixed-{index}.wav", options.fixed_seconds)
                       for index, sample in enumerate(samples)]
            audio = samples[0]
            print(f"RAW_LIVE_FIXED_INPUT audio_s={options.fixed_seconds:g} phrases={len(samples)}", flush=True)
        private_config = work / "realtime.yaml"
        private_config.write_text(yaml.safe_dump({avatar: dict(settings, preparation=False, audio_clips={})}))
        raw_renderer = work / "raw_renderer.py"
        raw_renderer.write_text(replace_encoder(renderer.read_text(), pad_final_batch=options.pad_final_batch,
                                                trace_batches=options.trace_batches,
                                                channels_last=options.channels_last, tensorrt=options.tensorrt,
                                                overlap=options.overlap))
        queue_path = work / "queue"
        (queue_path / "inbox").mkdir(parents=True)
        (queue_path / "out").mkdir()
        socket_path = work / "frames.sock"
        python_path = str(MUSE) + (os.pathsep + os.environ["PYTHONPATH"] if os.environ.get("PYTHONPATH") else "")
        env = dict(os.environ, PYTHONPATH=python_path, ODD_PRIVATE_FRAME_PROBE=str(socket_path),
                   ODD_PRIVATE_CHANNELS_LAST=str(int(options.channels_last)),
                   ODD_PRIVATE_TENSORRT=str(int(options.tensorrt)),
                   ODD_PRIVATE_TENSORRT_VAE_ONLY=str(int(options.tensorrt_vae_only)),
                   ODD_PRIVATE_VAE_FP32=str(int(options.vae_fp32)),
                   ODD_PRIVATE_UNET_FP32=str(int(options.unet_fp32)),
                   TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD="1")
        if options.preview_timer:
            env.pop("AZURE_SPEECH_KEY", None)
            env.pop("ODD_LIVE_WORKER_KEY", None)
        command = [sys.executable, "-u", str(raw_renderer), "--inference_config", str(private_config),
                   "--unet_model_path", "models/musetalkV15/unet.pth", "--unet_config", "models/musetalkV15/musetalk.json",
                   "--version", "v15", "--fps", str(options.fps), "--batch_size", "8",
                   "--daemon", "--daemon-queue", str(queue_path)]
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener, log_path.open("w") as log:
            listener.bind(str(socket_path))
            listener.listen(1)
            listener.settimeout(0.25)
            process = subprocess.Popen(command, cwd=MUSE, env=env, stdout=log, stderr=subprocess.STDOUT,
                                       stdin=subprocess.DEVNULL, start_new_session=True)
            try:
                probe(listener, queue_path, process, audio, options.fps, "cold",
                      cold_timeout=900 if options.tensorrt else 180)
                probe(listener, queue_path, process, audio, options.fps, "warm")
                if options.preview_timer:
                    preview_with_timer(listener, queue_path, process, samples, options.fps,
                                       options.preview_port, work, synthesize,
                                       rehearsal=rehearsal,narration=narration)
                elif options.preview_port is not None:
                    preview_audio = work / "preview.wav"
                    counts = write_preview_audio(samples, preview_audio, options.fps)
                    with browser_preview(preview_audio, options.fps, options.preview_port) as send:
                        for index, (sample, count) in enumerate(zip(samples, counts), start=1):
                            sent = 0

                            def send_aligned(width, height, pixels):
                                nonlocal sent
                                if sent < count:
                                    send(width, height, pixels)
                                    sent += 1

                            probe(listener, queue_path, process, sample, options.fps,
                                  f"preview_{index}", on_frame=send_aligned)
                            if sent != count:
                                raise ValueError(f"Preview phrase {index} has {sent} frames, expected {count}.")
                elif samples:
                    probe_sequence(listener, queue_path, process, samples, options.fps, options.max_buffer)
            except (ValueError, OSError, EOFError, RuntimeError, subprocess.TimeoutExpired) as error:
                print(f"RAW_LIVE_FAILED {error} log={log_path}", file=sys.stderr)
                with log_path.open(errors="replace") as output:
                    for line in deque(output, maxlen=35):
                        print(line.rstrip(), file=sys.stderr)
                raise SystemExit(1) from None
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait()


if __name__ == "__main__":
    main()
