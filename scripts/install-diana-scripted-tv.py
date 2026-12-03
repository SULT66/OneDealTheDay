"""Install prepared ODD Live TV playback into Diana's existing host worker."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from hashlib import sha256
from http.client import IncompleteRead
import json
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import textwrap
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
import wave


class ScriptLengthError(ValueError):
    def __init__(self, message, measured_ms=None):
        super().__init__(message)
        self.measured_ms = measured_ms


# Small timing corrections happen before lip sync. Preserve the preferred
# voice cadence by regenerating only when the measured read is farther out.
ROTATION_MAX_TIMING_ADJUSTMENT = 0.10


def synthesize_script(synthesize, phrases, job, rate_percent=2):
    def synthesize_part(item):
        index, phrase = item
        part = job / f"part-{index:03d}"
        part.mkdir(exist_ok=True, mode=0o700)
        wav = part / "speech.wav"
        options = {} if rate_percent == 2 else {"rate_percent": rate_percent}
        retry_script_request(
            lambda: synthesize(phrase, wav, **options),
            "SCRIPTED_TTS_RETRY", f"clip={index + 1}", retry_rate_limit=True,
        )
        with wave.open(str(wav), "rb") as audio:
            if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (48000, 1, 2):
                raise ValueError("SCRIPT_AUDIO_FORMAT")
            return wav, audio.getnframes()

    with ThreadPoolExecutor(max_workers=4) as executor:
        return list(executor.map(synthesize_part, enumerate(phrases)))


def combine_short_sentences(phrases):
    """Reduce GPU jobs while keeping adjacent complete sentences together."""
    grouped = []
    for phrase in phrases:
        if grouped and len(grouped[-1]) + 1 + len(phrase) <= 170:
            grouped[-1] += " " + phrase
        else:
            grouped.append(phrase)
    return grouped


def timed_script(synthesize, phrases, job, target_ms):
    speech = synthesize_script(synthesize, phrases, job)
    if not target_ms:
        return speech
    original_ms = sum(samples for _, samples in speech) / 48
    ratio = original_ms / target_ms
    if not 0.8 <= ratio <= 1.25:
        # Adjust the voice before the pitch-preserving final audio fit.
        rate_percent = min(30, max(-20, round(102 * ratio - 100)))
        speech = synthesize_script(synthesize, phrases, job, rate_percent)
    try:
        return fit_speech(speech, target_ms)
    except ScriptLengthError as error:
        raise ScriptLengthError(str(error), round(original_ms)) from error


def request_rotation_revision(base, key, lease, target_ms, words, measured_ms):
    body = json.dumps({**lease, "words": words, "measured_ms": measured_ms,
                       "narration_ms": target_ms}).encode("utf-8")
    request = Request(
        base + "/api/odd-tv/worker/rotation-script-fit", data=body, method="POST",
        headers={"Content-Type": "application/json", "X-ODD-Worker-Key": key},
    )
    with urlopen(request, timeout=100) as response:
        result = json.load(response)
    if not all(isinstance(result.get(name), str) and result[name].strip() for name in ("draft", "script_text")):
        raise ValueError("INVALID_ROTATION_SCRIPT_REVISION")
    return result


def rotation_speech(synthesize, text, split_phrases, job, target_ms, revise=None, *, natural_speech=None):
    """Measure the unmodified voice and adjust text before lip sync."""
    revision = None
    for attempt in range(3 if revise else 1):
        phrases = split_phrases(text)
        if not 2 <= len(phrases) <= 420:
            raise ValueError("SCRIPT_SEGMENT_LIMIT")
        if attempt == 0 and natural_speech is not None:
            speech = natural_speech
        else:
            trial = job / f"natural-{attempt}"
            trial.mkdir()
            speech = synthesize_script(synthesize, phrases, trial)
        measured_ms = round(sum(samples for _, samples in speech) / 48)
        print("ROTATION_NATURAL_SPEECH", f"attempt={attempt + 1}",
              f"recorded_ms={measured_ms}", f"target_ms={target_ms}", flush=True)
        if abs(measured_ms - target_ms) <= target_ms * ROTATION_MAX_TIMING_ADJUSTMENT:
            return fit_speech(speech, target_ms), phrases, revision
        if revise is None or attempt == 2:
            raise ScriptLengthError(
                f"Natural speech is {measured_ms/1000:.1f}s; expected {target_ms/1000:.1f}s",
                measured_ms,
            )
        revision = retry_script_request(
            lambda: revise(len(text.split()), measured_ms), "ROTATION_SCRIPT_REVISION_RETRY", attempt + 1,
        )
        text = revision["script_text"]


def fit_speech(parts, target_ms):
    """Fit the WAVs before lip sync so the renderer sees the exact audio that airs."""
    total_samples = sum(samples for _, samples in parts)
    total_frames = target_ms * 25 // 1000
    target_samples = total_frames * 1920
    rate = total_samples / target_samples
    if not 0.8 <= rate <= 1.25:
        raise ScriptLengthError(f"Recorded speech is {total_samples/48000:.1f}s; expected {target_ms/1000:.1f}s")
    fitted = []
    cumulative_samples = 0
    previous_frame = 0
    for wav, samples in parts:
        cumulative_samples += samples
        frame_edge = round(cumulative_samples * total_frames / total_samples)
        count = (frame_edge - previous_frame) * 1920
        if count <= 0:
            raise ScriptLengthError("A script part is too short to align")
        previous_frame = frame_edge
        synced = wav.with_name("synced.wav")
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-i", str(wav),
            "-af", f"atempo={samples/count:.8f},apad,atrim=end_sample={count}",
            "-c:a", "pcm_s16le", str(synced),
        ], check=True, timeout=30)
        fitted.append((synced, count))
    return fitted


def verify_clip(clip, audio_seconds, expected_frames=None):
    streams = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,start_time,duration,r_frame_rate,nb_frames",
        "-of", "json", str(clip),
    ], text=True, timeout=15))["streams"]
    tracks = {item["codec_type"]: item for item in streams}
    if (not {"audio", "video"} <= tracks.keys() or tracks["video"]["r_frame_rate"] != "25/1"
        or any(abs(float(tracks[kind]["duration"]) - audio_seconds) > 0.12
               or abs(float(tracks[kind]["start_time"])) > 0.04 for kind in ("audio", "video"))):
        raise ValueError("SCRIPT_CLIP_AUDIO_VIDEO_ALIGNMENT")
    if expected_frames is not None and tracks["video"].get("nb_frames") != str(expected_frames):
        raise ValueError("SCRIPT_CLIP_FRAME_COUNT_MISMATCH")


def read_rendered_speech(path, output, frame_count):
    """Play the same PCM samples that drove the avatar render."""
    wav = Path(path).resolve(strict=True)
    if output.resolve(strict=True) not in wav.parents or wav.suffix.lower() != ".wav":
        raise ValueError("UNTRUSTED_SCRIPT_AUDIO_PATH")
    expected_samples = frame_count * 1920
    with wave.open(str(wav), "rb") as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (48000, 1, 2):
            raise ValueError("SCRIPT_AUDIO_FORMAT")
        if audio.getnframes() != expected_samples:
            raise ValueError("SCRIPT_CLIP_FRAME_COUNT_MISMATCH")
        pcm = audio.readframes(expected_samples)
    if len(pcm) != expected_samples * 2:
        raise ValueError("SCRIPT_AUDIO_TRUNCATED")
    return pcm


def is_transient_script_error(error):
    if isinstance(error, HTTPError):
        return error.code in {502, 503, 504}
    return isinstance(error, (TimeoutError, URLError, ConnectionError, IncompleteRead))


def retry_script_request(send, label, item, delays=(2, 5), *, retry_rate_limit=False):
    """Retry one speech or preparation request without replaying its job."""
    for attempt in range(len(delays) + 1):
        try:
            return send()
        except Exception as error:
            rate_limited = retry_rate_limit and isinstance(error, HTTPError) and error.code == 429
            if attempt == len(delays) or not (rate_limited or is_transient_script_error(error)):
                raise
            reason = f"HTTP_{error.code}" if isinstance(error, HTTPError) else type(error).__name__
        print(label, item, attempt + 1, reason, flush=True)
        time.sleep(delays[attempt])


ANSWER_SLOT_SECONDS = 20
SLOT_FILLERS = (
    "One thing I like to do before buying is look at where I’ll actually use the product. Picture the space, how often you’ll reach for it, and whether it fits your daily routine. That makes it much easier to decide which features are worth paying for.",
    "If you’re comparing a few options, start with the feature that matters most to you. Then look at the listing for what’s included in the box. That gives you a fairer comparison, especially when two listings look similar at first glance.",
    "Here’s a quick shopping tip. Open the product listing and look for the exact model name before comparing reviews. Small differences between versions can matter, and matching the model is a straightforward way to make sure you’re comparing the right products.",
    "When you’re getting close to a decision, check the details at the retailer. Look at delivery, what comes with the item, and the return options. Those details help you compare the whole purchase and decide whether this is the right fit for you.",
    "I usually think about what I would need to use the item on day one. If you’re replacing something you own, check what you can reuse. If it’s something new, look at the listing to see what else you might need."
)


def adaptive_presentation(synthesize, phrases, job, target_ms, slots):
    slot_ms = ANSWER_SLOT_SECONDS * 1000
    narration_ms = target_ms - len(slots) * slot_ms
    raw = synthesize_script(synthesize, phrases, job)
    total_samples = sum(samples for _, samples in raw)
    measured_ms = round(total_samples / 48)
    if not narration_ms * 0.7 <= measured_ms <= narration_ms * 1.4 or len(raw) <= len(slots):
        raise ScriptLengthError("Script length does not fit the show", measured_ms)
    edges = [0]
    for _, samples in raw:
        edges.append(edges[-1] + samples)
    previous_index = 0
    previous_time = 0
    for index, minute in enumerate([*slots, None]):
        boundary = minute * 60000 if minute is not None else target_ms
        if minute is None:
            end = len(raw)
        else:
            desired = (boundary - index * slot_ms) / narration_ms * total_samples
            end = min(range(previous_index + 1, len(raw) - (len(slots) - index - 1)),
                      key=lambda split: abs(edges[split] - desired))
        try:
            for wav, samples in fit_speech(raw[previous_index:end], boundary - previous_time):
                yield wav, samples, None
        except ScriptLengthError as error:
            raise ScriptLengthError(str(error), measured_ms) from error
        if minute is not None:
            filler = job / f"slot-{minute}"
            filler.mkdir(mode=0o700, exist_ok=True)
            wav, samples = timed_script(synthesize, [SLOT_FILLERS[index % len(SLOT_FILLERS)]], filler, slot_ms)[0]
            yield wav, samples, minute
        previous_index = end
        previous_time = boundary + slot_ms


def fit_adaptive_answer(audio, slot_seconds):
    with wave.open(str(audio), "rb") as recording:
        if (recording.getframerate(),recording.getnchannels(),recording.getsampwidth()) != (48000,1,2):
            raise ValueError("SCRIPT_AUDIO_FORMAT")
        samples = recording.getnframes()
    fitted, _ = fit_speech([(audio, samples)], slot_seconds * 1000)[0]
    return fitted


def choose_adaptive_job(path, info, ready, environ):
    """Pick a completed answer only in place of its own pre-rendered slot."""
    import urllib.request

    slot = info.get("fallback_slot")
    if slot is None:
        return path, info
    base = environ.get("ODD_LIVE_API_BASE", "").rstrip("/")
    key = environ.get("ODD_LIVE_WORKER_KEY")
    if not base.startswith("https://") or not key:
        return path, info
    for candidate in ready.glob("*.ready.json"):
        try:
            answer = json.loads(candidate.read_text(encoding="utf-8"))
            if (answer.get("adaptive_slot") != slot or answer.get("drop_key") != info["drop_key"]
                    or time.time() > float(answer.get("lease_expires_at", 0))):
                continue
            question = answer["question_id"]
            payload = json.dumps({"show_id": info["scripted_show"], "question_id": question[0],
                                  "lease_token": answer["lease_token"]}).encode()
            request = urllib.request.Request(base + "/api/odd-tv/worker/question-ready", data=payload,
                headers={"Content-Type": "application/json", "X-ODD-Worker-Key": key})
            with urllib.request.urlopen(request, timeout=1) as response:
                if json.load(response).get("play"):
                    return candidate, {**answer, "fallback_path": str(path), "play_after": info["play_after"]}
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            continue
    return path, info


def render_presentation(worker, response, manifest, fingerprint, revise=None):
    output = worker["OUTPUT"]
    try:
        cached = json.loads(manifest.read_text())
        if (cached["fingerprint"] == fingerprint and cached["clips"]
                and all(Path(clip["video"]).is_file() and
                        (not clip.get("speech_wav") or Path(clip["speech_wav"]).is_file())
                        for clip in cached["clips"])):
            print("SCRIPTED_CLIPS_REUSED", response["show_id"], len(cached["clips"]), flush=True)
            return cached
    except (OSError, ValueError, KeyError, TypeError):
        pass

    if response.get("reuse_prepared_clips"):
        raise RuntimeError("PREPARED_CLIPS_MISSING")

    job = Path(tempfile.mkdtemp(prefix=f"script-{response['show_id']}-", dir=output))
    clips = []
    slots = response.get("adaptive_slots")
    target_ms = response.get("presentation_target_ms")
    if slots is None:
        phrases = [phrase for line in response["script_text"].splitlines()
                   for phrase in textwrap.wrap(line, width=190, break_long_words=False, break_on_hyphens=False)]
    else:
        phrases = re.split(r"(?<=[.!?])\s+|\n+", response["script_text"].strip())
    phrases = [phrase for phrase in phrases if phrase.strip()]
    if slots == []:
        phrases = combine_short_sentences(phrases)
    if not phrases or len(phrases) > (420 if slots is not None else 160):
        raise ValueError("SCRIPT_SEGMENT_LIMIT")
    started = time.monotonic()
    revision = None
    if revise is not None:
        def split_rotation(text):
            return combine_short_sentences(
                [phrase.strip() for phrase in re.split(r"(?<=[.!?])\s+|\n+", text.strip()) if phrase.strip()]
            )
        natural, phrases, revision = rotation_speech(
            worker["synthesize_azure"], response["script_text"], split_rotation, job, target_ms, revise,
        )
        speech = [(wav, samples, None) for wav, samples in natural]
    elif slots:
        speech = list(adaptive_presentation(worker["synthesize_azure"], phrases, job, target_ms, slots))
    else:
        speech = [(wav, samples, None) for wav, samples in timed_script(worker["synthesize_azure"], phrases, job, target_ms)]
    print("SCRIPTED_AUDIO_READY", response["show_id"], len(speech),
          f"seconds={time.monotonic() - started:.2f}", flush=True)
    started = time.monotonic()
    narration = iter(phrases)
    filler_captions = {minute: SLOT_FILLERS[index % len(SLOT_FILLERS)]
                       for index, minute in enumerate(slots or [])}
    duration = 0
    for index, (wav, samples, fallback_slot) in enumerate(speech):
        seconds = samples / 48000
        if not 0 < seconds <= 30:
            raise ScriptLengthError("Script clip is outside the supported duration")
        clip = worker["render_musetalk"](wav, wav.parent, render_fps=25)
        expected_frames = samples // 1920 if target_ms else None
        verify_clip(clip, seconds, expected_frames)
        duration += seconds
        print("SCRIPTED_CLIP_READY", index + 1, len(speech), flush=True)
        metadata = {"video": str(clip.resolve()), "fallback_slot": fallback_slot,
                    "caption_text": next(narration) if fallback_slot is None else filler_captions[fallback_slot],
                    "final_segment": index == len(speech) - 1}
        if expected_frames is not None:
            metadata["speech_wav"] = str(wav.resolve())
        clips.append(metadata)

    cached = {"fingerprint": fingerprint, "clips": clips, "duration_ms": round(duration * 1000)}
    if revision is not None:
        cached["rotation_script"] = revision
    staging = job / manifest.name
    staging.write_text(json.dumps(cached))
    staging.replace(manifest)
    print("SCRIPTED_VIDEO_READY", response["show_id"], len(clips),
          f"seconds={time.monotonic() - started:.2f}", flush=True)
    return cached


def prepare_presentation(worker, base, key, response):
    """Prepare the scheduled opening using the locally installed playback mode."""
    if (response.get("adaptive_slots") == [] and response.get("presentation_target_ms")
            and Path(__file__).with_name("odd_live_realtime.enabled").is_file()):
        from odd_live_realtime import prepare_realtime
        return prepare_realtime(worker, base, key, response)
    output = worker["OUTPUT"]
    post = worker["post_json"]
    lease = {name: response[name] for name in ("drop_key", "lease_token")}
    ready = output / "ready"
    ready.mkdir(parents=True, exist_ok=True, mode=0o700)
    show_id = response["show_id"]
    slots = response.get("adaptive_slots")
    manifest = output / f"script-{show_id}-prepared.json"
    rotation = response.get("rotation_prefetch") is True and slots == []
    fingerprint = sha256(json.dumps([
        response["script_text"], response.get("presentation_target_ms"), slots,
        *(["natural-v1"] if rotation else []),
    ]).encode()).hexdigest()

    def revise(words, measured_ms):
        return request_rotation_revision(base, key, lease, response["presentation_target_ms"], words, measured_ms)

    published = []
    confirming = False
    try:
        cached = render_presentation(worker, response, manifest, fingerprint, revise if rotation else None)

        prepared = {**lease, "presentation_duration_ms": cached["duration_ms"],
                    "hold_for_release": bool(response.get("hold_for_release"))}
        if cached.get("rotation_script"):
            prepared["rotation_script"] = cached["rotation_script"]
        confirming = True
        timing = retry_script_request(
            lambda: post(base, "/api/odd-tv/worker/prepared", key, prepared),
            "SCRIPTED_PREPARE_RETRY", lease["drop_key"], (2, 5, 15, 30, 60),
        )
        confirming = False
        if timing.get("held") is True:
            print("SCRIPTED_PRESENTATION_HELD", show_id, len(cached["clips"]), flush=True)
            return
        start = datetime.fromisoformat(timing["play_after"].replace("Z", "+00:00")).timestamp()
        expiry_key = "end_at" if slots is not None else "qna_start_at"
        expires = datetime.fromisoformat(timing[expiry_key].replace("Z", "+00:00")).timestamp() + 30
        for index, metadata in enumerate(cached["clips"]):
            target = ready / f"script-{show_id}-part-{index:03d}.ready.json"
            staging = target.with_suffix(".tmp")
            staging.write_text(json.dumps({
                **metadata, **lease, "scripted_show": show_id, "question_id": None, "play_after": start,
                "lease_expires_at": expires,
            }))
            staging.chmod(0o600)
            staging.replace(target)
            published.append(target)
        try:
            post(base, "/api/odd-tv/worker/queued", key, lease)
        except Exception:
            print("SCRIPTED_QUEUE_RELEASE_FAILED", flush=True)
        print("SCRIPTED_PRESENTATION_READY", show_id, len(cached["clips"]), flush=True)
    except Exception as error:
        for target in published:
            target.unlink(missing_ok=True)
        try:
            post(base, "/api/odd-tv/worker/ack", key, {**lease, "aired": False,
                 "script_preparation_failed": not (confirming and is_transient_script_error(error)),
                 "script_error": "script_length" if isinstance(error, ScriptLengthError) else "render_failed",
                 "script_measured_ms": getattr(error, "measured_ms", None)})
        except Exception:
            print("SCRIPTED_LEASE_RELEASE_FAILED", flush=True)
        raise


def concise_question_speech(response):
    speech = " ".join(str(response.get("spoken_text") or "").split())
    if not speech or len(speech) > 220 or len(speech.split()) > 28:
        return "I don’t have that detail confirmed. Please check the product listing."
    return speech


def log_question_start(info):
    if not info.get("scripted_qna"):
        return
    created = info.get("question_created_at")
    if not created:
        return
    try:
        from datetime import timezone

        elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(created.replace("Z", "+00:00"))).total_seconds()
    except (ValueError, TypeError, AttributeError):
        return
    if elapsed >= 0:
        print("QNA_FIRST_FRAME", info.get("question_id"), f"from_question_s={elapsed:.2f}", flush=True)


def patch_qna(source, player):
    marker = "from odd_live_scripted import concise_question_speech"
    if marker not in source:
        speech_anchor = '    speech=response.get("spoken_text","")'
        phrase_anchor = '        phrases=split_live_speech(speech)'
        if any(source.count(anchor) != 1 for anchor in (speech_anchor, phrase_anchor)):
            raise SystemExit("Unexpected Diana speech queue. No files changed.")
        # Older Diana builds call OpenAI or a local LLM again after polling.
        generator = re.compile(r'(?m)^( +\w+[ \t]*=[ \t]*)(generate_(?:openai|local)_speech\(response\))[ \t]*$')
        source = generator.sub(lambda match: match[1] + "None if scripted_qna else " + match[2], source)
        source = source.replace(speech_anchor, speech_anchor + """
    scripted_qna = response.get("scripted_qna") is True
    if scripted_qna:
        from odd_live_scripted import concise_question_speech
        speech = concise_question_speech(response)""", 1)
        source = source.replace(phrase_anchor, "        phrases=[speech] if scripted_qna else split_live_speech(speech)", 1)
        tag = '                "scripted_qna":response.get("scripted_qna") is True,'
        source = source.replace(tag, tag + '\n                "question_created_at":response.get("question_created_at"),', 1)
        render = '                video=render_musetalk(audio,partdir,render_fps=25 if response.get("scripted_qna") else None)'
        if source.count(render) != 1:
            raise SystemExit("Unexpected Diana Q&A renderer. No files changed.")
        tts = '                synthesize_azure(phrase,audio)'
        if source.count(tts + "\n" + render) != 1:
            raise SystemExit("Unexpected Diana Q&A speech synthesis. No files changed.")
        source = source.replace(tts + "\n" + render, """                tts_started = time.monotonic()
