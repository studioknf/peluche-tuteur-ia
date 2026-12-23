#!/usr/bin/env python3
"""
Convertit les 11 skins HD (public/assets/accessories/*.png) en 1 seul header C++
au format natif LVGL 9 LV_COLOR_FORMAT_RGB565A8 (~550 Ko total dans la Flash 16 Mo).
Zéro décodage PNG à l'exécution -> rendu DMA direct anti-aliasé sur Waveshare 360x360.
"""

import sys
from pathlib import Path
from PIL import Image

# Coordonnées exactes calibrées sur le simulateur 360x360 (public/index.html)
# (src_w, src_h) = taille stockée en Flash ; scale_256 = facteur LVGL (256 = 1.0x, 512 = 2.0x)
SKIN_SPECS = [
    {"id": "cap",            "label": "Casquette",       "x": 180, "y": 72,  "w": 146, "h": 79,  "scale": 512, "behind": False},
    {"id": "ninja_headband", "label": "Bandeau Ninja",   "x": 186, "y": 84,  "w": 174, "h": 98,  "scale": 512, "behind": False},
    {"id": "tattoo_bolt",    "label": "Insigne Eclair",  "x": 180, "y": 74,  "w": 56,  "h": 56,  "scale": 256, "behind": False},
    {"id": "grad_cap",       "label": "Diplome",         "x": 185, "y": 90,  "w": 147, "h": 98,  "scale": 512, "behind": False},
    {"id": "ssj_gold",       "label": "Super Saiyan Or", "x": 180, "y": 98,  "w": 159, "h": 112, "scale": 512, "behind": True},
    {"id": "ssj_blue",       "label": "SSJ Blue",        "x": 180, "y": 98,  "w": 159, "h": 112, "scale": 512, "behind": True},
    {"id": "ssj_red",        "label": "SSJ God",         "x": 180, "y": 98,  "w": 159, "h": 112, "scale": 512, "behind": True},
    {"id": "ssj_silver",     "label": "Ultra Instinct",  "x": 180, "y": 98,  "w": 159, "h": 112, "scale": 512, "behind": True},
    {"id": "crown",          "label": "Couronne",        "x": 180, "y": 62,  "w": 162, "h": 122, "scale": 256, "behind": False},
    {"id": "headphones",     "label": "Casque Pro",      "x": 180, "y": 152, "w": 174, "h": 121, "scale": 512, "behind": True},
    {"id": "tattoo_curse",   "label": "Mode Sukuna",     "x": 192, "y": 182, "w": 184, "h": 184, "scale": 512, "behind": False},
]


def png_to_rgb565a8_bytes(png_path: Path, target_w: int, target_h: int) -> bytes:
    img = Image.open(png_path).convert("RGBA").resize((target_w, target_h), Image.Resampling.LANCZOS)
    pixels = list(img.getdata())
    color_plane = bytearray(target_w * target_h * 2)
    alpha_plane = bytearray(target_w * target_h)

    for idx, (r, g, b, a) in enumerate(pixels):
        rgb565 = ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3)
        color_plane[idx * 2] = rgb565 & 0xFF
        color_plane[idx * 2 + 1] = (rgb565 >> 8) & 0xFF
        alpha_plane[idx] = a

    return bytes(color_plane) + bytes(alpha_plane)


def format_c_array(name: str, data: bytes) -> str:
    lines = [f"static const uint8_t {name}[] = {{"]
    for i in range(0, len(data), 24):
        chunk = data[i : i + 24]
        lines.append("    " + ", ".join(f"0x{b:02x}" for b in chunk) + ",")
    lines.append("};")
    return "\n".join(lines)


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
        "// Auto-generated from public/assets/accessories/*.png (LV_COLOR_FORMAT_RGB565A8)",
        "",
        "struct PelucheSkinEntry {",
        "    const char* id;",
        "    const char* label;",
        "    int16_t center_x;",
        "    int16_t center_y;",
        "    uint16_t w;",
        "    uint16_t h;",
        "    uint16_t scale_256;",
        "    bool behind_eyes;",
        "    const uint8_t* data;",
        "    uint32_t data_size;",
        "};",
        "",
    ]

    total_bytes = 0
    entries = []
    for spec in SKIN_SPECS:
        png_file = acc_dir / f"{spec['id']}.png"
        if not png_file.exists():
            print(f"[WARN] Missing skin PNG: {png_file}, skipping")
            continue
        raw = png_to_rgb565a8_bytes(png_file, spec["w"], spec["h"])
        total_bytes += len(raw)
        arr_name = f"peluche_skin_{spec['id']}_map"
        parts.append(format_c_array(arr_name, raw))
        parts.append("")
        entries.append((spec, arr_name, len(raw)))

    parts.append("static const PelucheSkinEntry PELUCHE_SKINS[] = {")
    parts.append('    {"none", "Classique", 180, 180, 0, 0, 256, false, nullptr, 0},')
    for spec, arr_name, sz in entries:
        behind_str = "true" if spec["behind"] else "false"
        parts.append(
            f'    {{"{spec["id"]}", "{spec["label"]}", {spec["x"]}, {spec["y"]}, '
            f'{spec["w"]}, {spec["h"]}, {spec["scale"]}, {behind_str}, {arr_name}, {sz}}},'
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
    print(f"Generated {out_path} with {len(entries)} HD skins ({total_bytes / 1024:.1f} KB total in Flash).")


if __name__ == "__main__":
    main()
