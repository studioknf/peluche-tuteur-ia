#pragma once

#include "display/lcd_display.h"
#include "application.h"
#include "peluche_skins_data.h"

#include <cJSON.h>
#include <lvgl.h>
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

/**
 * ============================================================================
 * PELUCHE TUTEUR IA — ÉCRAN PIXAR × APPLE WATCHOS 360x360 (LVGL 9)
 * ============================================================================
 * - 6 expressions animées fidèles au simulateur web :
 *   idle (Blanc + clignement + sourire), happy (Vert ^ ^ + joues),
 *   thinking (Violet demi-lunes ↔ + 3 orbes), listening (Cyan + égaliseur 5 barres),
 *   surprised (Jaune étoiles ✦✦ + clignement + bouche ouverte), serious (Rouge oblique).
 * - 11 skins HD pré-rendus en Flash (RGB565A8 DMA), masqués auto en Surpris / Réflexion.
 * - Tactile capacitif CST816S :
 *   * Tap court sur le visage -> ToggleChatState() (parler / arrêter)
 *   * Swipe bas / appui long  -> Menu Circulaire Apple WatchOS (Modes + Boutique Skins)
 * - Synchronisation temps réel bidirectionnelle avec peluche.lifedeck.fr (/ws-xiaozhi).
 */
class PeluchePixarDisplay : public SpiLcdDisplay {
public:
    enum class Emotion {
        Idle,
        Happy,
        Thinking,
        Listening,
        Surprised,
        Serious
    };

    PeluchePixarDisplay(esp_lcd_panel_io_handle_t panel_io, esp_lcd_panel_handle_t panel,
                        int width, int height, int offset_x, int offset_y,
                        bool mirror_x, bool mirror_y, bool swap_xy)
        : SpiLcdDisplay(panel_io, panel, width, height, offset_x, offset_y, mirror_x, mirror_y, swap_xy) {}

    ~PeluchePixarDisplay() override {
        if (anim_timer_) {
            lv_timer_delete(anim_timer_);
            anim_timer_ = nullptr;
        }
    }

    void SetupUI() override {
        // Initialise d'abord le socle LcdDisplay (thème, fonts, locks LVGL)
        SpiLcdDisplay::SetupUI();
        DisplayLockGuard lock(this);

        auto* screen = lv_screen_active();
        lv_obj_set_style_bg_color(screen, lv_color_hex(0x040509), 0);
        lv_obj_set_style_bg_opa(screen, LV_OPA_COVER, 0);
        lv_obj_remove_flag(screen, LV_OBJ_FLAG_SCROLLABLE);

        // Masque les widgets emoji/texte par défaut de Xiaozhi sous notre couche Pixar
        if (container_) lv_obj_add_flag(container_, LV_OBJ_FLAG_HIDDEN);
        if (status_bar_) lv_obj_add_flag(status_bar_, LV_OBJ_FLAG_HIDDEN);
        if (top_bar_) lv_obj_add_flag(top_bar_, LV_OBJ_FLAG_HIDDEN);
        if (bottom_bar_) lv_obj_add_flag(bottom_bar_, LV_OBJ_FLAG_HIDDEN);

        BuildFaceLayer(screen);
        BuildWatchMenuLayer(screen);
        BuildShopBarLayer(screen);
        BuildSystemNoticeLayer(screen);

        ApplyEmotionVisuals();
        ApplySkinVisuals();

        // Timer d'animation léger à 25 fps (40 ms) : fluide et très économe en CPU/batterie
        anim_timer_ = lv_timer_create([](lv_timer_t* t) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_timer_get_user_data(t));
            if (self) self->OnAnimationTick();
        }, 40, this);
    }

    bool SetEmotion(const char* emotion) override {
        if (!emotion) return true;
        Emotion next = MapEmotionName(emotion);
        {
            DisplayLockGuard lock(this);
            if (next == Emotion::Thinking) {
                thinking_guard_until_ms_ = lv_tick_get() + 15000;
                countdown_end_ms_ = 0;
            } else {
                thinking_guard_until_ms_ = 0;
                if (next != Emotion::Listening) countdown_end_ms_ = 0;
            }
            if (next != emotion_) {
                emotion_ = next;
                ApplyEmotionVisuals();
                ApplySkinVisuals();
            }
            UpdateCountdownLabel();
        }
        return true;
    }

    void SetStatus(const char* status) override {
        if (!status) return;
        std::string s(status);
        DisplayLockGuard lock(this);
        status_text_ = s;
        uint32_t now_ms = lv_tick_get();

        // Détecte automatiquement les états locaux Xiaozhi (Écoute / Connexion / Parole / Veille / Wi-Fi)
        std::string lower = s;
        for (auto& c : lower) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

        bool is_wifi_setup = (lower.find("wi-fi") != std::string::npos || lower.find("wifi") != std::string::npos ||
                              lower.find("192.168") != std::string::npos || lower.find("point d'acc") != std::string::npos ||
                              lower.find("config") != std::string::npos);

        if (is_wifi_setup) {
            ShowSystemNotice(s.c_str(), 0); // Reste visible pendant la config Wi-Fi !
        } else if (lower.find("cout") != std::string::npos || lower.find("listen") != std::string::npos) {
            HideSystemNotice();
            // Si on attend déjà la réponse IA (Thinking), ne pas repasser en Écoute prématurément
            if (!(emotion_ == Emotion::Thinking && now_ms < thinking_guard_until_ms_)) {
                if (emotion_ != Emotion::Listening) {
                    emotion_ = Emotion::Listening;
                    ApplyEmotionVisuals();
                    ApplySkinVisuals();
                }
            }
        } else if (lower.find("parl") != std::string::npos || lower.find("speak") != std::string::npos) {
            HideSystemNotice();
            thinking_guard_until_ms_ = 0;
            countdown_end_ms_ = 0;
            if (emotion_ == Emotion::Listening || emotion_ == Emotion::Thinking) {
                emotion_ = strict_mode_ ? Emotion::Serious : Emotion::Happy;
                ApplyEmotionVisuals();
                ApplySkinVisuals();
            }
        } else if (lower.find("connect") != std::string::npos || lower.find("r\xc3\xa9""fl") != std::string::npos) {
            countdown_end_ms_ = 0;
            if (emotion_ != Emotion::Thinking) {
                emotion_ = Emotion::Thinking;
                ApplyEmotionVisuals();
                ApplySkinVisuals();
            }
        } else if (lower.find("veille") != std::string::npos || lower.find("standby") != std::string::npos ||
                   lower.find("pr\xc3\xaa""t") != std::string::npos) {
            HideSystemNotice();
            countdown_end_ms_ = 0;
            // Garde l'animation Réflexion (violet) active après StopListening() le temps que le serveur réponde !
            if (emotion_ == Emotion::Thinking && now_ms < thinking_guard_until_ms_) {
                UpdateCountdownLabel();
                return;
            }
            if (emotion_ == Emotion::Listening || emotion_ == Emotion::Thinking) {
                emotion_ = strict_mode_ ? Emotion::Serious : Emotion::Idle;
                ApplyEmotionVisuals();
                ApplySkinVisuals();
            }
        }
        UpdateCountdownLabel();
    }

    void SetChatMessage(const char* role, const char* content) override {
        if (!content || !*content) {
            DisplayLockGuard lock(this);
            HideSystemNotice();
            return;
        }

        // 1. Intercepte les messages de synchronisation serveur peluche.lifedeck.fr (type: "custom")
        if (role && std::strcmp(role, "system") == 0 && content[0] == '{') {
            cJSON* root = cJSON_Parse(content);
            if (root) {
                cJSON* syncFlag = cJSON_GetObjectItem(root, "peluche_sync");
                if (cJSON_IsTrue(syncFlag)) {
                    ApplyServerSyncJson(root);
                    cJSON_Delete(root);
                    return;
                }
                cJSON_Delete(root);
            }
        }

        // 2. Messages système importants (ex: portail Wi-Fi 192.168.4.1 ou erreur réseau) -> carte bien lisible !
        if (role && std::strcmp(role, "system") == 0) {
            DisplayLockGuard lock(this);
            bool persistent = (std::strstr(content, "192.168.4.1") != nullptr ||
                               std::strstr(content, "Xiaozhi") != nullptr);
            ShowSystemNotice(content, persistent ? 0 : 4500);
        }
    }

