#!/usr/bin/env python3
"""
Générateur d'assets HD 1:1 pour l'écran rond 360x360 Waveshare ESP32-S3 (LVGL 9) :
1. 11 skins Boutique HD à l'échelle 1:1 EXACTE (zéro redimensionnement CPU à l'exécution !),
   rognés au plus près de leur bounding box transparente et encodés en LV_COLOR_FORMAT_I8
   (palette 256 couleurs BGRA8888 + 1 octet/pixel -> ~600 Ko total pour une fluidité maximale).
2. Yeux Surpris Pixar ✦ ✦ (étoile concave 4 branches + halo doré + reflet blanc) & bouche ovale
   en LV_COLOR_FORMAT_RGB565A8 (identiques au pixel près au simulateur web).
3. 10 icônes Apple WatchOS vectorielles anti-aliasées (supersampling 4x -> RGB565A8) :
   Libre, Cours, Histoire, Niveau XP, Boutique, Défi 5 pts, Focus, Pause, Wi-Fi ON, Wi-Fi OFF.
"""

import math
import struct
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

# Coordonnées & seuils XP 100 % alignés sur public/index.html + src/services/essentials.js
SKIN_SPECS = [
    {"id": "cap",            "label": "Casquette Street", "xp": 20,  "x": 180, "y": 72,  "w": 292, "h": 158, "behind": False},
    {"id": "ninja_headband", "label": "Bandeau Ninja",    "xp": 35,  "x": 186, "y": 84,  "w": 348, "h": 196, "behind": False},
    {"id": "tattoo_bolt",    "label": "Insigne Eclair",   "xp": 50,  "x": 180, "y": 74,  "w": 56,  "h": 56,  "behind": False},
    {"id": "grad_cap",       "label": "Chapeau Diplome",  "xp": 75,  "x": 185, "y": 90,  "w": 294, "h": 196, "behind": False},
    {"id": "ssj_gold",       "label": "Super Saiyan Or",  "xp": 95,  "x": 180, "y": 98,  "w": 318, "h": 224, "behind": True},
    {"id": "ssj_blue",       "label": "Super Saiyan Blue","xp": 130, "x": 180, "y": 98,  "w": 318, "h": 224, "behind": True},
    {"id": "ssj_red",        "label": "Super Saiyan God", "xp": 165, "x": 180, "y": 98,  "w": 318, "h": 224, "behind": True},
    {"id": "ssj_silver",     "label": "Ultra Instinct",   "xp": 195, "x": 180, "y": 98,  "w": 318, "h": 224, "behind": True},
    {"id": "crown",          "label": "Couronne Royale",  "xp": 230, "x": 180, "y": 62,  "w": 162, "h": 122, "behind": False},
    {"id": "headphones",     "label": "Casque Gaming",    "xp": 265, "x": 180, "y": 152, "w": 348, "h": 242, "behind": True},
    {"id": "tattoo_curse",   "label": "Mode Sukuna",      "xp": 300, "x": 192, "y": 182, "w": 368, "h": 368, "behind": False},
]


def rgba_to_rgb565a8(img: Image.Image) -> bytes:
    rgba = img.convert("RGBA")
    w, h = rgba.size
    pixels = list(rgba.getdata())
    color_plane = bytearray(w * h * 2)
    alpha_plane = bytearray(w * h)
    for idx, (r, g, b, a) in enumerate(pixels):
        rgb565 = ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3)
        color_plane[idx * 2] = rgb565 & 0xFF
        color_plane[idx * 2 + 1] = (rgb565 >> 8) & 0xFF
        alpha_plane[idx] = a
    return bytes(color_plane) + bytes(alpha_plane)


