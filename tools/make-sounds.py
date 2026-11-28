#!/usr/bin/env python3
"""Rebuild assets/sfx.js, the game's recorded sounds, from Freesound recordings (all CC0, see assets/CREDITS.md).

Each clip is cut from a Freesound preview, trimmed to start at its first loud moment, faded at both ends and levelled so its loudest 0.3 s sit at the same
level (the game sets the relative volumes). One-shots are encoded as 64 kbit/s mono MP3. Loops (engine, tyres, saw,
laser hum) are crossfaded into seamless loops and kept as 16-bit WAV at 24 kHz, because MP3 adds silence at both
ends and that would click every time the loop wraps. Everything goes into assets/sfx.js as data URLs, so the
sounds load from a <script> tag and work when the game is opened straight from a file (fetch() does not).

Usage:  python3 tools/make-sounds.py [--cache DIR]
Needs numpy, ffmpeg (with libmp3lame) and curl, and network access to freesound.org and cdn.freesound.org.
Downloads (about 4 MB) are kept in the cache directory (default .asset-cache/sounds, git-ignored).
"""
import base64, json, os, subprocess, sys, time
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(sys.argv[sys.argv.index('--cache') + 1] if '--cache' in sys.argv else os.path.join(ROOT, '.asset-cache'), 'sounds')
OUT = os.path.join(ROOT, 'assets', 'sfx.js')