""" + tts + """
                render_started = time.monotonic()
""" + render + """
                if scripted_qna:
                    print("QNA_CLIP_READY", response.get("question_id"), f"tts_s={render_started-tts_started:.2f}", f"render_s={time.monotonic()-render_started:.2f}", flush=True)""", 1)
    marker = "from odd_live_scripted import log_question_start"
    if marker not in player:
        anchor = '                    print("HOST_SPEAKING",current[0].name,flush=True)'
        if player.count(anchor) != 1:
            raise SystemExit("Unexpected Diana playback marker. No files changed.")
        player = player.replace(anchor, anchor + """
                    if current[1].get("scripted_qna"):
                        from odd_live_scripted import log_question_start
                        log_question_start(current[1])""", 1)
    return source, player


def patch_tv_delivery(source):
    if 'payload["request_id"] = os.urandom(12).hex()' in source:
        return source
    poll_anchor = '    response=post_json(base,path,key,{"market":args.market,"scripted_presentation":True,"scripted_render_version":2})'
    queue_anchor = '            os.replace(temp,target)'
    if any(source.count(anchor) != 1 for anchor in (poll_anchor, queue_anchor)):
        raise SystemExit("Unexpected Diana TV polling or queue version. No files changed.")
    source = source.replace(poll_anchor, """    payload = {"market":args.market,"scripted_presentation":True,"scripted_render_version":2}
    if mode == "tv":
        from odd_live_scripted import retry_script_request
        payload["request_id"] = os.urandom(12).hex()
        response = retry_script_request(lambda: post_json(base,path,key,payload), "TV_POLL_RETRY", args.market)
    else:
        response = post_json(base,path,key,payload)""", 1)
    return source.replace(queue_anchor, """            if scripted_qna:
                lease = {"drop_key": response["drop_key"], "lease_token": response["lease_token"]}
                confirmed = retry_script_request(
                    lambda: post_json(base,"/api/odd-tv/worker/queued",key,lease),
                    "QNA_QUEUE_RETRY", response.get("question_id"),
                )
                if not confirmed.get("ok"):
                    raise RuntimeError("QNA_QUEUE_NOT_CONFIRMED")
                queued_once = True
