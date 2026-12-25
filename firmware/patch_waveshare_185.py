#!/usr/bin/env python3
"""
Patche proprement la board `waveshare/esp32-s3-touch-lcd-1.85` dans Xiaozhi-ESP32 v2.6.0 :
1. Copie peluche_pixar_ui.h + peluche_skins_data.h dans le dossier de la board
2. Remplace SpiLcdDisplay par PeluchePixarDisplay (yeux Pixar + 11 skins HD + menu WatchOS)
3. Initialise le contrôleur tactile capacitif CST816S sur TP_PORT (I2C_NUM_1, SDA=1, SCL=3, INT=4)
4. Active CONFIG_RECEIVE_CUSTOM_MESSAGE=y et CONFIG_OTA_URL dans config.json
"""

import json
import re
import shutil
import sys
from pathlib import Path


def patch_project_version(xiaozhi_dir: Path, version: str):
    if not version:
        return
    cmake_path = xiaozhi_dir / "CMakeLists.txt"
    if not cmake_path.exists():
        return
    text = cmake_path.read_text(encoding="utf-8")
    updated, count = re.subn(r'set\(\s*PROJECT_VER\s+"[^"]+"\s*\)', f'set(PROJECT_VER "{version}")', text, count=1)
    if count > 0:
        cmake_path.write_text(updated, encoding="utf-8")
        print(f"Updated {cmake_path} PROJECT_VER -> {version}")