# Freesound id: (author, title, preview path under cdn.freesound.org/previews/)
SRC = {
    495118: ('nebulasnails', 'Wet Splat 1', '495/495118_2723982-hq.mp3'),
    176549: ('deleted_user_3277771', 'VERY LOUD Splat', '176/176549_3277771-hq.mp3'),
    641046: ('magnuswaker', 'Gore Impact - "LOT OF HEART"', '641/641046_11537497-hq.mp3'),
    144159: ('cinevid', 'BreakingNeck', '144/144159_394245-hq.mp3'),
    87570: ('huluvu42', 'genickbruch', '87/87570_1421611-hq.mp3'),
    134025: ('danielrutterfilms', 'Necksnap_build', '134/134025_1911785-hq.mp3'),
    417994: ('DylanTheFish', 'Body fall', '417/417994_7482766-hq.mp3'),
    504626: ('leonelmail', 'BODY FALL - V HVY - DIRT', '504/504626_4437257-hq.mp3'),
    346694: ('deleted_user_2104797', 'Body fall_02', '346/346694_2104797-hq.mp3'),
    276600: ('insanity54', 'body_hit', '276/276600_464940-hq.mp3'),
    434147: ('NeoSpica', 'Punch', '434/434147_7704891-hq.mp3'),
    151624: ('qubodup', 'Clank Car Crash Collision', '151/151624_71257-hq.mp3'),
    201094: ('BlenderDiplom', 'Deep metal clang', '201/201094_2780645-hq.mp3'),
    406562: ('Anthousai', 'hit - metallic 01', '406/406562_5923045-hq.mp3'),
    235968: ('tommccann', 'Explosion_01', '235/235968_4265427-hq.mp3'),
    165808: ('sidohzen', 'Explosion with debris - authentic. 4kg TNT', '165/165808_2872744-hq.mp3'),
    136765: ('mitchelk', 'Explode001', '136/136765_2482480-hq.mp3'),
    39067: ('alienbomb', 'cannon.round', '39/39067_8842-hq.mp3'),
    127845: ('GaryQ', 'Tank fire Mixed', '127/127845_1931452-hq.mp3'),
    163453: ('LeMudCrab', 'Crossbow Shot', '163/163453_2263027-hq.mp3'),
    561475: ('GameWithBepis', 'Crossbow Firing', '561/561475_12429869-hq.mp3'),
    268227: ('XxChr0nosxX', 'Swing', '268/268227_5078136-hq.mp3'),
    268226: ('XxChr0nosxX', 'Woosh 2', '268/268226_5078136-hq.mp3'),
    367182: ('GaussTheWizard', 'swing', '367/367182_5065048-hq.mp3'),
    574821: ('Wenpire', 'Slash1', '574/574821_10771194-hq.mp3'),
    179222: ('Mixedupmoviestuff', 'Knife Stab', '179/179222_3337554-hq.mp3'),
    334169: ('loudernoises', 'Sword Clash', '334/334169_5859881-hq.mp3'),
    275159: ('Bird_man', 'Sword Clash', '275/275159_4745081-hq.mp3'),
    521590: ('Fission9', 'Hiking Boot Footsteps on Stone', '521/521590_9395330-hq.mp3'),
    166509: ('Yoyodaman234', 'concrete footstep 1', '166/166509_2792951-hq.mp3'),
    640204: ('7of9Designs', 'Heavy Metal Thud on Ground', '640/640204_12131847-hq.mp3'),
    365132: ('SoundsExciting', 'Crowd Cheering', '365/365132_3279490-hq.mp3'),
    396470: ('kev_durr', 'Electric Sparks', '396/396470_5415774-hq.mp3'),
    135885: ('.Andre_Onate', 'Gama laser', '135/135885_2448533-hq.mp3'),
    169989: ('peepholecircus', 'Laser bolt', '169/169989_2747497-hq.mp3'),
    587511: ('pkri', 'Electric Scooter Loop', '587/587511_2798390-hq.mp3'),
    390798: ('mhad', 'tire_rolling_1', '390/390798_7336549-hq.mp3'),
    390713: ('megashroom', 'Circular Saw 01 170501_1491', '390/390713_1830834-hq.mp3'),
    265210: ('xixishi', 'Scfi_Electric_Hum_01', '265/265210_4999922-hq.mp3'),
}
# sound name: [(Freesound id, start s, length s, fade-out s), ...] - each entry is one variant, picked at random
ONESHOTS = {
    'splat':  [(495118, 0, 0.45, 0.15), (176549, 0, 0.55, 0.2), (641046, 0, 0.9, 0.3)],              # blood and gore
    'crunch': [(144159, 0.13, 0.48, 0.15), (87570, 0.40, 0.72, 0.25), (134025, 0.51, 0.53, 0.2)],    # bones breaking
    'thud':   [(417994, 0, 1.0, 0.35), (504626, 0, 1.2, 0.4), (346694, 0.33, 0.55, 0.2)],           # a body hitting the ground
    'hit':    [(276600, 0.18, 0.48, 0.15), (434147, 0, 0.34, 0.1)],                                  # punches, light knocks
    'clang':  [(151624, 0, 0.57, 0.2), (201094, 0, 1.1, 0.4), (406562, 0, 0.45, 0.2)],               # metal
    'boom':   [(235968, 0, 4.0, 1.6), (165808, 1.0, 4.0, 1.8), (136765, 0, 3.6, 1.4)],               # mines, barrels
    'cannon': [(39067, 0, 2.8, 1.2), (127845, 0, 2.8, 1.2)],
    'twang':  [(163453, 0, 0.24, 0.08), (561475, 0, 0.62, 0.2)],                                     # spear gun
    'swish':  [(268227, 0.1, 0.7, 0.25), (268226, 0, 0.8, 0.25), (367182, 0.1, 0.28, 0.1)],           # sword or fist swing
    'slash':  [(574821, 0, 0.78, 0.25), (179222, 0.14, 0.4, 0.15)],                                  # blade into flesh
    'clash':  [(334169, 0, 0.55, 0.2), (275159, 0, 0.6, 0.25)],                                      # blade on metal
    'step':   [(521590, 0, 0.24, 0.1), (521590, 0.68, 0.24, 0.1), (521590, 1.24, 0.24, 0.1), (521590, 1.79, 0.24, 0.1), (166509, 0, 0.28, 0.1)],
    'slam':   [(640204, 0.14, 0.45, 0.2)],                                                           # crusher, wrecking ball
    'win':    [(365132, 0.2, 4.0, 1.6)],                                                             # crowd cheering
    'spark':  [(396470, 0.3, 0.9, 0.3), (396470, 5.2, 0.9, 0.3)],                                    # laser burning
    'zap':    [(135885, 0, 0.56, 0.2)],                                                              # laser switching on
    'pew':    [(169989, 0, 0.22, 0.08)],                                                             # laser turret shot
}
LOOPS = {   # name: (Freesound id, start s, loop length s, crossfade s)
    'engine': (587511, 2.0, 1.6, 0.3),   # electric scooter motor (played faster with speed)
    'roll':   (390798, 1.0, 1.6, 0.3),   # tyres on the ground
    'saw':    (390713, 1.5, 1.6, 0.3),   # circular saw blades
    'hum':    (265210, 2.0, 1.6, 0.3),   # laser beams
}