def rgba_to_lvgl_i8(img: Image.Image) -> bytes:
    """
    Encode une image RGBA en LV_COLOR_FORMAT_I8 (LVGL 9) :
    - 256 entrées de palette lv_color32_t (B, G, R, A) = 1024 octets
    - suivis immédiatement de w * h octets d'indices palette (stride = w).
    """
    rgba = img.convert("RGBA")
    q = rgba.quantize(colors=256, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.FLOYDSTEINBERG)
    pal_raw = q.getpalette("RGBA") or []
    out = bytearray(1024)
    n_colors = min(256, len(pal_raw) // 4)
    for i in range(n_colors):
        r = pal_raw[i * 4 + 0]
        g = pal_raw[i * 4 + 1]
        b = pal_raw[i * 4 + 2]
        a = pal_raw[i * 4 + 3]
        struct.pack_into("<BBBB", out, i * 4, b, g, r, a)
    out.extend(q.tobytes())
    return bytes(out)


def crop_and_encode_skin(png_path: Path, spec: dict):
    img = Image.open(png_path).convert("RGBA").resize((spec["w"], spec["h"]), Image.Resampling.LANCZOS)
    # Rognage au plus près sur le canal alpha > 8 pour économiser la Flash et accélérer le blit DMA
    alpha = img.getchannel("A")
    mask = alpha.point(lambda a: 255 if a > 8 else 0)
    bbox = mask.getbbox()
    if not bbox:
        bbox = (0, 0, spec["w"], spec["h"])
    cropped = img.crop(bbox)
    cw, ch = cropped.size
    # Position exacte du coin supérieur gauche sur l'écran 360x360
    pos_x = int(spec["x"] - spec["w"] // 2 + bbox[0])
    pos_y = int(spec["y"] - spec["h"] // 2 + bbox[1])
    raw = rgba_to_lvgl_i8(cropped)
    return pos_x, pos_y, cw, ch, raw


# ----------------------------------------------------------------------------
# GÉNÉRATION DES SPRITES PIXAR SURPRIS (✦ ÉTOILE DORÉE + BOUCHE OVALE)
# ----------------------------------------------------------------------------
def build_surprised_star_sprite() -> Image.Image:
    """Reproduit exactement drawFourPointStar (courbe concave 0.24 + dégradé doré + halo + reflet)."""
    w, h = 136, 148
    cx, cy = w / 2.0, h / 2.0
    rx, ry = 55.0, 61.0
    ctrl = 0.24

    # 1. Polygone dense de la courbe quadratique 4 pointes (4x supersampling)
    S = 4
    mask_hi = Image.new("L", (w * S, h * S), 0)
    pts = []
    anchors = [
        ((cx, cy - ry), (cx + rx * ctrl, cy - ry * ctrl), (cx + rx, cy)),
        ((cx + rx, cy), (cx + rx * ctrl, cy + ry * ctrl), (cx, cy + ry)),
        ((cx, cy + ry), (cx - rx * ctrl, cy + ry * ctrl), (cx - rx, cy)),
        ((cx - rx, cy), (cx - rx * ctrl, cy - ry * ctrl), (cx, cy - ry)),
    ]
    steps = 28
    for p0, p1, p2 in anchors:
        for i in range(steps):
            t = i / steps
            mt = 1.0 - t
            x = mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0]
            y = mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1]
            pts.append((x * S, y * S))
    ImageDraw.Draw(mask_hi).polygon(pts, fill=255)
    star_mask = mask_hi.resize((w, h), Image.Resampling.LANCZOS)

    # 2. Halo doré diffus autour de l'étoile
    glow_layer = Image.new("RGBA", (w, h), (255, 204, 32, 0))
    glow_mask = star_mask.filter(ImageFilter.GaussianBlur(radius=9))
    glow_mask = glow_mask.point(lambda a: int(a * 0.52))
    glow_layer.putalpha(glow_mask)

    # 3. Dégradé radial doré Pixar (#fffdf0 -> #ffe066 -> #fbbf24 -> #f59e0b)
    grad = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gpx = grad.load()
    mpx = star_mask.load()
    for y in range(h):
        for x in range(w):
            a = mpx[x, y]
            if a == 0:
                continue
            d = math.hypot(x - cx, (y - (cy - 5.0))) / rx
            t = min(1.0, max(0.0, d))
            if t < 0.35:
                k = t / 0.35
                r = int(255 + (255 - 255) * k)
                g = int(253 + (224 - 253) * k)
                b = int(240 + (102 - 240) * k)
            elif t < 0.82:
                k = (t - 0.35) / 0.47
                r = int(255 + (251 - 255) * k)
                g = int(224 + (191 - 224) * k)
                b = int(102 + (36 - 102) * k)
            else:
                k = (t - 0.82) / 0.18
                r = int(251 + (245 - 251) * k)
                g = int(191 + (158 - 191) * k)
                b = int(36 + (11 - 36) * k)
            gpx[x, y] = (r, g, b, a)

    out = Image.alpha_composite(glow_layer, grad)

    # 4. Reflet spéculaire blanc Pixar incliné
    hl = Image.new("RGBA", (w * S, h * S), (0, 0, 0, 0))
    hd = ImageDraw.Draw(hl)
    hx, hy = int((cx - 7) * S), int((cy - 10) * S)
    hd.ellipse((hx - 8 * S, hy - 5 * S, hx + 8 * S, hy + 5 * S), fill=(255, 255, 255, 215))
    hl = hl.rotate(20, resample=Image.Resampling.BICUBIC, center=(hx, hy))
    hl_small = hl.resize((w, h), Image.Resampling.LANCZOS)
    return Image.alpha_composite(out, hl_small)


def build_surprised_mouth_sprite() -> Image.Image:
    w, h = 68, 80
    cx, cy = w / 2.0, h / 2.0
    rx, ry = 23.0, 29.0
    S = 4
    mask_hi = Image.new("L", (w * S, h * S), 0)
    ImageDraw.Draw(mask_hi).ellipse(
        ((cx - rx) * S, (cy - ry) * S, (cx + rx) * S, (cy + ry) * S), fill=255
    )
    m_mask = mask_hi.resize((w, h), Image.Resampling.LANCZOS)

    glow = Image.new("RGBA", (w, h), (255, 200, 40, 0))
    glow.putalpha(m_mask.filter(ImageFilter.GaussianBlur(radius=7)).point(lambda a: int(a * 0.45)))

    body = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    bpx = body.load()
    mpx = m_mask.load()
    for y in range(h):
        for x in range(w):
            a = mpx[x, y]
            if a == 0:
                continue
            t = min(1.0, math.hypot(x - (cx - 4), y - (cy - 7)) / ry)
            if t < 0.55:
                k = t / 0.55
                r = 255
                g = int(247 + (216 - 247) * k)
                b = int(204 + (77 - 204) * k)
            else:
                k = (t - 0.55) / 0.45
                r = int(255 + (245 - 255) * k)
                g = int(216 + (158 - 216) * k)
                b = int(77 + (11 - 77) * k)
            bpx[x, y] = (r, g, b, a)
    return Image.alpha_composite(glow, body)


# ----------------------------------------------------------------------------
# GÉNÉRATION DES 10 ICÔNES APPLE WATCHOS HD (SUPERSAMPLING 4x)
# ----------------------------------------------------------------------------
def _make_glossy_circle(top_rgb, bot_rgb, size=44):
    S = 4
    sz = size * S
    img = Image.new("RGBA", (sz, sz), (0, 0, 0, 0))
    px = img.load()
    r_lim = sz / 2.0 - 2
    cx = cy = sz / 2.0
    for y in range(sz):
        t = y / max(1, sz - 1)
        cr = int(top_rgb[0] + (bot_rgb[0] - top_rgb[0]) * t)
        cg = int(top_rgb[1] + (bot_rgb[1] - top_rgb[1]) * t)
        cb = int(top_rgb[2] + (bot_rgb[2] - top_rgb[2]) * t)
        for x in range(sz):
            d = math.hypot(x - cx, y - cy)
            if d <= r_lim:
                a = 255 if d < r_lim - 2 else int(max(0, (r_lim - d) / 2.0) * 255)
                px[x, y] = (cr, cg, cb, a)
    return img


def build_watch_icons():
    icons = {}
    S = 4
    W = (255, 255, 255, 255)

    # 1. Libre (bulle de chat blanche avec 3 points bleus)
    im = _make_glossy_circle((10, 132, 255), (0, 98, 214))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((44, 52, 132, 114), radius=28, fill=W)
    d.polygon([(62, 108), (50, 132), (82, 112)], fill=W)
    for dx in (-20, 0, 20):
        d.ellipse((88 + dx - 6, 83 - 6, 88 + dx + 6, 83 + 6), fill=(10, 132, 255, 255))
    icons["ico_libre"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 2. Cours (livre ouvert blanc)
    im = _make_glossy_circle((191, 90, 242), (149, 52, 212))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((42, 54, 84, 122), radius=8, fill=W)
    d.rounded_rectangle((92, 54, 134, 122), radius=8, fill=W)
    d.rectangle((83, 58, 93, 122), fill=(170, 70, 228, 255))
    icons["ico_cours"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 3. Histoire (croissant de lune + 2 petites étoiles)
    im = _make_glossy_circle((94, 92, 230), (60, 58, 191))
    d = ImageDraw.Draw(im)
    d.ellipse((46, 46, 122, 122), fill=W)
    d.ellipse((68, 38, 138, 108), fill=(80, 78, 215, 255))
    for sx, sy, sr in [(116, 62, 9), (124, 90, 6)]:
        d.polygon([(sx, sy - sr), (sx + sr // 2, sy), (sx, sy + sr), (sx - sr // 2, sy)], fill=W)
        d.polygon([(sx - sr, sy), (sx, sy - sr // 2), (sx + sr, sy), (sx, sy + sr // 2)], fill=W)
    icons["ico_histoire"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 4. Niveau XP (étoile 4 branches blanche)
    im = _make_glossy_circle((255, 214, 10), (224, 154, 0))
    d = ImageDraw.Draw(im)
    cx, cy, ro, ri = 88, 88, 44, 14
    d.polygon([
        (cx, cy - ro), (cx + ri, cy - ri), (cx + ro, cy), (cx + ri, cy + ri),
        (cx, cy + ro), (cx - ri, cy + ri), (cx - ro, cy), (cx - ri, cy - ri),
    ], fill=W)
    icons["ico_xp"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 5. Boutique (sac shopping blanc)
    im = _make_glossy_circle((255, 55, 95), (214, 28, 70))
    d = ImageDraw.Draw(im)
    d.arc((66, 42, 110, 84), start=180, end=360, fill=W, width=9)
    d.rounded_rectangle((50, 66, 126, 128), radius=14, fill=W)
    d.ellipse((70, 82, 78, 90), fill=(235, 40, 82, 255))
    d.ellipse((98, 82, 106, 90), fill=(235, 40, 82, 255))
    icons["ico_shop"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 6. Défi 5 pts (éclair blanc vif)
    im = _make_glossy_circle((255, 159, 10), (219, 108, 0))
    d = ImageDraw.Draw(im)
    d.polygon([(98, 40), (54, 94), (86, 94), (76, 136), (122, 78), (90, 78)], fill=W)
    icons["ico_defi"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 7. Focus (chronomètre blanc)
    im = _make_glossy_circle((255, 69, 58), (212, 32, 24))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((74, 38, 102, 48), radius=5, fill=W)
    d.ellipse((50, 52, 126, 128), outline=W, width=10)
    d.line([(88, 90), (88, 66)], fill=W, width=9)
    d.line([(88, 90), (108, 98)], fill=W, width=8)
    icons["ico_focus"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 8. Pause (poumons / respiration zen blancs identiques au simulateur)
    im = _make_glossy_circle((48, 209, 88), (25, 158, 61))
    d = ImageDraw.Draw(im)
    cx, cy, k = 88.0, 88.0, 4.0

    def _lp(x: float, y: float):
        return (cx + x * k, cy + y * k)

    def _cubic(p0, p1, p2, p3, steps=18):
        pts = []
        for i in range(steps + 1):
            t = i / float(steps)
            mt = 1.0 - t
            x = mt**3 * p0[0] + 3 * mt**2 * t * p1[0] + 3 * mt * t**2 * p2[0] + t**3 * p3[0]
            y = mt**3 * p0[1] + 3 * mt**2 * t * p1[1] + 3 * mt * t**2 * p2[1] + t**3 * p3[1]
            pts.append(_lp(x, y))
        return pts

    def _quad(p0, p1, p2, steps=12):
        pts = []
        for i in range(1, steps + 1):
            t = i / float(steps)
            mt = 1.0 - t
            x = mt**2 * p0[0] + 2 * mt * t * p1[0] + t**2 * p2[0]
            y = mt**2 * p0[1] + 2 * mt * t * p1[1] + t**2 * p2[1]
            pts.append(_lp(x, y))
        return pts

    # Trachée + bronches arrondies
    t_top, t_bot = _lp(0.0, -9.8), _lp(0.0, 0.5)
    d.line([t_top, t_bot], fill=W, width=9)
    d.ellipse((t_top[0] - 4.5, t_top[1] - 4.5, t_top[0] + 4.5, t_top[1] + 4.5), fill=W)
    d.ellipse((t_bot[0] - 4.5, t_bot[1] - 4.5, t_bot[0] + 4.5, t_bot[1] + 4.5), fill=W)
    d.line([_lp(0.0, -2.5), _lp(-4.2, 1.0)], fill=W, width=8)
    d.line([_lp(0.0, -2.5), _lp(4.2, 1.0)], fill=W, width=8)

    # Lobe pulmonaire gauche & lobe pulmonaire droit (courbes exactes du simulateur)
    left_lobe = _cubic((-2.2, -5.0), (-11.0, -6.2), (-12.5, 4.5), (-9.2, 9.2)) + _quad(
        (-9.2, 9.2), (-5.0, 10.6), (-2.2, 6.2)
    )
    right_lobe = _cubic((2.2, -5.0), (11.0, -6.2), (12.5, 4.5), (9.2, 9.2)) + _quad(
        (9.2, 9.2), (5.0, 10.6), (2.2, 6.2)
    )
    d.polygon(left_lobe, fill=W)
    d.polygon(right_lobe, fill=W)
    icons["ico_pause"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 9. Paramètres (engrenage blanc Apple WatchOS sur gris métallisé)
    im = _make_glossy_circle((142, 142, 147), (99, 99, 102))
    d = ImageDraw.Draw(im)
    cx, cy = 88, 88
    for i in range(8):
        ang = i * (math.pi / 4.0)
        tx = cx + math.cos(ang) * 40
        ty = cy + math.sin(ang) * 40
        d.ellipse((tx - 10, ty - 10, tx + 10, ty + 10), fill=W)
    d.ellipse((cx - 32, cy - 32, cx + 32, cy + 32), fill=W)
    d.ellipse((cx - 16, cy - 16, cx + 16, cy + 16), fill=(118, 118, 122, 255))
    icons["ico_settings"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 10. Cours de Langue (globe terrestre blanc sur dégradé turquoise Apple WatchOS)
    im = _make_glossy_circle((50, 215, 220), (10, 132, 180))
    d = ImageDraw.Draw(im)
    d.ellipse((46, 46, 130, 130), outline=W, width=9)
    d.ellipse((66, 46, 110, 130), outline=W, width=7)
    d.line([(48, 88), (128, 88)], fill=W, width=8)
    d.arc((50, 54, 126, 86), start=15, end=165, fill=W, width=6)
    d.arc((50, 90, 126, 122), start=195, end=345, fill=W, width=6)
    icons["ico_langue"] = im.resize((44, 44), Image.Resampling.LANCZOS)

    # 11 & 12. Wi-Fi ON (vert/blanc) & Wi-Fi OFF (gris + barre rouge Apple)
    def make_wifi(connected: bool):
        w, h = 28 * S, 22 * S
        wi = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        wd = ImageDraw.Draw(wi)
        col = (48, 209, 88, 255) if connected else (130, 138, 150, 180)
        cx, cy = w // 2, h - 14
        for rad in (56, 38, 20):
            wd.arc((cx - rad, cy - rad, cx + rad, cy + rad), start=225, end=315, fill=col, width=9)
        wd.ellipse((cx - 7, cy - 10, cx + 7, cy + 4), fill=col)
        if not connected:
            wd.line([(16, 12), (w - 16, h - 10)], fill=(255, 69, 58, 255), width=9)
        return wi.resize((28, 22), Image.Resampling.LANCZOS)

    icons["ico_wifi_on"] = make_wifi(True)
    icons["ico_wifi_off"] = make_wifi(False)
    return icons


def format_c_array(name: str, data: bytes) -> str:
    lines = [f"static const uint8_t {name}[] = {{"]
    for i in range(0, len(data), 24):
        chunk = data[i : i + 24]
        lines.append("    " + ", ".join(f"0x{b:02x}" for b in chunk) + ",")
    lines.append("};")
    return "\n".join(lines)


def format_rgb565a8_dsc(name: str, img: Image.Image) -> tuple[str, int]:
    w, h = img.size
    raw = rgba_to_rgb565a8(img)
    arr = f"{name}_map"
    code = [
        format_c_array(arr, raw),
        f"static const lv_image_dsc_t {name} = {{",
        f"    .header = {{ .magic = LV_IMAGE_HEADER_MAGIC, .cf = LV_COLOR_FORMAT_RGB565A8, .flags = 0, .w = {w}, .h = {h}, .stride = {w * 2} }},",
        f"    .data_size = {len(raw)},",
        f"    .data = {arr},",
        f"}};",
        "",
    ]
    return "\n".join(code), len(raw)


def main():
    if len(sys.argv) < 3:
        print("Usage: generate_lvgl_skins.py <accessories_dir> <output_header.h>", file=sys.stderr)
        sys.exit(1)

    acc_dir = Path(sys.argv[1])
    out_path = Path(sys.argv[2])
    out_path.parent.mkdir(parents=True, exist_ok=True)

    parts = [
        "#pragma once",
        "#include <lvgl.h>",
        "#include <cstdint>",
        "#include <cstring>",
        "",
        "// Auto-generated: 11 1:1 HD Skins (I8) + Pixar Surprised Sprites + 10 WatchOS Icons (RGB565A8)",
        "",
        "struct PelucheSkinEntry {",
        "    const char* id;",
        "    const char* label;",
        "    uint16_t required_xp;",
        "    int16_t pos_x;",
        "    int16_t pos_y;",
        "    uint16_t w;",
        "    uint16_t h;",
        "    bool behind_eyes;",
        "    const uint8_t* data;",
        "    uint32_t data_size;",
        "};",
        "",
    ]

    total_bytes = 0

    # 1. Sprites Pixar Surpris (étoile ✦ + bouche ovale)
    star_img = build_surprised_star_sprite()
    code, sz = format_rgb565a8_dsc("peluche_sprite_surprised_star", star_img)
    parts.append(code)
    total_bytes += sz

    mouth_img = build_surprised_mouth_sprite()
    code, sz = format_rgb565a8_dsc("peluche_sprite_surprised_mouth", mouth_img)
    parts.append(code)
    total_bytes += sz

    # 2. 10 Icônes Apple WatchOS HD
    for ico_name, ico_img in build_watch_icons().items():
        code, sz = format_rgb565a8_dsc(f"peluche_{ico_name}", ico_img)
        parts.append(code)
        total_bytes += sz

    # 3. 11 Skins Boutique HD 1:1 (I8, zéro scaling CPU !)
    entries = []
    for spec in SKIN_SPECS:
        png_file = acc_dir / f"{spec['id']}.png"
        if not png_file.exists():
            print(f"[WARN] Missing skin PNG: {png_file}, skipping")
            continue
        pos_x, pos_y, cw, ch, raw = crop_and_encode_skin(png_file, spec)
        total_bytes += len(raw)
        arr_name = f"peluche_skin_{spec['id']}_i8"
        parts.append(format_c_array(arr_name, raw))
        parts.append("")
        entries.append((spec, pos_x, pos_y, cw, ch, arr_name, len(raw)))

    parts.append("static const PelucheSkinEntry PELUCHE_SKINS[] = {")
    parts.append('    {"none", "Classique", 0, 0, 0, 0, 0, false, nullptr, 0},')
    for spec, px, py, cw, ch, arr_name, sz in entries:
        behind_str = "true" if spec["behind"] else "false"
        parts.append(
            f'    {{"{spec["id"]}", "{spec["label"]}", {spec["xp"]}, {px}, {py}, '
            f'{cw}, {ch}, {behind_str}, {arr_name}, {sz}}},'
        )
    parts.append("};")
    parts.append(f"static constexpr int PELUCHE_SKIN_COUNT = {len(entries) + 1};")
    parts.append("")
    parts.append("static inline int FindPelucheSkinIndex(const char* id) {")
    parts.append("    if (!id || !*id) return 0;")
    parts.append("    for (int i = 0; i < PELUCHE_SKIN_COUNT; ++i) {")
    parts.append("        if (std::strcmp(PELUCHE_SKINS[i].id, id) == 0) return i;")
    parts.append("    }")
    parts.append("    return 0;")
    parts.append("}")
    parts.append("")

    out_path.write_text("\n".join(parts), encoding="utf-8")
    print(f"Generated {out_path}: {len(entries)} 1:1 I8 skins + Surprised sprites + 10 WatchOS icons ({total_bytes / 1024:.1f} KB total in Flash).")


if __name__ == "__main__":
    main()