private:
    // --- État visuel & métier ---
    Emotion emotion_ = Emotion::Idle;
    std::string mode_label_ = "LIBRE";
    std::string status_text_ = "VEILLE";
    int skin_index_ = 0;
    int shop_preview_index_ = 0;
    int xp_ = 0;
    int level_ = 1;
    bool strict_mode_ = false;
    bool menu_open_ = false;
    bool shop_open_ = false;
    int menu_page_ = 0;
    uint32_t last_menu_activity_ms_ = 0;
    uint32_t notice_hide_at_ms_ = 0;
    uint32_t countdown_end_ms_ = 0;
    uint32_t thinking_guard_until_ms_ = 0;

    // Animation
    uint32_t tick_ = 0;
    uint32_t next_blink_tick_ = 70;
    int blink_frame_ = -1; // -1 = pas en cours de clignement, 0..4 = courbe clignement

    // Tactile (détection tap vs swipe bas / gauche / droite + appui long)
    lv_point_t press_start_{0, 0};
    uint32_t press_start_ms_ = 0;
    bool press_active_ = false;

    // --- Objets LVGL ---
    lv_timer_t* anim_timer_ = nullptr;
    lv_obj_t* face_root_ = nullptr;

    // Skins HD (2 couches : derrière les yeux pour SSJ/Casque, devant pour Casquette/Ninja/Couronne/Sukuna)
    lv_obj_t* skin_behind_img_ = nullptr;
    lv_obj_t* skin_front_img_ = nullptr;
    lv_image_dsc_t active_skin_dsc_{};

    // Yeux Idle / Listening (ovales blancs / cyan + reflets Pixar)
    lv_obj_t* pill_eye_l_ = nullptr;
    lv_obj_t* pill_eye_r_ = nullptr;
    lv_obj_t* catchlight_l_ = nullptr;
    lv_obj_t* catchlight_r_ = nullptr;
    lv_obj_t* idle_smile_ = nullptr;

    // Yeux Happy (arcs verts ^ ^ + joues rosées)
    lv_obj_t* happy_eye_l_ = nullptr;
    lv_obj_t* happy_eye_r_ = nullptr;
    lv_obj_t* cheek_l_ = nullptr;
    lv_obj_t* cheek_r_ = nullptr;

    // Yeux Thinking (demi-lunes violettes + 3 orbes)
    lv_obj_t* think_eye_l_ = nullptr;
    lv_obj_t* think_eye_r_ = nullptr;
    lv_obj_t* think_lid_l_ = nullptr;
    lv_obj_t* think_lid_r_ = nullptr;
    lv_obj_t* think_orbs_[3] = {nullptr, nullptr, nullptr};

    // Égaliseur Listening (5 barres cyan)
    lv_obj_t* eq_bars_[5] = {nullptr, nullptr, nullptr, nullptr, nullptr};

    // Yeux Surprised (étoiles jaunes 4 branches + bouche ovale)
    lv_obj_t* star_l_v_ = nullptr;
    lv_obj_t* star_l_h_ = nullptr;
    lv_obj_t* star_r_v_ = nullptr;
    lv_obj_t* star_r_h_ = nullptr;
    lv_obj_t* surprised_mouth_ = nullptr;

    // Yeux Serious (cercles rouges + paupières noires obliques)
    lv_obj_t* serious_eye_l_ = nullptr;
    lv_obj_t* serious_eye_r_ = nullptr;
    lv_obj_t* serious_lid_l_ = nullptr;
    lv_obj_t* serious_lid_r_ = nullptr;

    // Texte minimaliste "Envoi dans X.X s" affiché UNIQUEMENT pendant le silence d'écoute
    lv_obj_t* countdown_label_ = nullptr;

    // Carte notice système (Wi-Fi 192.168.4.1 / erreurs)
    lv_obj_t* notice_card_ = nullptr;
    lv_obj_t* notice_label_ = nullptr;

    // Menu Circulaire Apple WatchOS (2 pages de 4 tuiles)
    lv_obj_t* menu_root_ = nullptr;
    lv_obj_t* menu_header_label_ = nullptr;
    lv_obj_t* menu_page_0_ = nullptr;
    lv_obj_t* menu_page_1_ = nullptr;
    lv_obj_t* menu_dot_0_ = nullptr;
    lv_obj_t* menu_dot_1_ = nullptr;

    // Barre Boutique (aperçu live sur le vrai visage Pixar !)
    lv_obj_t* shop_bar_ = nullptr;
    lv_obj_t* shop_title_label_ = nullptr;
    lv_obj_t* shop_equip_btn_ = nullptr;
    lv_obj_t* shop_equip_label_ = nullptr;

    static Emotion MapEmotionName(const char* name) {
        if (!name) return Emotion::Idle;
        std::string s(name);
        for (auto& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        if (s == "happy" || s == "laughing" || s == "funny" || s == "loving" || s == "wink") return Emotion::Happy;
        if (s == "thinking" || s == "confused" || s == "sleepy") return Emotion::Thinking;
        if (s == "listening") return Emotion::Listening;
        if (s == "surprised" || s == "shocked" || s == "curious") return Emotion::Surprised;
        if (s == "serious" || s == "angry" || s == "cool") return Emotion::Serious;
        return Emotion::Idle;
    }

    static lv_obj_t* MakeBox(lv_obj_t* parent, int x, int y, int w, int h, uint32_t color, int radius = 0) {
        lv_obj_t* obj = lv_obj_create(parent);
        lv_obj_remove_style_all(obj);
        lv_obj_set_pos(obj, x, y);
        lv_obj_set_size(obj, w, h);
        lv_obj_set_style_bg_color(obj, lv_color_hex(color), 0);
        lv_obj_set_style_bg_opa(obj, LV_OPA_COVER, 0);
        lv_obj_set_style_radius(obj, radius, 0);
        lv_obj_remove_flag(obj, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(obj, LV_OBJ_FLAG_SCROLLABLE);
        return obj;
    }

    void BuildFaceLayer(lv_obj_t* screen) {
        face_root_ = lv_obj_create(screen);
        lv_obj_remove_style_all(face_root_);
        lv_obj_set_pos(face_root_, 0, 0);
        lv_obj_set_size(face_root_, 360, 360);
        lv_obj_set_style_bg_color(face_root_, lv_color_hex(0x040509), 0);
        lv_obj_set_style_bg_opa(face_root_, LV_OPA_COVER, 0);
        lv_obj_add_flag(face_root_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(face_root_, LV_OBJ_FLAG_SCROLLABLE);

        // Gestion tactile directe sur le visage (Tap = Parler, Swipe bas / Long press = Menu WatchOS)
        lv_obj_add_event_cb(face_root_, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self) self->HandleFaceTouchEvent(e);
        }, LV_EVENT_ALL, this);

        // 1. Couche Skin DERRIÈRE les yeux (SSJ Or/Bleu/Rouge/Argent, Casque Gaming Pro)
        skin_behind_img_ = lv_image_create(face_root_);
        lv_obj_add_flag(skin_behind_img_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(skin_behind_img_, LV_OBJ_FLAG_CLICKABLE);

        // 2. Yeux Idle & Listening (ovales Pixar + reflets spéculaires)
        pill_eye_l_ = MakeBox(face_root_, 74, 117, 68, 98, 0xFFFFFF, 34);
        pill_eye_r_ = MakeBox(face_root_, 218, 117, 68, 98, 0xFFFFFF, 34);
        lv_obj_set_style_bg_grad_color(pill_eye_l_, lv_color_hex(0xCFD9E8), 0);
        lv_obj_set_style_bg_grad_dir(pill_eye_l_, LV_GRAD_DIR_VER, 0);
        lv_obj_set_style_bg_grad_color(pill_eye_r_, lv_color_hex(0xCFD9E8), 0);
        lv_obj_set_style_bg_grad_dir(pill_eye_r_, LV_GRAD_DIR_VER, 0);

        catchlight_l_ = MakeBox(pill_eye_l_, 14, 14, 16, 10, 0xFFFFFF, 8);
        catchlight_r_ = MakeBox(pill_eye_r_, 14, 14, 16, 10, 0xFFFFFF, 8);

        idle_smile_ = lv_arc_create(face_root_);
        lv_obj_remove_style_all(idle_smile_);
        lv_obj_set_pos(idle_smile_, 146, 190);
        lv_obj_set_size(idle_smile_, 68, 68);
        lv_arc_set_bg_angles(idle_smile_, 38, 142);
        lv_arc_set_value(idle_smile_, 0);
        lv_obj_set_style_arc_color(idle_smile_, lv_color_hex(0xF8FAFC), LV_PART_MAIN);
        lv_obj_set_style_arc_width(idle_smile_, 8, LV_PART_MAIN);
        lv_obj_set_style_arc_rounded(idle_smile_, true, LV_PART_MAIN);
        lv_obj_remove_flag(idle_smile_, LV_OBJ_FLAG_CLICKABLE);

        // 3. Yeux Happy (arcs verts ^ ^ + joues rosées)
        auto makeHappyArc = [&](int x) {
            lv_obj_t* a = lv_arc_create(face_root_);
            lv_obj_remove_style_all(a);
            lv_obj_set_pos(a, x, 152);
            lv_obj_set_size(a, 66, 66);
            lv_arc_set_bg_angles(a, 205, 335);
            lv_arc_set_value(a, 0);
            lv_obj_set_style_arc_color(a, lv_color_hex(0x30D158), LV_PART_MAIN);
            lv_obj_set_style_arc_width(a, 12, LV_PART_MAIN);
            lv_obj_set_style_arc_rounded(a, true, LV_PART_MAIN);
            lv_obj_remove_flag(a, LV_OBJ_FLAG_CLICKABLE);
            return a;
        };
        happy_eye_l_ = makeHappyArc(82);
        happy_eye_r_ = makeHappyArc(212);
        cheek_l_ = MakeBox(face_root_, 76, 206, 32, 14, 0xFF7391, 7);
        cheek_r_ = MakeBox(face_root_, 252, 206, 32, 14, 0xFF7391, 7);
        lv_obj_set_style_bg_opa(cheek_l_, LV_OPA_40, 0);
        lv_obj_set_style_bg_opa(cheek_r_, LV_OPA_40, 0);

        // 4. Yeux Thinking (demi-lunes violettes + 3 orbes en bas)
        think_eye_l_ = MakeBox(face_root_, 62, 134, 88, 86, 0xD896FF, 44);
        think_eye_r_ = MakeBox(face_root_, 210, 134, 88, 86, 0xD896FF, 44);
        lv_obj_set_style_bg_grad_color(think_eye_l_, lv_color_hex(0x8B3DFF), 0);
        lv_obj_set_style_bg_grad_dir(think_eye_l_, LV_GRAD_DIR_VER, 0);
        lv_obj_set_style_bg_grad_color(think_eye_r_, lv_color_hex(0x8B3DFF), 0);
        lv_obj_set_style_bg_grad_dir(think_eye_r_, LV_GRAD_DIR_VER, 0);
        think_lid_l_ = MakeBox(face_root_, 58, 126, 96, 46, 0x0A0412, 0);
        think_lid_r_ = MakeBox(face_root_, 206, 126, 96, 46, 0x0A0412, 0);
        for (int i = 0; i < 3; ++i) {
            think_orbs_[i] = MakeBox(face_root_, 154 + i * 22, 262, 10, 10, 0xC06CFF, 5);
        }

        // 5. Égaliseur vocal Listening (5 barres cyan)
        for (int i = 0; i < 5; ++i) {
            eq_bars_[i] = MakeBox(face_root_, 136 + i * 20, 256, 7, 22, 0x32D2F2, 4);
        }

        // 6. Yeux Surprised (étoiles jaunes 4 branches + bouche ovale)
        star_l_v_ = MakeBox(face_root_, 84, 96, 28, 108, 0xFFD84D, 14);
        star_l_h_ = MakeBox(face_root_, 44, 136, 108, 28, 0xFFD84D, 14);
        star_r_v_ = MakeBox(face_root_, 248, 96, 28, 108, 0xFFD84D, 14);
        star_r_h_ = MakeBox(face_root_, 208, 136, 108, 28, 0xFFD84D, 14);
        surprised_mouth_ = MakeBox(face_root_, 157, 220, 46, 56, 0xFFD84D, 28);

        // 7. Yeux Serious (cercles rouges perçants + paupières noires inclinées)
        serious_eye_l_ = MakeBox(face_root_, 52, 128, 114, 106, 0xFF2D3B, 57);
        serious_eye_r_ = MakeBox(face_root_, 194, 128, 114, 106, 0xFF2D3B, 57);
        lv_obj_set_style_bg_grad_color(serious_eye_l_, lv_color_hex(0x991B1B), 0);
        lv_obj_set_style_bg_grad_dir(serious_eye_l_, LV_GRAD_DIR_VER, 0);
        lv_obj_set_style_bg_grad_color(serious_eye_r_, lv_color_hex(0x991B1B), 0);
        lv_obj_set_style_bg_grad_dir(serious_eye_r_, LV_GRAD_DIR_VER, 0);

        serious_lid_l_ = MakeBox(face_root_, 34, 96, 154, 72, 0x100205, 0);
        lv_obj_set_style_transform_pivot_x(serious_lid_l_, 77, 0);
        lv_obj_set_style_transform_pivot_y(serious_lid_l_, 36, 0);
        lv_obj_set_style_transform_rotation(serious_lid_l_, 200, 0); // +20° vers le centre

        serious_lid_r_ = MakeBox(face_root_, 172, 96, 154, 72, 0x100205, 0);
        lv_obj_set_style_transform_pivot_x(serious_lid_r_, 77, 0);
        lv_obj_set_style_transform_pivot_y(serious_lid_r_, 36, 0);
        lv_obj_set_style_transform_rotation(serious_lid_r_, -200, 0); // -20° vers le centre

        // 8. Couche Skin DEVANT les yeux (Casquette, Ninja, Diplômé, Couronne, Éclair, Sukuna)
        skin_front_img_ = lv_image_create(face_root_);
        lv_obj_add_flag(skin_front_img_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(skin_front_img_, LV_OBJ_FLAG_CLICKABLE);

        // 9. Texte discret "Envoi dans X.X s" (visible uniquement pendant le silence en mode écoute)
        countdown_label_ = lv_label_create(face_root_);
        lv_obj_set_style_text_color(countdown_label_, lv_color_hex(0xD2F4FF), 0);
        lv_label_set_text(countdown_label_, "");
        lv_obj_align(countdown_label_, LV_ALIGN_BOTTOM_MID, 0, -24);
        lv_obj_add_flag(countdown_label_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(countdown_label_, LV_OBJ_FLAG_CLICKABLE);
    }

    lv_obj_t* CreateWatchTile(lv_obj_t* parent, int x, int y, uint32_t badge_color,
                              const char* icon_txt, const char* label_txt, lv_event_cb_t cb) {
        lv_obj_t* tile = lv_obj_create(parent);
        lv_obj_remove_style_all(tile);
        lv_obj_set_pos(tile, x, y);
        lv_obj_set_size(tile, 116, 94);
        lv_obj_set_style_bg_color(tile, lv_color_hex(0x1C1C1E), 0);
        lv_obj_set_style_bg_opa(tile, LV_OPA_COVER, 0);
        lv_obj_set_style_radius(tile, 24, 0);
        lv_obj_set_style_border_width(tile, 1, 0);
        lv_obj_set_style_border_color(tile, lv_color_hex(0x38383A), 0);
        lv_obj_add_flag(tile, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(tile, LV_OBJ_FLAG_SCROLLABLE);

        lv_obj_t* badge = MakeBox(tile, 37, 13, 42, 42, badge_color, 21);
        lv_obj_t* ico = lv_label_create(badge);
        lv_obj_set_style_text_color(ico, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(ico, icon_txt);
        lv_obj_center(ico);

        lv_obj_t* lbl = lv_label_create(tile);
        lv_obj_set_style_text_color(lbl, lv_color_hex(0xF5F5F7), 0);
        lv_label_set_text(lbl, label_txt);
        lv_obj_align(lbl, LV_ALIGN_BOTTOM_MID, 0, -10);

        lv_obj_add_event_cb(tile, cb, LV_EVENT_CLICKED, this);
        return tile;
    }

    void BuildWatchMenuLayer(lv_obj_t* screen) {
        menu_root_ = lv_obj_create(screen);
        lv_obj_remove_style_all(menu_root_);
        lv_obj_set_pos(menu_root_, 0, 0);
        lv_obj_set_size(menu_root_, 360, 360);
        lv_obj_set_style_bg_color(menu_root_, lv_color_hex(0x05060A), 0);
        lv_obj_set_style_bg_opa(menu_root_, LV_OPA_COVER, 0);
        lv_obj_add_flag(menu_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(menu_root_, LV_OBJ_FLAG_SCROLLABLE);

        menu_header_label_ = lv_label_create(menu_root_);
        lv_obj_set_style_text_color(menu_header_label_, lv_color_hex(0xF5F5F7), 0);
        lv_label_set_text(menu_header_label_, "MENU • NIV. 1");
        lv_obj_align(menu_header_label_, LV_ALIGN_TOP_MID, 0, 38);

        // Page 1 : Libre, Quiz, Histoire, Boutique
        menu_page_0_ = lv_obj_create(menu_root_);
        lv_obj_remove_style_all(menu_page_0_);
        lv_obj_set_pos(menu_page_0_, 0, 0);
        lv_obj_set_size(menu_page_0_, 360, 360);
        lv_obj_remove_flag(menu_page_0_, LV_OBJ_FLAG_CLICKABLE);

        CreateWatchTile(menu_page_0_, 56, 78, 0x0A84FF, "L", "Libre", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->TriggerServerAction("set_mode", "mode", "libre");
            self->mode_label_ = "LIBRE";
            self->CloseWatchMenu();
        });
        CreateWatchTile(menu_page_0_, 188, 78, 0xBF5AF2, "Q", "Quiz", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->TriggerServerAction("set_mode", "mode", "quiz");
            self->mode_label_ = "QUIZ";
            self->CloseWatchMenu();
        });
        CreateWatchTile(menu_page_0_, 56, 184, 0x5E5CE6, "H", "Histoire", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->TriggerServerAction("set_mode", "mode", "histoire");
            self->mode_label_ = "HISTOIRE";
            self->CloseWatchMenu();
        });
        CreateWatchTile(menu_page_0_, 188, 184, 0xFF375F, "B", "Boutique", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->OpenShopBar();
        });

        // Page 2 : Défi 5 pts, Focus, Feynman, Fermer
        menu_page_1_ = lv_obj_create(menu_root_);
        lv_obj_remove_style_all(menu_page_1_);
        lv_obj_set_pos(menu_page_1_, 0, 0);
        lv_obj_set_size(menu_page_1_, 360, 360);
        lv_obj_add_flag(menu_page_1_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(menu_page_1_, LV_OBJ_FLAG_CLICKABLE);

        CreateWatchTile(menu_page_1_, 56, 78, 0xFF9F0A, "!", "Defi 5 pts", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->TriggerServerAction("start_defi", nullptr, nullptr);
            self->mode_label_ = "DEFI";
            self->strict_mode_ = true;
            self->emotion_ = Emotion::Serious;
            self->ApplyEmotionVisuals();
            self->ApplySkinVisuals();
            self->CloseWatchMenu();
        });
        CreateWatchTile(menu_page_1_, 188, 78, 0xFF453A, "F", "Focus", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->TriggerServerAction("toggle_focus", nullptr, nullptr);
            self->mode_label_ = "FOCUS";
            self->CloseWatchMenu();
        });
        CreateWatchTile(menu_page_1_, 56, 184, 0x30D158, "E", "Feynman", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->TriggerServerAction("set_mode", "mode", "feynman");
            self->mode_label_ = "FEYNMAN";
            self->CloseWatchMenu();
        });
        CreateWatchTile(menu_page_1_, 188, 184, 0x636366, "X", "Retour", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CloseWatchMenu();
        });

        // Flèches latérales Page 1 <-> Page 2
        auto makeSideBtn = [&](int x, const char* txt, int target_page) {
            lv_obj_t* b = lv_obj_create(menu_root_);
            lv_obj_remove_style_all(b);
            lv_obj_set_pos(b, x, 152);
            lv_obj_set_size(b, 42, 62);
            lv_obj_add_flag(b, LV_OBJ_FLAG_CLICKABLE);
            lv_obj_t* l = lv_label_create(b);
            lv_obj_set_style_text_color(l, lv_color_hex(0xAEAEB2), 0);
            lv_label_set_text(l, txt);
            lv_obj_center(l);
            lv_obj_add_event_cb(b, [](lv_event_t* e) {
                auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
                self->SwitchMenuPage(self->menu_page_ == 0 ? 1 : 0);
            }, LV_EVENT_CLICKED, this);
            (void)target_page;
        };
        makeSideBtn(6, "<", 0);
        makeSideBtn(312, ">", 1);

        // Points de pagination + pilule retour < en bas
        menu_dot_0_ = MakeBox(menu_root_, 168, 294, 8, 8, 0xFFFFFF, 4);
        menu_dot_1_ = MakeBox(menu_root_, 184, 294, 8, 8, 0x48484A, 4);

        lv_obj_t* back_btn = lv_obj_create(menu_root_);
        lv_obj_remove_style_all(back_btn);
        lv_obj_set_pos(back_btn, 148, 312);
        lv_obj_set_size(back_btn, 64, 30);
        lv_obj_set_style_bg_color(back_btn, lv_color_hex(0x2C2C2E), 0);
        lv_obj_set_style_bg_opa(back_btn, LV_OPA_COVER, 0);
        lv_obj_set_style_radius(back_btn, 15, 0);
        lv_obj_add_flag(back_btn, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_t* bl = lv_label_create(back_btn);
        lv_obj_set_style_text_color(bl, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(bl, "<");
        lv_obj_center(bl);
        lv_obj_add_event_cb(back_btn, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CloseWatchMenu();
        }, LV_EVENT_CLICKED, this);
    }

    void BuildShopBarLayer(lv_obj_t* screen) {
        // Overlay Boutique transparent en bas de l'écran -> on voit le vrai skin HD en direct sur le visage Pixar !
        shop_bar_ = lv_obj_create(screen);
        lv_obj_remove_style_all(shop_bar_);
        lv_obj_set_pos(shop_bar_, 0, 232);
        lv_obj_set_size(shop_bar_, 360, 128);
        lv_obj_set_style_bg_color(shop_bar_, lv_color_hex(0x0B0C10), 0);
        lv_obj_set_style_bg_opa(shop_bar_, LV_OPA_90, 0);
        lv_obj_add_flag(shop_bar_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(shop_bar_, LV_OBJ_FLAG_SCROLLABLE);

        shop_title_label_ = lv_label_create(shop_bar_);
        lv_obj_set_style_text_color(shop_title_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(shop_title_label_, "Classique");
        lv_obj_align(shop_title_label_, LV_ALIGN_TOP_MID, 0, 10);

        auto makeShopNav = [&](int x, const char* txt, lv_event_cb_t cb) {
            lv_obj_t* b = lv_obj_create(shop_bar_);
            lv_obj_remove_style_all(b);
            lv_obj_set_pos(b, x, 38);
            lv_obj_set_size(b, 50, 42);
            lv_obj_set_style_bg_color(b, lv_color_hex(0x2C2C2E), 0);
            lv_obj_set_style_bg_opa(b, LV_OPA_COVER, 0);
            lv_obj_set_style_radius(b, 21, 0);
            lv_obj_add_flag(b, LV_OBJ_FLAG_CLICKABLE);
            lv_obj_t* l = lv_label_create(b);
            lv_obj_set_style_text_color(l, lv_color_hex(0xFFFFFF), 0);
            lv_label_set_text(l, txt);
            lv_obj_center(l);
            lv_obj_add_event_cb(b, cb, LV_EVENT_CLICKED, this);
        };
        makeShopNav(42, "<", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->StepShopPreview(-1);
        });
        makeShopNav(268, ">", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->StepShopPreview(1);
        });

        shop_equip_btn_ = lv_obj_create(shop_bar_);
        lv_obj_remove_style_all(shop_equip_btn_);
        lv_obj_set_pos(shop_equip_btn_, 106, 40);
        lv_obj_set_size(shop_equip_btn_, 148, 38);
        lv_obj_set_style_bg_color(shop_equip_btn_, lv_color_hex(0x0A84FF), 0);
        lv_obj_set_style_bg_opa(shop_equip_btn_, LV_OPA_COVER, 0);
        lv_obj_set_style_radius(shop_equip_btn_, 19, 0);
        lv_obj_add_flag(shop_equip_btn_, LV_OBJ_FLAG_CLICKABLE);
        shop_equip_label_ = lv_label_create(shop_equip_btn_);
        lv_obj_set_style_text_color(shop_equip_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(shop_equip_label_, "Equiper");
        lv_obj_center(shop_equip_label_);
        lv_obj_add_event_cb(shop_equip_btn_, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->ConfirmShopEquip();
        }, LV_EVENT_CLICKED, this);

        lv_obj_t* close_btn = lv_obj_create(shop_bar_);
        lv_obj_remove_style_all(close_btn);
        lv_obj_set_pos(close_btn, 144, 86);
        lv_obj_set_size(close_btn, 72, 28);
        lv_obj_set_style_bg_color(close_btn, lv_color_hex(0x2C2C2E), 0);
        lv_obj_set_style_bg_opa(close_btn, LV_OPA_COVER, 0);
        lv_obj_set_style_radius(close_btn, 14, 0);
        lv_obj_add_flag(close_btn, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_t* cl = lv_label_create(close_btn);
        lv_obj_set_style_text_color(cl, lv_color_hex(0xEBEBF5), 0);
        lv_label_set_text(cl, "Fermer");
        lv_obj_center(cl);
        lv_obj_add_event_cb(close_btn, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CloseShopBar(false);
        }, LV_EVENT_CLICKED, this);
    }

    void BuildSystemNoticeLayer(lv_obj_t* screen) {
        notice_card_ = lv_obj_create(screen);
        lv_obj_remove_style_all(notice_card_);
        lv_obj_set_pos(notice_card_, 42, 214);
        lv_obj_set_size(notice_card_, 276, 86);
        lv_obj_set_style_bg_color(notice_card_, lv_color_hex(0x1C1C1E), 0);
        lv_obj_set_style_bg_opa(notice_card_, LV_OPA_90, 0);
        lv_obj_set_style_radius(notice_card_, 20, 0);
        lv_obj_set_style_border_width(notice_card_, 1, 0);
        lv_obj_set_style_border_color(notice_card_, lv_color_hex(0x0A84FF), 0);
        lv_obj_set_style_pad_all(notice_card_, 10, 0);
        lv_obj_add_flag(notice_card_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(notice_card_, LV_OBJ_FLAG_CLICKABLE);

        notice_label_ = lv_label_create(notice_card_);
        lv_obj_set_width(notice_label_, 252);
        lv_label_set_long_mode(notice_label_, LV_LABEL_LONG_WRAP);
        lv_obj_set_style_text_align(notice_label_, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_style_text_color(notice_label_, lv_color_hex(0xFFFFFF), 0);
        lv_obj_center(notice_label_);
    }

    void ShowSystemNotice(const char* text, uint32_t duration_ms) {
        if (!notice_card_ || !notice_label_) return;
        lv_label_set_text(notice_label_, text);
        lv_obj_remove_flag(notice_card_, LV_OBJ_FLAG_HIDDEN);
        notice_hide_at_ms_ = duration_ms > 0 ? (lv_tick_get() + duration_ms) : 0;
    }

    void HideSystemNotice() {
        if (!notice_card_) return;
        lv_obj_add_flag(notice_card_, LV_OBJ_FLAG_HIDDEN);
        notice_hide_at_ms_ = 0;
    }

    void HideAllEyes() {
        lv_obj_t* all[] = {
            pill_eye_l_, pill_eye_r_, idle_smile_,
            happy_eye_l_, happy_eye_r_, cheek_l_, cheek_r_,
            think_eye_l_, think_eye_r_, think_lid_l_, think_lid_r_,
            think_orbs_[0], think_orbs_[1], think_orbs_[2],
            eq_bars_[0], eq_bars_[1], eq_bars_[2], eq_bars_[3], eq_bars_[4],
            star_l_v_, star_l_h_, star_r_v_, star_r_h_, surprised_mouth_,
            serious_eye_l_, serious_eye_r_, serious_lid_l_, serious_lid_r_
        };
        for (auto* o : all) {
            if (o) lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN);
        }
    }

    void ApplyEmotionVisuals() {
        if (!face_root_) return;
        HideAllEyes();

        // Couleur de fond subtile selon l'émotion
        uint32_t bg = 0x040509;
        if (emotion_ == Emotion::Serious) bg = 0x100205;
        else if (emotion_ == Emotion::Thinking) bg = 0x0A0412;
        else if (emotion_ == Emotion::Surprised) bg = 0x0C0A02;
        lv_obj_set_style_bg_color(face_root_, lv_color_hex(bg), 0);

        if (emotion_ == Emotion::Idle) {
            lv_obj_set_style_bg_color(pill_eye_l_, lv_color_hex(0xFFFFFF), 0);
            lv_obj_set_style_bg_grad_color(pill_eye_l_, lv_color_hex(0xCFD9E8), 0);
            lv_obj_set_style_bg_color(pill_eye_r_, lv_color_hex(0xFFFFFF), 0);
            lv_obj_set_style_bg_grad_color(pill_eye_r_, lv_color_hex(0xCFD9E8), 0);
            lv_obj_set_pos(pill_eye_l_, 74, 117);
            lv_obj_set_size(pill_eye_l_, 68, 98);
            lv_obj_set_pos(pill_eye_r_, 218, 117);
            lv_obj_set_size(pill_eye_r_, 68, 98);
            lv_obj_remove_flag(pill_eye_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(pill_eye_r_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(idle_smile_, LV_OBJ_FLAG_HIDDEN);
        } else if (emotion_ == Emotion::Listening) {
            lv_obj_set_style_bg_color(pill_eye_l_, lv_color_hex(0x5CE1FF), 0);
            lv_obj_set_style_bg_grad_color(pill_eye_l_, lv_color_hex(0x0284C7), 0);
            lv_obj_set_style_bg_color(pill_eye_r_, lv_color_hex(0x5CE1FF), 0);
            lv_obj_set_style_bg_grad_color(pill_eye_r_, lv_color_hex(0x0284C7), 0);
            lv_obj_set_pos(pill_eye_l_, 85, 124);
            lv_obj_set_size(pill_eye_l_, 58, 84);
            lv_obj_set_pos(pill_eye_r_, 217, 124);
            lv_obj_set_size(pill_eye_r_, 58, 84);
            lv_obj_remove_flag(pill_eye_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(pill_eye_r_, LV_OBJ_FLAG_HIDDEN);
            for (int i = 0; i < 5; ++i) lv_obj_remove_flag(eq_bars_[i], LV_OBJ_FLAG_HIDDEN);
        } else if (emotion_ == Emotion::Happy) {
            lv_obj_remove_flag(happy_eye_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(happy_eye_r_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(cheek_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(cheek_r_, LV_OBJ_FLAG_HIDDEN);
        } else if (emotion_ == Emotion::Thinking) {
            lv_obj_remove_flag(think_eye_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(think_eye_r_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(think_lid_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(think_lid_r_, LV_OBJ_FLAG_HIDDEN);
            for (int i = 0; i < 3; ++i) lv_obj_remove_flag(think_orbs_[i], LV_OBJ_FLAG_HIDDEN);
        } else if (emotion_ == Emotion::Surprised) {
            lv_obj_remove_flag(star_l_v_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(star_l_h_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(star_r_v_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(star_r_h_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(surprised_mouth_, LV_OBJ_FLAG_HIDDEN);
        } else if (emotion_ == Emotion::Serious) {
            lv_obj_remove_flag(serious_eye_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(serious_eye_r_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(serious_lid_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(serious_lid_r_, LV_OBJ_FLAG_HIDDEN);
        }
        UpdateCountdownLabel();
    }

    void ApplySkinVisuals() {
        if (!skin_behind_img_ || !skin_front_img_) return;
        lv_obj_add_flag(skin_behind_img_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(skin_front_img_, LV_OBJ_FLAG_HIDDEN);

        int idx = shop_open_ ? shop_preview_index_ : skin_index_;
        if (idx <= 0 || idx >= PELUCHE_SKIN_COUNT) return;

        // Règle stricte : les items de la boutique sont masqués en modes Surpris ou Réflexion (hors aperçu Boutique)
        if (!shop_open_ && (emotion_ == Emotion::Surprised || emotion_ == Emotion::Thinking)) {
            return;
        }

        const auto& s = PELUCHE_SKINS[idx];
        if (!s.data || s.w == 0 || s.h == 0) return;

        std::memset(&active_skin_dsc_, 0, sizeof(active_skin_dsc_));
        active_skin_dsc_.header.magic = LV_IMAGE_HEADER_MAGIC;
        active_skin_dsc_.header.cf = LV_COLOR_FORMAT_RGB565A8;
        active_skin_dsc_.header.w = s.w;
        active_skin_dsc_.header.h = s.h;
        active_skin_dsc_.header.stride = s.w * 2;
        active_skin_dsc_.data_size = s.data_size;
        active_skin_dsc_.data = s.data;

        lv_obj_t* target = s.behind_eyes ? skin_behind_img_ : skin_front_img_;
        lv_image_set_src(target, &active_skin_dsc_);
        lv_image_set_scale(target, s.scale_256);
        lv_image_set_antialias(target, true);
        lv_image_set_pivot(target, s.w / 2, s.h / 2);

        // Positionne le centre du sprite exactement sur (s.center_x, s.center_y)
        lv_obj_set_pos(target, s.center_x - s.w / 2, s.center_y - s.h / 2);
        lv_obj_remove_flag(target, LV_OBJ_FLAG_HIDDEN);
    }

    void UpdateCountdownLabel() {
        if (!countdown_label_) return;
        uint32_t now_ms = lv_tick_get();
        if (emotion_ == Emotion::Listening && countdown_end_ms_ > now_ms) {
            uint32_t rem_ms = countdown_end_ms_ - now_ms;
            int tenths = static_cast<int>((rem_ms + 50) / 100);
            char buf[32];
            std::snprintf(buf, sizeof(buf), "Envoi dans %d.%d s", tenths / 10, tenths % 10);
            lv_label_set_text(countdown_label_, buf);
            lv_obj_remove_flag(countdown_label_, LV_OBJ_FLAG_HIDDEN);
        } else {
            lv_obj_add_flag(countdown_label_, LV_OBJ_FLAG_HIDDEN);
        }
    }

    void ApplyServerSyncJson(cJSON* root) {
        DisplayLockGuard lock(this);
        uint32_t now_ms = lv_tick_get();
        cJSON* acc = cJSON_GetObjectItem(root, "accessory");
        if (cJSON_IsString(acc)) {
            skin_index_ = FindPelucheSkinIndex(acc->valuestring);
        }
        cJSON* mode = cJSON_GetObjectItem(root, "mode");
        if (cJSON_IsString(mode)) {
            mode_label_ = mode->valuestring;
            for (auto& c : mode_label_) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
        }
        cJSON* strict = cJSON_GetObjectItem(root, "strict");
        if (cJSON_IsBool(strict)) strict_mode_ = cJSON_IsTrue(strict);

        cJSON* xp = cJSON_GetObjectItem(root, "xp");
        if (cJSON_IsNumber(xp)) xp_ = xp->valueint;
        cJSON* lvl = cJSON_GetObjectItem(root, "level");
        if (cJSON_IsNumber(lvl)) level_ = lvl->valueint;

        cJSON* cd = cJSON_GetObjectItem(root, "listen_countdown_ms");
        if (cJSON_IsNumber(cd)) {
            int ms = cd->valueint;
            countdown_end_ms_ = ms > 0 ? (now_ms + static_cast<uint32_t>(ms)) : 0;
        }

        cJSON* emo = cJSON_GetObjectItem(root, "emotion");
        if (cJSON_IsString(emo)) {
            emotion_ = MapEmotionName(emo->valuestring);
            if (emotion_ == Emotion::Thinking) {
                thinking_guard_until_ms_ = now_ms + 15000;
                countdown_end_ms_ = 0;
            } else {
                thinking_guard_until_ms_ = 0;
                if (emotion_ != Emotion::Listening) countdown_end_ms_ = 0;
            }
        }

        if (menu_header_label_) {
            char hdr[48];
            std::snprintf(hdr, sizeof(hdr), "MENU • NIV. %d (%d XP)", level_, xp_);
            lv_label_set_text(menu_header_label_, hdr);
        }
        ApplyEmotionVisuals();
        ApplySkinVisuals();
    }

    void OnAnimationTick() {
        tick_++;
        uint32_t now_ms = lv_tick_get();

        // Fermeture auto des notifs temporaires
        if (notice_hide_at_ms_ > 0 && now_ms >= notice_hide_at_ms_) {
            HideSystemNotice();
        }
        // Fermeture auto du menu WatchOS après 15 s d'inactivité
        if (menu_open_ && (now_ms - last_menu_activity_ms_ > 15000)) {
            CloseWatchMenu();
        }
        if (menu_open_) return; // Zéro calcul visage quand le menu recouvre l'écran

        // Clignement naturel (Idle, Listening, Surprised)
        if (blink_frame_ < 0 && tick_ >= next_blink_tick_) {
            blink_frame_ = 0;
        }
        float blink = 0.0f;
        if (blink_frame_ >= 0) {
            static const float kBlinkCurve[5] = {0.45f, 0.92f, 0.92f, 0.45f, 0.0f};
            blink = kBlinkCurve[blink_frame_];
            blink_frame_++;
            if (blink_frame_ >= 5) {
                blink_frame_ = -1;
                next_blink_tick_ = tick_ + 58 + (tick_ * 17) % 72; // 2.3s .. 5.2s
            }
        }

        float float_y = std::sin(tick_ * 0.12f) * 3.0f;

        if (emotion_ == Emotion::Idle || emotion_ == Emotion::Listening) {
            int base_h = (emotion_ == Emotion::Idle) ? 98 : 84;
            int base_w = (emotion_ == Emotion::Idle) ? 68 : 58;
            int base_y = (emotion_ == Emotion::Idle) ? 166 : 166;
            int h = std::max(8, static_cast<int>(base_h * (1.0f - blink * 0.92f)));
            int y = static_cast<int>(base_y + float_y) - h / 2;
            lv_obj_set_y(pill_eye_l_, y);
            lv_obj_set_height(pill_eye_l_, h);
            lv_obj_set_y(pill_eye_r_, y);
            lv_obj_set_height(pill_eye_r_, h);
            if (h > 30) {
                lv_obj_remove_flag(catchlight_l_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_remove_flag(catchlight_r_, LV_OBJ_FLAG_HIDDEN);
            } else {
                lv_obj_add_flag(catchlight_l_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_add_flag(catchlight_r_, LV_OBJ_FLAG_HIDDEN);
            }
            (void)base_w;

            if (emotion_ == Emotion::Listening) {
                for (int i = 0; i < 5; ++i) {
                    float amp = 10.0f + std::fabs(std::sin(tick_ * 0.35f + i * 0.85f)) * 24.0f;
                    int bh = static_cast<int>(amp);
                    lv_obj_set_height(eq_bars_[i], bh);
                    lv_obj_set_y(eq_bars_[i], 266 - bh / 2);
                }
                if ((tick_ % 3) == 0) {
                    UpdateCountdownLabel();
                }
            }
        } else if (emotion_ == Emotion::Thinking) {
            float glance = std::tanh(std::sin(tick_ * 0.06f) * 2.0f);
            int gx = static_cast<int>(glance * 22.0f);
            int dy = static_cast<int>(glance * 7.0f);
            lv_obj_set_pos(think_eye_l_, 62 + gx, 134 + dy);
            lv_obj_set_pos(think_lid_l_, 58 + gx, 126 + dy);
            lv_obj_set_pos(think_eye_r_, 210 + gx, 134 - dy);
            lv_obj_set_pos(think_lid_r_, 206 + gx, 126 - dy);
            for (int i = 0; i < 3; ++i) {
                float a = tick_ * 0.16f + i * 2.094f;
                int ox = 175 + static_cast<int>(std::cos(a) * 26.0f);
                int oy = 262 + static_cast<int>(std::sin(a) * 6.0f);
                lv_obj_set_pos(think_orbs_[i], ox, oy);
            }
        } else if (emotion_ == Emotion::Surprised) {
            int vh = std::max(10, static_cast<int>(108.0f * (1.0f - blink * 0.90f)));
            int vy = 150 - vh / 2;
            lv_obj_set_y(star_l_v_, vy);
            lv_obj_set_height(star_l_v_, vh);
            lv_obj_set_y(star_r_v_, vy);
            lv_obj_set_height(star_r_v_, vh);
        }
    }

    // --- Gestes tactiles sur l'écran rond ---
    void HandleFaceTouchEvent(lv_event_t* e) {
        lv_event_code_t code = lv_event_get_code(e);
        if (code == LV_EVENT_PRESSED) {
            lv_indev_t* indev = lv_indev_active();
            if (indev) lv_indev_get_point(indev, &press_start_);
            press_start_ms_ = lv_tick_get();
            press_active_ = true;
        } else if (code == LV_EVENT_RELEASED && press_active_) {
            press_active_ = false;
            lv_point_t end_pt = press_start_;
            lv_indev_t* indev = lv_indev_active();
            if (indev) lv_indev_get_point(indev, &end_pt);

            int dx = end_pt.x - press_start_.x;
            int dy = end_pt.y - press_start_.y;
            uint32_t held_ms = lv_tick_get() - press_start_ms_;

            if (shop_open_) return;

            // Swipe vers le bas OU appui long >= 700 ms -> ouvre le Menu WatchOS
            if ((dy > 42 && std::abs(dy) > std::abs(dx)) || (held_ms >= 700 && std::abs(dx) < 28 && std::abs(dy) < 28)) {
                OpenWatchMenu();
                return;
            }

            // Tap court sur le visage :
            // - Si déjà en écoute -> envoie immédiatement la parole (StopListening) et bascule en Réflexion (violet) !
            // - Sinon -> démarre l'écoute (ou interrompt la parole en cours) via ToggleChatState().
            if (std::abs(dx) < 26 && std::abs(dy) < 26) {
                auto& app = Application::GetInstance();
                if (app.GetDeviceState() == kDeviceStateListening) {
                    countdown_end_ms_ = 0;
                    thinking_guard_until_ms_ = lv_tick_get() + 15000;
                    emotion_ = Emotion::Thinking;
                    ApplyEmotionVisuals();
                    ApplySkinVisuals();
                    app.StopListening();
                } else {
                    app.ToggleChatState();
                }
            }
        }
    }

    void OpenWatchMenu() {
        menu_open_ = true;
        last_menu_activity_ms_ = lv_tick_get();
        SwitchMenuPage(0);
        lv_obj_remove_flag(menu_root_, LV_OBJ_FLAG_HIDDEN);
    }

    void CloseWatchMenu() {
        menu_open_ = false;
        lv_obj_add_flag(menu_root_, LV_OBJ_FLAG_HIDDEN);
        UpdateCountdownLabel();
    }

    void SwitchMenuPage(int page) {
        menu_page_ = (page == 1) ? 1 : 0;
        last_menu_activity_ms_ = lv_tick_get();
        if (menu_page_ == 0) {
            lv_obj_remove_flag(menu_page_0_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(menu_page_1_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_set_style_bg_color(menu_dot_0_, lv_color_hex(0xFFFFFF), 0);
            lv_obj_set_style_bg_color(menu_dot_1_, lv_color_hex(0x48484A), 0);
        } else {
            lv_obj_add_flag(menu_page_0_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(menu_page_1_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_set_style_bg_color(menu_dot_0_, lv_color_hex(0x48484A), 0);
            lv_obj_set_style_bg_color(menu_dot_1_, lv_color_hex(0xFFFFFF), 0);
        }
    }

    void OpenShopBar() {
        CloseWatchMenu();
        shop_open_ = true;
        shop_preview_index_ = skin_index_;
        emotion_ = Emotion::Idle;
        ApplyEmotionVisuals();
        UpdateShopBarUi();
        lv_obj_remove_flag(shop_bar_, LV_OBJ_FLAG_HIDDEN);
    }

    void StepShopPreview(int delta) {
        shop_preview_index_ = (shop_preview_index_ + delta + PELUCHE_SKIN_COUNT) % PELUCHE_SKIN_COUNT;
        UpdateShopBarUi();
    }

    void UpdateShopBarUi() {
        const auto& s = PELUCHE_SKINS[shop_preview_index_];
        char title[48];
        std::snprintf(title, sizeof(title), "%s (%d/%d)", s.label, shop_preview_index_ + 1, PELUCHE_SKIN_COUNT);
        lv_label_set_text(shop_title_label_, title);
        bool eq = (shop_preview_index_ == skin_index_);
        lv_obj_set_style_bg_color(shop_equip_btn_, lv_color_hex(eq ? 0x30D158 : 0x0A84FF), 0);
        lv_label_set_text(shop_equip_label_, eq ? "Equipe" : "Equiper");
        ApplySkinVisuals();
    }

    void ConfirmShopEquip() {
        skin_index_ = shop_preview_index_;
        TriggerServerAction("set_accessory", "accessory", PELUCHE_SKINS[skin_index_].id);
        CloseShopBar(true);
    }

    void CloseShopBar(bool keep_equipped) {
        (void)keep_equipped;
        shop_open_ = false;
        lv_obj_add_flag(shop_bar_, LV_OBJ_FLAG_HIDDEN);
        ApplySkinVisuals();
    }

    void TriggerServerAction(const char* action, const char* key, const char* value) {
        char json[160];
        if (key && value) {
            std::snprintf(json, sizeof(json), "{\"peluche_action\":\"%s\",\"%s\":\"%s\"}", action, key, value);
        } else {
            std::snprintf(json, sizeof(json), "{\"peluche_action\":\"%s\"}", action);
        }
        Application::GetInstance().SendMcpMessage(std::string(json));
    }
};