""" + queue_anchor, 1)


def patch_adaptive_qna(source, player):
    if '"adaptive_qna_version":1' not in source:
        source = source.replace('"scripted_render_version":2', '"scripted_render_version":2,"adaptive_qna_version":1')
        anchor = '                "scripted_qna":response.get("scripted_qna") is True,'
        if source.count(anchor) != 1 or source.count('                render_started = time.monotonic()') != 1:
            raise SystemExit("Unexpected Diana adaptive render version. No files changed.")
        source = source.replace(anchor, anchor + '\n                "adaptive_slot":response.get("adaptive_slot"),', 1)
        anchor = '                render_started = time.monotonic()'
        source = source.replace(anchor, """                if response.get("answer_slot_seconds"):
                    from odd_live_scripted import fit_adaptive_answer
                    audio=fit_adaptive_answer(audio,response["answer_slot_seconds"])
""" + anchor, 1)
        anchor = '        speech = concise_question_speech(response)'
        source = source.replace(anchor, anchor + """
        if response.get("adaptive_slot") is not None:
            speech=response["spoken_text"]""", 1)
    if "import choose_adaptive_job" not in player:
        anchor = '            video=Path(info["video"]).resolve(strict=True)'
        decode_anchor = '            decoded_jobs.put((name,info,frames,audio))'
        if player.count(anchor) != 1 or player.count(decode_anchor) != 1:
            raise SystemExit("Unexpected Diana adaptive playback version. No files changed.")
        player = player.replace(anchor, """            if info.get("adaptive_slot") is not None:
                if time.time()>float(info.get("play_after",0))+30:
                    path.rename(path.with_suffix(".expired"))
                continue
            from odd_live_scripted import choose_adaptive_job
            path,info=choose_adaptive_job(path,info,READY,os.environ)