def main():
    if len(sys.argv) < 5:
        print("Usage: patch_waveshare_185.py <xiaozhi_dir> <firmware_dir> <ota_url> <board>", file=sys.stderr)
        sys.exit(1)

    xiaozhi_dir = Path(sys.argv[1])
    firmware_dir = Path(sys.argv[2])
    ota_url = sys.argv[3]
    board = sys.argv[4]
    extra_args = sys.argv[5:]
    stock_only = "--stock" in extra_args
    fw_version = ""
    if "--version" in extra_args:
        vidx = extra_args.index("--version")
        if vidx + 1 < len(extra_args):
            fw_version = extra_args[vidx + 1].strip()

    patch_project_version(xiaozhi_dir, fw_version)

    board_dir = xiaozhi_dir / "main/boards" / board
    if not board_dir.exists():
        print(f"[ERROR] Board dir not found: {board_dir}", file=sys.stderr)
        sys.exit(1)

    if stock_only:
        cfg_path = board_dir / "config.json"
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        for b in cfg.get("builds", []):
            appends = [line for line in b.get("sdkconfig_append", []) if not line.startswith("CONFIG_OTA_URL=")]
            appends.append(f'CONFIG_OTA_URL="{ota_url}"')
            b["sdkconfig_append"] = appends
        cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Updated {cfg_path} (stock Xiaozhi + OTA_URL).")
        return

    # 1. Copier nos headers C++ (UI Pixar + 11 skins RGB565A8)
    for fname in ("peluche_pixar_ui.h", "peluche_skins_data.h"):
        src = firmware_dir / fname
        if not src.exists():
            print(f"[ERROR] Missing generated/source header: {src}", file=sys.stderr)
            sys.exit(1)
        shutil.copy2(src, board_dir / fname)

    # 2. Patcher esp32-s3-touch-lcd-1.85.cc (tactile CST816S + PeluchePixarDisplay)
    cc_candidates = list(board_dir.glob("*.cc"))
    if not cc_candidates:
        print(f"[ERROR] No .cc file in {board_dir}", file=sys.stderr)
        sys.exit(1)
    cc_path = cc_candidates[0]
    src_text = cc_path.read_text(encoding="utf-8")

    # 2a. Includes
    extra_includes = (
        '#include <esp_lcd_touch_cst816s.h>\n'
        '#include <esp_lvgl_port.h>\n'
        '#include "peluche_pixar_ui.h"\n'
    )
    if "peluche_pixar_ui.h" not in src_text:
        src_text = src_text.replace('#include "config.h"', '#include "config.h"\n' + extra_includes, 1)

    # 2b. Remplacer new SpiLcdDisplay(...) par new PeluchePixarDisplay(...)
    if "new SpiLcdDisplay(" not in src_text:
        print(f"[ERROR] Could not locate 'new SpiLcdDisplay(' in {cc_path}", file=sys.stderr)
        sys.exit(1)
    src_text = src_text.replace("new SpiLcdDisplay(", "new PeluchePixarDisplay(", 1)

    # 2c. Ajouter le membre touch_i2c_bus_ + la méthode InitializeTouch() (tolérante aux erreurs)
    touch_method = """
    i2c_master_bus_handle_t touch_i2c_bus_ = nullptr;

    void InitializeTouch() {
        ESP_LOGI(TAG, "Initialize CST816S capacitive touch on I2C_NUM_1 (SDA=%d, SCL=%d)", TP_PIN_NUM_SDA, TP_PIN_NUM_SCL);
        i2c_master_bus_config_t tp_bus_cfg = {};
        tp_bus_cfg.i2c_port = TP_PORT;
        tp_bus_cfg.sda_io_num = TP_PIN_NUM_SDA;
        tp_bus_cfg.scl_io_num = TP_PIN_NUM_SCL;
        tp_bus_cfg.clk_source = I2C_CLK_SRC_DEFAULT;
        tp_bus_cfg.glitch_ignore_cnt = 7;
        tp_bus_cfg.flags.enable_internal_pullup = true;
        if (i2c_new_master_bus(&tp_bus_cfg, &touch_i2c_bus_) != ESP_OK) {
            ESP_LOGW(TAG, "Touch I2C bus init failed (non-fatal)");
            return;
        }

        esp_lcd_panel_io_handle_t tp_io_handle = nullptr;
        esp_lcd_panel_io_i2c_config_t tp_io_config = {};
        tp_io_config.dev_addr = ESP_LCD_TOUCH_IO_I2C_CST816S_ADDRESS;
        tp_io_config.scl_speed_hz = 400 * 1000;
        tp_io_config.control_phase_bytes = 1;
        tp_io_config.dc_bit_offset = 0;
        tp_io_config.lcd_cmd_bits = 8;
        tp_io_config.lcd_param_bits = 0;
        tp_io_config.flags.disable_control_phase = 1;

        if (esp_lcd_new_panel_io_i2c(touch_i2c_bus_, &tp_io_config, &tp_io_handle) != ESP_OK) {
            ESP_LOGW(TAG, "Touch panel IO init failed (non-fatal)");
            return;
        }

        esp_lcd_touch_handle_t tp = nullptr;
        esp_lcd_touch_config_t tp_cfg = {};
        tp_cfg.x_max = DISPLAY_WIDTH;
        tp_cfg.y_max = DISPLAY_HEIGHT;
        tp_cfg.rst_gpio_num = TP_PIN_NUM_RST;
        // Polling I2C direct (int_gpio_num = GPIO_NUM_NC) -> évite tout blocage/latence d'interruption sur CST816S
        tp_cfg.int_gpio_num = GPIO_NUM_NC;
        tp_cfg.levels.reset = 0;
        tp_cfg.levels.interrupt = 0;
        tp_cfg.flags.swap_xy = 0;
        tp_cfg.flags.mirror_x = 0;
        tp_cfg.flags.mirror_y = 0;
        if (esp_lcd_touch_new_i2c_cst816s(tp_io_handle, &tp_cfg, &tp) != ESP_OK) {
            ESP_LOGW(TAG, "CST816S touch init failed (non-fatal)");
            return;
        }

        lvgl_port_touch_cfg_t touch_cfg = {};
        touch_cfg.disp = lv_display_get_default();
        touch_cfg.handle = tp;
        lv_indev_t* touch_indev = lvgl_port_add_touch(&touch_cfg);
        if (touch_indev) {
            lv_timer_t* t = lv_indev_get_read_timer(touch_indev);
            if (t) lv_timer_set_period(t, 25); // 40 Hz : fluide façon WatchOS + marge CPU/I2C anti-freeze
        }
        ESP_LOGI(TAG, "CST816S touch registered with LVGL @ 40Hz successfully!");
    }
"""

    if "void InitializeTouch()" not in src_text:
        anchor = "    void InitializeButtons()"
        if anchor not in src_text:
            print(f"[ERROR] Anchor '{anchor}' not found in {cc_path}", file=sys.stderr)
            sys.exit(1)
        src_text = src_text.replace(anchor, touch_method + "\n" + anchor, 1)

    if "InitializeTouch();" not in src_text:
        call_anchor = "        Initializest77916Display();"
        if call_anchor not in src_text:
            print(f"[ERROR] Call anchor '{call_anchor}' not found in {cc_path}", file=sys.stderr)
            sys.exit(1)
        src_text = src_text.replace(call_anchor, call_anchor + "\n        InitializeTouch();", 1)

    cc_path.write_text(src_text, encoding="utf-8")
    print(f"Patched {cc_path} with PeluchePixarDisplay + CST816S touch.")

    # 3. Configurer config.json (OTA_URL + RECEIVE_CUSTOM_MESSAGE + Clavier LVGL + WakeWord chinois OFF)
    cfg_path = board_dir / "config.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    managed_prefixes = (
        "CONFIG_OTA_URL=",
        "CONFIG_RECEIVE_CUSTOM_MESSAGE=",
        "CONFIG_LV_USE_KEYBOARD=",
        "CONFIG_LV_USE_BUTTONMATRIX=",
        "CONFIG_WAKE_WORD_DISABLED=",
        "CONFIG_USE_AFE_WAKE_WORD=",
        "CONFIG_USE_ESP_WAKE_WORD=",
        "CONFIG_USE_CUSTOM_WAKE_WORD=",
    )
    for b in cfg.get("builds", []):
        appends = list(b.get("sdkconfig_append", []))
        appends = [line for line in appends if not line.startswith(managed_prefixes)]
        appends.append(f'CONFIG_OTA_URL="{ota_url}"')
        appends.append("CONFIG_RECEIVE_CUSTOM_MESSAGE=y")
        # Active le clavier AZERTY tactile (buttonmatrix + textarea) pour saisir le nom libre de la peluche
        appends.append("CONFIG_LV_USE_BUTTONMATRIX=y")
        appends.append("CONFIG_LV_USE_KEYBOARD=y")
        # Désactive le WakeNet chinois/anglais stock ("Hi ESP" / "XiaoZhi") qui déclenchait des écoutes fantômes !
        appends.append("CONFIG_WAKE_WORD_DISABLED=y")
        b["sdkconfig_append"] = appends
    cfg_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Updated {cfg_path} (OTA_URL + RECEIVE_CUSTOM_MESSAGE + LV_USE_KEYBOARD + WAKE_WORD_DISABLED).")


if __name__ == "__main__":
    main()
