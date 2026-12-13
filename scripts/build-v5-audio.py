#!/usr/bin/env python -X utf8
"""Build the deterministic V5 audio set from Kenney CC0 sources and DSP layers."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np
from scipy import signal


SAMPLE_RATE = 48_000
LOOP_SECONDS = 8.0
LOOP_FADE_SECONDS = 1.5
ONE_SHOT_PEAK_DBFS = -1.5
AMBIENCE_RMS_DBFS = -21.0
AMBIENCE_PEAK_DBFS = -6.0
FFMPEG = ""
SOURCE_CACHE: dict[str, np.ndarray] = {}

PACK_NAMES = ("impact-sounds", "rpg-audio", "interface-sounds", "sci-fi-sounds")

PRESERVED_BASELINE = {
    "public/assets/audio/bgm-hub.ogg": "5eaf49e2be8f4cdae45e81b9588c77fe805537a96a69d9e512983505f6b3e186",
    "public/assets/audio/bgm-hub.webm": "a71267fe6cc5e9b0c67d049312ec3b198825b9bac7dec20e5bb4c3fb35345d83",
    "public/assets/audio/bgm-explore.ogg": "8639d73909cd3a99e4ea21b34339fba1a2aab9e06960771232200a61bb470226",
    "public/assets/audio/bgm-explore.webm": "71daa9297333abd709b38cde5401ad5c6b820898bf52751a17da239d950048c5",
    "public/assets/audio/bgm-combat.ogg": "ecdf3afff218035e7dcd6c9d74d284b5733cbb7af1f51a00d8bf08c75ab62167",
    "public/assets/audio/bgm-combat.webm": "dd8dae56aafcdc2e02731479adc6e484c43767579fee794afa6d728ad0184cd6",
    "public/assets/audio/bgm-boss.ogg": "879b29346de1a1cdcc3f5d91fd10fba3c66c6832aea3a4ec52fbbec6d6e03f2f",
    "public/assets/audio/bgm-boss.webm": "b707dc50a2188619cc6bb39e6dce35cbed64b925b78eb512a733f680329130ab",
    "public/assets/audio/amb-ashwood.ogg": "c785e3159adf5e92593778a91ba799944371b619e57dd8906104e4af4dbe30c1",
    "public/assets/audio/amb-ashwood.webm": "4918a2d232532e816a1476f9fd21f5b2edb8e6b258759fb9743909f444222f79",
    "public/assets/audio/sfx/sfx-bridge-gate.ogg": "00d16b50151f1f22b4189afb47c691e5f40765b93162b25814560c9d85e318fe",
    "public/assets/audio/sfx/sfx-bridge-gate.webm": "adad433a8aa154ff26248216d355839426ef069d39897444b040a3da50d1f649",
    "public/assets/audio/sfx/sfx-parry.ogg": "81676cf5c886cec89a8e41a9cea486fe8601eef0b52db6a862c6e3637b650cae",
    "public/assets/audio/sfx/sfx-parry.webm": "bd3d18562b2fc2e4d42d127cefc46ad4147c3c6f7388cead8a237c3f3c3d475d",
    "public/assets/audio/sfx/sfx-spell-shadow.ogg": "83c79d238e7058d1f95308d120606765e203ef4055aa286044a2982149c3a284",
    "public/assets/audio/sfx/sfx-spell-shadow.webm": "a5730f76e9766033c955ca8955c7489fbb769d4658ea0334b79073168aca24c9",
    "public/assets/audio/sfx/sfx-sword-1.ogg": "7976d72a21550b9530210f7bd77ca33a4cc4379a6189de27a840eb69fc38e40a",
    "public/assets/audio/sfx/sfx-sword-1.webm": "eddbb656544cc2269ae0bd2b571afd30667ab89224a24e9fda6dfcf5e7958bce",
    "public/assets/audio/sfx/sfx-sword-2.ogg": "4da8dbc251a9c277bb9dad922c54e1063b222351d58871e7b70fbd14cefe6a04",
    "public/assets/audio/sfx/sfx-sword-2.webm": "7cdf9ce2cdf5d5b5376e885041508f53ca88a75b5fb3d2d76960e59963797282",
    "public/assets/audio/sfx/sfx-sword-3.ogg": "14e8b23d813e280049112ecd8d7cb09151df0787cb505ca138f37608b3871632",
    "public/assets/audio/sfx/sfx-sword-3.webm": "da446a9433fa639cfa387fbec734907fe96887911283e78d2e5cdf4eeea128e6",
}

KENNEY_SOURCES = {
    "sfx-step-grass": ("impact-sounds", ["Audio/footstep_grass_004.ogg"]),
    "sfx-step-stone": ("impact-sounds", ["Audio/footstep_concrete_001.ogg"]),
    "sfx-crate-break": (
        "impact-sounds",
        ["Audio/impactWood_heavy_002.ogg", "Audio/impactPlank_medium_001.ogg"],
    ),
    "sfx-hit-armor": (
        "impact-sounds",
        ["Audio/impactMetal_heavy_001.ogg", "Audio/impactPlate_medium_001.ogg"],
    ),
    "sfx-hit-heavy": ("impact-sounds", ["Audio/impactPunch_heavy_001.ogg"]),
    "sfx-hit-light": ("impact-sounds", ["Audio/impactPunch_medium_000.ogg"]),
    "sfx-barrel-boom": (
        "sci-fi-sounds",
        ["Audio/explosionCrunch_000.ogg", "Audio/lowFrequency_explosion_000.ogg"],
    ),
    "sfx-enemy-slime": ("sci-fi-sounds", ["Audio/slime_000.ogg"]),
    "sfx-stagger-break": (
        "impact-sounds",
        ["Audio/impactGlass_heavy_001.ogg", "Audio/impactBell_heavy_000.ogg"],
    ),
    "sfx-ui-confirm": ("interface-sounds", ["Audio/confirmation_001.ogg"]),
    "sfx-pickup-relic": ("interface-sounds", ["Audio/glass_004.ogg"]),
    "sfx-stele-chime": ("impact-sounds", ["Audio/impactBell_heavy_000.ogg"]),
    "sfx-resonance": ("sci-fi-sounds", ["Audio/forceField_001.ogg"]),
    "sfx-spell-fire": ("sci-fi-sounds", ["Audio/thrusterFire_001.ogg"]),
    "sfx-spell-frost": ("impact-sounds", ["Audio/impactGlass_light_002.ogg"]),
    "sfx-spell-space": ("sci-fi-sounds", ["Audio/forceField_001.ogg"]),
}

PROCEDURAL = {
    "sfx-pickup-relic": {
        "seed": 2101,
        "recipe": "D5/F#5/A5/D6 crystal harp arpeggio, 75 ms spacing, fundamental plus 2x/3x soft harmonics, exponential envelope and low-pass",
    },
    "sfx-stele-chime": {
        "seed": 2102,
        "recipe": "220 Hz stele fundamental with 2.0x/2.76x/4.07x bell partials plus 329.63/659.25 Hz fifth, 8 ms attack and slow exponential decay",
    },
    "sfx-resonance": {
        "seed": 2103,
        "recipe": "dual crystal sweeps 392->587 Hz and 587->880 Hz with 6 Hz vibrato and exponential decay",
    },
    "sfx-spell-fire": {
        "seed": 2104,
        "recipe": "150->52 Hz impact sweep plus sparse high-passed 1800 Hz spark bursts over a band-limited thruster",
    },
    "sfx-spell-frost": {
        "seed": 2105,
        "recipe": "dense 2200-6800 Hz crystal grains plus narrow cold-air sweep 4500->1400 Hz",
    },
    "sfx-spell-space": {
        "seed": 2106,
        "recipe": "exponential gravity sweep 460->130->620 Hz with soft harmonic trail and gated reversed field",
    },
    "sfx-spell-lightning": {
        "seed": 3101,
        "recipe": "180 ms multi-burst high-passed arc and FM sparks followed by 60-380 Hz modulated pink-noise thunder",
    },
    "sfx-spell-wind": {
        "seed": 3102,
        "recipe": "two time-varying resonant pink-noise bands 420->1650->520 Hz and 1100->2800->900 Hz",
    },
    "sfx-spell-plant": {
        "seed": 3103,
        "recipe": "260->95 Hz resonant vine pluck, a second strike delayed 90 ms, and 900-4200 Hz leaf burst",
    },
    "sfx-enemy-roar": {
        "seed": 3104,
        "recipe": "118->64 Hz jittered FM growl, 32 Hz amplitude modulation, 280/720 Hz formants and breath noise",
    },
    "amb-autumn": {
        "seed": 4101,
        "recipe": "multi-layer slow-LFO 180-1100 Hz pink-noise wind with sparse dry-leaf grains",
    },
    "amb-mycelia": {
        "seed": 4102,
        "recipe": "warm 80-450 Hz wetland air, four soft water-drop/bubble events and decayed echoes",
    },
    "amb-amethyst": {
        "seed": 4103,
        "recipe": "low cave-air resonance with slowly breathing 220/330/495 Hz crystal partials",
    },
    "amb-underground": {
        "seed": 4104,
        "recipe": "60-260 Hz subterranean ventilation with three distant stone-wall water echoes",
    },
}

BGM_INFO = {
    "bgm-hub": "Hub Theme",
    "bgm-explore": "Exploration Theme",
    "bgm-combat": "Combat Theme",
    "bgm-boss": "Boss Theme",
}

OPEN_GAME_ART_INFO = {
    "amb-ashwood": {
        "author": "Rick Hoppmann",
        "title": "Forest Ambience (Ludum Dare 29)",
        "sourceUrl": "https://opengameart.org/",
    },
    "sfx-bridge-gate": {
        "author": "artisticdude",
        "title": "RPG Sound Pack",
        "sourceUrl": "https://opengameart.org/content/rpg-sound-pack",
    },
    "sfx-parry": {
        "author": "artisticdude",
        "title": "RPG Sound Pack",
        "sourceUrl": "https://opengameart.org/content/rpg-sound-pack",
    },
    "sfx-spell-shadow": {
        "author": "artisticdude",
        "title": "RPG Sound Pack",
        "sourceUrl": "https://opengameart.org/content/rpg-sound-pack",
    },
    "sfx-sword-1": {
        "author": "artisticdude",
        "title": "RPG Sound Pack",
        "sourceUrl": "https://opengameart.org/content/rpg-sound-pack",
    },
    "sfx-sword-2": {
        "author": "artisticdude",
        "title": "RPG Sound Pack",
        "sourceUrl": "https://opengameart.org/content/rpg-sound-pack",
    },
    "sfx-sword-3": {
        "author": "artisticdude",
        "title": "RPG Sound Pack",
        "sourceUrl": "https://opengameart.org/content/rpg-sound-pack",
    },
}

DURATIONS = {
    "sfx-step-grass": 0.24,
    "sfx-step-stone": 0.12,
    "sfx-crate-break": 0.42,
    "sfx-hit-armor": 0.38,
    "sfx-hit-heavy": 0.45,
    "sfx-hit-light": 0.28,
    "sfx-barrel-boom": 0.95,
    "sfx-enemy-slime": 0.50,
    "sfx-stagger-break": 0.95,
    "sfx-ui-confirm": 0.24,
    "sfx-pickup-relic": 0.82,
    "sfx-stele-chime": 1.15,
    "sfx-resonance": 0.65,
    "sfx-spell-fire": 0.85,
    "sfx-spell-frost": 0.46,
    "sfx-spell-space": 0.72,
    "sfx-spell-lightning": 0.95,
    "sfx-spell-wind": 0.85,
    "sfx-spell-plant": 0.78,
    "sfx-enemy-roar": 0.60,
    "amb-autumn": 8.0,
    "amb-mycelia": 8.0,
    "amb-amethyst": 8.0,
    "amb-underground": 8.0,
}


def run(command: list[str], *, check: bool = True) -> subprocess.CompletedProcess[bytes]:
    result = subprocess.run(
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if check and result.returncode:
        stderr = result.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(f"Command failed ({result.returncode}): {' '.join(command)}\n{stderr}")
    return result


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def samples(duration: float) -> int:
    return int(round(duration * SAMPLE_RATE))


def decode_ogg(ffmpeg: str, path: Path) -> np.ndarray:
    result = run(
        [
            ffmpeg,
            "-v",
            "error",
            "-i",
            str(path),
            "-f",
            "f32le",
            "-ac",
            "1",
            "-ar",
            str(SAMPLE_RATE),
            "pipe:1",
        ]
    )
    audio = np.frombuffer(result.stdout, dtype="<f4").astype(np.float64)
    if not audio.size:
        raise RuntimeError(f"Decoded source is empty: {path}")
    if not np.all(np.isfinite(audio)):
        raise RuntimeError(f"Decoded source contains non-finite samples: {path}")
    return audio


def read_kenney(kenney_dir: Path, pack: str, relative: str) -> np.ndarray:
    path = kenney_dir / pack / relative
    if not path.is_file():
        raise FileNotFoundError(f"Missing Kenney source: {path}")
    return SOURCE_CACHE.setdefault(str(path), decode_ogg(FFMPEG, path))


def write_pcm16_wav(path: Path, audio: np.ndarray) -> None:
    clipped = np.clip(np.rint(audio * 32767.0), -32768, 32767).astype("<i2")
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(clipped.tobytes())


def fit_audio(audio: np.ndarray, duration: float) -> np.ndarray:
    count = samples(duration)
    if audio.size >= count:
        return audio[:count].copy()
    return np.pad(audio, (0, count - audio.size))


def segment_audio(audio: np.ndarray, start_seconds: float, duration: float) -> np.ndarray:
    start = samples(start_seconds)
    return fit_audio(audio[start:], duration)


def trim_leading_silence(audio: np.ndarray, relative_threshold: float = 0.002) -> np.ndarray:
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak <= 0.0:
        return audio
    threshold = max(1e-6, peak * relative_threshold)
    active = np.flatnonzero(np.abs(audio) > threshold)
    return audio[active[0] :].copy() if active.size else audio.copy()


def remove_dc(audio: np.ndarray) -> np.ndarray:
    return audio - float(np.mean(audio))


def raised_cosine_fade(audio: np.ndarray, fade_in: float = 0.0, fade_out: float = 0.0) -> np.ndarray:
    output = audio.copy()
    fade_in_count = min(output.size, samples(fade_in))
    if fade_in_count:
        ramp = 0.5 - 0.5 * np.cos(np.linspace(0.0, np.pi, fade_in_count, endpoint=True))
        output[:fade_in_count] *= ramp
    fade_out_count = min(output.size, samples(fade_out))
    if fade_out_count:
        ramp = 0.5 + 0.5 * np.cos(np.linspace(0.0, np.pi, fade_out_count, endpoint=True))
        output[-fade_out_count:] *= ramp
    return output


def normalize_peak(audio: np.ndarray, dbfs: float) -> np.ndarray:
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak < 1e-12:
        raise RuntimeError("Cannot normalize silent audio")
    return audio * ((10.0 ** (dbfs / 20.0)) / peak)


def normalize_rms(audio: np.ndarray, dbfs: float) -> np.ndarray:
    rms = float(np.sqrt(np.mean(np.square(audio))))
    if rms < 1e-12:
        raise RuntimeError("Cannot normalize silent audio")
    return audio * ((10.0 ** (dbfs / 20.0)) / rms)


def _sos_filter(audio: np.ndarray, frequencies, kind: str, order: int = 2) -> np.ndarray:
    sos = signal.butter(order, frequencies, btype=kind, fs=SAMPLE_RATE, output="sos")
    if audio.size > 24:
        return signal.sosfiltfilt(sos, audio)
    return signal.sosfilt(sos, audio)


def lowpass(audio: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    return _sos_filter(audio, cutoff, "lowpass", order)


def highpass(audio: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    return _sos_filter(audio, cutoff, "highpass", order)


def bandpass(audio: np.ndarray, low: float, high: float, order: int = 2) -> np.ndarray:
    return _sos_filter(audio, (low, high), "bandpass", order)


def mix_at(base: np.ndarray, layer: np.ndarray, delay: float, gain: float) -> np.ndarray:
    output = base.copy()
    start = min(output.size, samples(delay))
    count = min(layer.size, output.size - start)
    if count > 0:
        output[start : start + count] += layer[:count] * gain
    return output


def pink_noise(count: int, rng: np.random.Generator) -> np.ndarray:
    white = rng.standard_normal(count)
    spectrum = np.fft.rfft(white)
    scale = np.ones(spectrum.size)
    scale[1:] = 1.0 / np.sqrt(np.arange(1, spectrum.size))
    pink = np.fft.irfft(spectrum * scale, count)
    pink = remove_dc(pink)
    return pink / max(float(np.max(np.abs(pink))), 1e-12)


def exponential_phase(count: int, start_hz: float, end_hz: float) -> tuple[np.ndarray, np.ndarray]:
    position = np.linspace(0.0, 1.0, count, endpoint=False)
    frequency = start_hz * np.power(end_hz / start_hz, position)
    phase = 2.0 * np.pi * np.cumsum(frequency) / SAMPLE_RATE
    return frequency, phase


def multi_point_phase(count: int, frequencies: list[float]) -> np.ndarray:
    position = np.linspace(0.0, 1.0, count, endpoint=False)
    controls = np.linspace(0.0, 1.0, len(frequencies))
    log_frequency = np.interp(position, controls, np.log(frequencies))
    frequency = np.exp(log_frequency)
    return 2.0 * np.pi * np.cumsum(frequency) / SAMPLE_RATE


def moving_band_noise(
    source: np.ndarray,
    center_points: list[float],
    resonance: float,
    bands: int = 15,
) -> np.ndarray:
    count = source.size
    controls = np.linspace(0.0, 1.0, len(center_points))
    band_positions = np.linspace(0.0, 1.0, bands)
    centers = np.exp(np.interp(band_positions, controls, np.log(center_points)))
    filtered = []
    for center in centers:
        width = max(40.0, center / resonance)
        low = max(30.0, center - width * 0.5)
        high = min(SAMPLE_RATE * 0.46, center + width * 0.5)
        filtered.append(bandpass(source, low, high))
    position = np.linspace(0.0, 1.0, count, endpoint=False)
    band_pos = position * (bands - 1)
    output = np.zeros(count)
    for index in range(bands):
        weight = np.maximum(0.0, 1.0 - np.abs(band_pos - index))
        output += filtered[index] * weight
    return output


def soft_limit(audio: np.ndarray) -> np.ndarray:
    peak = max(float(np.max(np.abs(audio))), 1e-12)
    return np.tanh(audio / peak * 1.15) / np.tanh(1.15) * peak


def crest_limit(audio: np.ndarray, crest: float) -> np.ndarray:
    rms = max(float(np.sqrt(np.mean(np.square(audio)))), 1e-12)
    knee = rms * crest
    return np.tanh(audio / knee) * knee


def one_shot(audio: np.ndarray, fade_in: float = 0.002, fade_out: float = 0.035) -> np.ndarray:
    cleaned = remove_dc(audio)
    cleaned = raised_cosine_fade(cleaned, fade_in, fade_out)
    return normalize_peak(cleaned, ONE_SHOT_PEAK_DBFS)


def loopify(audio: np.ndarray, loop_n: int, fade_n: int) -> np.ndarray:
    if audio.size < loop_n + fade_n:
        raise ValueError("Loop source is shorter than loop plus crossfade")
    position = np.linspace(0.0, 1.0, fade_n, endpoint=True)
    fade_in = np.sin(position * np.pi * 0.5)
    fade_out = np.cos(position * np.pi * 0.5)
    output = audio[:loop_n].copy()
    output[:fade_n] = audio[:fade_n] * fade_in + audio[loop_n : loop_n + fade_n] * fade_out
    return output


def ambience_finish(audio: np.ndarray) -> np.ndarray:
    output = remove_dc(audio)
    output = normalize_rms(output, AMBIENCE_RMS_DBFS)
    ceiling = 10.0 ** (AMBIENCE_PEAK_DBFS / 20.0)
    for _ in range(4):
        peak = float(np.max(np.abs(output)))
        if peak <= ceiling:
            break
        output = ceiling * np.tanh(output / ceiling)
        output = normalize_rms(output, AMBIENCE_RMS_DBFS)
    peak = float(np.max(np.abs(output)))
    if peak > ceiling:
        output *= ceiling / peak
    return output


def make_loop_bed(seed: int, duration: float, build):
    rng = np.random.default_rng(seed)
    loop_n = samples(duration)
    fade_n = samples(LOOP_FADE_SECONDS)
    timeline = np.arange(loop_n + fade_n, dtype=np.float64) / SAMPLE_RATE
    extended = remove_dc(build(timeline, rng))
    extended = highpass(extended, 35.0)
    return loopify(extended, loop_n, fade_n)


def grain(
    count: int,
    frequency: float,
    duration: float,
    rng: np.random.Generator,
    noise_mix: float = 0.0,
) -> np.ndarray:
    length = max(2, samples(duration))
    time = np.arange(length, dtype=np.float64) / SAMPLE_RATE
    attack = np.minimum(1.0, time / max(0.001, duration * 0.18))
    envelope = attack * np.exp(-time / max(0.004, duration * 0.24))
    tone = np.sin(2.0 * np.pi * frequency * time)
    if noise_mix:
        tone = tone * (1.0 - noise_mix) + rng.standard_normal(length) * noise_mix
    return tone * envelope


def add_grains(
    output: np.ndarray,
    starts: list[float],
    frequencies: list[float],
    durations: list[float],
    gains: list[float],
    rng: np.random.Generator,
) -> None:
    for start, frequency, duration, gain in zip(starts, frequencies, durations, gains, strict=True):
        output += mix_at(np.zeros_like(output), grain(output.size, frequency, duration, rng), start, gain)


def build_step_grass(kenney_dir: Path) -> np.ndarray:
    source = trim_leading_silence(
        read_kenney(kenney_dir, "impact-sounds", "Audio/footstep_grass_004.ogg")
    )
    output = fit_audio(source, 0.24)
    output = highpass(output, 90.0)
    return one_shot(output, 0.002, 0.040)


def build_step_stone(kenney_dir: Path) -> np.ndarray:
    source = read_kenney(kenney_dir, "impact-sounds", "Audio/footstep_concrete_001.ogg")
    return one_shot(fit_audio(source, 0.12), 0.002, 0.020)


def build_crate_break(kenney_dir: Path) -> np.ndarray:
    wood = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactWood_heavy_002.ogg"), 0.42
    )
    plank = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactPlank_medium_001.ogg"), 0.42
    )
    output = mix_at(wood, plank, 0.045, 0.75)
    return one_shot(highpass(output, 42.0), 0.002, 0.050)


def build_hit_armor(kenney_dir: Path) -> np.ndarray:
    metal = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactMetal_heavy_001.ogg"), 0.38
    )
    plate = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactPlate_medium_001.ogg"), 0.38
    )
    output = mix_at(metal, plate, 0.012, 0.55)
    return one_shot(highpass(output, 85.0), 0.002, 0.045)


def build_hit_heavy(kenney_dir: Path) -> np.ndarray:
    output = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactPunch_heavy_001.ogg"), 0.45
    )
    _, phase = exponential_phase(samples(0.16), 85.0, 42.0)
    time = np.arange(phase.size, dtype=np.float64) / SAMPLE_RATE
    sub = 0.28 * np.sin(phase) * np.exp(-time / 0.055)
    output = mix_at(output, sub, 0.0, 1.0)
    return one_shot(output, 0.002, 0.040)


def build_hit_light(kenney_dir: Path) -> np.ndarray:
    output = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactPunch_medium_000.ogg"), 0.28
    )
    return one_shot(output, 0.002, 0.035)


def build_barrel_boom(kenney_dir: Path) -> np.ndarray:
    crunch = fit_audio(
        read_kenney(kenney_dir, "sci-fi-sounds", "Audio/explosionCrunch_000.ogg"), 0.95
    )
    low = fit_audio(
        read_kenney(kenney_dir, "sci-fi-sounds", "Audio/lowFrequency_explosion_000.ogg"), 0.95
    )
    output = mix_at(crunch, low, 0.0, 0.85)
    return one_shot(highpass(output, 30.0), 0.002, 0.120)


def build_enemy_slime(kenney_dir: Path) -> np.ndarray:
    source = fit_audio(read_kenney(kenney_dir, "sci-fi-sounds", "Audio/slime_000.ogg"), 0.50)
    return one_shot(soft_limit(remove_dc(source)), 0.002, 0.035)


def build_stagger_break(kenney_dir: Path) -> np.ndarray:
    glass = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactGlass_heavy_001.ogg"), 0.95
    )
    bell = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactBell_heavy_000.ogg"), 0.95
    )
    output = mix_at(glass, bell, 0.020, 0.75)
    return one_shot(output, 0.002, 0.140)


def build_ui_confirm(kenney_dir: Path) -> np.ndarray:
    output = fit_audio(
        read_kenney(kenney_dir, "interface-sounds", "Audio/confirmation_001.ogg"), 0.24
    )
    # 柔和收敛确认音体感响度，避免高频 UI 点击声盖过战斗与环境层
    return one_shot(output, 0.002, 0.035) * (10.0 ** (-2.5 / 20.0))


def build_pickup_relic(kenney_dir: Path) -> np.ndarray:
    output = (
        fit_audio(read_kenney(kenney_dir, "interface-sounds", "Audio/glass_004.ogg"), 0.82)
        * 0.35
    )
    frequencies = [587.33, 739.99, 880.0, 1174.66]
    for index, frequency in enumerate(frequencies):
        start = samples(index * 0.075)
        remaining = output.size - start
        if remaining <= 0:
            continue
        time = np.arange(remaining, dtype=np.float64) / SAMPLE_RATE
        attack = 1.0 - np.exp(-time / 0.004)
        envelope = attack * np.exp(-time / 0.34)
        note = (
            np.sin(2.0 * np.pi * frequency * time)
            + 0.30 * np.sin(2.0 * np.pi * frequency * 2.0 * time)
            + 0.13 * np.sin(2.0 * np.pi * frequency * 3.0 * time)
        )
        output[start:] += 0.34 * note * envelope
    output = lowpass(highpass(output, 150.0), 5600.0)
    return one_shot(output, 0.003, 0.050)


def build_stele_chime(kenney_dir: Path) -> np.ndarray:
    output = (
        fit_audio(
            read_kenney(kenney_dir, "impact-sounds", "Audio/impactBell_heavy_000.ogg"), 1.15
        )
        * 0.35
    )
    time = np.arange(output.size, dtype=np.float64) / SAMPLE_RATE
    attack = 1.0 - np.exp(-time / 0.008)
    envelope = attack * np.exp(-time / 0.64)
    partials = [
        (220.0, 0.42),
        (440.0, 0.18),
        (607.2, 0.14),
        (895.4, 0.085),
        (329.63, 0.17),
        (659.25, 0.105),
    ]
    for frequency, gain in partials:
        output += gain * np.sin(2.0 * np.pi * frequency * time) * envelope
    return one_shot(lowpass(output, 7600.0), 0.003, 0.070)


def build_resonance(kenney_dir: Path) -> np.ndarray:
    field = bandpass(
        fit_audio(read_kenney(kenney_dir, "sci-fi-sounds", "Audio/forceField_001.ogg"), 0.65),
        300.0,
        2400.0,
    )
    output = field * 0.35
    time = np.arange(output.size, dtype=np.float64) / SAMPLE_RATE
    _, first_phase = exponential_phase(output.size, 392.0, 587.0)
    _, second_phase = exponential_phase(output.size, 587.0, 880.0)
    vibrato = 1.0 + 0.004 * np.sin(2.0 * np.pi * 6.0 * time)
    attack = 1.0 - np.exp(-time / 0.008)
    envelope = attack * np.exp(-time / 0.34)
    output += (
        0.28 * np.sin(first_phase * vibrato)
        + 0.20 * np.sin(second_phase * vibrato)
    ) * envelope
    return one_shot(output, 0.003, 0.050)


def build_spell_fire(kenney_dir: Path) -> np.ndarray:
    rng = np.random.default_rng(PROCEDURAL["sfx-spell-fire"]["seed"])
    source = segment_audio(
        read_kenney(kenney_dir, "sci-fi-sounds", "Audio/thrusterFire_001.ogg"),
        0.10,
        0.85,
    )
    output = bandpass(source, 120.0, 3200.0) * 0.65
    _, low_phase = exponential_phase(samples(0.22), 150.0, 52.0)
    low_time = np.arange(low_phase.size, dtype=np.float64) / SAMPLE_RATE
    output[: low_phase.size] += 0.34 * np.sin(low_phase) * np.exp(-low_time / 0.055)
    crackle = np.zeros(output.size)
    for _ in range(31):
        start = int(rng.uniform(0.018, 0.76) * SAMPLE_RATE)
        length = int(rng.uniform(0.004, 0.018) * SAMPLE_RATE)
        length = min(length, crackle.size - start)
        if length > 1:
            burst = rng.standard_normal(length)
            burst *= np.exp(-np.arange(length) / max(1.0, length * 0.24))
            crackle[start : start + length] += burst * rng.uniform(0.45, 1.0)
    output += highpass(crackle, 1800.0) * 0.16
    return one_shot(output, 0.003, 0.080)


def build_spell_frost(kenney_dir: Path) -> np.ndarray:
    rng = np.random.default_rng(PROCEDURAL["sfx-spell-frost"]["seed"])
    source = fit_audio(
        read_kenney(kenney_dir, "impact-sounds", "Audio/impactGlass_light_002.ogg"), 0.46
    )
    output = highpass(source, 480.0) * 0.65
    for _ in range(44):
        start = rng.uniform(0.0, 0.42)
        frequency = rng.uniform(2200.0, 6800.0)
        duration = rng.uniform(0.008, 0.032)
        output += mix_at(
            np.zeros_like(output),
            grain(output.size, frequency, duration, rng),
            start,
            rng.uniform(0.035, 0.10),
        )
    cold_noise = pink_noise(output.size, rng)
    cold_wind = moving_band_noise(cold_noise, [4500.0, 1400.0], resonance=5.0, bands=12)
    time = np.arange(output.size, dtype=np.float64) / SAMPLE_RATE
    output += cold_wind * 0.18 * np.exp(-time / 0.30)
    return one_shot(highpass(output, 650.0), 0.002, 0.045)


def build_spell_space(kenney_dir: Path) -> np.ndarray:
    field = fit_audio(
        read_kenney(kenney_dir, "sci-fi-sounds", "Audio/forceField_001.ogg"), 0.72
    )
    output = field[::-1] * 0.35
    time = np.arange(output.size, dtype=np.float64) / SAMPLE_RATE
    gate = np.sin(np.pi * time / 0.72) ** 1.4
    output *= gate
    phase = multi_point_phase(output.size, [460.0, 130.0, 620.0])
    envelope = (1.0 - np.exp(-time / 0.018)) * np.exp(-time / 0.48)
    output += 0.31 * np.sin(phase) * envelope
    output += 0.09 * np.sin(phase * 2.0) * np.exp(-time / 0.22)
    # 持续调频波峰值因子偏低，额外衰减 6 dB 以与其余六系法术保持体感响度一致
    return one_shot(output, 0.003, 0.055) * (10.0 ** (-6.0 / 20.0))


def build_spell_lightning(kenney_dir: Path) -> np.ndarray:
    del kenney_dir
    rng = np.random.default_rng(PROCEDURAL["sfx-spell-lightning"]["seed"])
    duration = DURATIONS["sfx-spell-lightning"]
    output = np.zeros(samples(duration))
    crack_len = samples(0.18)
    white = rng.standard_normal(crack_len)
    envelope = np.zeros(crack_len)
    for _ in range(9):
        start = int(rng.uniform(0.0, 0.145) * SAMPLE_RATE)
        length = int(rng.uniform(0.004, 0.020) * SAMPLE_RATE)
        length = min(length, crack_len - start)
        if length > 1:
            envelope[start : start + length] += np.exp(-np.arange(length) / max(1.0, length * 0.22))
    arc = highpass(white * envelope, 2400.0) * 0.52
    output[:crack_len] += crest_limit(arc, 5.0)
    spark_time = np.arange(crack_len, dtype=np.float64) / SAMPLE_RATE
    _, phase = exponential_phase(crack_len, 5400.0, 1900.0)
    spark = signal.sawtooth(phase + 0.7 * np.sin(2.0 * np.pi * 73.0 * spark_time))
    spark *= (0.5 + 0.5 * np.sin(2.0 * np.pi * 37.0 * spark_time)) ** 8
    spark *= np.exp(-spark_time / 0.075)
    output[:crack_len] += normalize_peak(highpass(spark, 1600.0), -12.0)
    thunder_start = samples(0.12)
    thunder_count = output.size - thunder_start
    thunder = pink_noise(thunder_count, rng)
    thunder = bandpass(thunder, 60.0, 380.0)
    thunder_time = np.arange(thunder_count, dtype=np.float64) / SAMPLE_RATE
    thunder_env = (1.0 - np.exp(-thunder_time / 0.035)) * np.exp(-thunder_time / 0.42)
    thunder_env *= 0.86 + 0.14 * np.sin(2.0 * np.pi * 3.3 * thunder_time)
    output[thunder_start:] += normalize_rms(thunder * thunder_env, -20.0)
    return one_shot(output, 0.002, 0.085)


def build_spell_wind(kenney_dir: Path) -> np.ndarray:
    del kenney_dir
    rng = np.random.default_rng(PROCEDURAL["sfx-spell-wind"]["seed"])
    duration = DURATIONS["sfx-spell-wind"]
    noise = pink_noise(samples(duration), rng)
    main = moving_band_noise(noise, [420.0, 1650.0, 520.0], resonance=2.7, bands=18)
    secondary = moving_band_noise(noise, [1100.0, 2800.0, 900.0], resonance=3.2, bands=18)
    time = np.arange(noise.size, dtype=np.float64) / SAMPLE_RATE
    envelope = (1.0 - np.exp(-time / 0.012)) * np.minimum(
        1.0, (duration - time) / 0.16
    ).clip(0.0)
    output = (main * 0.78 + secondary * 0.44) * envelope
    output *= 0.86 + 0.14 * np.sin(2.0 * np.pi * 2.2 * time)
    return one_shot(output, 0.002, 0.070)


def build_spell_plant(kenney_dir: Path) -> np.ndarray:
    del kenney_dir
    rng = np.random.default_rng(PROCEDURAL["sfx-spell-plant"]["seed"])
    duration = DURATIONS["sfx-spell-plant"]
    output = np.zeros(samples(duration))

    def add_pluck(start: float, f_start: float, f_end: float, gain: float) -> None:
        count = min(samples(0.48), output.size - samples(start))
        time = np.arange(count, dtype=np.float64) / SAMPLE_RATE
        _, phase = exponential_phase(count, f_start, f_end)
        envelope = (1.0 - np.exp(-time / 0.003)) * np.exp(-time / 0.18)
        pluck = (
            np.sin(phase)
            + 0.28 * np.sin(phase * 2.0)
            + 0.11 * np.sin(phase * 3.0)
        )
        output[samples(start) : samples(start) + count] += pluck * envelope * gain
        rng_burst = rng.standard_normal(count)
        rng_burst *= np.exp(-time / 0.018)
        output[samples(start) : samples(start) + count] += bandpass(
            rng_burst, 700.0, 3200.0
        ) * gain * 0.33

    add_pluck(0.0, 260.0, 95.0, 0.42)
    add_pluck(0.09, 235.0, 82.0, 0.31)
    leaf_noise = rng.standard_normal(output.size)
    time = np.arange(output.size, dtype=np.float64) / SAMPLE_RATE
    leaf_env = (1.0 - np.exp(-time / 0.035)) * np.exp(-time / 0.24)
    leaf_env *= 0.7 + 0.3 * np.sin(2.0 * np.pi * 15.0 * time) ** 2
    output += bandpass(leaf_noise * leaf_env, 900.0, 4200.0) * 0.20
    return one_shot(output, 0.002, 0.060)


def build_enemy_roar(kenney_dir: Path) -> np.ndarray:
    del kenney_dir
    rng = np.random.default_rng(PROCEDURAL["sfx-enemy-roar"]["seed"])
    duration = DURATIONS["sfx-enemy-roar"]
    time = np.arange(samples(duration), dtype=np.float64) / SAMPLE_RATE
    position = time / duration
    base_frequency = 118.0 * np.power(64.0 / 118.0, position)
    base_frequency += 1.5 * np.sin(2.0 * np.pi * 5.3 * time)
    base_frequency += 0.8 * np.sin(2.0 * np.pi * 9.1 * time + 0.8)
    phase = 2.0 * np.pi * np.cumsum(base_frequency) / SAMPLE_RATE
    glottal = (
        0.62 * np.sin(phase)
        + 0.24 * np.sin(phase * 2.0)
        + 0.13 * signal.sawtooth(phase * 0.5 + 0.2)
    )
    amplitude_mod = 0.58 + 0.42 * (0.5 + 0.5 * np.sin(2.0 * np.pi * 32.0 * time))
    formants = bandpass(glottal, 210.0, 360.0) * 0.48 + bandpass(
        glottal, 570.0, 900.0
    ) * 0.32
    breath = bandpass(rng.standard_normal(time.size), 320.0, 3100.0) * 0.13
    envelope = (1.0 - np.exp(-time / 0.026)) * np.exp(-time / 0.44)
    output = (formants + breath + 0.12 * glottal) * amplitude_mod * envelope
    return one_shot(output, 0.003, 0.060)


def build_amb_autumn(kenney_dir: Path) -> np.ndarray:
    del kenney_dir
    seed = PROCEDURAL["amb-autumn"]["seed"]

    def build(timeline: np.ndarray, rng: np.random.Generator) -> np.ndarray:
        base = pink_noise(timeline.size, rng)
        output = np.zeros(timeline.size)
        layers = [
            (300.0, 0.72, 0.055, 0.4),
            (620.0, 0.43, 0.085, 2.1),
            (980.0, 0.21, 0.11, 4.3),
        ]
        for center, gain, rate, phase in layers:
            output += bandpass(base, center * 0.62, center * 1.55) * gain * (
                0.60 + 0.40 * np.sin(2.0 * np.pi * rate * timeline / LOOP_SECONDS + phase)
            )
        for _ in range(24):
            start = rng.uniform(0.0, 7.7)
            duration = rng.uniform(0.035, 0.095)
            frequency = rng.uniform(1600.0, 4800.0)
            output += mix_at(
                np.zeros_like(output),
                grain(output.size, frequency, duration, rng, noise_mix=0.82),
                start,
                rng.uniform(0.012, 0.035),
            )
        return output

    return ambience_finish(make_loop_bed(seed, LOOP_SECONDS, build))


def build_amb_mycelia(kenney_dir: Path) -> np.ndarray:
    del kenney_dir
    seed = PROCEDURAL["amb-mycelia"]["seed"]

    def build(timeline: np.ndarray, rng: np.random.Generator) -> np.ndarray:
        air = bandpass(pink_noise(timeline.size, rng), 80.0, 450.0)
        output = air * (0.68 + 0.16 * np.sin(2.0 * np.pi * 0.07 * timeline / LOOP_SECONDS))
        output += 0.030 * np.sin(2.0 * np.pi * 58.0 * timeline + 0.3)
        for event_time in [0.78, 2.72, 4.86, 6.63]:
            start = samples(event_time)
            count = min(samples(0.34), output.size - start)
            local = np.arange(count, dtype=np.float64) / SAMPLE_RATE
            _, drop_phase = exponential_phase(count, rng.uniform(780.0, 980.0), 190.0)
            drop = np.sin(drop_phase) * np.exp(-local / 0.070)
            drop += 0.22 * np.sin(2.0 * np.pi * np.cumsum(230.0 + 70.0 * np.sin(2.0 * np.pi * 11.0 * local)) / SAMPLE_RATE)
            output[start : start + count] += drop * rng.uniform(0.10, 0.15)
            splash = rng.standard_normal(count) * np.exp(-local / 0.026)
            output[start : start + count] += bandpass(splash, 700.0, 3200.0) * 0.055
            echo_start = min(output.size, start + samples(0.18))
            echo_count = min(count, output.size - echo_start)
            if echo_count > 0:
                output[echo_start : echo_start + echo_count] += lowpass(
                    drop[:echo_count], 1800.0
                ) * 0.035
        return output

    return ambience_finish(make_loop_bed(seed, LOOP_SECONDS, build))


def build_amb_amethyst(kenney_dir: Path) -> np.ndarray:
    del kenney_dir
    seed = PROCEDURAL["amb-amethyst"]["seed"]

    def build(timeline: np.ndarray, rng: np.random.Generator) -> np.ndarray:
        air = bandpass(pink_noise(timeline.size, rng), 55.0, 280.0)
        slow = 0.72 + 0.20 * np.sin(2.0 * np.pi * 0.055 * timeline / LOOP_SECONDS)
        output = air * slow
        output += 0.035 * np.sin(2.0 * np.pi * 55.0 * timeline + 0.4)
        partials = [
            (220.0, 0.054, 0.035, 0.0),
            (330.0, 0.040, 0.047, 1.8),
            (495.0, 0.029, 0.061, 3.5),
        ]
        for frequency, gain, rate, phase in partials:
            breathing = 0.30 + 0.70 * (0.5 + 0.5 * np.sin(2.0 * np.pi * rate * LOOP_SECONDS * timeline / LOOP_SECONDS + phase))
            output += gain * np.sin(2.0 * np.pi * frequency * timeline + phase) * breathing
        echo = mix_at(np.zeros_like(output), output, 0.37, 0.12)
        return output + echo

    return ambience_finish(make_loop_bed(seed, LOOP_SECONDS, build))


def build_amb_underground(kenney_dir: Path) -> np.ndarray:
    del kenney_dir
    seed = PROCEDURAL["amb-underground"]["seed"]

    def build(timeline: np.ndarray, rng: np.random.Generator) -> np.ndarray:
        vent = bandpass(pink_noise(timeline.size, rng), 60.0, 260.0)
        output = vent * (
            0.68
            + 0.14 * np.sin(2.0 * np.pi * 0.046 * timeline / LOOP_SECONDS + 0.4)
            + 0.09 * np.sin(2.0 * np.pi * 0.071 * timeline / LOOP_SECONDS + 2.2)
        )
        for event_time in [1.35, 3.74, 5.96]:
            start = samples(event_time)
            count = min(samples(0.26), output.size - start)
            local = np.arange(count, dtype=np.float64) / SAMPLE_RATE
            frequency = rng.uniform(1550.0, 2450.0)
            ping = np.sin(2.0 * np.pi * frequency * local) * np.exp(-local / 0.050)
            ping += 0.30 * np.sin(2.0 * np.pi * frequency * 1.72 * local) * np.exp(
                -local / 0.030
            )
            output[start : start + count] += ping * rng.uniform(0.055, 0.08)
            for delay, gain in [(0.145, 0.28), (0.31, 0.16)]:
                echo_start = min(output.size, start + samples(delay))
                echo_count = min(count, output.size - echo_start)
                if echo_count > 0:
                    output[echo_start : echo_start + echo_count] += lowpass(
                        ping[:echo_count], 4200.0
                    ) * gain * 0.055
        return output

    return ambience_finish(make_loop_bed(seed, LOOP_SECONDS, build))


BUILDERS = {
    "sfx-step-grass": build_step_grass,
    "sfx-step-stone": build_step_stone,
    "sfx-crate-break": build_crate_break,
    "sfx-hit-armor": build_hit_armor,
    "sfx-hit-heavy": build_hit_heavy,
    "sfx-hit-light": build_hit_light,
    "sfx-barrel-boom": build_barrel_boom,
    "sfx-enemy-slime": build_enemy_slime,
    "sfx-stagger-break": build_stagger_break,
    "sfx-ui-confirm": build_ui_confirm,
    "sfx-pickup-relic": build_pickup_relic,
    "sfx-stele-chime": build_stele_chime,
    "sfx-resonance": build_resonance,
    "sfx-spell-fire": build_spell_fire,
    "sfx-spell-frost": build_spell_frost,
    "sfx-spell-space": build_spell_space,
    "sfx-spell-lightning": build_spell_lightning,
    "sfx-spell-wind": build_spell_wind,
    "sfx-spell-plant": build_spell_plant,
    "sfx-enemy-roar": build_enemy_roar,
    "amb-autumn": build_amb_autumn,
    "amb-mycelia": build_amb_mycelia,
    "amb-amethyst": build_amb_amethyst,
    "amb-underground": build_amb_underground,
}


def track_manifest(repo_root: Path) -> list[tuple[str, str, str]]:
    manifest_path = repo_root / "public/assets/audio/audio-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    tracks = []
    tracks.extend((Path(name).stem, "bgm", "") for name in manifest["bgm"])
    tracks.extend((Path(name).stem, "ambience", "") for name in manifest["ambience"])
    for group in manifest["sfxGroups"].values():
        tracks.extend((track_id, "sfx", "") for track_id in group)
    if len(tracks) != 35 or len({item[0] for item in tracks}) != 35:
        raise RuntimeError(f"Expected 35 unique tracks, found {len(tracks)}")
    return tracks


def audio_base(category: str, track_id: str) -> str:
    folder = "public/assets/audio/sfx" if category == "sfx" else "public/assets/audio"
    return f"{folder}/{track_id}"


def metadata_for(track_id: str, category: str, packs: dict) -> dict:
    if track_id in BGM_INFO:
        return {
            "title": BGM_INFO[track_id],
            "sourceType": "original-ai-pipeline",
            "license": "CC-BY-NC-4.0 (Project Original AI Pipeline)",
            "author": "Ashwood Outpost",
            "sourceUrl": "internal://project-bgm-pipeline",
            "preservedOriginalOggWebm": True,
        }
    if track_id in OPEN_GAME_ART_INFO:
        info = OPEN_GAME_ART_INFO[track_id]
        return {
            "title": info["title"],
            "sourceType": "opengameart-cc0",
            "license": "CC0-1.0",
            "author": info["author"],
            "sourceUrl": info["sourceUrl"],
            "preservedOriginalOggWebm": True,
        }
    if track_id in KENNEY_SOURCES:
        pack, source_files = KENNEY_SOURCES[track_id]
        has_dsp = track_id in PROCEDURAL
        result = {
            "sourceType": "kenney-cc0+procedural-dsp" if has_dsp else "kenney-cc0",
            "license": "CC0-1.0",
            "author": (
                "Kenney (kenney.nl) / Ashwood Outpost Procedural DSP"
                if has_dsp
                else "Kenney (kenney.nl) / Ashwood Outpost"
            ),
            "sourceUrl": packs[pack]["pageUrl"],
            "preservedOriginalOggWebm": False,
            "kenneyPack": pack,
            "sourceFiles": source_files,
            "packSha256": packs[pack]["zipSha256"],
        }
        if has_dsp:
            result["dspRecipe"] = PROCEDURAL[track_id]["recipe"]
            result["seed"] = PROCEDURAL[track_id]["seed"]
        return result
    if track_id in PROCEDURAL:
        return {
            "sourceType": "procedural-dsp",
            "license": "CC0-1.0",
            "author": "Ashwood Outpost Procedural DSP",
            "sourceUrl": "internal://ashwood-outpost/procedural-dsp",
            "preservedOriginalOggWebm": False,
            "dspRecipe": PROCEDURAL[track_id]["recipe"],
            "seed": PROCEDURAL[track_id]["seed"],
        }
    raise RuntimeError(f"No provenance metadata for {track_id}")


def assert_preserved_hashes(repo_root: Path, phase: str) -> None:
    mismatches = []
    for relative, expected in PRESERVED_BASELINE.items():
        path = repo_root / relative
        if not path.is_file():
            mismatches.append(f"{relative}: missing")
            continue
        actual = sha256_file(path)
        if actual != expected:
            mismatches.append(f"{relative}: {actual} != {expected}")
    if mismatches:
        raise RuntimeError(f"Preserved audio mismatch ({phase}):\n" + "\n".join(mismatches))


def encode_arguments(output: Path, metadata: dict) -> list[str]:
    return [
        "-fflags",
        "+bitexact",
        "-flags:a",
        "+bitexact",
        "-map_metadata",
        "-1",
        "-metadata",
        f"license={metadata['license']}",
        "-metadata",
        f"artist={metadata['author']}",
        "-metadata",
        "comment="
        + (
            "Traceable CC0 asset; see docs/AUDIO-PROVENANCE.json"
            if metadata["license"] == "CC0-1.0"
            else "Traceable project audio; see docs/AUDIO-PROVENANCE.json"
        ),
        str(output),
    ]


def encode_generated(
    ffmpeg: str,
    source_wav: Path,
    output: Path,
    format_name: str,
    metadata: dict,
) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    common = ["-y", "-v", "error", "-i", str(source_wav)]
    if format_name == "ogg":
        codec = ["-c:a", "libvorbis", "-q:a", "3", "-ar", "48000", "-ac", "1"]
    elif format_name == "webm":
        codec = [
            "-c:a",
            "libopus",
            "-b:a",
            "48k",
            "-vbr",
            "on",
            "-ar",
            "48000",
            "-ac",
            "1",
        ]
    elif format_name == "m4a":
        codec = [
            "-c:a",
            "aac",
            "-b:a",
            "48k",
            "-ar",
            "48000",
            "-ac",
            "1",
            "-movflags",
            "+faststart+use_metadata_tags",
        ]
    else:
        raise ValueError(format_name)
    run([ffmpeg, *common, *codec, *encode_arguments(output, metadata)])


def encode_preserved_m4a(
    ffmpeg: str, source_ogg: Path, output: Path, metadata: dict, stereo: bool
) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    codec = [
        "-c:a",
        "aac",
        "-b:a",
        "64k" if stereo else "48k",
        "-ar",
        "44100" if stereo else "48000",
        "-ac",
        "2" if stereo else "1",
        "-movflags",
        "+faststart+use_metadata_tags",
    ]
    run([ffmpeg, "-y", "-v", "error", "-i", str(source_ogg), *codec, *encode_arguments(output, metadata)])


def probe_duration(ffprobe: str, path: Path) -> float:
    result = run(
        [
            ffprobe,
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
            str(path),
        ]
    )
    data = json.loads(result.stdout.decode("utf-8"))
    audio_streams = [
        stream for stream in data.get("streams", []) if stream.get("codec_type") == "audio"
    ]
    if not audio_streams:
        raise RuntimeError(f"No audio stream: {path}")
    candidates = [audio_streams[0].get("duration"), data.get("format", {}).get("duration")]
    durations = []
    for candidate in candidates:
        try:
            value = float(candidate)
        except (TypeError, ValueError):
            continue
        if math.isfinite(value) and value > 0.0:
            durations.append(value)
    if not durations:
        raise RuntimeError(f"Invalid duration: {path}")
    return durations[0]


def assert_not_silent(ffmpeg: str, path: Path) -> float:
    result = run(
        [
            ffmpeg,
            "-hide_banner",
            "-nostats",
            "-i",
            str(path),
            "-af",
            "volumedetect",
            "-f",
            "null",
            "-",
        ]
    )
    text = result.stderr.decode("utf-8", "replace")
    match = re.search(r"max_volume:\s*(-?inf|-?\d+(?:\.\d+)?) dB", text)
    if not match or match.group(1) == "-inf":
        raise RuntimeError(f"No measurable audio level: {path}")
    peak = float(match.group(1))
    if peak < -60.0:
        raise RuntimeError(f"Audio is effectively silent ({peak:.1f} dBFS): {path}")
    return peak


def file_record(repo_root: Path, path: Path, ffprobe: str) -> dict:
    relative = path.resolve().relative_to(repo_root.resolve()).as_posix()
    return {
        "path": relative,
        "bytes": path.stat().st_size,
        "sha256": sha256_file(path),
        "durationSec": round(probe_duration(ffprobe, path), 6),
    }


def install_staged_file(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(target.name + ".v5-tmp")
    shutil.copyfile(source, temporary)
    os.replace(temporary, target)


@contextmanager
def build_staging(repo_root: Path):
    staging = repo_root / f".v5-audio-build-{os.getpid()}"
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir()
    try:
        yield staging
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def main() -> int:
    global FFMPEG
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kenney-dir", type=Path, default=Path(".art-staging-local/kenney-cc0"))
    parser.add_argument("--repo-root", type=Path)
    args = parser.parse_args()

    repo_root = (
        args.repo_root.resolve()
        if args.repo_root
        else Path(__file__).resolve().parent.parent
    )
    kenney_dir = args.kenney_dir
    if not kenney_dir.is_absolute():
        kenney_dir = repo_root / kenney_dir
    if not (repo_root / "public/assets/audio/audio-manifest.json").is_file():
        raise RuntimeError(f"Not a repository root: {repo_root}")

    ffmpeg = shutil.which("ffmpeg")
    ffprobe = shutil.which("ffprobe")
    if not ffmpeg or not ffprobe:
        raise RuntimeError("ffmpeg and ffprobe must be available on PATH")
    FFMPEG = ffmpeg

    packs_path = kenney_dir / "kenney-packs.json"
    packs_source = json.loads(packs_path.read_text(encoding="utf-8"))
    packs = {
        name: {
            "pageUrl": packs_source[name]["pageUrl"],
            "zipSha256": packs_source[name]["zipSha256"],
            "license": "CC0-1.0",
        }
        for name in PACK_NAMES
    }
    tracks = track_manifest(repo_root)
    replaced = set(BUILDERS)
    if len(replaced) != 24:
        raise RuntimeError(f"Expected 24 replaced tracks, found {len(replaced)}")
    preserved = {track_id for track_id, _, _ in tracks if track_id not in replaced}
    if len(preserved) != 11:
        raise RuntimeError(f"Expected 11 preserved tracks, found {len(preserved)}")

    assert_preserved_hashes(repo_root, "before build")

    with build_staging(repo_root) as staging:
        build_stats = {}
        for track_id, category, _ in tracks:
            if category != "sfx" and track_id not in BUILDERS:
                continue
            if track_id not in BUILDERS:
                continue
            metadata = metadata_for(track_id, category, packs)
            audio = BUILDERS[track_id](kenney_dir)
            audio = np.asarray(audio, dtype=np.float64)
            expected_rms = None
            if track_id.startswith("amb-"):
                expected_rms = float(np.sqrt(np.mean(np.square(audio))))
                peak = float(np.max(np.abs(audio)))
                if not (-22.0 <= 20.0 * math.log10(expected_rms) <= -20.0):
                    raise RuntimeError(f"Ambience RMS outside target: {track_id}")
                if peak > 10.0 ** (AMBIENCE_PEAK_DBFS / 20.0) + 1e-6:
                    raise RuntimeError(f"Ambience peak above target: {track_id}")
            source_wav = staging / "wav" / f"{track_id}.wav"
            write_pcm16_wav(source_wav, audio)
            base = audio_base(category, track_id)
            for format_name in ("ogg", "webm", "m4a"):
                target = staging / f"{base}.{format_name}"
                encode_generated(
                    ffmpeg, source_wav, target, format_name, metadata
                )
            build_stats[track_id] = {
                "seconds": audio.size / SAMPLE_RATE,
                "rmsDbfs": 20.0 * math.log10(float(np.sqrt(np.mean(np.square(audio))))),
                "peakDbfs": 20.0 * math.log10(float(np.max(np.abs(audio)))),
            }

        for track_id, category, _ in tracks:
            if track_id in replaced:
                continue
            metadata = metadata_for(track_id, category, packs)
            base = audio_base(category, track_id)
            source_ogg = repo_root / f"{base}.ogg"
            staged_m4a = staging / f"{base}.m4a"
            encode_preserved_m4a(
                ffmpeg,
                source_ogg,
                staged_m4a,
                metadata,
                stereo=category == "bgm",
            )

        for track_id, category, _ in tracks:
            base = audio_base(category, track_id)
            for format_name in ("ogg", "webm", "m4a"):
                if track_id not in replaced and format_name != "m4a":
                    continue
                staged = staging / f"{base}.{format_name}"
                target = repo_root / f"{base}.{format_name}"
                if not staged.is_file() or staged.stat().st_size <= 500:
                    raise RuntimeError(f"Staged output is missing or too small: {staged}")
                install_staged_file(staged, target)

    assert_preserved_hashes(repo_root, "after install")

    file_records = {}
    checked = 0
    for track_id, category, _ in tracks:
        base = audio_base(category, track_id)
        file_records[track_id] = {}
        for format_name in ("ogg", "webm", "m4a"):
            path = repo_root / f"{base}.{format_name}"
            if not path.is_file() or path.stat().st_size <= 500:
                raise RuntimeError(f"Missing or invalid output: {path}")
            record = file_record(repo_root, path, ffprobe)
            assert_not_silent(ffmpeg, path)
            file_records[track_id][format_name] = record
            checked += 1

    provenance_tracks = []
    for track_id, category, _ in tracks:
        metadata = metadata_for(track_id, category, packs)
        record = {"id": track_id, "category": category}
        record.update(metadata)
        record["files"] = file_records[track_id]
        provenance_tracks.append(record)
    provenance = {
        "version": 1,
        "trackCount": len(provenance_tracks),
        "formats": ["ogg", "webm", "m4a"],
        "kenneyPacks": packs,
        "tracks": provenance_tracks,
    }
    provenance_path = repo_root / "docs/AUDIO-PROVENANCE.json"
    provenance_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_provenance = provenance_path.with_name(provenance_path.name + ".tmp")
    temporary_provenance.write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary_provenance, provenance_path)

    m4a_bytes = sum(
        file_records[track_id]["m4a"]["bytes"] for track_id, _, _ in tracks
    )
    print(f"Built and verified {len(replaced)} replaced tracks and {len(tracks)} m4a files.")
    print(f"Checked {checked} audio files across ogg/webm/m4a.")
    print(f"m4a total bytes: {m4a_bytes} ({m4a_bytes / (1024 * 1024):.2f} MiB)")
    for track_id in BUILDERS:
        stats = build_stats[track_id]
        print(
            f"{track_id}: {stats['seconds']:.3f}s "
            f"RMS {stats['rmsDbfs']:.2f} dBFS, peak {stats['peakDbfs']:.2f} dBFS"
        )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"build-v5-audio: {error}", file=sys.stderr)
        raise
