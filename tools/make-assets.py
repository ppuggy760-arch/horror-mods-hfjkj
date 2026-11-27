#!/usr/bin/env python3
"""Rebuild assets/ from Poly Haven originals (all CC0, see assets/CREDITS.md).

Backgrounds: the tonemapped 8K panorama of each HDRI, cropped to a band from 40 degrees above to
30 degrees below the horizon (the game puts the horizon at 57.1% of the strip's height), resized
to 3840 px wide, slightly blurred so it reads as distance, and colour graded for two levels.
Textures: the 1K diffuse map, resized to 512 px.

Usage:  python3 tools/make-assets.py [--cache DIR]
Needs Pillow and numpy, and network access to api.polyhaven.com and dl.polyhaven.org.
Downloads (about 60 MB) are kept in the cache directory (default .asset-cache/, git-ignored).
If you change a background, update that theme's `photo` colours in index.html from the printout.
"""
import json, os, sys, urllib.request
import numpy as np
from PIL import Image, ImageEnhance, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'assets')
CACHE = sys.argv[sys.argv.index('--cache') + 1] if '--cache' in sys.argv else os.path.join(ROOT, '.asset-cache')
BW = 3840                       # background width
Y0, Y1 = 1138, 2731             # rows of the 8192x4096 panorama: 40 deg above to 30 deg below the horizon

def gmap(l, stops):
    out = np.zeros(l.shape + (3,), np.float32)
    for c in range(3): out[..., c] = np.interp(l, [s[0] for s in stops], [s[1][c] / 255 for s in stops])
    return out

def grade_hell(im):             # gradient map to a burning red sky
    a = np.asarray(im).astype(np.float32) / 255; lum = a[..., 0] * 0.3 + a[..., 1] * 0.59 + a[..., 2] * 0.11
    g = gmap(np.clip((lum - 0.05) * 1.15, 0, 1), [(0, (8, 1, 1)), (0.25, (48, 6, 6)), (0.5, (130, 22, 10)), (0.75, (225, 80, 20)), (1, (255, 210, 120))]) * 0.85 + a * 0.15
    return Image.fromarray((np.clip(g * 0.9, 0, 1) * 255).astype(np.uint8))

def grade_yard(im):             # sunset to dusk
    im = ImageEnhance.Color(ImageEnhance.Brightness(im).enhance(0.62)).enhance(0.85)
    a = np.asarray(im).astype(np.float32) * 0.82 + np.array([42, 26, 80], np.float32) * 0.18
    return Image.fromarray(np.clip(255 * np.power(np.clip(a / 255, 0, 1), 1 / 0.9), 0, 255).astype(np.uint8))

BACKGROUNDS = {  # theme: (Poly Haven HDRI, grade)
    'suburb': ('suburban_parking_area', None), 'desert': ('goegap', None), 'forest': ('misty_pines', None),
    'waste': ('minedump_flats', None), 'yard': ('freight_station', grade_yard), 'hell': ('the_sky_is_on_fire', grade_hell),
    'night': ('rogland_clear_night', None)}
TEXTURES = {  # file: Poly Haven texture
    'soil': 'excavated_soil_wall', 'grass': 'forrest_ground_01', 'cliff': 'cliff_side', 'sand': 'gravelly_sand', 'mud': 'brown_mud_rocks_01',
    'leaves': 'forest_leaves_02', 'dryground': 'dry_ground_rocks', 'burned': 'burned_ground_01', 'concrete': 'damaged_concrete_floor',
    'asphalt': 'asphalt_02', 'darkrock': 'dark_rock_02', 'planks': 'worn_planks', 'rust-yellow': 'rusty_metal_03', 'iron': 'rusty_metal_02',
    'steel': 'rusty_metal_sheet', 'army': 'green_metal_rust', 'plate': 'metal_plate'}

def fetch(asset, kind):
    path = os.path.join(CACHE, asset + '.jpg')
    if os.path.exists(path): return path
    files = json.load(urllib.request.urlopen('https://api.polyhaven.com/files/' + asset))
    url = files['tonemapped']['url'] if kind == 'hdri' else files['Diffuse']['1k']['jpg']['url']
    print('downloading', url); urllib.request.urlretrieve(url, path); return path

def hexc(a): return '#%02x%02x%02x' % tuple(int(round(v)) for v in a)

def main():
    os.makedirs(CACHE, exist_ok=True); os.makedirs(os.path.join(OUT, 'bg'), exist_ok=True); os.makedirs(os.path.join(OUT, 'tex'), exist_ok=True)
    for theme, (asset, grade) in BACKGROUNDS.items():
        full = Image.open(fetch(asset, 'hdri')).convert('RGB')
        band = full.crop((0, Y0, 8192, Y1)).resize((BW, round(BW * (Y1 - Y0) / 8192)), Image.LANCZOS)
        zen = full.crop((0, 500, 8192, 700)).resize((256, 8), Image.LANCZOS)
        if grade: band, zen = grade(band), grade(zen)
        band = band.filter(ImageFilter.GaussianBlur(0.7))
        band.save(os.path.join(OUT, 'bg', theme + '.jpg'), quality=70, optimize=True, progressive=True)
        a = np.asarray(band).astype(np.float32); n = max(3, a.shape[0] // 40)
        print(f"{theme:7} photo: {{ zen: '{hexc(np.asarray(zen).reshape(-1, 3).mean(0))}', top: '{hexc(a[:n].reshape(-1, 3).mean(0))}', bot: '{hexc(a[-n:].reshape(-1, 3).mean(0))}' }}")
    for name, asset in TEXTURES.items():
        im = Image.open(fetch(asset, 'tex')).convert('RGB').resize((512, 512), Image.LANCZOS)
        if name == 'iron':      # dark cast iron, keeping the rust spots
            a = np.asarray(im).astype(np.float32); lum = a.mean(2, keepdims=True); rust = np.clip((a[..., 0:1] - a[..., 2:3]) / 90, 0, 1)
            im = Image.fromarray(np.clip((lum * 0.32) * (1 - rust) + a * 0.55 * rust, 0, 255).astype(np.uint8))
        if name == 'steel': im = ImageEnhance.Brightness(ImageEnhance.Color(im).enhance(0.35)).enhance(1.08)
        if name == 'grass': im = ImageEnhance.Color(im).enhance(1.25)
        im.save(os.path.join(OUT, 'tex', name + '.jpg'), quality=74, optimize=True, progressive=True)
    print('done')

if __name__ == '__main__': main()