def fetch(sid):
    path = os.path.join(CACHE, f'{sid}.mp3')
    if not os.path.exists(path):
        os.makedirs(CACHE, exist_ok=True)
        subprocess.run(['curl', '-sSfL', '--max-time', '60', '-o', path, 'https://cdn.freesound.org/previews/' + SRC[sid][2]], check=True)
        time.sleep(2)   # be gentle with Freesound
    return path

def decode(sid, rate):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', fetch(sid), '-f', 'f32le', '-ac', '1', '-ar', str(rate), '-'], check=True, capture_output=True).stdout
    return np.frombuffer(raw, np.float32).copy()

def level(x, rate):   # loudest 0.3 s to -14 dBFS RMS, peaks no higher than -1.5 dBFS (MP3 overshoots a little)
    w = max(1, int(0.3 * rate)); sq = np.convolve(x * x, np.ones(w) / w, 'valid') if len(x) > w else np.array([np.mean(x * x)])
    rms = np.sqrt(sq.max()) + 1e-9; return x * min(10 ** (-14 / 20) / rms, 10 ** (-1.5 / 20) / (np.abs(x).max() + 1e-9))

def encode(x, rate, fmt):
    args = ['-c:a', 'libmp3lame', '-b:a', '64k', '-f', 'mp3'] if fmt == 'mp3' else ['-c:a', 'pcm_s16le', '-f', 'wav']
    return subprocess.run(['ffmpeg', '-v', 'error', '-f', 'f32le', '-ar', str(rate), '-ac', '1', '-i', '-'] + args + ['-'], input=x.astype(np.float32).tobytes(), check=True, capture_output=True).stdout

def oneshot(sid, start, dur, fade):
    R = 44100; x = decode(sid, R)[int(start * R):int((start + dur) * R)]
    on = int(np.argmax(np.abs(x) > 0.1 * np.abs(x).max())); x = x[max(0, on - int(0.006 * R)):]   # start right at the hit, so it is not late
    fi, fo = int(0.004 * R), int(min(fade, len(x) / R * 0.8) * R)
    x[:fi] *= np.linspace(0, 1, fi); x[-fo:] *= np.linspace(1, 0, fo) ** 2
    return encode(level(x, R), R, 'mp3')

def loop(sid, start, length, xf):
    R = 24000; x = decode(sid, R); s, L, X = int(start * R), int(length * R), int(xf * R)
    seg = x[s:s + L + X]; out = seg[:L].copy(); t = np.linspace(0, 1, X)
    out[:X] = seg[:X] * np.sqrt(t) + seg[L:L + X] * np.sqrt(1 - t)   # equal-power crossfade: the end flows into the start
    return encode(level(out, R), R, 'wav')

data, used = {}, set()
for name, vs in ONESHOTS.items():
    data[name] = ['data:audio/mpeg;base64,' + base64.b64encode(oneshot(*v)).decode() for v in vs]; used |= {v[0] for v in vs}
    print(f'{name:7} {len(vs)} variant(s)')
for name, v in LOOPS.items():
    data[name] = ['data:audio/wav;base64,' + base64.b64encode(loop(*v)).decode()]; used.add(v[0]); print(f'{name:7} loop')
with open(OUT, 'w') as f:
    f.write('// Generated by tools/make-sounds.py from CC0 recordings on Freesound (see assets/CREDITS.md). Do not edit.\n')
    f.write('window.SM_SFX = ' + json.dumps(data, separators=(',', ':')) + ';\n')
print(f'wrote {OUT} ({os.path.getsize(OUT) / 1024:.0f} KB)\n\nCredits (paste into assets/CREDITS.md):')
for sid in sorted(used, key=lambda i: SRC[i][1].lower()):
    a, t, _ = SRC[sid]; print(f'- [{t}](https://freesound.org/s/{sid}/) by {a}')