""" + anchor, 1)
        player = player.replace(decode_anchor, """            if info.get("fallback_path"):
                Path(info["fallback_path"]).unlink(missing_ok=True)
""" + decode_anchor, 1)
    return source, player


def active_scripted_show(show_id, environ):
    import urllib.request

    base = environ["ODD_LIVE_API_BASE"].rstrip("/")
    if not base.startswith("https://"):
        raise ValueError("SCRIPTED_CONTROL_REQUIRES_HTTPS")
    request = urllib.request.Request(
        base + "/api/odd-tv/worker/control", data=b"{}", method="POST",
        headers={"Content-Type": "application/json", "X-ODD-Worker-Key": environ["ODD_LIVE_WORKER_KEY"]},
    )
    with urllib.request.urlopen(request, timeout=20) as connection:
        state = json.load(connection)
    return state.get("desired_state") == "running" and state.get("show_id") == show_id


def scripted_caption_overlays(width, height, text):
    """Yield caption boundaries and reusable pixel overlays."""
    from PIL import Image, ImageDraw, ImageFont
    import numpy as np

    lines = textwrap.wrap(" ".join(text.split()), width=40)
    if not lines:
        return
    size = max(12, round(min(width * 0.024, height * 0.045)))
    try:
        font = ImageFont.truetype("DejaVuSans-Bold.ttf", size)
    except OSError:
        font = ImageFont.load_default()
    cues = ["\n".join(lines[index:index + 2]) for index in range(0, len(lines), 2)]
    weight = sum(map(len, cues))
    cumulative = 0
    pad = size // 3
    dimmed = (np.arange(256) * 0.22).astype(np.uint8)
    for cue in cues:
        cumulative += len(cue)
        layer = Image.new("L", (width, height))
        draw = ImageDraw.Draw(layer)
        bounds = draw.multiline_textbbox((0, 0), cue, font=font, spacing=4)
        cue_width = bounds[2] - bounds[0]
        cue_height = bounds[3] - bounds[1]
        box_width = min(width, cue_width + 2 * pad)
        box_height = cue_height + 2 * pad
        x = (width - box_width) // 2
        y = max(0, round(height * 0.83) - box_height)
        draw.multiline_text(((width - cue_width) // 2 - bounds[0], y + pad - bounds[1]),
                            cue, fill=255, font=font, spacing=4, align="center")
        mask = np.asarray(layer)[y:y + box_height, x:x + box_width]
        def apply(frame, top=y, left=x, text_mask=mask):
            mask_height, mask_width = text_mask.shape
            area = frame[top:top + mask_height, left:left + mask_width]
            np.maximum(dimmed[area], text_mask[:, :, None], out=area)

        yield cumulative / weight, apply


def draw_scripted_captions(frames, text):
    if not frames:
        return
    height, width = frames[0].shape[:2]
    first = 0
    for fraction, apply in scripted_caption_overlays(width, height, text):
        end = round(fraction * len(frames))
        for frame in frames[first:end]:
            apply(frame)
        first = end


def patch_scripted_captions(player):
    if "from odd_live_scripted import draw_scripted_captions" in player:
        return player
    anchor = "            decoded_jobs.put((name,info,frames,audio))"
    if player.count(anchor) != 1:
        raise SystemExit("Unexpected Diana clip buffer. No files changed.")
    return player.replace(anchor, '''            if info.get("scripted_show") and info.get("caption_text"):
                from odd_live_scripted import draw_scripted_captions
                try:
                    draw_scripted_captions(frames,info["caption_text"])
                except (ImportError, OSError, ValueError) as error:
                    print("SCRIPTED_CAPTION_FAILED",type(error).__name__,flush=True)
''' + anchor, 1)


def patch_rendered_speech(player):
    if "from odd_live_scripted import read_rendered_speech" in player:
        return player
    signature = "def decode_clip(video,width,height):"
    audio_decode = "    samples=subprocess.check_output(["
    call = "            frames,audio=decode_clip(video,width,height)"
    if any(player.count(anchor) != 1 for anchor in (signature, audio_decode, call)):
        raise SystemExit("Unexpected Diana audio decoder. No files changed.")
    player = player.replace(signature, "def decode_clip(video,width,height,speech_wav=None):", 1)
    player = player.replace(audio_decode, "    samples=None if speech_wav else subprocess.check_output([", 1)
    return_point = "    return frames,samples"
    if player.count(return_point) != 1:
        raise SystemExit("Unexpected Diana clip decoder. No files changed.")
    player = player.replace(return_point, '''    if speech_wav:
        from odd_live_scripted import read_rendered_speech
        samples=read_rendered_speech(speech_wav,OUTPUT,len(frames))
''' + return_point, 1)
    return player.replace(call, "            frames,audio=decode_clip(video,width,height,info.get('speech_wav') if info.get('scripted_show') else None)", 1)


def patch_realtime_player(player):
    if "from odd_live_realtime import LiveFrames" in player:
        return player

    def replace(anchor, updated):
        nonlocal player
        if player.count(anchor) != 1:
            raise SystemExit(f"Unexpected Diana playback anchor {anchor.strip()!r}. No files changed.")
        player = player.replace(anchor, updated, 1)

    replace('            video=Path(info["video"]).resolve(strict=True)\n', '''            if info.get("raw_socket"):
                if time.time()>float(info["lease_expires_at"]):
                    path.rename(path.with_suffix(".expired"))
                    continue
                socket_path=Path(info["raw_socket"]).resolve(strict=True)
                if (OUTPUT.resolve(strict=True) not in socket_path.parents or not socket_path.is_socket()
                        or not info.get("scripted_show")):
                    raise ValueError("UNTRUSTED_RAW_SOCKET")
                playing=path.with_name(path.name.replace(".ready.json",".playing.json"))
                path.rename(playing)
                return playing,info,socket_path
            video=Path(info["video"]).resolve(strict=True)
''')
    anchor = "            frames,audio=decode_clip(video,width,height,info.get('speech_wav') if info.get('scripted_show') else None)"
    replace(anchor, '''            if info.get("raw_socket"):
                from odd_live_realtime import LiveFrames
                frames=LiveFrames(video,int(info["frame_count"]),landscape_frame,width,height)
                decoded_jobs.put((name,info,frames,None))
                return
''' + anchor)
    start = '                index=min(frame_count,len(frames)-1)\n'
    stop = '                total=max(len(frames),math.ceil(len(audio)/AUDIO_BYTES_PER_FRAME))\n'
    if player.count(start) != 1 or player.count(stop) != 1:
        raise SystemExit("Unexpected Diana playback loop. No files changed.")
    left = player.index(start)
    right = player.index(stop, left) + len(stop)
    original = player[left:right]
    player = player[:left] + '''                if info.get("raw_socket"):
                    try:
                        frame,segment=frames.take()
                    except (queue.Empty, RuntimeError) as error:
                        frames.close()
                        path.rename(path.with_name(path.name.replace(".playing.json",".failed.json")))
                        print("REALTIME_PLAYBACK_FAILED",type(error).__name__,flush=True)
                        current=None
                        speech_started=False
                        frame,segment=first,b"\\0"*AUDIO_BYTES_PER_FRAME
                    frame_count+=1
                    total=int(info["frame_count"])
                else:
''' + textwrap.indent(original, "    ") + player[right:]
    replace("            if can_play and frame_count>=total:",
            "            if can_play and current is not None and frame_count>=total:")
    return player


def install():
    import argparse

    options = argparse.ArgumentParser(description=__doc__)
    options.add_argument("--enable-realtime", action="store_true",
                         help="Install live frame playback using the two sibling runtime sources.")
    enable_realtime = options.parse_args().enable_realtime
    home = Path.home() / "odd-ai-humans"
    root = home / "gpu-worker"
    path = root / "odd_live_host_worker.py"
    program = root / "odd_live_program.py"
    module = root / "odd_live_scripted.py"
    renderer = home / "MuseTalk/scripts/odd_live_stream.py"
    source = path.read_text()
    play_source = program.read_text()
    render_source = renderer.read_text()
    marker = "from odd_live_scripted import prepare_presentation"
    if marker not in source:
        anchor = '    response=post_json(base,path,key,{"market":args.market})'
        if source.count(anchor) != 1:
            raise SystemExit("Unexpected Diana worker version. No files changed.")
        source = source.replace(anchor, '''    response=post_json(base,path,key,{"market":args.market,"scripted_presentation":True})
    if response.get("script_text"):
        from odd_live_scripted import prepare_presentation
        prepare_presentation(globals(),base,key,response)
        return''', 1)
    if '"scripted_render_version":2' not in source:
        anchor = '"scripted_presentation":True}'
        render_job = '"audio_path": str(audio.resolve()),'
        signature = 'def render_musetalk(audio, jobdir, timeout_seconds=300):'
        answer = 'video=render_musetalk(audio,partdir)'
        if any(source.count(item) != 1 for item in (anchor, render_job, signature, answer)):
            raise SystemExit("Unexpected Diana render worker version. No files changed.")
        source = source.replace(anchor, '"scripted_presentation":True,"scripted_render_version":2}', 1)
        source = source.replace(signature, 'def render_musetalk(audio, jobdir, timeout_seconds=300, *, render_fps=None):', 1)
        source = source.replace(render_job, render_job+'\n            "render_fps": render_fps,', 1)
        source = source.replace(answer, 'video=render_musetalk(audio,partdir,render_fps=25 if response.get("scripted_qna") else None)', 1)
    speech_signature = "def synthesize_azure(text, dest, *, rate_percent=2):"
    if speech_signature not in source:
        old_signature = "def synthesize_azure(text, dest):"
        old_prosody = '''    spoken = "<prosody rate='+2%'>" + safe + "</prosody>"'''
        if any(source.count(item) != 1 for item in (old_signature, old_prosody)):
            raise SystemExit("Unexpected Diana speech worker version. No files changed.")
        source = source.replace(old_signature, speech_signature, 1).replace(
            old_prosody, '    spoken = f"<prosody rate=\'{rate_percent:+d}%\'>{safe}</prosody>"', 1)
    if 'request.get("render_fps")' not in render_source:
        anchor = 'encode_speech_clip(avatar, audio_path, generated_clip, args.fps)'
        if render_source.count(anchor) != 1:
            raise SystemExit("Expected Diana’s direct-encode MuseTalk renderer. No files changed.")
        render_source = render_source.replace(anchor, '''render_fps = request.get("render_fps")
                    if render_fps is not None and render_fps != 25:
                        raise ValueError("UNSUPPORTED_RENDER_FPS")
                    encode_speech_clip(avatar, audio_path, generated_clip, render_fps or args.fps)''', 1)
    qna_tag = '                "scripted_qna":response.get("scripted_qna") is True,\n'
    if qna_tag not in source:
        anchor = '                "final_segment":index==len(phrases)-1,\n'
        if source.count(anchor) != 1:
            raise SystemExit("Expected Diana's segmented worker. No files changed.")
        source = source.replace(anchor, anchor + qna_tag, 1)
    marker = 'if info.get("final_segment", True) and (args.ack_delivered or info.get("scripted_show") or info.get("scripted_qna")):'
    old_ack = 'if args.ack_delivered:'
    if marker not in play_source:
        if play_source.count(old_ack) != 1:
            raise SystemExit("Unexpected Diana player version. No files changed.")
        play_source = play_source.replace(old_ack, marker, 1)
    marker = 'from odd_live_scripted import active_scripted_show'
    if marker not in play_source:
        anchor = '            video=Path(info["video"]).resolve(strict=True)'
        if play_source.count(anchor) != 1:
            raise SystemExit("Unexpected Diana playlist reader. No files changed.")
        play_source = play_source.replace(anchor, '''            if info.get("scripted_show"):
                if time.time()+7<float(info.get("play_after",0)):
                    continue
                from odd_live_scripted import active_scripted_show
                try:
                    active=active_scripted_show(info["scripted_show"],os.environ)
                except (OSError, ValueError, KeyError):
                    continue
                if not active:
                    path.rename(path.with_suffix(".expired"))
                    continue
            video=Path(info["video"]).resolve(strict=True)''', 1)
    if 'prepared=decoded_jobs.get_nowait() if current is None else None' not in play_source:
        old_take = 'prepared=decoded_jobs.get_nowait()'
        old_poll = 'if current is None and time.monotonic()>=next_job_check:'
        if play_source.count(old_take) != 1 or play_source.count(old_poll) != 1:
            raise SystemExit("Unexpected Diana clip buffer. No files changed.")
        play_source = play_source.replace(old_take, old_take + ' if current is None else None', 1)
        play_source = play_source.replace(old_poll, 'if decoded_jobs.empty() and time.monotonic()>=next_job_check:', 1)
    source, play_source = patch_qna(source, play_source)
    source = patch_tv_delivery(source)
    source, play_source = patch_adaptive_qna(source, play_source)
    play_source = patch_scripted_captions(play_source)
    play_source = patch_rendered_speech(play_source)
    poll_marker = '        payload["request_id"] = os.urandom(12).hex()'
    if source.count(poll_marker) != 1:
        raise SystemExit("Unexpected Diana TV poll request. No files changed.")
    if 'payload["prepare_only_version"]' not in source:
        source = source.replace(poll_marker, poll_marker + '\n        payload["prepare_only_version"] = 1', 1)
    if enable_realtime and 'payload["realtime_presentation_version"]' not in source:
        source = source.replace(poll_marker, poll_marker + '''
        if Path(__file__).with_name("odd_live_realtime.enabled").is_file():
            payload["realtime_presentation_version"] = 1''', 1)
    changes = [(module, Path(__file__).read_text()), (renderer, render_source), (program, play_source), (path, source)]
    if enable_realtime:
        runtime_dir = Path(__file__).resolve().parent
        for filename, destination in (
                ("diana-realtime-tv.py", "odd_live_realtime.py"),
                ("check-diana-live-throughput.py", "odd_live_raw_renderer.py")):
            changes.insert(0, (root / destination, (runtime_dir / filename).read_text()))
        changes = [(target, patch_realtime_player(code) if target == program else code)
                   for target, code in changes]
        python = home / ".venv-tensorrt-test/bin/python"
        if not python.is_file():
            raise SystemExit("Diana's TensorRT test environment is missing. No files changed.")
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    for target, code in changes:
        compile(code, str(target), "exec")
    for target, code in changes:
        if target.exists():
            shutil.copy2(target, target.with_name(f"{target.name}.scripted-{stamp}.bak"))
        with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False) as temp:
            temp.write(code)
        temporary = Path(temp.name)
        try:
            if target.exists():
                shutil.copymode(target, temporary)
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
    if enable_realtime:
        (root / "odd_live_realtime.enabled").touch(mode=0o600)
        print("DIANA_REALTIME_TV_READY")
    else:
        print("DIANA_SCRIPTED_TV_READY")


if __name__ == "__main__":
    install()
