#pragma once

#include "display/lcd_display.h"
#include "application.h"
#include "wifi_board.h"
#include "peluche_skins_data.h"

#include <cJSON.h>
#include <esp_app_desc.h>
#include <esp_lcd_panel_ops.h>
#include <esp_timer.h>
#include <lvgl.h>
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <time.h>
#include <string>
#include <vector>

/**
 * ============================================================================
 * PELUCHE TUTEUR IA — ÉCRAN PIXAR × APPLE WATCHOS 360x360 (LVGL 9 — 1:1 HD)
 * ============================================================================
 * Parité complète avec le simulateur peluche.lifedeck.fr :
 * - 6 expressions Pixar animées : Idle (+ fatigué <= 10%), Happy ^ ^, Thinking
 *   (violet + 3 orbes), Listening (cyan + égaliseur + "Envoi dans X.X s"),
 *   Surprised (étoiles dorées HD ✦✦ + bouche ovale dorée), Serious (rouge).
 * - 11 skins HD à l'échelle 1:1 EXACTE (LV_COLOR_FORMAT_I8, zéro scaling CPU ->
 *   fluidité maximale & zéro lag tactile !), masqués auto en Surpris/Réflexion.
 * - Menu Apple WatchOS identique au simulateur :
 *   * Barre d'état en haut : Wi-Fi HD, Batterie + %, Heure & Date FR temps réel.
 *   * Page 1 : Libre, Cours, Histoire, Niveau XP (vraies icônes HD glossy).
 *   * Page 2 : Boutique, Défi 5 pts, Focus, Pause (vraies icônes HD glossy).
 *   * Sous-écrans : Niveau XP (anneau de progression), Boutique 3D (verrouillage
 *     XP strict !), Cours & Fiches (filtres 0..3 + lancement Quiz/Feynman/Boss),
 *     Pause Respiration 60 s animée.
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

    struct DeviceCard {
        std::string id;
        std::string title;
        int score = 0;
    };

    struct DeviceSubject {
        std::string title;
        int total = 0;
        int mastered = 0;
        std::vector<DeviceCard> cards;
    };

    PeluchePixarDisplay(esp_lcd_panel_io_handle_t panel_io, esp_lcd_panel_handle_t panel,
                        int width, int height, int offset_x, int offset_y,
                        bool mirror_x, bool mirror_y, bool swap_xy)
        : SpiLcdDisplay(panel_io, panel, width, height, offset_x, offset_y, mirror_x, mirror_y, swap_xy),
          lcd_panel_(panel) {}

    ~PeluchePixarDisplay() override {
        if (anim_timer_) {
            lv_timer_delete(anim_timer_);
            anim_timer_ = nullptr;
        }
    }

    void SetupUI() override {
        SpiLcdDisplay::SetupUI();
        DisplayLockGuard lock(this);

        auto* screen = lv_screen_active();
        lv_obj_set_style_bg_color(screen, lv_color_hex(0x040509), 0);
        lv_obj_set_style_bg_opa(screen, LV_OPA_COVER, 0);
        lv_obj_remove_flag(screen, LV_OBJ_FLAG_SCROLLABLE);

        // Masque les widgets stock Xiaozhi sous notre UI Pixar × WatchOS
        if (container_) lv_obj_add_flag(container_, LV_OBJ_FLAG_HIDDEN);
        if (status_bar_) lv_obj_add_flag(status_bar_, LV_OBJ_FLAG_HIDDEN);
        if (top_bar_) lv_obj_add_flag(top_bar_, LV_OBJ_FLAG_HIDDEN);
        if (bottom_bar_) lv_obj_add_flag(bottom_bar_, LV_OBJ_FLAG_HIDDEN);

        BuildFaceLayer(screen);
        BuildWatchMenuLayer(screen);
        BuildXpLayer(screen);
        BuildShopBarLayer(screen);
        BuildCoursesLayer(screen);
        BuildBreathingLayer(screen);
        BuildSettingsLayer(screen);
        BuildNameKeyboardLayer(screen);
        BuildSystemNoticeLayer(screen);
        BuildSleepCoverLayer(screen);

        last_user_interaction_ms_ = NowMs();
        ApplyVolumeToHardware(volume_);
        ApplyBrightnessToHardware(false);
        ApplyEmotionVisuals();
        ApplySkinVisuals();
        UpdateStopButtonVisibility();
        UpdateMenuStatusBar();
        UpdateActiveTileHighlights();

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

        std::string lower = s;
        for (auto& c : lower) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));

        bool is_wifi_setup = (lower.find("wi-fi") != std::string::npos || lower.find("wifi") != std::string::npos ||
                              lower.find("192.168") != std::string::npos || lower.find("point d'acc") != std::string::npos ||
                              lower.find("config") != std::string::npos);

        bool is_ota_status = (lower.find("upgrad") != std::string::npos || lower.find("mise") != std::string::npos ||
                              lower.find("t\xc3\xa9""l\xc3\xa9""charg") != std::string::npos || lower.find("%") != std::string::npos);

        if (is_wifi_setup) {
            wifi_connected_ = false;
            ota_in_progress_ = false;
            ShowSystemNotice(s.c_str(), 0);
        } else if (is_ota_status) {
            ota_in_progress_ = true;
            ShowSystemNotice(s.c_str(), 0);
        } else if (lower.find("cout") != std::string::npos || lower.find("listen") != std::string::npos) {
            wifi_connected_ = true;
            ota_in_progress_ = false;
            HideSystemNotice();
            auto* bl = Board::GetInstance().GetBacklight();
            // Si en veille auto ou écran éteint -> coupe immédiatement sans deadlock !
            if (sleeping_ || (bl && bl->brightness() == 0)) {
                ScheduleStopChat(false);
                if (emotion_ == Emotion::Listening || emotion_ == Emotion::Thinking) {
                    emotion_ = Emotion::Idle;
                    ApplyEmotionVisuals();
                    ApplySkinVisuals();
                }
                UpdateCountdownLabel();
                UpdateStopButtonVisibility();
                return;
            }
            // En veille vocale passive (!discussion_active_) : le micro écoute silencieusement la phrase code
            // ("C'est parti mon ami" / "Bonjour [Nom]"), mais l'écran reste CALME en Idle (zéro flash cyan/violet)
            // et on NE réinitialise PAS le timer de mise en veille auto !
            if (!discussion_active_) {
                if (emotion_ == Emotion::Listening || emotion_ == Emotion::Thinking) {
                    emotion_ = Emotion::Idle;
                    ApplyEmotionVisuals();
                    ApplySkinVisuals();
                }
                UpdateCountdownLabel();
                UpdateStopButtonVisibility();
                UpdateMenuStatusBar();
                return;
            }
            // Note : on NE réinitialise PAS last_user_interaction_ms_ sur Listening -> sinon la veille auto ne se déclenche jamais si on quitte la pièce en mode discussion !
            if (!(emotion_ == Emotion::Thinking && now_ms < thinking_guard_until_ms_)) {
                if (emotion_ != Emotion::Listening) {
                    emotion_ = Emotion::Listening;
                    ApplyEmotionVisuals();
                    ApplySkinVisuals();
                }
            }
        } else if (lower.find("parl") != std::string::npos || lower.find("speak") != std::string::npos) {
            wifi_connected_ = true;
            ota_in_progress_ = false;
            HideSystemNotice();
            if (!sleeping_) last_user_interaction_ms_ = NowMs();
            thinking_guard_until_ms_ = 0;
            countdown_end_ms_ = 0;
            wake_listen_pending_ = false;
            wake_listen_until_ms_ = 0;
            if (emotion_ == Emotion::Listening || emotion_ == Emotion::Thinking) {
                emotion_ = strict_mode_ ? Emotion::Serious : Emotion::Happy;
                ApplyEmotionVisuals();
                ApplySkinVisuals();
            }
        } else if (lower.find("connect") != std::string::npos || lower.find("r\xc3\xa9""fl") != std::string::npos) {
            countdown_end_ms_ = 0;
            // En veille ou hors discussion active, ne JAMAIS passer en violet (Thinking) ni bloquer la veille auto !
            if (!sleeping_ && discussion_active_ && emotion_ != Emotion::Thinking) {
                emotion_ = Emotion::Thinking;
                ApplyEmotionVisuals();
                ApplySkinVisuals();
            }
        } else if (lower.find("veille") != std::string::npos || lower.find("standby") != std::string::npos ||
                   lower.find("pr\xc3\xaa""t") != std::string::npos) {
            wifi_connected_ = true;
            ota_in_progress_ = false;
            HideSystemNotice();
            countdown_end_ms_ = 0;
            wake_listen_pending_ = false;
            if (emotion_ == Emotion::Thinking && now_ms < thinking_guard_until_ms_) {
                UpdateCountdownLabel();
                UpdateMenuStatusBar();
                return;
            }
            if (emotion_ == Emotion::Listening || emotion_ == Emotion::Thinking) {
                emotion_ = strict_mode_ ? Emotion::Serious : Emotion::Idle;
                ApplyEmotionVisuals();
                ApplySkinVisuals();
            }
        }
        UpdateCountdownLabel();
        UpdateStopButtonVisibility();
        UpdateMenuStatusBar();
    }

    void SetChatMessage(const char* role, const char* content) override {
        if (!content || !*content) {
            DisplayLockGuard lock(this);
            HideSystemNotice();
            return;
        }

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

        if (role && std::strcmp(role, "system") == 0) {
            DisplayLockGuard lock(this);
            bool persistent = (std::strstr(content, "192.168.4.1") != nullptr ||
                               std::strstr(content, "Xiaozhi") != nullptr);
            if (persistent) wifi_connected_ = false;
            ShowSystemNotice(content, persistent ? 0 : 4000);
            UpdateMenuStatusBar();
        }
    }

private:
    enum class ActiveOverlay {
        None,
        Menu,
        Xp,
        Shop,
        Courses,
        Breathing,
        Settings,
        NameKeyboard
    };

    // --- État métier synchronisé avec peluche.lifedeck.fr ---
    Emotion emotion_ = Emotion::Idle;
    std::string active_mode_ = "libre";
    std::string status_text_ = "VEILLE";
    std::string companion_name_ = "Peluche";
    std::string language_code_ = "fr";
    std::string ota_version_ = "";
    std::string ota_url_ = "";
    int volume_ = 55; // Volume doux par défaut (fini le haut-parleur à 100 % !)
    int brightness_ = 80; // Luminosité manuelle (15..100%)
    bool auto_brightness_ = true; // Luminosité adaptative (heure locale + éco-inactivité)
    esp_lcd_panel_handle_t lcd_panel_ = nullptr;
    static int64_t NowMs() { return esp_timer_get_time() / 1000LL; }

    int touch_sensitivity_ = 2; // 1 = Douce, 2 = Normale, 3 = Haute (bornes sûres)
    int auto_sleep_min_ = 3; // 0 = désactivé, 3 / 6 / 15 min avant veille visuelle + extinction matérielle
    bool sleeping_ = false;
    bool screen_hw_off_ = false;
    bool ota_in_progress_ = false;
    bool woke_on_this_press_ = false;
    int last_applied_brightness_ = -1;
    int64_t last_user_interaction_ms_ = 0;
    int64_t sleep_entered_ms_ = 0;
    uint32_t last_tap_handled_ms_ = 0;
    uint32_t last_face_tap_ms_ = 0;
    bool discussion_active_ = false; // Veille silencieuse par défaut : zéro monologue !
    bool wake_listen_pending_ = false;
    uint32_t wake_listen_until_ms_ = 0;
    uint32_t passive_wake_resume_at_ms_ = 0;
    uint32_t stop_btn_visible_until_ms_ = 0;
    bool kb_upper_ = false;
    lv_obj_t* sleep_cover_ = nullptr;
    int settings_page_ = 0;
    int skin_index_ = 0;
    int shop_preview_index_ = 0;
    int xp_ = 0;
    int level_ = 1;
    int streak_ = 0;
    int battery_ = 85;
    bool wifi_connected_ = false;
    bool strict_mode_ = false;

    // Horloge synchronisée depuis server_time (Europe/Paris)
    int64_t synced_epoch_s_ = 0;
    int tz_offset_min_ = 60;
    uint32_t synced_tick_ms_ = 0;

    // Cours & Fiches synchronisés depuis SQLite
    std::vector<DeviceSubject> subjects_;
    int subject_idx_ = 0;
    int card_idx_ = 0;
    int card_filter_ = -1; // -1 = Tout, 0..3 = score_maitrise
    bool viewing_cards_ = false;

    // Overlay actif
    ActiveOverlay overlay_ = ActiveOverlay::None;
    int menu_page_ = 0;
    uint32_t last_overlay_activity_ms_ = 0;
    uint32_t notice_hide_at_ms_ = 0;
    uint32_t countdown_end_ms_ = 0;
    uint32_t thinking_guard_until_ms_ = 0;
    int64_t breathing_start_ms_ = 0;

    // Animation
    uint32_t tick_ = 0;
    uint32_t next_blink_tick_ = 70;
    int blink_frame_ = -1;

    // Gestionnaire de gestes tactiles (fluide, anti-clic fantôme pendant swipe)
    lv_point_t press_pt_{0, 0};
    uint32_t press_ms_ = 0;
    bool press_active_ = false;
    bool swipe_consumed_ = false;

    // --- Objets LVGL ---
    lv_timer_t* anim_timer_ = nullptr;
    lv_obj_t* face_root_ = nullptr;

    // Skins HD 1:1 (I8 — zéro redimensionnement CPU)
    lv_obj_t* skin_behind_img_ = nullptr;
    lv_obj_t* skin_front_img_ = nullptr;
    lv_image_dsc_t active_skin_dsc_{};

    // Yeux Idle / Listening / Tired
    lv_obj_t* pill_eye_l_ = nullptr;
    lv_obj_t* pill_eye_r_ = nullptr;
    lv_obj_t* catchlight_l_ = nullptr;
    lv_obj_t* catchlight_r_ = nullptr;
    lv_obj_t* idle_smile_ = nullptr;
    lv_obj_t* tired_lid_l_ = nullptr;
    lv_obj_t* tired_lid_r_ = nullptr;

    // Yeux Happy
    lv_obj_t* happy_eye_l_ = nullptr;
    lv_obj_t* happy_eye_r_ = nullptr;
    lv_obj_t* cheek_l_ = nullptr;
    lv_obj_t* cheek_r_ = nullptr;

    // Yeux Thinking
    lv_obj_t* think_eye_l_ = nullptr;
    lv_obj_t* think_eye_r_ = nullptr;
    lv_obj_t* think_lid_l_ = nullptr;
    lv_obj_t* think_lid_r_ = nullptr;
    lv_obj_t* think_orbs_[3] = {nullptr, nullptr, nullptr};

    // Égaliseur Listening + Texte "Envoi dans X.X s" + Bouton rouge Stop (visible uniquement en discussion active)
    lv_obj_t* eq_bars_[5] = {nullptr, nullptr, nullptr, nullptr, nullptr};
    lv_obj_t* countdown_label_ = nullptr;
    lv_obj_t* stop_discussion_btn_ = nullptr;

    // Yeux Surprised (Sprites HD Pixar ✦ ✦ + bouche ovale dorée)
    lv_obj_t* star_eye_l_ = nullptr;
    lv_obj_t* star_eye_r_ = nullptr;
    lv_obj_t* surprised_mouth_img_ = nullptr;

    // Yeux Serious
    lv_obj_t* serious_eye_l_ = nullptr;
    lv_obj_t* serious_eye_r_ = nullptr;
    lv_obj_t* serious_lid_l_ = nullptr;
    lv_obj_t* serious_lid_r_ = nullptr;

    // Notice système (Wi-Fi 192.168.4.1)
    lv_obj_t* notice_card_ = nullptr;
    lv_obj_t* notice_label_ = nullptr;

    // Menu Apple WatchOS
    lv_obj_t* menu_root_ = nullptr;
    lv_obj_t* menu_wifi_img_ = nullptr;
    lv_obj_t* menu_bat_fill_ = nullptr;
    lv_obj_t* menu_bat_label_ = nullptr;
    lv_obj_t* menu_clock_label_ = nullptr;
    lv_obj_t* menu_page_0_ = nullptr;
    lv_obj_t* menu_page_1_ = nullptr;
    lv_obj_t* menu_page_2_ = nullptr;
    lv_obj_t* menu_dot_0_ = nullptr;
    lv_obj_t* menu_dot_1_ = nullptr;
    lv_obj_t* menu_dot_2_ = nullptr;

    struct TileRefs {
        const char* id;
        uint32_t accent;
        lv_obj_t* card;
        lv_obj_t* dot;
    };
    std::vector<TileRefs> menu_tiles_;

    // Sous-écran Niveau XP
    lv_obj_t* xp_root_ = nullptr;
    lv_obj_t* xp_rank_label_ = nullptr;
    lv_obj_t* xp_arc_ = nullptr;
    lv_obj_t* xp_level_label_ = nullptr;
    lv_obj_t* xp_summary_label_ = nullptr;
    lv_obj_t* xp_next_label_ = nullptr;

    // Sous-écran Boutique 3D (avec verrouillage XP strict !)
    lv_obj_t* shop_bar_ = nullptr;
    lv_obj_t* shop_title_label_ = nullptr;
    lv_obj_t* shop_xp_info_label_ = nullptr;
    lv_obj_t* shop_equip_btn_ = nullptr;
    lv_obj_t* shop_equip_label_ = nullptr;

    // Sous-écran Cours & Fiches
    lv_obj_t* courses_root_ = nullptr;
    lv_obj_t* courses_header_label_ = nullptr;
    lv_obj_t* courses_filter_row_ = nullptr;
    lv_obj_t* courses_filter_btns_[5] = {nullptr, nullptr, nullptr, nullptr, nullptr};
    lv_obj_t* courses_card_box_ = nullptr;
    lv_obj_t* courses_main_title_ = nullptr;
    lv_obj_t* courses_sub_meta_ = nullptr;
    lv_obj_t* courses_open_btn_ = nullptr;
    lv_obj_t* courses_open_lbl_ = nullptr;
    lv_obj_t* courses_launch_row_ = nullptr;

    // Sous-écran Pause Respiration (copie conforme 1:1 du simulateur)
    lv_obj_t* breath_root_ = nullptr;
    lv_obj_t* breath_outer_arc_ = nullptr;
    lv_obj_t* breath_halo_ = nullptr;
    lv_obj_t* breath_ring_ = nullptr;
    lv_obj_t* breath_cheek_l_ = nullptr;
    lv_obj_t* breath_cheek_r_ = nullptr;
    lv_obj_t* breath_eye_l_ = nullptr;
    lv_obj_t* breath_eye_r_ = nullptr;
    lv_obj_t* breath_hold_l_ = nullptr;
    lv_obj_t* breath_hold_r_ = nullptr;
    lv_obj_t* breath_exhale_l_ = nullptr;
    lv_obj_t* breath_exhale_r_ = nullptr;
    lv_obj_t* breath_mouth_o_ = nullptr;
    lv_obj_t* breath_mouth_hold_ = nullptr;
    lv_obj_t* breath_bubbles_[6] = {nullptr, nullptr, nullptr, nullptr, nullptr, nullptr};
    lv_obj_t* breath_phase_label_ = nullptr;
    int breath_last_phase_ = -1;
    int breath_last_rem_s_ = -1;

    // Sous-écran Paramètres (Page 1 : Son + Nom | Page 2 : Luminosité + Tactile + Langue | Page 3 : Wi-Fi + MAJ)
    lv_obj_t* settings_root_ = nullptr;
    lv_obj_t* settings_header_label_ = nullptr;
    lv_obj_t* settings_page_0_ = nullptr;
    lv_obj_t* settings_page_1_ = nullptr;
    lv_obj_t* settings_page_2_ = nullptr;
    lv_obj_t* settings_vol_label_ = nullptr;
    lv_obj_t* settings_vol_fill_ = nullptr;
    lv_obj_t* settings_name_label_ = nullptr;
    lv_obj_t* settings_bri_label_ = nullptr;
    lv_obj_t* settings_bri_fill_ = nullptr;
    lv_obj_t* settings_auto_bri_btn_ = nullptr;
    lv_obj_t* settings_auto_bri_lbl_ = nullptr;
    lv_obj_t* settings_touch_btn_ = nullptr;
    lv_obj_t* settings_touch_lbl_ = nullptr;
    lv_obj_t* settings_lang_label_ = nullptr;
    lv_obj_t* settings_wifi_label_ = nullptr;
    lv_obj_t* settings_sleep_btns_[4] = {nullptr, nullptr, nullptr, nullptr}; // 3m, 6m, 15m, Off
    lv_obj_t* settings_model_label_ = nullptr;
    lv_obj_t* settings_ver_label_ = nullptr;
    lv_obj_t* settings_ota_btn_ = nullptr;
    lv_obj_t* settings_ota_btn_lbl_ = nullptr;

    // Clavier tactile libre pour écrire le nom personnalisé de la peluche
    lv_obj_t* kb_root_ = nullptr;
    lv_obj_t* kb_textarea_ = nullptr;
    lv_obj_t* kb_widget_ = nullptr;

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

    static lv_obj_t* MakePillButton(lv_obj_t* parent, int x, int y, int w, int h, uint32_t bg,
                                    const char* txt, uint32_t txt_col, lv_event_cb_t cb, void* ud) {
        lv_obj_t* b = lv_obj_create(parent);
        lv_obj_remove_style_all(b);
        lv_obj_set_pos(b, x, y);
        lv_obj_set_size(b, w, h);
        lv_obj_set_style_bg_color(b, lv_color_hex(bg), 0);
        lv_obj_set_style_bg_color(b, lv_color_hex(0x48484A), LV_STATE_PRESSED);
        lv_obj_set_style_bg_opa(b, LV_OPA_COVER, 0);
        lv_obj_set_style_radius(b, h / 2, 0);
        lv_obj_add_flag(b, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(b, LV_OBJ_FLAG_SCROLLABLE);

        lv_obj_t* l = lv_label_create(b);
        lv_obj_set_style_text_color(l, lv_color_hex(txt_col), 0);
        lv_label_set_text(l, txt);
        lv_obj_center(l);

        lv_obj_add_event_cb(b, cb, LV_EVENT_CLICKED, ud);
        return b;
    }

    // =========================================================================
    // 1. COUCHE VISAGE PIXAR 360x360
    // =========================================================================
    void BuildFaceLayer(lv_obj_t* screen) {
        face_root_ = lv_obj_create(screen);
        lv_obj_remove_style_all(face_root_);
        lv_obj_set_pos(face_root_, 0, 0);
        lv_obj_set_size(face_root_, 360, 360);
        lv_obj_set_style_bg_color(face_root_, lv_color_hex(0x040509), 0);
        lv_obj_set_style_bg_opa(face_root_, LV_OPA_COVER, 0);
        lv_obj_add_flag(face_root_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(face_root_, LV_OBJ_FLAG_SCROLLABLE);

        lv_obj_add_event_cb(face_root_, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self) self->HandleFaceTouchEvent(e);
        }, LV_EVENT_ALL, this);

        // Skin derrière les yeux (SSJ / Casque Gaming)
        skin_behind_img_ = lv_image_create(face_root_);
        lv_obj_add_flag(skin_behind_img_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(skin_behind_img_, LV_OBJ_FLAG_CLICKABLE);

        // Yeux Idle & Listening (ovales Pixar + reflets)
        pill_eye_l_ = MakeBox(face_root_, 74, 117, 68, 98, 0xFFFFFF, 34);
        pill_eye_r_ = MakeBox(face_root_, 218, 117, 68, 98, 0xFFFFFF, 34);
        lv_obj_set_style_bg_grad_color(pill_eye_l_, lv_color_hex(0xCFD9E8), 0);
        lv_obj_set_style_bg_grad_dir(pill_eye_l_, LV_GRAD_DIR_VER, 0);
        lv_obj_set_style_bg_grad_color(pill_eye_r_, lv_color_hex(0xCFD9E8), 0);
        lv_obj_set_style_bg_grad_dir(pill_eye_r_, LV_GRAD_DIR_VER, 0);

        catchlight_l_ = MakeBox(pill_eye_l_, 14, 14, 16, 10, 0xFFFFFF, 8);
        catchlight_r_ = MakeBox(pill_eye_r_, 14, 14, 16, 10, 0xFFFFFF, 8);

        // Paupières fatiguées (si batterie <= 10 %)
        tired_lid_l_ = MakeBox(face_root_, 70, 112, 76, 54, 0x040509, 0);
        tired_lid_r_ = MakeBox(face_root_, 214, 112, 76, 54, 0x040509, 0);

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

        // Yeux Happy (arcs verts ^ ^ + joues rosées)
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

        // Yeux Thinking (demi-lunes violettes + 3 orbes)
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

        // Égaliseur Listening (5 barres cyan)
        for (int i = 0; i < 5; ++i) {
            eq_bars_[i] = MakeBox(face_root_, 136 + i * 20, 256, 7, 22, 0x32D2F2, 4);
        }

        // Yeux Surprised (SPRITES HD PIXAR ✦ ✦ + BOUCHE OVALE DORÉE — identiques au simulateur !)
        star_eye_l_ = lv_image_create(face_root_);
        lv_image_set_src(star_eye_l_, &peluche_sprite_surprised_star);
        lv_obj_set_pos(star_eye_l_, 98 - peluche_sprite_surprised_star.header.w / 2,
                       152 - peluche_sprite_surprised_star.header.h / 2);
        lv_obj_remove_flag(star_eye_l_, LV_OBJ_FLAG_CLICKABLE);

        star_eye_r_ = lv_image_create(face_root_);
        lv_image_set_src(star_eye_r_, &peluche_sprite_surprised_star);
        lv_obj_set_pos(star_eye_r_, 262 - peluche_sprite_surprised_star.header.w / 2,
                       152 - peluche_sprite_surprised_star.header.h / 2);
        lv_obj_remove_flag(star_eye_r_, LV_OBJ_FLAG_CLICKABLE);

        surprised_mouth_img_ = lv_image_create(face_root_);
        lv_image_set_src(surprised_mouth_img_, &peluche_sprite_surprised_mouth);
        lv_obj_set_pos(surprised_mouth_img_, 180 - peluche_sprite_surprised_mouth.header.w / 2,
                       248 - peluche_sprite_surprised_mouth.header.h / 2);
        lv_obj_remove_flag(surprised_mouth_img_, LV_OBJ_FLAG_CLICKABLE);

        // Yeux Serious (cercles rouges perçants + paupières obliques)
        serious_eye_l_ = MakeBox(face_root_, 52, 128, 114, 106, 0xFF2D3B, 57);
        serious_eye_r_ = MakeBox(face_root_, 194, 128, 114, 106, 0xFF2D3B, 57);
        lv_obj_set_style_bg_grad_color(serious_eye_l_, lv_color_hex(0x991B1B), 0);
        lv_obj_set_style_bg_grad_dir(serious_eye_l_, LV_GRAD_DIR_VER, 0);
        lv_obj_set_style_bg_grad_color(serious_eye_r_, lv_color_hex(0x991B1B), 0);
        lv_obj_set_style_bg_grad_dir(serious_eye_r_, LV_GRAD_DIR_VER, 0);

        serious_lid_l_ = MakeBox(face_root_, 34, 96, 154, 72, 0x100205, 0);
        lv_obj_set_style_transform_pivot_x(serious_lid_l_, 77, 0);
        lv_obj_set_style_transform_pivot_y(serious_lid_l_, 36, 0);
        lv_obj_set_style_transform_rotation(serious_lid_l_, 200, 0);

        serious_lid_r_ = MakeBox(face_root_, 172, 96, 154, 72, 0x100205, 0);
        lv_obj_set_style_transform_pivot_x(serious_lid_r_, 77, 0);
        lv_obj_set_style_transform_pivot_y(serious_lid_r_, 36, 0);
        lv_obj_set_style_transform_rotation(serious_lid_r_, -200, 0);

        // Skin devant les yeux (Casquette, Ninja, Diplômé, Couronne, Éclair, Sukuna)
        skin_front_img_ = lv_image_create(face_root_);
        lv_obj_add_flag(skin_front_img_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(skin_front_img_, LV_OBJ_FLAG_CLICKABLE);

        // Texte discret "Envoi dans X.X s" (au-dessus du bouton Stop remonté)
        countdown_label_ = lv_label_create(face_root_);
        lv_obj_set_style_text_color(countdown_label_, lv_color_hex(0xD2F4FF), 0);
        lv_label_set_text(countdown_label_, "");
        lv_obj_align(countdown_label_, LV_ALIGN_BOTTOM_MID, 0, -104);
        lv_obj_add_flag(countdown_label_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(countdown_label_, LV_OBJ_FLAG_CLICKABLE);

        // Bouton rouge Stop (masqué par défaut ; apparaît 5 s sur un glisser du bas vers le haut !)
        stop_discussion_btn_ = MakePillButton(face_root_, 120, 248, 120, 38, 0xFF3B30, "Stop", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->StopDiscussionSession();
        }, this);
        lv_obj_add_flag(stop_discussion_btn_, LV_OBJ_FLAG_HIDDEN);
    }

    // =========================================================================
    // 2. MENU PRINCIPAL APPLE WATCHOS (EXACTEMENT IDENTIQUE AU SIMULATEUR !)
    //    - Barre d'état : Wi-Fi HD + Batterie (%) + Heure & Date FR
    //    - Page 1 : Libre, Cours, Histoire, Niveau XP
    //    - Page 2 : Boutique, Défi 5 pts, Focus, Pause
    // =========================================================================
    lv_obj_t* CreateWatchTile(lv_obj_t* parent, const char* id, int x, int y, uint32_t accent,
                              const lv_image_dsc_t* icon_dsc, const char* label_txt, lv_event_cb_t cb) {
        lv_obj_t* tile = lv_obj_create(parent);
        lv_obj_remove_style_all(tile);
        lv_obj_set_pos(tile, x, y);
        lv_obj_set_size(tile, 116, 90);
        lv_obj_set_style_bg_color(tile, lv_color_hex(0x242428), 0);
        lv_obj_set_style_bg_grad_color(tile, lv_color_hex(0x161619), 0);
        lv_obj_set_style_bg_grad_dir(tile, LV_GRAD_DIR_VER, 0);
        lv_obj_set_style_bg_color(tile, lv_color_hex(0x323238), LV_STATE_PRESSED);
        lv_obj_set_style_bg_opa(tile, LV_OPA_COVER, 0);
        lv_obj_set_style_radius(tile, 22, 0);
        lv_obj_set_style_border_width(tile, 1, 0);
        lv_obj_set_style_border_color(tile, lv_color_hex(0x38383C), 0);
        lv_obj_add_flag(tile, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_add_flag(tile, LV_OBJ_FLAG_EVENT_BUBBLE); // Permet le swipe partout sur le menu !
        lv_obj_remove_flag(tile, LV_OBJ_FLAG_SCROLLABLE);

        // Pastille lumineuse en haut à droite (visible uniquement si ce mode est actif)
        lv_obj_t* dot = MakeBox(tile, 99, 10, 7, 7, accent, 4);
        lv_obj_add_flag(dot, LV_OBJ_FLAG_HIDDEN);

        // Vraie icône HD Apple WatchOS (44x44 anti-aliasée)
        lv_obj_t* img = lv_image_create(tile);
        lv_image_set_src(img, icon_dsc);
        lv_obj_align(img, LV_ALIGN_TOP_MID, 0, 14);
        lv_obj_remove_flag(img, LV_OBJ_FLAG_CLICKABLE);

        lv_obj_t* lbl = lv_label_create(tile);
        lv_obj_set_style_text_color(lbl, lv_color_hex(0xF5F5F7), 0);
        lv_label_set_text(lbl, label_txt);
        lv_obj_align(lbl, LV_ALIGN_BOTTOM_MID, 0, -10);

        lv_obj_add_event_cb(tile, cb, LV_EVENT_CLICKED, this);
        menu_tiles_.push_back({id, accent, tile, dot});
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
        lv_obj_add_flag(menu_root_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(menu_root_, LV_OBJ_FLAG_SCROLLABLE);

        // Gestionnaire de swipe gauche/droite/haut sur tout le menu WatchOS
        lv_obj_add_event_cb(menu_root_, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self) self->HandleMenuSwipeEvent(e);
        }, LV_EVENT_ALL, this);

        // --- Barre d'état en haut : Wi-Fi HD + Batterie (%) + Heure & Date FR ---
        menu_wifi_img_ = lv_image_create(menu_root_);
        lv_image_set_src(menu_wifi_img_, &peluche_ico_wifi_off);
        lv_obj_set_pos(menu_wifi_img_, 102, 22);
        lv_obj_remove_flag(menu_wifi_img_, LV_OBJ_FLAG_CLICKABLE);

        // Pile batterie Apple (contour + embout + barre remplie + %)
        lv_obj_t* bat_body = MakeBox(menu_root_, 174, 24, 30, 15, 0x05060A, 4);
        lv_obj_set_style_border_width(bat_body, 1, 0);
        lv_obj_set_style_border_color(bat_body, lv_color_hex(0x9A9AA0), 0);
        MakeBox(menu_root_, 205, 28, 3, 7, 0x9A9AA0, 1);
        menu_bat_fill_ = MakeBox(bat_body, 2, 2, 22, 9, 0x30D158, 2);

        menu_bat_label_ = lv_label_create(menu_root_);
        lv_obj_set_style_text_color(menu_bat_label_, lv_color_hex(0xF5F5F7), 0);
        lv_label_set_text(menu_bat_label_, "85%");
        lv_obj_set_pos(menu_bat_label_, 213, 24);

        menu_clock_label_ = lv_label_create(menu_root_);
        lv_obj_set_style_text_color(menu_clock_label_, lv_color_hex(0xEBEBF5), 0);
        lv_label_set_text(menu_clock_label_, "--:--");
        lv_obj_align(menu_clock_label_, LV_ALIGN_TOP_MID, 0, 50);

        // --- Page 1 : Libre, Cours, Histoire, Niveau XP ---
        menu_page_0_ = lv_obj_create(menu_root_);
        lv_obj_remove_style_all(menu_page_0_);
        lv_obj_set_pos(menu_page_0_, 0, 0);
        lv_obj_set_size(menu_page_0_, 360, 360);
        lv_obj_remove_flag(menu_page_0_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_add_flag(menu_page_0_, LV_OBJ_FLAG_EVENT_BUBBLE);

        CreateWatchTile(menu_page_0_, "libre", 56, 72, 0x0A84FF, &peluche_ico_libre, "Discussion", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->StartDiscussionSession("libre");
        });
        CreateWatchTile(menu_page_0_, "cours", 188, 72, 0xBF5AF2, &peluche_ico_cours, "Cours", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->OpenCoursesOverlay();
        });
        CreateWatchTile(menu_page_0_, "histoire", 56, 170, 0x5E5CE6, &peluche_ico_histoire, "Histoire", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->StartDiscussionSession("histoire");
        });
        CreateWatchTile(menu_page_0_, "xp", 188, 170, 0xFFD60A, &peluche_ico_xp, "Niveau XP", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->OpenXpOverlay();
        });

        // --- Page 2 : Boutique, Défi 5 pts, Focus, Pause ---
        menu_page_1_ = lv_obj_create(menu_root_);
        lv_obj_remove_style_all(menu_page_1_);
        lv_obj_set_pos(menu_page_1_, 0, 0);
        lv_obj_set_size(menu_page_1_, 360, 360);
        lv_obj_add_flag(menu_page_1_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(menu_page_1_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_add_flag(menu_page_1_, LV_OBJ_FLAG_EVENT_BUBBLE);

        CreateWatchTile(menu_page_1_, "shop", 56, 72, 0xFF375F, &peluche_ico_shop, "Boutique", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->OpenShopOverlay();
        });
        CreateWatchTile(menu_page_1_, "defi", 188, 72, 0xFF9F0A, &peluche_ico_defi, "Defi 5 pts", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->active_mode_ = "quiz";
            self->strict_mode_ = true;
            self->discussion_active_ = true;
            self->last_user_interaction_ms_ = NowMs();
            self->emotion_ = Emotion::Serious;
            self->TriggerServerAction("start_defi", nullptr, nullptr);
            self->CloseOverlay();
            self->ScheduleStartChat();
        });
        CreateWatchTile(menu_page_1_, "focus", 56, 170, 0xFF453A, &peluche_ico_focus, "Focus", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->active_mode_ = (self->active_mode_ == "focus") ? "libre" : "focus";
            self->TriggerServerAction("toggle_focus", nullptr, nullptr);
            self->CloseOverlay();
        });
        CreateWatchTile(menu_page_1_, "pause", 188, 170, 0x30D158, &peluche_ico_pause, "Pause", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->OpenBreathingOverlay();
        });

        // --- Page 3 : Cours de Langues + Paramètres ---
        menu_page_2_ = lv_obj_create(menu_root_);
        lv_obj_remove_style_all(menu_page_2_);
        lv_obj_set_pos(menu_page_2_, 0, 0);
        lv_obj_set_size(menu_page_2_, 360, 360);
        lv_obj_add_flag(menu_page_2_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(menu_page_2_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_add_flag(menu_page_2_, LV_OBJ_FLAG_EVENT_BUBBLE);

        CreateWatchTile(menu_page_2_, "langue", 56, 114, 0x32D7DC, &peluche_ico_langue, "Langues", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->StartDiscussionSession("langue");
        });
        CreateWatchTile(menu_page_2_, "settings", 188, 114, 0x8E8E93, &peluche_ico_settings, "Parametres", [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->swipe_consumed_) return;
            self->OpenSettingsOverlay();
        });

        // Flèches latérales Page 1 <-> Page 2 <-> Page 3
        auto makeChevron = [&](int x, const char* txt, int delta) {
            lv_obj_t* b = lv_obj_create(menu_root_);
            lv_obj_remove_style_all(b);
            lv_obj_set_pos(b, x, 148);
            lv_obj_set_size(b, 44, 68);
            lv_obj_add_flag(b, LV_OBJ_FLAG_CLICKABLE);
            lv_obj_t* l = lv_label_create(b);
            lv_obj_set_style_text_color(l, lv_color_hex(0xAEAEB2), 0);
            lv_label_set_text(l, txt);
            lv_obj_center(l);
            if (delta < 0) {
                lv_obj_add_event_cb(b, [](lv_event_t* e) {
                    auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
                    self->SwitchMenuPage((self->menu_page_ + 2) % 3);
                }, LV_EVENT_CLICKED, this);
            } else {
                lv_obj_add_event_cb(b, [](lv_event_t* e) {
                    auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
                    self->SwitchMenuPage((self->menu_page_ + 1) % 3);
                }, LV_EVENT_CLICKED, this);
            }
        };
        makeChevron(6, "<", -1);
        makeChevron(310, ">", 1);

        // 3 points de pagination + pilule retour < remontée & agrandie (zone tactile optimale !)
        menu_dot_0_ = MakeBox(menu_root_, 161, 266, 7, 7, 0xFFFFFF, 4);
        menu_dot_1_ = MakeBox(menu_root_, 177, 266, 7, 7, 0x48484A, 4);
        menu_dot_2_ = MakeBox(menu_root_, 193, 266, 7, 7, 0x48484A, 4);

        MakePillButton(menu_root_, 138, 280, 84, 38, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CloseOverlay();
        }, this);
    }

    // =========================================================================
    // 3. SOUS-ÉCRAN NIVEAU XP (ANNEAU DE PROGRESSION + SÉRIE + ACCÈS BOUTIQUE)
    // =========================================================================
    void BuildXpLayer(lv_obj_t* screen) {
        xp_root_ = lv_obj_create(screen);
        lv_obj_remove_style_all(xp_root_);
        lv_obj_set_pos(xp_root_, 0, 0);
        lv_obj_set_size(xp_root_, 360, 360);
        lv_obj_set_style_bg_color(xp_root_, lv_color_hex(0x05060A), 0);
        lv_obj_set_style_bg_opa(xp_root_, LV_OPA_COVER, 0);
        lv_obj_add_flag(xp_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(xp_root_, LV_OBJ_FLAG_SCROLLABLE);

        xp_rank_label_ = lv_label_create(xp_root_);
        lv_obj_set_style_text_color(xp_rank_label_, lv_color_hex(0x0A84FF), 0);
        lv_label_set_text(xp_rank_label_, "APPRENTI CURIEUX");
        lv_obj_align(xp_rank_label_, LV_ALIGN_TOP_MID, 0, 44);

        xp_arc_ = lv_arc_create(xp_root_);
        lv_obj_remove_style_all(xp_arc_);
        lv_obj_set_size(xp_arc_, 116, 116);
        lv_obj_align(xp_arc_, LV_ALIGN_TOP_MID, 0, 74);
        lv_arc_set_rotation(xp_arc_, 270);
        lv_arc_set_bg_angles(xp_arc_, 0, 360);
        lv_arc_set_range(xp_arc_, 0, 50);
        lv_arc_set_value(xp_arc_, 0);
        lv_obj_set_style_arc_color(xp_arc_, lv_color_hex(0x2C2C2E), LV_PART_MAIN);
        lv_obj_set_style_arc_width(xp_arc_, 9, LV_PART_MAIN);
        lv_obj_set_style_arc_color(xp_arc_, lv_color_hex(0x0A84FF), LV_PART_INDICATOR);
        lv_obj_set_style_arc_width(xp_arc_, 9, LV_PART_INDICATOR);
        lv_obj_set_style_arc_rounded(xp_arc_, true, LV_PART_INDICATOR);
        lv_obj_remove_flag(xp_arc_, LV_OBJ_FLAG_CLICKABLE);

        xp_level_label_ = lv_label_create(xp_arc_);
        lv_obj_set_style_text_color(xp_level_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(xp_level_label_, "NIV. 1");
        lv_obj_center(xp_level_label_);

        xp_summary_label_ = lv_label_create(xp_root_);
        lv_obj_set_style_text_color(xp_summary_label_, lv_color_hex(0xFFD60A), 0);
        lv_label_set_text(xp_summary_label_, "0 XP  •  Serie 0 j");
        lv_obj_align(xp_summary_label_, LV_ALIGN_TOP_MID, 0, 202);

        xp_next_label_ = lv_label_create(xp_root_);
        lv_obj_set_style_text_color(xp_next_label_, lv_color_hex(0xAEAEB2), 0);
        lv_label_set_text(xp_next_label_, "Encore 50 XP -> Niv. 2");
        lv_obj_align(xp_next_label_, LV_ALIGN_TOP_MID, 0, 224);

        MakePillButton(xp_root_, 104, 236, 152, 36, 0x0A84FF, "Boutique 3D  >", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->OpenShopOverlay();
        }, this);

        MakePillButton(xp_root_, 138, 280, 84, 38, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->OpenMenuOverlay();
        }, this);
    }

    // =========================================================================
    // 4. SOUS-ÉCRAN BOUTIQUE 3D (APERÇU LIVE + VERROUILLAGE XP STRICT !)
    // =========================================================================
    void BuildShopBarLayer(lv_obj_t* screen) {
        shop_bar_ = lv_obj_create(screen);
        lv_obj_remove_style_all(shop_bar_);
        lv_obj_set_pos(shop_bar_, 0, 198);
        lv_obj_set_size(shop_bar_, 360, 162);
        lv_obj_set_style_bg_color(shop_bar_, lv_color_hex(0x0B0C10), 0);
        lv_obj_set_style_bg_opa(shop_bar_, LV_OPA_90, 0);
        lv_obj_add_flag(shop_bar_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(shop_bar_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(shop_bar_, LV_OBJ_FLAG_SCROLLABLE);

        shop_title_label_ = lv_label_create(shop_bar_);
        lv_obj_set_style_text_color(shop_title_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(shop_title_label_, "Classique (1/12)");
        lv_obj_align(shop_title_label_, LV_ALIGN_TOP_MID, 0, 8);

        shop_xp_info_label_ = lv_label_create(shop_bar_);
        lv_obj_set_style_text_color(shop_xp_info_label_, lv_color_hex(0xFFD60A), 0);
        lv_label_set_text(shop_xp_info_label_, "0 XP disponibles");
        lv_obj_align(shop_xp_info_label_, LV_ALIGN_TOP_MID, 0, 28);

        MakePillButton(shop_bar_, 34, 52, 46, 38, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->StepShopPreview(-1);
        }, this);

        MakePillButton(shop_bar_, 280, 52, 46, 38, 0x2C2C2E, ">", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->StepShopPreview(1);
        }, this);

        shop_equip_btn_ = lv_obj_create(shop_bar_);
        lv_obj_remove_style_all(shop_equip_btn_);
        lv_obj_set_pos(shop_equip_btn_, 90, 52);
        lv_obj_set_size(shop_equip_btn_, 180, 38);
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

        MakePillButton(shop_bar_, 138, 92, 84, 36, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CloseOverlay();
        }, this);
    }

    // =========================================================================
    // 5. SOUS-ÉCRAN COURS & FICHES (MATIÈRES -> FILTRES 0..3 -> QUIZ/FEYNMAN/BOSS)
    // =========================================================================
    void BuildCoursesLayer(lv_obj_t* screen) {
        courses_root_ = lv_obj_create(screen);
        lv_obj_remove_style_all(courses_root_);
        lv_obj_set_pos(courses_root_, 0, 0);
        lv_obj_set_size(courses_root_, 360, 360);
        lv_obj_set_style_bg_color(courses_root_, lv_color_hex(0x05060A), 0);
        lv_obj_set_style_bg_opa(courses_root_, LV_OPA_COVER, 0);
        lv_obj_add_flag(courses_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(courses_root_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(courses_root_, LV_OBJ_FLAG_SCROLLABLE);

        courses_header_label_ = lv_label_create(courses_root_);
        lv_obj_set_style_text_color(courses_header_label_, lv_color_hex(0xBF5AF2), 0);
        lv_label_set_text(courses_header_label_, "COURS");
        lv_obj_align(courses_header_label_, LV_ALIGN_TOP_MID, 0, 36);

        // Barre filtres maîtrise (Tout, 0, 1, 2, 3) visible en mode Fiches
        courses_filter_row_ = lv_obj_create(courses_root_);
        lv_obj_remove_style_all(courses_filter_row_);
        lv_obj_set_pos(courses_filter_row_, 46, 64);
        lv_obj_set_size(courses_filter_row_, 268, 28);
        lv_obj_add_flag(courses_filter_row_, LV_OBJ_FLAG_HIDDEN);
        static const char* kFiltLabels[5] = {"Tout", "0", "1", "2", "3"};
        static const int kFiltX[5] = {0, 62, 110, 158, 206};
        static const int kFiltW[5] = {56, 42, 42, 42, 42};
        for (int i = 0; i < 5; ++i) {
            lv_obj_t* fb = MakePillButton(courses_filter_row_, kFiltX[i], 0, kFiltW[i], 26, 0x2C2C2E,
                kFiltLabels[i], 0xFFFFFF, [](lv_event_t* e) {
                    auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
                    lv_obj_t* target = static_cast<lv_obj_t*>(lv_event_get_target(e));
                    for (int k = 0; k < 5; ++k) {
                        if (self->courses_filter_btns_[k] == target) {
                            self->card_filter_ = (k == 0) ? -1 : (k - 1);
                            self->card_idx_ = 0;
                            self->RefreshCoursesUi();
                            break;
                        }
                    }
                }, this);
            courses_filter_btns_[i] = fb;
        }

        // Carte centrale matière / fiche
        courses_card_box_ = MakeBox(courses_root_, 54, 94, 252, 118, 0x1C1C1E, 22);
        lv_obj_set_style_border_width(courses_card_box_, 1, 0);
        lv_obj_set_style_border_color(courses_card_box_, lv_color_hex(0x38383C), 0);

        courses_main_title_ = lv_label_create(courses_card_box_);
        lv_obj_set_width(courses_main_title_, 226);
        lv_label_set_long_mode(courses_main_title_, LV_LABEL_LONG_WRAP);
        lv_obj_set_style_text_align(courses_main_title_, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_style_text_color(courses_main_title_, lv_color_hex(0xFFFFFF), 0);
        lv_obj_align(courses_main_title_, LV_ALIGN_TOP_MID, 0, 18);

        courses_sub_meta_ = lv_label_create(courses_card_box_);
        lv_obj_set_style_text_color(courses_sub_meta_, lv_color_hex(0xAEAEB2), 0);
        lv_obj_align(courses_sub_meta_, LV_ALIGN_BOTTOM_MID, 0, -14);

        // Flèches < et > pour parcourir matières ou fiches
        MakePillButton(courses_root_, 10, 136, 38, 42, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->StepCourseCarousel(-1);
        }, this);
        MakePillButton(courses_root_, 312, 136, 38, 42, 0x2C2C2E, ">", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->StepCourseCarousel(1);
        }, this);

        // Bouton Ouvrir (en vue Matières)
        courses_open_btn_ = MakePillButton(courses_root_, 98, 224, 164, 36, 0xBF5AF2, "Ouvrir fiches  >", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (!self->subjects_.empty()) {
                self->viewing_cards_ = true;
                self->card_idx_ = 0;
                self->card_filter_ = -1;
                self->RefreshCoursesUi();
            }
        }, this);
        courses_open_lbl_ = lv_obj_get_child(courses_open_btn_, 0);

        // Boutons lancement rapide Quiz / Feynman / Boss (en vue Fiches)
        courses_launch_row_ = lv_obj_create(courses_root_);
        lv_obj_remove_style_all(courses_launch_row_);
        lv_obj_set_pos(courses_launch_row_, 42, 224);
        lv_obj_set_size(courses_launch_row_, 276, 36);
        lv_obj_add_flag(courses_launch_row_, LV_OBJ_FLAG_HIDDEN);

        MakePillButton(courses_launch_row_, 0, 0, 84, 34, 0x0A84FF, "Quiz", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->LaunchSelectedCard("quiz");
        }, this);
        MakePillButton(courses_launch_row_, 94, 0, 92, 34, 0xBF5AF2, "Feynman", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->LaunchSelectedCard("feynman");
        }, this);
        MakePillButton(courses_launch_row_, 196, 0, 80, 34, 0xFF453A, "Boss", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->LaunchSelectedCard("challenge");
        }, this);

        MakePillButton(courses_root_, 138, 276, 84, 38, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self->viewing_cards_) {
                self->viewing_cards_ = false;
                self->RefreshCoursesUi();
            } else {
                self->OpenMenuOverlay();
            }
        }, this);
    }

    // =========================================================================
    // 6. SOUS-ÉCRAN PAUSE RESPIRATION 60 s (COPIE CONFORME 1:1 DU SIMULATEUR !)
    // =========================================================================
    void BuildBreathingLayer(lv_obj_t* screen) {
        breath_root_ = lv_obj_create(screen);
        lv_obj_remove_style_all(breath_root_);
        lv_obj_set_pos(breath_root_, 0, 0);
        lv_obj_set_size(breath_root_, 360, 360);
        lv_obj_set_style_bg_color(breath_root_, lv_color_hex(0x04151D), 0);
        lv_obj_set_style_bg_opa(breath_root_, LV_OPA_COVER, 0);
        lv_obj_add_flag(breath_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(breath_root_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(breath_root_, LV_OBJ_FLAG_SCROLLABLE);

        // Toucher n'importe où sur l'écran quitte proprement la respiration (avec garde anti-double-clic 400 ms)
        lv_obj_add_event_cb(breath_root_, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (!self || self->overlay_ != ActiveOverlay::Breathing) return;
            if ((NowMs() - self->breathing_start_ms_) < 400LL) return;
            self->last_user_interaction_ms_ = NowMs();
            self->TriggerServerAction("toggle_pause", nullptr, nullptr);
            self->CloseOverlay();
        }, LV_EVENT_CLICKED, this);

        // 1. Halo pulmonaire doux qui gonfle et dégonfle derrière la peluche
        breath_halo_ = MakeBox(breath_root_, 90, 88, 180, 180, 0x0C3C4A, 90);
        lv_obj_set_style_bg_opa(breath_halo_, LV_OPA_50, 0);

        // Anneau lumineux fin synchronisé sur le souffle
        breath_ring_ = MakeBox(breath_root_, 104, 102, 152, 152, 0x04151D, 76);
        lv_obj_set_style_bg_opa(breath_ring_, LV_OPA_TRANSP, 0);
        lv_obj_set_style_border_width(breath_ring_, 2, 0);
        lv_obj_set_style_border_color(breath_ring_, lv_color_hex(0x7DD3FC), 0);
        lv_obj_set_style_border_opa(breath_ring_, LV_OPA_60, 0);

        // 2. Anneau extérieur de progression des 60 secondes sur le bord
        breath_outer_arc_ = lv_arc_create(breath_root_);
        lv_obj_remove_style_all(breath_outer_arc_);
        lv_obj_set_pos(breath_outer_arc_, 19, 19);
        lv_obj_set_size(breath_outer_arc_, 322, 322);
        lv_arc_set_rotation(breath_outer_arc_, 270);
        lv_arc_set_bg_angles(breath_outer_arc_, 0, 360);
        lv_arc_set_range(breath_outer_arc_, 0, 600);
        lv_arc_set_value(breath_outer_arc_, 600);
        lv_obj_set_style_arc_color(breath_outer_arc_, lv_color_hex(0x162933), LV_PART_MAIN);
        lv_obj_set_style_arc_width(breath_outer_arc_, 6, LV_PART_MAIN);
        lv_obj_set_style_arc_color(breath_outer_arc_, lv_color_hex(0x34D399), LV_PART_INDICATOR);
        lv_obj_set_style_arc_width(breath_outer_arc_, 6, LV_PART_INDICATOR);
        lv_obj_set_style_arc_rounded(breath_outer_arc_, true, LV_PART_INDICATOR);
        lv_obj_remove_flag(breath_outer_arc_, LV_OBJ_FLAG_CLICKABLE);

        // 3. Visage de la peluche qui respire en direct : joues rosées, yeux 3 phases, bouche & bulles d'air
        breath_cheek_l_ = MakeBox(breath_root_, 88, 192, 34, 18, 0xFB92AA, 14);
        breath_cheek_r_ = MakeBox(breath_root_, 238, 192, 34, 18, 0xFB92AA, 14);
        lv_obj_set_style_bg_opa(breath_cheek_l_, LV_OPA_30, 0);
        lv_obj_set_style_bg_opa(breath_cheek_r_, LV_OPA_30, 0);

        // Yeux phase INSPIRE (ovales blancs doux qui s'ouvrent)
        breath_eye_l_ = MakeBox(breath_root_, 90, 140, 54, 48, 0xF0F9FF, 28);
        breath_eye_r_ = MakeBox(breath_root_, 216, 140, 54, 48, 0xF0F9FF, 28);

        // Yeux phase RETIENS (arcs zen heureux ⌒ ⌒)
        auto makeBreathArc = [&](int x, int y, int sz, int a1, int a2, uint32_t col, int width) {
            lv_obj_t* a = lv_arc_create(breath_root_);
            lv_obj_remove_style_all(a);
            lv_obj_set_pos(a, x, y);
            lv_obj_set_size(a, sz, sz);
            lv_arc_set_bg_angles(a, a1, a2);
            lv_arc_set_value(a, 0);
            lv_obj_set_style_arc_color(a, lv_color_hex(col), LV_PART_MAIN);
            lv_obj_set_style_arc_width(a, width, LV_PART_MAIN);
            lv_obj_set_style_arc_rounded(a, true, LV_PART_MAIN);
            lv_obj_add_flag(a, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(a, LV_OBJ_FLAG_CLICKABLE);
            return a;
        };
        breath_hold_l_ = makeBreathArc(84, 134, 64, 205, 335, 0xECFDF5, 9);
        breath_hold_r_ = makeBreathArc(212, 134, 64, 205, 335, 0xECFDF5, 9);

        // Yeux phase EXPIRE (arcs détendus ︶ ︶)
        breath_exhale_l_ = makeBreathArc(86, 128, 60, 28, 152, 0xF0F9FF, 9);
        breath_exhale_r_ = makeBreathArc(214, 128, 60, 28, 152, 0xF0F9FF, 9);

        // Bouche ronde "o" (INSPIRE / EXPIRE) + petit sourire calme (RETIENS)
        breath_mouth_o_ = MakeBox(breath_root_, 170, 214, 20, 20, 0x38BDF8, 10);
        lv_obj_set_style_bg_opa(breath_mouth_o_, LV_OPA_30, 0);
        lv_obj_set_style_border_width(breath_mouth_o_, 4, 0);
        lv_obj_set_style_border_color(breath_mouth_o_, lv_color_hex(0xF0F9FF), 0);

        breath_mouth_hold_ = makeBreathArc(166, 204, 28, 36, 144, 0xECFDF5, 5);

        // 6 bulles d'air lumineuses (aspirées sur INSPIRE, soufflées en anneaux sur EXPIRE)
        for (int i = 0; i < 6; ++i) {
            breath_bubbles_[i] = MakeBox(breath_root_, 176, 240, 8, 8, 0x7DD3FC, 4);
            lv_obj_set_style_bg_opa(breath_bubbles_[i], LV_OPA_70, 0);
            lv_obj_add_flag(breath_bubbles_[i], LV_OBJ_FLAG_HIDDEN);
        }

        // 4. Indication discrète en bas de l'écran ("INSPIRE • 58s") identique au simulateur
        breath_phase_label_ = lv_label_create(breath_root_);
        lv_obj_set_style_text_color(breath_phase_label_, lv_color_hex(0x7DD3FC), 0);
        lv_label_set_text(breath_phase_label_, "INSPIRE  •  60s");
        lv_obj_align(breath_phase_label_, LV_ALIGN_BOTTOM_MID, 0, -40);
        lv_obj_remove_flag(breath_phase_label_, LV_OBJ_FLAG_CLICKABLE);
    }

    // =========================================================================
    // 7. SOUS-ÉCRAN PARAMÈTRES (3 PAGES : SON/NOM, ÉCRAN/TACTILE/LANGUE, WI-FI/MAJ)
    // =========================================================================
    void BuildSettingsLayer(lv_obj_t* screen) {
        settings_root_ = lv_obj_create(screen);
        lv_obj_remove_style_all(settings_root_);
        lv_obj_set_pos(settings_root_, 0, 0);
        lv_obj_set_size(settings_root_, 360, 360);
        lv_obj_set_style_bg_color(settings_root_, lv_color_hex(0x05060A), 0);
        lv_obj_set_style_bg_opa(settings_root_, LV_OPA_COVER, 0);
        lv_obj_add_flag(settings_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(settings_root_, LV_OBJ_FLAG_SCROLLABLE);

        settings_header_label_ = lv_label_create(settings_root_);
        lv_obj_set_style_text_color(settings_header_label_, lv_color_hex(0xAEAEB2), 0);
        lv_label_set_text(settings_header_label_, "PARAMETRES  1/3");
        lv_obj_align(settings_header_label_, LV_ALIGN_TOP_MID, 0, 32);

        // --- PAGE 1/3 : Volume sonore + Nom personnalisé (libre au clavier + presets) ---
        settings_page_0_ = lv_obj_create(settings_root_);
        lv_obj_remove_style_all(settings_page_0_);
        lv_obj_set_pos(settings_page_0_, 0, 0);
        lv_obj_set_size(settings_page_0_, 360, 360);
        lv_obj_remove_flag(settings_page_0_, LV_OBJ_FLAG_CLICKABLE);

        lv_obj_t* vol_card = MakeBox(settings_page_0_, 54, 54, 252, 86, 0x1C1C1E, 18);
        lv_obj_set_style_border_width(vol_card, 1, 0);
        lv_obj_set_style_border_color(vol_card, lv_color_hex(0x38383C), 0);
        settings_vol_label_ = lv_label_create(vol_card);
        lv_obj_set_style_text_color(settings_vol_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(settings_vol_label_, "Volume : 55%");
        lv_obj_align(settings_vol_label_, LV_ALIGN_TOP_MID, 0, 8);

        lv_obj_t* vol_track = MakeBox(vol_card, 64, 42, 124, 12, 0x2C2C2E, 6);
        settings_vol_fill_ = MakeBox(vol_track, 0, 0, 68, 12, 0x0A84FF, 6);

        MakePillButton(vol_card, 12, 30, 42, 34, 0x2C2C2E, "-", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->AdjustVolume(-10);
        }, this);
        MakePillButton(vol_card, 198, 30, 42, 34, 0x2C2C2E, "+", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->AdjustVolume(10);
        }, this);

        lv_obj_t* name_card = MakeBox(settings_page_0_, 54, 146, 252, 118, 0x1C1C1E, 18);
        lv_obj_set_style_border_width(name_card, 1, 0);
        lv_obj_set_style_border_color(name_card, lv_color_hex(0x38383C), 0);
        lv_obj_t* n_hdr = lv_label_create(name_card);
        lv_obj_set_style_text_color(n_hdr, lv_color_hex(0xAEAEB2), 0);
        lv_label_set_text(n_hdr, "Nom de la peluche");
        lv_obj_align(n_hdr, LV_ALIGN_TOP_MID, 0, 6);

        settings_name_label_ = lv_label_create(name_card);
        lv_obj_set_style_text_color(settings_name_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(settings_name_label_, "Peluche");
        lv_obj_align(settings_name_label_, LV_ALIGN_TOP_MID, 0, 32);

        MakePillButton(name_card, 12, 26, 38, 34, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CycleCompanionName(-1);
        }, this);
        MakePillButton(name_card, 202, 26, 38, 34, 0x2C2C2E, ">", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CycleCompanionName(1);
        }, this);
        MakePillButton(name_card, 56, 72, 140, 34, 0xBF5AF2, "Ecrire un nom", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->OpenNameKeyboard();
        }, this);

        // --- PAGE 2/3 : Luminosité (+ Auto) + Sensibilité tactile + Langue ---
        settings_page_1_ = lv_obj_create(settings_root_);
        lv_obj_remove_style_all(settings_page_1_);
        lv_obj_set_pos(settings_page_1_, 0, 0);
        lv_obj_set_size(settings_page_1_, 360, 360);
        lv_obj_add_flag(settings_page_1_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(settings_page_1_, LV_OBJ_FLAG_CLICKABLE);

        // Carte Luminosité + Adaptative
        lv_obj_t* bri_card = MakeBox(settings_page_1_, 54, 52, 252, 84, 0x1C1C1E, 18);
        lv_obj_set_style_border_width(bri_card, 1, 0);
        lv_obj_set_style_border_color(bri_card, lv_color_hex(0x38383C), 0);
        settings_bri_label_ = lv_label_create(bri_card);
        lv_obj_set_style_text_color(settings_bri_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(settings_bri_label_, "Lumiere : 80%");
        lv_obj_set_pos(settings_bri_label_, 14, 8);

        settings_auto_bri_btn_ = MakePillButton(bri_card, 148, 5, 92, 24, 0x30D158, "Auto: ON", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->ToggleAutoBrightness();
        }, this);
        settings_auto_bri_lbl_ = lv_obj_get_child(settings_auto_bri_btn_, 0);

        lv_obj_t* bri_track = MakeBox(bri_card, 62, 50, 128, 12, 0x2C2C2E, 6);
        settings_bri_fill_ = MakeBox(bri_track, 0, 0, 102, 12, 0xFFD60A, 6);

        MakePillButton(bri_card, 12, 38, 40, 34, 0x2C2C2E, "-", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->AdjustBrightness(-15);
        }, this);
        MakePillButton(bri_card, 200, 38, 40, 34, 0x2C2C2E, "+", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->AdjustBrightness(15);
        }, this);

        // Carte Sensibilité Tactile
        lv_obj_t* tch_card = MakeBox(settings_page_1_, 54, 142, 252, 52, 0x1C1C1E, 18);
        lv_obj_set_style_border_width(tch_card, 1, 0);
        lv_obj_set_style_border_color(tch_card, lv_color_hex(0x38383C), 0);
        lv_obj_t* tch_hdr = lv_label_create(tch_card);
        lv_obj_set_style_text_color(tch_hdr, lv_color_hex(0xEBEBF5), 0);
        lv_label_set_text(tch_hdr, "Tactile");
        lv_obj_align(tch_hdr, LV_ALIGN_LEFT_MID, 16, 0);

        settings_touch_btn_ = MakePillButton(tch_card, 118, 9, 120, 34, 0x0A84FF, "Normale", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CycleTouchSensitivity();
        }, this);
        settings_touch_lbl_ = lv_obj_get_child(settings_touch_btn_, 0);

        // Carte Langue de discussion
        lv_obj_t* lng_card = MakeBox(settings_page_1_, 54, 200, 252, 62, 0x1C1C1E, 18);
        lv_obj_set_style_border_width(lng_card, 1, 0);
        lv_obj_set_style_border_color(lng_card, lv_color_hex(0x38383C), 0);
        lv_obj_t* lng_hdr = lv_label_create(lng_card);
        lv_obj_set_style_text_color(lng_hdr, lv_color_hex(0xAEAEB2), 0);
        lv_label_set_text(lng_hdr, "Langue IA");
        lv_obj_align(lng_hdr, LV_ALIGN_TOP_MID, 0, 5);

        settings_lang_label_ = lv_label_create(lng_card);
        lv_obj_set_style_text_color(settings_lang_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(settings_lang_label_, "Francais");
        lv_obj_align(settings_lang_label_, LV_ALIGN_BOTTOM_MID, 0, -10);

        MakePillButton(lng_card, 12, 14, 38, 34, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CycleLanguage(-1);
        }, this);
        MakePillButton(lng_card, 202, 14, 38, 34, 0x2C2C2E, ">", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CycleLanguage(1);
        }, this);

        // --- PAGE 3/3 : Wi-Fi + Veille auto + Mise à jour logicielle & Infos modèle ---
        settings_page_2_ = lv_obj_create(settings_root_);
        lv_obj_remove_style_all(settings_page_2_);
        lv_obj_set_pos(settings_page_2_, 0, 0);
        lv_obj_set_size(settings_page_2_, 360, 360);
        lv_obj_add_flag(settings_page_2_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(settings_page_2_, LV_OBJ_FLAG_CLICKABLE);

        lv_obj_t* wifi_card = MakeBox(settings_page_2_, 54, 48, 252, 46, 0x1C1C1E, 16);
        lv_obj_set_style_border_width(wifi_card, 1, 0);
        lv_obj_set_style_border_color(wifi_card, lv_color_hex(0x38383C), 0);
        settings_wifi_label_ = lv_label_create(wifi_card);
        lv_obj_set_style_text_color(settings_wifi_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(settings_wifi_label_, "Wi-Fi : Connecte");
        lv_obj_align(settings_wifi_label_, LV_ALIGN_LEFT_MID, 14, 0);

        MakePillButton(wifi_card, 158, 8, 82, 30, 0x0A84FF, "Config", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->CloseOverlay();
            self->ShowSystemNotice("Mode Wi-Fi active (192.168.4.1)", 0);
            Application::GetInstance().Schedule([]() {
                static_cast<WifiBoard&>(Board::GetInstance()).EnterWifiConfigMode();
            });
        }, this);

        // Carte Veille Automatique : choix direct 1 clic (3 min / 6 min / 15 min / Off)
        lv_obj_t* sleep_card = MakeBox(settings_page_2_, 54, 100, 252, 66, 0x1C1C1E, 16);
        lv_obj_set_style_border_width(sleep_card, 1, 0);
        lv_obj_set_style_border_color(sleep_card, lv_color_hex(0x38383C), 0);
        lv_obj_t* sleep_hdr = lv_label_create(sleep_card);
        lv_obj_set_style_text_color(sleep_hdr, lv_color_hex(0xAEAEB2), 0);
        lv_label_set_text(sleep_hdr, "Veille auto ecran");
        lv_obj_align(sleep_hdr, LV_ALIGN_TOP_MID, 0, 5);

        static const char* kSleepLabels[4] = {"3 min", "6 min", "15 m", "Off"};
        static const int kSleepXs[4] = {10, 70, 130, 190};
        for (int i = 0; i < 4; ++i) {
            settings_sleep_btns_[i] = MakePillButton(sleep_card, kSleepXs[i], 28, 54, 30, 0x2C2C2E, kSleepLabels[i], 0xFFFFFF, [](lv_event_t* e) {
                auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
                lv_obj_t* tgt = static_cast<lv_obj_t*>(lv_event_get_target(e));
                static const int kVals[4] = {3, 6, 15, 0};
                for (int k = 0; k < 4; ++k) {
                    if (self->settings_sleep_btns_[k] == tgt) {
                        self->SetAutoSleepMinutes(kVals[k]);
                        break;
                    }
                }
            }, this);
        }

        lv_obj_t* ota_card = MakeBox(settings_page_2_, 54, 172, 252, 92, 0x1C1C1E, 16);
        lv_obj_set_style_border_width(ota_card, 1, 0);
        lv_obj_set_style_border_color(ota_card, lv_color_hex(0x38383C), 0);

        settings_model_label_ = lv_label_create(ota_card);
        lv_obj_set_style_text_color(settings_model_label_, lv_color_hex(0xAEAEB2), 0);
        lv_label_set_text(settings_model_label_, "Waveshare 1.85\" ESP32-S3");
        lv_obj_align(settings_model_label_, LV_ALIGN_TOP_MID, 0, 5);

        settings_ver_label_ = lv_label_create(ota_card);
        lv_obj_set_style_text_color(settings_ver_label_, lv_color_hex(0xFFFFFF), 0);
        lv_label_set_text(settings_ver_label_, "Logiciel : v2.6.0");
        lv_obj_align(settings_ver_label_, LV_ALIGN_TOP_MID, 0, 24);

        settings_ota_btn_ = MakePillButton(ota_card, 32, 50, 188, 34, 0x0A84FF, "Rechercher MAJ", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->HandleOtaButtonClick();
        }, this);
        settings_ota_btn_lbl_ = lv_obj_get_child(settings_ota_btn_, 0);

        // Navigation Page 1/3 <-> 2/3 <-> 3/3 + Retour Menu remonté & agrandi
        MakePillButton(settings_root_, 10, 146, 36, 44, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->SwitchSettingsPage((self->settings_page_ + 2) % 3);
        }, this);
        MakePillButton(settings_root_, 314, 146, 36, 44, 0x2C2C2E, ">", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->SwitchSettingsPage((self->settings_page_ + 1) % 3);
        }, this);
        MakePillButton(settings_root_, 138, 276, 84, 38, 0x2C2C2E, "<", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->OpenMenuOverlay();
        }, this);
    }

    // =========================================================================
    // 7b. CLAVIER AZERTY FRANÇAIS CENTRÉ AU MILIEU DE L'ÉCRAN ROND (100% UTILISABLE !)
    // =========================================================================
    static const char* const* GetAzertyMap(bool upper) {
        static const char* const kLower[] = {
            "a", "z", "e", "r", "t", "y", "u", "i", "o", "p", "\n",
            "q", "s", "d", "f", "g", "h", "j", "k", "l", "m", "\n",
            "MAJ", "w", "x", "c", "v", "b", "n", "<-", "\n",
            "Espace", "Effacer", ""
        };
        static const char* const kUpper[] = {
            "A", "Z", "E", "R", "T", "Y", "U", "I", "O", "P", "\n",
            "Q", "S", "D", "F", "G", "H", "J", "K", "L", "M", "\n",
            "min", "W", "X", "C", "V", "B", "N", "<-", "\n",
            "Espace", "Effacer", ""
        };
        return upper ? kUpper : kLower;
    }

    void ApplyAzertyMap() {
        if (!kb_widget_) return;
        static const lv_buttonmatrix_ctrl_t kCtrl[30] = {
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(2), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(1),
            static_cast<lv_buttonmatrix_ctrl_t>(1), static_cast<lv_buttonmatrix_ctrl_t>(2),
            static_cast<lv_buttonmatrix_ctrl_t>(4), static_cast<lv_buttonmatrix_ctrl_t>(2)
        };
        lv_buttonmatrix_set_map(kb_widget_, GetAzertyMap(kb_upper_));
        lv_buttonmatrix_set_ctrl_map(kb_widget_, kCtrl);
    }

    void BuildNameKeyboardLayer(lv_obj_t* screen) {
        kb_root_ = lv_obj_create(screen);
        lv_obj_remove_style_all(kb_root_);
        lv_obj_set_pos(kb_root_, 0, 0);
        lv_obj_set_size(kb_root_, 360, 360);
        lv_obj_set_style_bg_color(kb_root_, lv_color_hex(0x05060A), 0);
        lv_obj_set_style_bg_opa(kb_root_, LV_OPA_COVER, 0);
        lv_obj_add_flag(kb_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(kb_root_, LV_OBJ_FLAG_SCROLLABLE);

        // Boutons Annuler / Valider EN HAUT (zéro superposition avec le clavier !)
        MakePillButton(kb_root_, 78, 26, 88, 32, 0x3A3A3C, "Annuler", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->OpenSettingsOverlay();
        }, this);
        MakePillButton(kb_root_, 194, 26, 88, 32, 0x30D158, "Valider", 0xFFFFFF, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            self->SaveKeyboardName();
        }, this);

        // Champ texte juste sous Annuler / Valider
        kb_textarea_ = lv_textarea_create(kb_root_);
        lv_obj_set_pos(kb_textarea_, 64, 64);
        lv_obj_set_size(kb_textarea_, 232, 34);
        lv_textarea_set_one_line(kb_textarea_, true);
        lv_textarea_set_max_length(kb_textarea_, 24);
        lv_obj_set_style_bg_color(kb_textarea_, lv_color_hex(0x1C1C1E), 0);
        lv_obj_set_style_text_color(kb_textarea_, lv_color_hex(0xFFFFFF), 0);
        lv_obj_set_style_border_color(kb_textarea_, lv_color_hex(0xBF5AF2), 0);
        lv_obj_set_style_border_width(kb_textarea_, 2, 0);
        lv_obj_set_style_radius(kb_textarea_, 10, 0);
        lv_obj_set_style_pad_top(kb_textarea_, 6, 0);

        // Vrai clavier AZERTY en plein MILIEU de l'écran rond (y=106..254 -> 106 px libres en bas !)
        kb_widget_ = lv_buttonmatrix_create(kb_root_);
        lv_obj_set_pos(kb_widget_, 18, 106);
        lv_obj_set_size(kb_widget_, 324, 148);
        lv_obj_set_style_bg_color(kb_widget_, lv_color_hex(0x121318), 0);
        lv_obj_set_style_bg_opa(kb_widget_, LV_OPA_COVER, 0);
        lv_obj_set_style_border_width(kb_widget_, 1, 0);
        lv_obj_set_style_border_color(kb_widget_, lv_color_hex(0x2C2C2E), 0);
        lv_obj_set_style_radius(kb_widget_, 14, 0);
        lv_obj_set_style_pad_all(kb_widget_, 5, 0);
        lv_obj_set_style_pad_row(kb_widget_, 4, 0);
        lv_obj_set_style_pad_column(kb_widget_, 3, 0);

        lv_obj_set_style_bg_color(kb_widget_, lv_color_hex(0x2C2C2E), LV_PART_ITEMS);
        lv_obj_set_style_bg_color(
            kb_widget_,
            lv_color_hex(0xBF5AF2),
            static_cast<lv_style_selector_t>(LV_PART_ITEMS) | static_cast<lv_style_selector_t>(LV_STATE_PRESSED));
        lv_obj_set_style_bg_opa(kb_widget_, LV_OPA_COVER, LV_PART_ITEMS);
        lv_obj_set_style_text_color(kb_widget_, lv_color_hex(0xFFFFFF), LV_PART_ITEMS);
        lv_obj_set_style_radius(kb_widget_, 7, LV_PART_ITEMS);
        lv_obj_set_style_border_width(kb_widget_, 0, LV_PART_ITEMS);

        kb_upper_ = true; // Commence en Majuscule pour la 1ère lettre d'un prénom !
        ApplyAzertyMap();

        lv_obj_add_event_cb(kb_widget_, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (!self || !self->kb_textarea_) return;
            self->last_user_interaction_ms_ = NowMs();
            uint32_t btn_id = lv_buttonmatrix_get_selected_button(self->kb_widget_);
            if (btn_id == LV_BUTTONMATRIX_BUTTON_NONE) return;
            const char* txt = lv_buttonmatrix_get_button_text(self->kb_widget_, btn_id);
            if (!txt) return;
            if (std::strcmp(txt, "MAJ") == 0 || std::strcmp(txt, "min") == 0) {
                self->kb_upper_ = !self->kb_upper_;
                self->ApplyAzertyMap();
            } else if (std::strcmp(txt, "<-") == 0) {
                lv_textarea_delete_char(self->kb_textarea_);
            } else if (std::strcmp(txt, "Effacer") == 0) {
                lv_textarea_set_text(self->kb_textarea_, "");
                self->kb_upper_ = true;
                self->ApplyAzertyMap();
            } else if (std::strcmp(txt, "Espace") == 0) {
                lv_textarea_add_char(self->kb_textarea_, ' ');
            } else {
                lv_textarea_add_text(self->kb_textarea_, txt);
                // Après la 1ère majuscule tapée, bascule automatiquement en minuscules (confort iOS !)
                if (self->kb_upper_ && std::strlen(lv_textarea_get_text(self->kb_textarea_)) == 1) {
                    self->kb_upper_ = false;
                    self->ApplyAzertyMap();
                }
            }
        }, LV_EVENT_VALUE_CHANGED, this);
    }

    // Écran de veille automatique (copie conforme 1:1 du simulateur : yeux fermés ︶ ︶ + extinction matérielle après 8 s)
    void BuildSleepCoverLayer(lv_obj_t* screen) {
        sleep_cover_ = lv_obj_create(screen);
        lv_obj_remove_style_all(sleep_cover_);
        lv_obj_set_pos(sleep_cover_, 0, 0);
        lv_obj_set_size(sleep_cover_, 360, 360);
        lv_obj_set_style_bg_color(sleep_cover_, lv_color_hex(0x020305), 0);
        lv_obj_set_style_bg_opa(sleep_cover_, LV_OPA_COVER, 0);
        lv_obj_add_flag(sleep_cover_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(sleep_cover_, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_remove_flag(sleep_cover_, LV_OBJ_FLAG_SCROLLABLE);

        auto makeSleepEye = [&](int cx) {
            lv_obj_t* a = lv_arc_create(sleep_cover_);
            lv_obj_remove_style_all(a);
            lv_obj_set_pos(a, cx - 34, 122);
            lv_obj_set_size(a, 68, 68);
            lv_arc_set_bg_angles(a, 24, 156);
            lv_arc_set_value(a, 0);
            lv_obj_set_style_arc_color(a, lv_color_hex(0x475569), LV_PART_MAIN);
            lv_obj_set_style_arc_width(a, 8, LV_PART_MAIN);
            lv_obj_set_style_arc_rounded(a, true, LV_PART_MAIN);
            lv_obj_remove_flag(a, LV_OBJ_FLAG_CLICKABLE);
            return a;
        };
        makeSleepEye(118);
        makeSleepEye(242);

        lv_obj_t* title = lv_label_create(sleep_cover_);
        lv_obj_set_style_text_color(title, lv_color_hex(0x94A3B8), 0);
        lv_label_set_text(title, "Veille automatique");
        lv_obj_align(title, LV_ALIGN_TOP_MID, 0, 224);
        lv_obj_remove_flag(title, LV_OBJ_FLAG_CLICKABLE);

        lv_obj_t* hint = lv_label_create(sleep_cover_);
        lv_obj_set_style_text_color(hint, lv_color_hex(0x64748B), 0);
        lv_label_set_text(hint, "Touchez l'ecran pour reveiller");
        lv_obj_align(hint, LV_ALIGN_TOP_MID, 0, 252);
        lv_obj_remove_flag(hint, LV_OBJ_FLAG_CLICKABLE);

        lv_obj_add_event_cb(sleep_cover_, [](lv_event_t* e) {
            auto* self = static_cast<PeluchePixarDisplay*>(lv_event_get_user_data(e));
            if (self && self->sleeping_) {
                self->WakeFromAutoSleep();
            }
        }, LV_EVENT_PRESSED, this);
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

    // =========================================================================
    // RENDU VISAGE & SKINS HD 1:1 (ZÉRO SCALING CPU !)
    // =========================================================================
    void HideAllEyes() {
        lv_obj_t* all[] = {
            pill_eye_l_, pill_eye_r_, idle_smile_, tired_lid_l_, tired_lid_r_,
            happy_eye_l_, happy_eye_r_, cheek_l_, cheek_r_,
            think_eye_l_, think_eye_r_, think_lid_l_, think_lid_r_,
            think_orbs_[0], think_orbs_[1], think_orbs_[2],
            eq_bars_[0], eq_bars_[1], eq_bars_[2], eq_bars_[3], eq_bars_[4],
            star_eye_l_, star_eye_r_, surprised_mouth_img_,
            serious_eye_l_, serious_eye_r_, serious_lid_l_, serious_lid_r_
        };
        for (auto* o : all) {
            if (o) lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN);
        }
    }

    void ApplyEmotionVisuals() {
        if (!face_root_) return;
        HideAllEyes();

        uint32_t bg = 0x040509;
        if (emotion_ == Emotion::Serious) bg = 0x100205;
        else if (emotion_ == Emotion::Thinking) bg = 0x0A0412;
        else if (emotion_ == Emotion::Surprised) bg = 0x0B0801;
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
            if (battery_ <= 10) {
                lv_obj_remove_flag(tired_lid_l_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_remove_flag(tired_lid_r_, LV_OBJ_FLAG_HIDDEN);
            } else {
                lv_obj_remove_flag(idle_smile_, LV_OBJ_FLAG_HIDDEN);
            }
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
            lv_obj_remove_flag(star_eye_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(star_eye_r_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(surprised_mouth_img_, LV_OBJ_FLAG_HIDDEN);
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

        bool in_shop = (overlay_ == ActiveOverlay::Shop);
        int idx = in_shop ? shop_preview_index_ : skin_index_;
        if (idx <= 0 || idx >= PELUCHE_SKIN_COUNT) return;

        // Règle stricte : aucun accessoire affiché en Surpris ou Réflexion (hors aperçu Boutique)
        if (!in_shop && (emotion_ == Emotion::Surprised || emotion_ == Emotion::Thinking)) {
            return;
        }

        const auto& s = PELUCHE_SKINS[idx];
        if (!s.data || s.w == 0 || s.h == 0) return;

        // Rendu 1:1 NATIF (LV_COLOR_FORMAT_I8, scale = 256, zéro scaling logiciel !)
        std::memset(&active_skin_dsc_, 0, sizeof(active_skin_dsc_));
        active_skin_dsc_.header.magic = LV_IMAGE_HEADER_MAGIC;
        active_skin_dsc_.header.cf = LV_COLOR_FORMAT_I8;
        active_skin_dsc_.header.w = s.w;
        active_skin_dsc_.header.h = s.h;
        active_skin_dsc_.header.stride = s.w;
        active_skin_dsc_.data_size = s.data_size;
        active_skin_dsc_.data = s.data;

        lv_obj_t* target = s.behind_eyes ? skin_behind_img_ : skin_front_img_;
        lv_image_set_src(target, &active_skin_dsc_);
        lv_obj_set_pos(target, s.pos_x, s.pos_y);
        // Légère transparence en Boutique si l'item est verrouillé
        bool locked = (xp_ < s.required_xp);
        lv_obj_set_style_image_opa(target, (in_shop && locked) ? LV_OPA_50 : LV_OPA_COVER, 0);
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

    void UpdateMenuStatusBar() {
        if (!menu_wifi_img_ || !menu_bat_fill_ || !menu_bat_label_ || !menu_clock_label_) return;
        lv_image_set_src(menu_wifi_img_, wifi_connected_ ? &peluche_ico_wifi_on : &peluche_ico_wifi_off);

        int bat = std::max(0, std::min(100, battery_));
        int fill_w = std::max(2, (24 * bat) / 100);
        uint32_t bat_col = (bat > 30) ? 0x30D158 : ((bat > 15) ? 0xFF9F0A : 0xFF453A);
        lv_obj_set_width(menu_bat_fill_, fill_w);
        lv_obj_set_style_bg_color(menu_bat_fill_, lv_color_hex(bat_col), 0);

        char btxt[12];
        std::snprintf(btxt, sizeof(btxt), "%d%%", bat);
        lv_label_set_text(menu_bat_label_, btxt);

        if (synced_epoch_s_ > 1700000000LL) {
            uint32_t elapsed_s = (lv_tick_get() - synced_tick_ms_) / 1000;
            time_t local_t = static_cast<time_t>(synced_epoch_s_ + static_cast<int64_t>(tz_offset_min_) * 60 + elapsed_s);
            struct tm tm_buf{};
            gmtime_r(&local_t, &tm_buf);
            static const char* kDays[7] = {"Dim.", "Lun.", "Mar.", "Mer.", "Jeu.", "Ven.", "Sam."};
            static const char* kMonths[12] = {"janv.", "fev.", "mars", "avr.", "mai", "juin",
                                              "juil.", "aout", "sept.", "oct.", "nov.", "dec."};
            int wd = std::max(0, std::min(6, tm_buf.tm_wday));
            int mo = std::max(0, std::min(11, tm_buf.tm_mon));
            char clk[40];
            std::snprintf(clk, sizeof(clk), "%02d:%02d  •  %s %d %s",
                          tm_buf.tm_hour, tm_buf.tm_min, kDays[wd], tm_buf.tm_mday, kMonths[mo]);
            lv_label_set_text(menu_clock_label_, clk);
        } else {
            lv_label_set_text(menu_clock_label_, "Synchro heure...");
        }
    }

    void UpdateActiveTileHighlights() {
        for (const auto& t : menu_tiles_) {
            bool active = (active_mode_ == t.id) ||
                          (std::strcmp(t.id, "defi") == 0 && strict_mode_) ||
                          (std::strcmp(t.id, "cours") == 0 && (active_mode_ == "quiz" || active_mode_ == "feynman" || active_mode_ == "socratique") && !strict_mode_);
            lv_obj_set_style_border_width(t.card, active ? 2 : 1, 0);
            lv_obj_set_style_border_color(t.card, lv_color_hex(active ? t.accent : 0x38383C), 0);
            if (active) lv_obj_remove_flag(t.dot, LV_OBJ_FLAG_HIDDEN);
            else lv_obj_add_flag(t.dot, LV_OBJ_FLAG_HIDDEN);
        }
    }

    void ApplyServerSyncJson(cJSON* root) {
        DisplayLockGuard lock(this);
        uint32_t now_ms = lv_tick_get();
        wifi_connected_ = true;

        cJSON* acc = cJSON_GetObjectItem(root, "accessory");
        if (cJSON_IsString(acc)) {
            skin_index_ = FindPelucheSkinIndex(acc->valuestring);
        }
        cJSON* mode = cJSON_GetObjectItem(root, "mode");
        if (cJSON_IsString(mode)) {
            active_mode_ = mode->valuestring;
            for (auto& c : active_mode_) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        }
        cJSON* strict = cJSON_GetObjectItem(root, "strict");
        if (cJSON_IsBool(strict)) strict_mode_ = cJSON_IsTrue(strict);

        cJSON* xp = cJSON_GetObjectItem(root, "xp");
        if (cJSON_IsNumber(xp)) xp_ = xp->valueint;
        cJSON* lvl = cJSON_GetObjectItem(root, "level");
        if (cJSON_IsNumber(lvl)) level_ = std::max(1, lvl->valueint);
        cJSON* st = cJSON_GetObjectItem(root, "streak");
        if (cJSON_IsNumber(st)) streak_ = std::max(0, st->valueint);
        cJSON* bat = cJSON_GetObjectItem(root, "battery");
        if (cJSON_IsNumber(bat)) battery_ = std::max(0, std::min(100, bat->valueint));

        cJSON* disc = cJSON_GetObjectItem(root, "discussion_active");
        if (cJSON_IsBool(disc)) {
            bool next_disc = cJSON_IsTrue(disc);
            if (discussion_active_ && !next_disc) {
                // Arrêt demandé par la phrase code "STOP la discussion" -> coupe le micro proprement !
                wake_listen_pending_ = false;
                wake_listen_until_ms_ = 0;
                Application::GetInstance().Schedule([]() {
                    auto& app = Application::GetInstance();
                    if (app.GetDeviceState() == kDeviceStateListening) app.StopListening();
                });
            } else if (!discussion_active_ && next_disc && sleeping_) {
                WakeFromAutoSleep();
            }
            discussion_active_ = next_disc;
            UpdateStopButtonVisibility();
        }
        cJSON* cname = cJSON_GetObjectItem(root, "companion_name");
        if (cJSON_IsString(cname) && cname->valuestring[0]) {
            companion_name_ = cname->valuestring;
        }
        cJSON* vol = cJSON_GetObjectItem(root, "volume");
        if (cJSON_IsNumber(vol)) {
            int nv = std::max(10, std::min(100, vol->valueint));
            if (nv != volume_) {
                volume_ = nv;
                ApplyVolumeToHardware(volume_);
            }
        }
        cJSON* bri = cJSON_GetObjectItem(root, "brightness");
        if (cJSON_IsNumber(bri)) {
            brightness_ = std::max(15, std::min(100, bri->valueint));
            ApplyBrightnessToHardware(false);
        }
        cJSON* abri = cJSON_GetObjectItem(root, "auto_brightness");
        if (cJSON_IsBool(abri)) {
            auto_brightness_ = cJSON_IsTrue(abri);
            ApplyBrightnessToHardware(false);
        }
        cJSON* tsens = cJSON_GetObjectItem(root, "touch_sensitivity");
        if (cJSON_IsNumber(tsens)) {
            touch_sensitivity_ = std::max(1, std::min(3, tsens->valueint));
        }
        cJSON* lng = cJSON_GetObjectItem(root, "language");
        if (cJSON_IsString(lng) && lng->valuestring[0]) {
            language_code_ = lng->valuestring;
        }
        cJSON* asleep = cJSON_GetObjectItem(root, "auto_sleep_min");
        if (cJSON_IsNumber(asleep)) {
            auto_sleep_min_ = std::max(0, std::min(60, asleep->valueint));
        }
        cJSON* ov = cJSON_GetObjectItem(root, "ota_version");
        if (cJSON_IsString(ov)) ota_version_ = ov->valuestring;
        cJSON* ou = cJSON_GetObjectItem(root, "ota_url");
        if (cJSON_IsString(ou)) ota_url_ = ou->valuestring;
        if (overlay_ == ActiveOverlay::Settings) RefreshSettingsUi();

        cJSON* ep = cJSON_GetObjectItem(root, "epoch_s");
        if (cJSON_IsNumber(ep) && ep->valuedouble > 1700000000.0) {
            synced_epoch_s_ = static_cast<int64_t>(ep->valuedouble);
            synced_tick_ms_ = now_ms;
        }
        cJSON* tzo = cJSON_GetObjectItem(root, "tz_offset_min");
        if (cJSON_IsNumber(tzo)) tz_offset_min_ = tzo->valueint;

        cJSON* cd = cJSON_GetObjectItem(root, "listen_countdown_ms");
        if (cJSON_IsNumber(cd)) {
            int ms = cd->valueint;
            countdown_end_ms_ = ms > 0 ? (now_ms + static_cast<uint32_t>(ms)) : 0;
        }

        // Parse la liste des cours & fiches du profil enfant actif si fournie
        cJSON* courses = cJSON_GetObjectItem(root, "courses");
        if (cJSON_IsArray(courses)) {
            subjects_.clear();
            cJSON* sub = nullptr;
            cJSON_ArrayForEach(sub, courses) {
                DeviceSubject ds;
                cJSON* t = cJSON_GetObjectItem(sub, "t");
                cJSON* n = cJSON_GetObjectItem(sub, "n");
                cJSON* m = cJSON_GetObjectItem(sub, "m");
                if (cJSON_IsString(t)) ds.title = t->valuestring;
                if (cJSON_IsNumber(n)) ds.total = n->valueint;
                if (cJSON_IsNumber(m)) ds.mastered = m->valueint;
                cJSON* cards = cJSON_GetObjectItem(sub, "c");
                if (cJSON_IsArray(cards)) {
                    cJSON* cj = nullptr;
                    cJSON_ArrayForEach(cj, cards) {
                        DeviceCard dc;
                        cJSON* cid = cJSON_GetObjectItem(cj, "id");
                        cJSON* ct = cJSON_GetObjectItem(cj, "t");
                        cJSON* cs = cJSON_GetObjectItem(cj, "s");
                        if (cJSON_IsString(cid)) dc.id = cid->valuestring;
                        if (cJSON_IsString(ct)) dc.title = ct->valuestring;
                        if (cJSON_IsNumber(cs)) dc.score = cs->valueint;
                        if (!dc.id.empty()) ds.cards.push_back(std::move(dc));
                    }
                }
                if (!ds.title.empty()) subjects_.push_back(std::move(ds));
            }
            if (subject_idx_ >= static_cast<int>(subjects_.size())) subject_idx_ = 0;
            if (overlay_ == ActiveOverlay::Courses) RefreshCoursesUi();
        }

        cJSON* emo = cJSON_GetObjectItem(root, "emotion");
        if (cJSON_IsString(emo)) {
            Emotion next_emo = MapEmotionName(emo->valuestring);
            bool wake_allowed = wake_listen_pending_ && (now_ms < wake_listen_until_ms_);
            // Bloque toute émotion "Listening" fantôme quand la peluche est en veille ou hors discussion !
            if (next_emo == Emotion::Listening && (sleeping_ || (!discussion_active_ && !wake_allowed))) {
                next_emo = Emotion::Idle;
            }
            emotion_ = next_emo;
            if (emotion_ == Emotion::Thinking) {
                thinking_guard_until_ms_ = now_ms + 15000;
                countdown_end_ms_ = 0;
                if (discussion_active_ && !sleeping_) last_user_interaction_ms_ = NowMs();
            } else {
                thinking_guard_until_ms_ = 0;
                if (emotion_ != Emotion::Listening) countdown_end_ms_ = 0;
            }
        }

        ApplyEmotionVisuals();
        ApplySkinVisuals();
        UpdateMenuStatusBar();
        UpdateActiveTileHighlights();
        if (overlay_ == ActiveOverlay::Xp) RefreshXpUi();
        if (overlay_ == ActiveOverlay::Shop) UpdateShopBarUi();
    }

    // =========================================================================
    // BOUCLE D'ANIMATION 25 FPS (ÉCONOME & FLUIDE)
    // =========================================================================
    void OnAnimationTick() {
        tick_++;
        uint32_t now_ms = lv_tick_get();
        int64_t mono_ms = NowMs();

        if (sleeping_) {
            // Étape 2 de la veille auto : après 8 s d'affichage "Veille automatique", coupe 100 % rétroéclairage + écran ST77916 !
            if (!screen_hw_off_ && (mono_ms - sleep_entered_ms_) >= 8000LL) {
                screen_hw_off_ = true;
                auto* bl = Board::GetInstance().GetBacklight();
                if (bl) bl->SetBrightness(0);
                if (lcd_panel_) esp_lcd_panel_disp_on_off(lcd_panel_, false);
                last_applied_brightness_ = 0;
                if (anim_timer_) lv_timer_set_period(anim_timer_, 500);
            }
            return;
        }
        if (wake_listen_pending_ && now_ms >= wake_listen_until_ms_) {
            wake_listen_pending_ = false;
            wake_listen_until_ms_ = 0;
            Application::GetInstance().Schedule([]() {
                auto& app = Application::GetInstance();
                if (app.GetDeviceState() == kDeviceStateListening) app.StopListening();
            });
            if (emotion_ == Emotion::Listening && !discussion_active_) {
                emotion_ = Emotion::Idle;
                ApplyEmotionVisuals();
                ApplySkinVisuals();
            }
        }
        if (notice_hide_at_ms_ > 0 && now_ms >= notice_hide_at_ms_) {
            HideSystemNotice();
        }
        // Auto-masquage discret du bouton Stop après 5 secondes (rappelable par swipe bas -> haut)
        if (stop_btn_visible_until_ms_ > 0 && now_ms >= stop_btn_visible_until_ms_) {
            stop_btn_visible_until_ms_ = 0;
            UpdateStopButtonVisibility();
        }
        // Vérification mise en veille automatique (fiable 100 % sur horloge monotone 64-bit) + réveil vocal passif + luminosité adaptative
        if ((tick_ % 25) == 0) {
            bool persistent_notice = notice_card_ && !lv_obj_has_flag(notice_card_, LV_OBJ_FLAG_HIDDEN) && (notice_hide_at_ms_ == 0);
            bool busy_activity = ota_in_progress_ ||
                                 (overlay_ == ActiveOverlay::Breathing) ||
                                 (overlay_ == ActiveOverlay::NameKeyboard) ||
                                 (Application::GetInstance().GetDeviceState() == kDeviceStateSpeaking);
            int64_t idle_ms = mono_ms - last_user_interaction_ms_;
            if (auto_sleep_min_ > 0 && !busy_activity && idle_ms >= static_cast<int64_t>(auto_sleep_min_) * 60000LL) {
                EnterAutoSleep();
                return;
            }
            // Réveil vocal mains-libres ("C'est parti mon ami" / "Bonjour [Nom]") réarmé chaque seconde tant que la peluche est éveillée !
            if (wifi_connected_ && !discussion_active_ && overlay_ == ActiveOverlay::None &&
                !persistent_notice && now_ms >= passive_wake_resume_at_ms_) {
                ScheduleStartChat();
            }
            if ((tick_ % 50) == 0) {
                bool idle_dim = auto_brightness_ && (overlay_ == ActiveOverlay::None) && !discussion_active_ &&
                                (idle_ms > 45000LL);
                ApplyBrightnessToHardware(idle_dim);
            }
        }
        if (overlay_ == ActiveOverlay::NameKeyboard) {
            return;
        }

        if (overlay_ == ActiveOverlay::Menu) {
            if ((tick_ % 25) == 0) UpdateMenuStatusBar();
            if (now_ms - last_overlay_activity_ms_ > 20000) CloseOverlay();
            return;
        }
        if (overlay_ == ActiveOverlay::Xp || overlay_ == ActiveOverlay::Courses || overlay_ == ActiveOverlay::Settings) {
            if (now_ms - last_overlay_activity_ms_ > 30000) CloseOverlay();
            return;
        }
        if (overlay_ == ActiveOverlay::Breathing) {
            AnimateBreathing(mono_ms);
            return;
        }

        // Clignement naturel (Idle, Listening)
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
                next_blink_tick_ = tick_ + 58 + (tick_ * 17) % 72;
            }
        }

        float float_y = std::sin(tick_ * 0.12f) * 3.0f;

        if (emotion_ == Emotion::Idle || emotion_ == Emotion::Listening) {
            int base_h = (emotion_ == Emotion::Idle) ? 98 : 84;
            int h = std::max(8, static_cast<int>(base_h * (1.0f - blink * 0.92f)));
            int y = static_cast<int>(166 + float_y) - h / 2;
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

            if (emotion_ == Emotion::Listening) {
                for (int i = 0; i < 5; ++i) {
                    float amp = 10.0f + std::fabs(std::sin(tick_ * 0.35f + i * 0.85f)) * 24.0f;
                    int bh = static_cast<int>(amp);
                    lv_obj_set_height(eq_bars_[i], bh);
                    lv_obj_set_y(eq_bars_[i], 224 - bh / 2);
                }
                if ((tick_ % 3) == 0) UpdateCountdownLabel();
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
            // Léger flottement joyeux des étoiles dorées HD ✦✦ (zéro scaling CPU !)
            int sy = 152 - peluche_sprite_surprised_star.header.h / 2 + static_cast<int>(std::sin(tick_ * 0.22f) * 3.0f);
            lv_obj_set_y(star_eye_l_, sy);
            lv_obj_set_y(star_eye_r_, sy);
        }
    }

    void AnimateBreathing(int64_t now_ms) {
        int64_t elapsed_ms = std::max<int64_t>(0, now_ms - breathing_start_ms_);
        if (elapsed_ms >= 60000LL) {
            last_user_interaction_ms_ = now_ms;
            TriggerServerAction("toggle_pause", nullptr, nullptr);
            CloseOverlay();
            return;
        }
        int64_t rem_ms = 60000LL - elapsed_ms;
        int rem_s = static_cast<int>((rem_ms + 999LL) / 1000LL);
        lv_arc_set_value(breath_outer_arc_, static_cast<int>(rem_ms / 100LL));

        // Cycle 10 s identique au simulateur : 4 s INSPIRE, 2 s RETIENS, 4 s EXPIRE
        constexpr float kPi = 3.14159265f;
        float cycle_s = static_cast<float>(elapsed_ms % 10000LL) / 1000.0f;
        int phase = 0; // 0 = INSPIRE, 1 = RETIENS, 2 = EXPIRE
        float phase_progress = 0.0f;
        float factor = 0.0f; // 0 = poumons vides, 1 = poumons pleins
        if (cycle_s < 4.0f) {
            phase = 0;
            phase_progress = cycle_s / 4.0f;
            factor = 0.5f - 0.5f * std::cos(phase_progress * kPi);
        } else if (cycle_s < 6.0f) {
            phase = 1;
            phase_progress = (cycle_s - 4.0f) / 2.0f;
            factor = 1.0f;
        } else {
            phase = 2;
            phase_progress = (cycle_s - 6.0f) / 4.0f;
            factor = 0.5f + 0.5f * std::cos(phase_progress * kPi);
        }

        uint32_t aura_col = (phase == 1) ? 0x6EE7B7 : 0x7DD3FC;

        // 1. Halo pulmonaire + anneau fin synchronisés sur le souffle
        int ring_d = 152 + static_cast<int>(factor * 124.0f);
        lv_obj_set_size(breath_ring_, ring_d, ring_d);
        lv_obj_set_style_radius(breath_ring_, ring_d / 2, 0);
        lv_obj_set_pos(breath_ring_, 180 - ring_d / 2, 178 - ring_d / 2);

        int halo_d = ring_d + 22;
        lv_obj_set_size(breath_halo_, halo_d, halo_d);
        lv_obj_set_style_radius(breath_halo_, halo_d / 2, 0);
        lv_obj_set_pos(breath_halo_, 180 - halo_d / 2, 178 - halo_d / 2);

        // 2. Visage qui s'élève doucement à l'inspiration (identique au simulateur)
        float face_scale = 0.94f + factor * 0.13f;
        int face_cy = 182 - static_cast<int>(factor * 13.0f);
        int eye_off = static_cast<int>(64.0f * face_scale);
        int eye_cy = face_cy - static_cast<int>(16.0f * face_scale);
        int mouth_cy = face_cy + static_cast<int>(44.0f * face_scale);

        // Joues rosées qui gonflent et s'illuminent avec le souffle
        int cheek_w = static_cast<int>((28.0f + factor * 22.0f) * face_scale);
        int cheek_h = static_cast<int>((16.0f + factor * 14.0f) * face_scale);
        int cheek_off = static_cast<int>(76.0f * face_scale);
        int cheek_cy = face_cy + static_cast<int>(20.0f * face_scale);
        lv_opa_t cheek_opa = static_cast<lv_opa_t>(48 + static_cast<int>(factor * 96.0f));
        lv_obj_set_size(breath_cheek_l_, cheek_w, cheek_h);
        lv_obj_set_style_radius(breath_cheek_l_, cheek_h / 2, 0);
        lv_obj_set_pos(breath_cheek_l_, 180 - cheek_off - cheek_w / 2, cheek_cy - cheek_h / 2);
        lv_obj_set_style_bg_opa(breath_cheek_l_, cheek_opa, 0);
        lv_obj_set_size(breath_cheek_r_, cheek_w, cheek_h);
        lv_obj_set_style_radius(breath_cheek_r_, cheek_h / 2, 0);
        lv_obj_set_pos(breath_cheek_r_, 180 + cheek_off - cheek_w / 2, cheek_cy - cheek_h / 2);
        lv_obj_set_style_bg_opa(breath_cheek_r_, cheek_opa, 0);

        // Changements de styles uniquement lors des transitions de phase (ultra fluide 25 FPS !)
        if (phase != breath_last_phase_) {
            breath_last_phase_ = phase;
            lv_obj_set_style_border_color(breath_ring_, lv_color_hex(aura_col), 0);
            lv_obj_set_style_bg_color(breath_halo_, lv_color_hex(phase == 1 ? 0x0D4E3B : 0x0C3C4A), 0);
            lv_obj_set_style_arc_color(breath_outer_arc_, lv_color_hex(phase == 1 ? 0x34D399 : 0x38BDF8), LV_PART_INDICATOR);
            lv_obj_set_style_text_color(breath_phase_label_, lv_color_hex(aura_col), 0);

            lv_obj_add_flag(breath_eye_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(breath_eye_r_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(breath_hold_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(breath_hold_r_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(breath_exhale_l_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(breath_exhale_r_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(breath_mouth_o_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(breath_mouth_hold_, LV_OBJ_FLAG_HIDDEN);
            for (int i = 0; i < 6; ++i) lv_obj_add_flag(breath_bubbles_[i], LV_OBJ_FLAG_HIDDEN);

            if (phase == 0) {
                lv_obj_remove_flag(breath_eye_l_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_remove_flag(breath_eye_r_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_remove_flag(breath_mouth_o_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_set_style_bg_color(breath_mouth_o_, lv_color_hex(0x38BDF8), 0);
                for (int i = 0; i < 6; ++i) {
                    lv_obj_set_style_bg_color(breath_bubbles_[i], lv_color_hex(0x7DD3FC), 0);
                    lv_obj_set_style_border_width(breath_bubbles_[i], 0, 0);
                    lv_obj_remove_flag(breath_bubbles_[i], LV_OBJ_FLAG_HIDDEN);
                }
            } else if (phase == 1) {
                lv_obj_remove_flag(breath_hold_l_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_remove_flag(breath_hold_r_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_remove_flag(breath_mouth_hold_, LV_OBJ_FLAG_HIDDEN);
            } else {
                lv_obj_remove_flag(breath_exhale_l_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_remove_flag(breath_exhale_r_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_remove_flag(breath_mouth_o_, LV_OBJ_FLAG_HIDDEN);
                lv_obj_set_style_bg_color(breath_mouth_o_, lv_color_hex(0x34D399), 0);
                for (int i = 0; i < 4; ++i) {
                    lv_obj_set_style_bg_opa(breath_bubbles_[i], LV_OPA_TRANSP, 0);
                    lv_obj_set_style_border_width(breath_bubbles_[i], 2, 0);
                    lv_obj_set_style_border_color(breath_bubbles_[i], lv_color_hex(0x6EE7B7), 0);
                    lv_obj_remove_flag(breath_bubbles_[i], LV_OBJ_FLAG_HIDDEN);
                }
            }
            breath_last_rem_s_ = -1; // Force le rafraîchissement du label phase + secondes
        }

        // Positionne yeux + bouche + bulles d'air selon la phase active
        if (phase == 0) {
            int ew = static_cast<int>((52.0f + factor * 8.0f) * face_scale);
            int eh = static_cast<int>((24.0f + factor * 54.0f) * face_scale);
            int look_up = -static_cast<int>(factor * 6.0f);
            lv_obj_set_size(breath_eye_l_, ew, eh);
            lv_obj_set_style_radius(breath_eye_l_, std::min(ew, eh) / 2, 0);
            lv_obj_set_pos(breath_eye_l_, 180 - eye_off - ew / 2, eye_cy + look_up - eh / 2);
            lv_obj_set_size(breath_eye_r_, ew, eh);
            lv_obj_set_style_radius(breath_eye_r_, std::min(ew, eh) / 2, 0);
            lv_obj_set_pos(breath_eye_r_, 180 + eye_off - ew / 2, eye_cy + look_up - eh / 2);

            int md = static_cast<int>((11.0f + factor * 13.0f) * face_scale);
            lv_obj_set_size(breath_mouth_o_, md, md);
            lv_obj_set_style_radius(breath_mouth_o_, md / 2, 0);
            lv_obj_set_pos(breath_mouth_o_, 180 - md / 2, mouth_cy - md / 2);

            // 6 petites bulles d'air lumineuses aspirées vers la bouche
            for (int i = 0; i < 6; ++i) {
                float p = std::fmod(phase_progress * 1.4f + static_cast<float>(i) / 6.0f, 1.0f);
                float dist = (1.0f - p) * 58.0f + 12.0f;
                float ang = kPi * 0.18f + (static_cast<float>(i) / 5.0f) * (kPi * 0.64f);
                float sign = (i % 2 == 0) ? 1.0f : -1.0f;
                int px = 180 + static_cast<int>(std::cos(ang) * dist * sign * 0.85f);
                int py = mouth_cy + static_cast<int>(std::sin(ang) * dist * 0.72f);
                int bd = std::max(5, static_cast<int>((2.5f + (1.0f - p) * 3.5f) * 2.0f));
                lv_opa_t bopa = static_cast<lv_opa_t>(std::max(10.0f, std::sin(p * kPi) * 215.0f));
                lv_obj_set_size(breath_bubbles_[i], bd, bd);
                lv_obj_set_style_radius(breath_bubbles_[i], bd / 2, 0);
                lv_obj_set_pos(breath_bubbles_[i], px - bd / 2, py - bd / 2);
                lv_obj_set_style_bg_opa(breath_bubbles_[i], bopa, 0);
            }
        } else if (phase == 1) {
            lv_obj_set_pos(breath_hold_l_, 180 - eye_off - 32, eye_cy - 24);
            lv_obj_set_pos(breath_hold_r_, 180 + eye_off - 32, eye_cy - 24);
            lv_obj_set_pos(breath_mouth_hold_, 180 - 14, mouth_cy - 18);
        } else {
            int relax_drop = static_cast<int>(phase_progress * 5.0f);
            lv_obj_set_pos(breath_exhale_l_, 180 - eye_off - 30, eye_cy - 34 + relax_drop);
            lv_obj_set_pos(breath_exhale_r_, 180 + eye_off - 30, eye_cy - 34 + relax_drop);

            int md = std::max(10, static_cast<int>((16.0f - phase_progress * 4.5f) * face_scale));
            lv_obj_set_size(breath_mouth_o_, md, md);
            lv_obj_set_style_radius(breath_mouth_o_, md / 2, 0);
            lv_obj_set_pos(breath_mouth_o_, 180 - md / 2, mouth_cy - md / 2);

            // 4 anneaux d'air qui s'éloignent doucement pendant l'expiration
            for (int i = 0; i < 4; ++i) {
                float p = std::fmod(phase_progress * 1.35f + static_cast<float>(i) / 4.0f, 1.0f);
                int px = 180 + static_cast<int>((static_cast<float>(i) - 1.5f) * 16.0f * p);
                int py = mouth_cy + 14 + static_cast<int>(p * 52.0f);
                int bd = static_cast<int>((4.0f + p * 8.5f) * 2.0f);
                lv_opa_t bopa = static_cast<lv_opa_t>(std::max(10.0f, (1.0f - p) * 180.0f));
                lv_obj_set_size(breath_bubbles_[i], bd, bd);
                lv_obj_set_style_radius(breath_bubbles_[i], bd / 2, 0);
                lv_obj_set_pos(breath_bubbles_[i], px - bd / 2, py - bd / 2);
                lv_obj_set_style_border_opa(breath_bubbles_[i], bopa, 0);
            }
        }

        if (rem_s != breath_last_rem_s_) {
            breath_last_rem_s_ = rem_s;
            static const char* kPhaseNames[3] = {"INSPIRE", "RETIENS", "EXPIRE"};
            char buf[32];
            std::snprintf(buf, sizeof(buf), "%s  •  %ds", kPhaseNames[phase], rem_s);
            lv_label_set_text(breath_phase_label_, buf);
        }
    }

    // =========================================================================
    // GESTION TACTILE FLUIDE (66 HZ — TAP, SWIPE BAS, SWIPE GAUCHE/DROITE)
    // =========================================================================
    // Bornes sûres de sensibilité tactile (1 = Douce, 2 = Normale, 3 = Haute)
    int GetSwipeThresholdPx() const { return touch_sensitivity_ == 3 ? 22 : (touch_sensitivity_ == 1 ? 52 : 36); }
    int GetTapTolerancePx() const { return touch_sensitivity_ == 3 ? 38 : (touch_sensitivity_ == 1 ? 26 : 32); }
    uint32_t GetLongPressMs() const { return touch_sensitivity_ == 3 ? 450 : (touch_sensitivity_ == 1 ? 800 : 600); }
    uint32_t GetTapDebounceMs() const { return touch_sensitivity_ == 3 ? 80 : (touch_sensitivity_ == 1 ? 220 : 140); }

    void HandleFaceTouchEvent(lv_event_t* e) {
        lv_event_code_t code = lv_event_get_code(e);
        if (code == LV_EVENT_PRESSED) {
            if (sleeping_) {
                woke_on_this_press_ = true;
                press_active_ = false;
                WakeFromAutoSleep();
                return;
            }
            woke_on_this_press_ = false;
            last_user_interaction_ms_ = NowMs();
            ApplyBrightnessToHardware(false);
            lv_indev_t* indev = lv_indev_active();
            if (indev) lv_indev_get_point(indev, &press_pt_);
            press_ms_ = lv_tick_get();
            press_active_ = true;
        } else if (code == LV_EVENT_RELEASED) {
            if (woke_on_this_press_) {
                woke_on_this_press_ = false;
                return;
            }
            if (!press_active_) return;
            press_active_ = false;
            uint32_t now_ms = lv_tick_get();
            if (now_ms - last_tap_handled_ms_ < GetTapDebounceMs()) return;
            last_tap_handled_ms_ = now_ms;

            lv_point_t end_pt = press_pt_;
            lv_indev_t* indev = lv_indev_active();
            if (indev) lv_indev_get_point(indev, &end_pt);

            int dx = end_pt.x - press_pt_.x;
            int dy = end_pt.y - press_pt_.y;
            uint32_t held_ms = now_ms - press_ms_;
            int swipe_px = GetSwipeThresholdPx();
            int tap_px = GetTapTolerancePx();

            if (overlay_ == ActiveOverlay::Shop) {
                if (std::abs(dx) > swipe_px && std::abs(dx) > std::abs(dy)) {
                    StepShopPreview(dx < 0 ? 1 : -1);
                }
                return;
            }
            if (overlay_ != ActiveOverlay::None) return;

            // Swipe vers le bas OU appui long calibré -> ouvre le Menu WatchOS
            if ((dy > swipe_px && std::abs(dy) > std::abs(dx)) || (held_ms >= GetLongPressMs() && std::abs(dx) < tap_px && std::abs(dy) < tap_px)) {
                OpenMenuOverlay();
                return;
            }

            // Swipe du bas vers le haut -> affiche le bouton rouge Stop à la demande pendant 5 s !
            if (dy < -swipe_px && std::abs(dy) > std::abs(dx)) {
                if (discussion_active_) {
                    stop_btn_visible_until_ms_ = now_ms + 5000;
                    UpdateStopButtonVisibility();
                } else {
                    ShowSystemNotice("Aucune discussion active", 1800);
                }
                return;
            }

            // Tap court sur le visage
            if (std::abs(dx) < tap_px && std::abs(dy) < tap_px) {
                if (discussion_active_) {
                    if (Application::GetInstance().GetDeviceState() == kDeviceStateListening) {
                        countdown_end_ms_ = 0;
                        thinking_guard_until_ms_ = now_ms + 15000;
                        emotion_ = Emotion::Thinking;
                        ApplyEmotionVisuals();
                        ApplySkinVisuals();
                        ScheduleStopChat(false);
                    } else {
                        ScheduleStartChat();
                    }
                } else {
                    // En veille silencieuse : informe simplement comment parler ou ouvrir le menu (sans freeze)
                    char hint[84];
                    std::snprintf(hint, sizeof(hint), "Dites \"Bonjour %s\" ou\n\"C'est parti mon ami\"  •  Glissez bas : Menu", companion_name_.c_str());
                    ShowSystemNotice(hint, 2800);
                    ScheduleStartChat();
                }
            }
        }
    }

    void HandleMenuSwipeEvent(lv_event_t* e) {
        lv_event_code_t code = lv_event_get_code(e);
        if (code == LV_EVENT_PRESSED) {
            last_user_interaction_ms_ = NowMs();
            lv_indev_t* indev = lv_indev_active();
            if (indev) lv_indev_get_point(indev, &press_pt_);
            swipe_consumed_ = false;
            last_overlay_activity_ms_ = lv_tick_get();
        } else if (code == LV_EVENT_RELEASED) {
            lv_point_t end_pt = press_pt_;
            lv_indev_t* indev = lv_indev_active();
            if (indev) lv_indev_get_point(indev, &end_pt);
            int dx = end_pt.x - press_pt_.x;
            int dy = end_pt.y - press_pt_.y;
            int swipe_px = GetSwipeThresholdPx();
            if (std::abs(dx) > swipe_px && std::abs(dx) > std::abs(dy)) {
                swipe_consumed_ = true;
                SwitchMenuPage((menu_page_ + (dx < 0 ? 1 : 2)) % 3);
            } else if (dy < -(swipe_px + 8) && std::abs(dy) > std::abs(dx)) {
                swipe_consumed_ = true;
                CloseOverlay();
            }
        }
    }

    // =========================================================================
    // NAVIGATION ENTRE LES OVERLAYS WATCHOS & GESTION DISCUSSION / PARAMÈTRES
    // =========================================================================
    void ApplyVolumeToHardware(int vol) {
        int clamped = std::max(10, std::min(100, vol));
        auto* codec = Board::GetInstance().GetAudioCodec();
        if (codec) codec->SetOutputVolume(clamped);
    }

    // Helpers asynchrones anti-freeze : n'appelle JAMAIS Application::SendMcpMessage / ToggleChatState / StopListening
    // directement depuis un callback LVGL (évite tout deadlock mutex LVGL <-> Application) !
    void ScheduleMcp(std::string json) {
        Application::GetInstance().Schedule([json = std::move(json)]() {
            Application::GetInstance().SendMcpMessage(json);
        });
    }

    void ScheduleStartChat() {
        Application::GetInstance().Schedule([]() {
            auto& app = Application::GetInstance();
            if (app.GetDeviceState() == kDeviceStateIdle) {
                app.ToggleChatState();
            }
        });
    }

    void ScheduleStopChat(bool abort_speaking) {
        int restore_vol = volume_;
        Application::GetInstance().Schedule([abort_speaking, restore_vol]() {
            auto& app = Application::GetInstance();
            auto* codec = Board::GetInstance().GetAudioCodec();
            if (abort_speaking) {
                // Arrêt NET immédiat (< 10 ms) : coupe le haut-parleur + vide la file audio Opus/PCM + stoppe TTS serveur !
                if (codec) codec->EnableOutput(false);
                app.AbortSpeaking(kAbortReasonNone);
                app.GetAudioService().ResetDecoder();
                app.SetDeviceState(kDeviceStateIdle);
                if (codec) {
                    codec->SetOutputVolume(restore_vol);
                    codec->EnableOutput(true);
                }
            } else if (app.GetDeviceState() == kDeviceStateListening) {
                app.StopListening();
            }
        });
    }

    void EnterAutoSleep() {
        if (sleeping_) return;
        if (discussion_active_) {
            StopDiscussionSession();
        } else {
            wake_listen_pending_ = false;
            wake_listen_until_ms_ = 0;
            ScheduleStopChat(true);
        }
        CloseOverlay();
        HideSystemNotice();
        sleeping_ = true;
        screen_hw_off_ = false;
        sleep_entered_ms_ = NowMs();
        if (sleep_cover_) {
            lv_obj_remove_flag(sleep_cover_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_move_foreground(sleep_cover_);
        }
        // Étape 1 (8 s) : affiche l'écran "Veille automatique" (yeux fermés ︶ ︶) à 12 %,
        // puis Étape 2 (OnAnimationTick) coupe 100 % rétroéclairage PWM + panneau ST77916 !
        auto* bl = Board::GetInstance().GetBacklight();
        if (bl) bl->SetBrightness(12);
        last_applied_brightness_ = 12;
        if (anim_timer_) lv_timer_set_period(anim_timer_, 250);
    }

    void WakeFromAutoSleep() {
        if (!sleeping_) return;
        sleeping_ = false;
        screen_hw_off_ = false;
        last_user_interaction_ms_ = NowMs();
        passive_wake_resume_at_ms_ = lv_tick_get() + 1200;
        if (sleep_cover_) lv_obj_add_flag(sleep_cover_, LV_OBJ_FLAG_HIDDEN);
        if (lcd_panel_) esp_lcd_panel_disp_on_off(lcd_panel_, true);
        if (anim_timer_) lv_timer_set_period(anim_timer_, 40);
        last_applied_brightness_ = -1;
        ApplyBrightnessToHardware(false);
        ApplyEmotionVisuals();
        ApplySkinVisuals();
        UpdateStopButtonVisibility();
    }

    void ApplyBrightnessToHardware(bool idle_dim) {
        if (sleeping_) return;
        auto* bl = Board::GetInstance().GetBacklight();
        if (!bl) return;
        // Si l'utilisateur a volontairement éteint l'écran avec le bouton PWR (0%), ne jamais le rallumer seul !
        if (bl->brightness() == 0 && last_applied_brightness_ > 0) return;

        int target = std::max(15, std::min(100, brightness_));
        if (auto_brightness_) {
            // Courbe circadienne adaptative selon l'heure locale synchronisée (Paris)
            float factor = 1.0f;
            if (synced_epoch_s_ > 1700000000LL) {
                uint32_t elapsed_s = (lv_tick_get() - synced_tick_ms_) / 1000;
                time_t local_t = static_cast<time_t>(synced_epoch_s_ + static_cast<int64_t>(tz_offset_min_) * 60 + elapsed_s);
                struct tm tm_buf{};
                gmtime_r(&local_t, &tm_buf);
                int h = tm_buf.tm_hour;
                if (h >= 22 || h < 7) factor = 0.35f;
                else if (h >= 20) factor = 0.65f;
                else if (h == 7) factor = 0.72f;
            }
            if (idle_dim) factor *= 0.50f;
            target = std::max(15, std::min(100, static_cast<int>(target * factor)));
        }
        if (target != last_applied_brightness_) {
            last_applied_brightness_ = target;
            bl->SetBrightness(static_cast<uint8_t>(target));
        }
    }

    void UpdateStopButtonVisibility() {
        if (!stop_discussion_btn_) return;
        uint32_t now_ms = lv_tick_get();
        bool show = discussion_active_ && overlay_ == ActiveOverlay::None &&
                    stop_btn_visible_until_ms_ > 0 && now_ms < stop_btn_visible_until_ms_;
        if (show) {
            lv_obj_remove_flag(stop_discussion_btn_, LV_OBJ_FLAG_HIDDEN);
        } else {
            lv_obj_add_flag(stop_discussion_btn_, LV_OBJ_FLAG_HIDDEN);
        }
    }

    void StartDiscussionSession(const char* mode) {
        active_mode_ = mode;
        strict_mode_ = false;
        discussion_active_ = true;
        stop_btn_visible_until_ms_ = 0;
        wake_listen_pending_ = false;
        wake_listen_until_ms_ = 0;
        last_user_interaction_ms_ = NowMs();
        emotion_ = (std::strcmp(mode, "histoire") == 0 || std::strcmp(mode, "langue") == 0) ? Emotion::Happy : Emotion::Idle;
        TriggerServerAction("start_discussion", "mode", mode);
        CloseOverlay();
        ScheduleStartChat();
    }

    void StopDiscussionSession() {
        discussion_active_ = false;
        stop_btn_visible_until_ms_ = 0;
        wake_listen_pending_ = false;
        wake_listen_until_ms_ = 0;
        passive_wake_resume_at_ms_ = lv_tick_get() + 6500;
        strict_mode_ = false;
        countdown_end_ms_ = 0;
        thinking_guard_until_ms_ = 0;
        emotion_ = Emotion::Idle;
        ScheduleStopChat(true);
        TriggerServerAction("stop_discussion", nullptr, nullptr);
        ApplyEmotionVisuals();
        ApplySkinVisuals();
        UpdateStopButtonVisibility();
    }

    void HideAllOverlays() {
        lv_obj_add_flag(menu_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(xp_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(shop_bar_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(courses_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(breath_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(settings_root_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(kb_root_, LV_OBJ_FLAG_HIDDEN);
    }

    void CloseOverlay() {
        HideAllOverlays();
        overlay_ = ActiveOverlay::None;
        ApplyEmotionVisuals();
        ApplySkinVisuals();
        UpdateStopButtonVisibility();
    }

    void OpenMenuOverlay() {
        HideAllOverlays();
        overlay_ = ActiveOverlay::Menu;
        last_overlay_activity_ms_ = lv_tick_get();
        UpdateStopButtonVisibility();
        UpdateMenuStatusBar();
        UpdateActiveTileHighlights();
        SwitchMenuPage(0);
        lv_obj_remove_flag(menu_root_, LV_OBJ_FLAG_HIDDEN);
    }

    void SwitchMenuPage(int page) {
        menu_page_ = (page >= 0 && page <= 2) ? page : 0;
        last_overlay_activity_ms_ = lv_tick_get();
        lv_obj_add_flag(menu_page_0_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(menu_page_1_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(menu_page_2_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_set_style_bg_color(menu_dot_0_, lv_color_hex(menu_page_ == 0 ? 0xFFFFFF : 0x48484A), 0);
        lv_obj_set_style_bg_color(menu_dot_1_, lv_color_hex(menu_page_ == 1 ? 0xFFFFFF : 0x48484A), 0);
        lv_obj_set_style_bg_color(menu_dot_2_, lv_color_hex(menu_page_ == 2 ? 0xFFFFFF : 0x48484A), 0);
        if (menu_page_ == 0) lv_obj_remove_flag(menu_page_0_, LV_OBJ_FLAG_HIDDEN);
        else if (menu_page_ == 1) lv_obj_remove_flag(menu_page_1_, LV_OBJ_FLAG_HIDDEN);
        else lv_obj_remove_flag(menu_page_2_, LV_OBJ_FLAG_HIDDEN);
    }

    static bool IsRemoteVersionNewer(const std::string& cur, const std::string& rem) {
        if (rem.empty()) return false;
        int c[3] = {0, 0, 0}, r[3] = {0, 0, 0};
        std::sscanf(cur.c_str(), "%d.%d.%d", &c[0], &c[1], &c[2]);
        std::sscanf(rem.c_str(), "%d.%d.%d", &r[0], &r[1], &r[2]);
        for (int i = 0; i < 3; ++i) {
            if (r[i] != c[i]) return r[i] > c[i];
        }
        return false;
    }

    void OpenSettingsOverlay() {
        HideAllOverlays();
        overlay_ = ActiveOverlay::Settings;
        last_overlay_activity_ms_ = lv_tick_get();
        UpdateStopButtonVisibility();
        SwitchSettingsPage(0);
        TriggerServerAction("check_ota", nullptr, nullptr);
        RefreshSettingsUi();
        lv_obj_remove_flag(settings_root_, LV_OBJ_FLAG_HIDDEN);
    }

    void SwitchSettingsPage(int page) {
        settings_page_ = (page >= 0 && page <= 2) ? page : 0;
        last_overlay_activity_ms_ = lv_tick_get();
        char hdr[32];
        std::snprintf(hdr, sizeof(hdr), "PARAMETRES  %d/3", settings_page_ + 1);
        lv_label_set_text(settings_header_label_, hdr);
        lv_obj_add_flag(settings_page_0_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(settings_page_1_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(settings_page_2_, LV_OBJ_FLAG_HIDDEN);
        if (settings_page_ == 0) lv_obj_remove_flag(settings_page_0_, LV_OBJ_FLAG_HIDDEN);
        else if (settings_page_ == 1) lv_obj_remove_flag(settings_page_1_, LV_OBJ_FLAG_HIDDEN);
        else lv_obj_remove_flag(settings_page_2_, LV_OBJ_FLAG_HIDDEN);
        RefreshSettingsUi();
    }

    void OpenNameKeyboard() {
        HideAllOverlays();
        overlay_ = ActiveOverlay::NameKeyboard;
        lv_textarea_set_text(kb_textarea_, companion_name_.c_str());
        kb_upper_ = companion_name_.empty();
        ApplyAzertyMap();
        lv_obj_remove_flag(kb_root_, LV_OBJ_FLAG_HIDDEN);
    }

    void SaveKeyboardName() {
        const char* txt = lv_textarea_get_text(kb_textarea_);
        std::string clean;
        if (txt) {
            for (size_t i = 0; txt[i] && clean.size() < 24; ++i) {
                char c = txt[i];
                if (c != '"' && c != '\\' && c != '{' && c != '}' && c >= 32) clean.push_back(c);
            }
        }
        if (!clean.empty()) {
            companion_name_ = clean;
            TriggerServerAction("set_companion_name", "name", companion_name_.c_str());
        }
        OpenSettingsOverlay();
    }

    void AdjustBrightness(int delta) {
        last_overlay_activity_ms_ = lv_tick_get();
        last_user_interaction_ms_ = NowMs();
        brightness_ = std::max(15, std::min(100, brightness_ + delta));
        ApplyBrightnessToHardware(false);
        char json[96];
        std::snprintf(json, sizeof(json), "{\"peluche_action\":\"set_brightness\",\"brightness\":%d}", brightness_);
        ScheduleMcp(std::string(json));
        RefreshSettingsUi();
    }

    void ToggleAutoBrightness() {
        last_overlay_activity_ms_ = lv_tick_get();
        last_user_interaction_ms_ = NowMs();
        auto_brightness_ = !auto_brightness_;
        ApplyBrightnessToHardware(false);
        char json[96];
        std::snprintf(json, sizeof(json), "{\"peluche_action\":\"set_auto_brightness\",\"auto_brightness\":%s}",
                      auto_brightness_ ? "true" : "false");
        ScheduleMcp(std::string(json));
        RefreshSettingsUi();
    }

    void CycleTouchSensitivity() {
        last_overlay_activity_ms_ = lv_tick_get();
        last_user_interaction_ms_ = NowMs();
        touch_sensitivity_ = (touch_sensitivity_ % 3) + 1;
        char json[96];
        std::snprintf(json, sizeof(json), "{\"peluche_action\":\"set_touch_sensitivity\",\"touch_sensitivity\":%d}", touch_sensitivity_);
        ScheduleMcp(std::string(json));
        RefreshSettingsUi();
    }

    void CycleLanguage(int delta) {
        last_overlay_activity_ms_ = lv_tick_get();
        static const char* kLangCodes[6] = {"fr", "en", "ar", "es", "de", "it"};
        int idx = 0;
        for (int i = 0; i < 6; ++i) {
            if (language_code_ == kLangCodes[i]) { idx = i; break; }
        }
        idx = (idx + delta + 6) % 6;
        language_code_ = kLangCodes[idx];
        TriggerServerAction("set_language", "language", language_code_.c_str());
        RefreshSettingsUi();
    }

    static const char* GetLanguageLabel(const std::string& code) {
        if (code == "en") return "English";
        if (code == "ar") return "Arabe";
        if (code == "es") return "Espanol";
        if (code == "de") return "Deutsch";
        if (code == "it") return "Italiano";
        return "Francais";
    }

    void SetAutoSleepMinutes(int mins) {
        last_overlay_activity_ms_ = lv_tick_get();
        last_user_interaction_ms_ = NowMs();
        auto_sleep_min_ = std::max(0, std::min(60, mins));
        char json[96];
        std::snprintf(json, sizeof(json), "{\"peluche_action\":\"set_auto_sleep\",\"auto_sleep_min\":%d}", auto_sleep_min_);
        ScheduleMcp(std::string(json));
        RefreshSettingsUi();
    }

    void AdjustVolume(int delta) {
        last_overlay_activity_ms_ = lv_tick_get();
        last_user_interaction_ms_ = NowMs();
        volume_ = std::max(10, std::min(100, volume_ + delta));
        ApplyVolumeToHardware(volume_);
        char json[96];
        std::snprintf(json, sizeof(json), "{\"peluche_action\":\"set_volume\",\"volume\":%d}", volume_);
        ScheduleMcp(std::string(json));
        RefreshSettingsUi();
    }

    void CycleCompanionName(int delta) {
        last_overlay_activity_ms_ = lv_tick_get();
        static const char* kPresets[8] = {"Peluche", "Lumi", "Nova", "Kibo", "Pixel", "Tomo", "Milo", "Sora"};
        int idx = 0;
        for (int i = 0; i < 8; ++i) {
            if (companion_name_ == kPresets[i]) { idx = i; break; }
        }
        idx = (idx + delta + 8) % 8;
        companion_name_ = kPresets[idx];
        TriggerServerAction("set_companion_name", "name", companion_name_.c_str());
        RefreshSettingsUi();
    }

    void RefreshSettingsUi() {
        if (!settings_vol_label_) return;
        char buf[64];
        std::snprintf(buf, sizeof(buf), "Volume : %d%%", volume_);
        lv_label_set_text(settings_vol_label_, buf);
        lv_obj_set_width(settings_vol_fill_, std::max(8, (124 * volume_) / 100));
        lv_label_set_text(settings_name_label_, companion_name_.c_str());

        std::snprintf(buf, sizeof(buf), "Lumiere : %d%%", brightness_);
        lv_label_set_text(settings_bri_label_, buf);
        lv_obj_set_width(settings_bri_fill_, std::max(8, (128 * brightness_) / 100));
        lv_obj_set_style_bg_color(settings_auto_bri_btn_, lv_color_hex(auto_brightness_ ? 0x30D158 : 0x3A3A3C), 0);
        lv_label_set_text(settings_auto_bri_lbl_, auto_brightness_ ? "Auto: ON" : "Auto: OFF");

        const char* t_lbl = touch_sensitivity_ == 3 ? "Haute" : (touch_sensitivity_ == 1 ? "Douce" : "Normale");
        lv_label_set_text(settings_touch_lbl_, t_lbl);
        lv_label_set_text(settings_lang_label_, GetLanguageLabel(language_code_));

        lv_label_set_text(settings_wifi_label_, wifi_connected_ ? "Wi-Fi : Connecte" : "Wi-Fi : Hors ligne");
        lv_obj_set_style_text_color(settings_wifi_label_, lv_color_hex(wifi_connected_ ? 0x30D158 : 0xFF453A), 0);

        static const int kSleepVals[4] = {3, 6, 15, 0};
        for (int i = 0; i < 4; ++i) {
            if (!settings_sleep_btns_[i]) continue;
            bool selected = (auto_sleep_min_ == kSleepVals[i]);
            uint32_t bg = selected ? (kSleepVals[i] == 0 ? 0xFF453A : 0x5E5CE6) : 0x2C2C2E;
            lv_obj_set_style_bg_color(settings_sleep_btns_[i], lv_color_hex(bg), 0);
        }

        const esp_app_desc_t* desc = esp_app_get_description();
        std::string cur_ver = (desc && desc->version[0]) ? std::string(desc->version) : "2.6.0";
        bool has_upd = IsRemoteVersionNewer(cur_ver, ota_version_) && !ota_url_.empty();

        if (has_upd) {
            std::snprintf(buf, sizeof(buf), "v%s -> v%s dispo !", cur_ver.c_str(), ota_version_.c_str());
            lv_label_set_text(settings_ver_label_, buf);
            lv_obj_set_style_bg_color(settings_ota_btn_, lv_color_hex(0x30D158), 0);
            std::snprintf(buf, sizeof(buf), "Installer v%s", ota_version_.c_str());
            lv_label_set_text(settings_ota_btn_lbl_, buf);
        } else {
            std::snprintf(buf, sizeof(buf), "Logiciel : v%s (a jour)", cur_ver.c_str());
            lv_label_set_text(settings_ver_label_, buf);
            lv_obj_set_style_bg_color(settings_ota_btn_, lv_color_hex(0x0A84FF), 0);
            lv_label_set_text(settings_ota_btn_lbl_, "Rechercher MAJ");
        }
    }

    void HandleOtaButtonClick() {
        const esp_app_desc_t* desc = esp_app_get_description();
        std::string cur_ver = (desc && desc->version[0]) ? std::string(desc->version) : "2.6.0";
        if (IsRemoteVersionNewer(cur_ver, ota_version_) && !ota_url_.empty()) {
            std::string url = ota_url_;
            std::string ver = ota_version_;
            CloseOverlay();
            ShowSystemNotice("Telechargement MAJ Wi-Fi...", 0);
            Application::GetInstance().Schedule([url, ver]() {
                Application::GetInstance().UpgradeFirmware(url, ver);
            });
        } else {
            lv_label_set_text(settings_ota_btn_lbl_, "Verification...");
            TriggerServerAction("check_ota", nullptr, nullptr);
        }
    }

    void OpenXpOverlay() {
        HideAllOverlays();
        overlay_ = ActiveOverlay::Xp;
        last_overlay_activity_ms_ = lv_tick_get();
        RefreshXpUi();
        lv_obj_remove_flag(xp_root_, LV_OBJ_FLAG_HIDDEN);
    }

    void RefreshXpUi() {
        static const char* kRankTitles[6] = {
            "APPRENTI CURIEUX", "EXPLORATEUR", "DETECTIVE MALIN",
            "CHAMPION", "MAITRE GALACTIQUE", "LEGENDE COSMIQUE"
        };
        static const uint32_t kRankColors[6] = {
            0x0A84FF, 0x30D158, 0xBF5AF2, 0xFFD60A, 0xFF375F, 0xFFD60A
        };
        int idx = std::max(0, std::min(5, level_ - 1));
        uint32_t col = kRankColors[idx];

        lv_label_set_text(xp_rank_label_, kRankTitles[idx]);
        lv_obj_set_style_text_color(xp_rank_label_, lv_color_hex(col), 0);
        lv_obj_set_style_arc_color(xp_arc_, lv_color_hex(col), LV_PART_INDICATOR);

        int prog = xp_ % 50;
        lv_arc_set_value(xp_arc_, prog);

        char buf[48];
        std::snprintf(buf, sizeof(buf), "NIV. %d", level_);
        lv_label_set_text(xp_level_label_, buf);

        std::snprintf(buf, sizeof(buf), "%d XP  •  Serie %d j", xp_, streak_);
        lv_label_set_text(xp_summary_label_, buf);

        std::snprintf(buf, sizeof(buf), "Encore %d XP -> Niv. %d", 50 - prog, level_ + 1);
        lv_label_set_text(xp_next_label_, buf);
    }

    void OpenShopOverlay() {
        HideAllOverlays();
        overlay_ = ActiveOverlay::Shop;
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

        char xinfo[48];
        bool unlocked = (xp_ >= s.required_xp);
        bool eq = (shop_preview_index_ == skin_index_);
        if (unlocked) {
            std::snprintf(xinfo, sizeof(xinfo), "%d XP  •  Debloque", xp_);
            lv_obj_set_style_text_color(shop_xp_info_label_, lv_color_hex(0x30D158), 0);
            lv_obj_set_style_bg_color(shop_equip_btn_, lv_color_hex(eq ? 0x30D158 : 0x0A84FF), 0);
            lv_label_set_text(shop_equip_label_, eq ? "Equipe" : "Equiper");
        } else {
            std::snprintf(xinfo, sizeof(xinfo), "Requis : %d XP (tu as %d XP)", s.required_xp, xp_);
            lv_obj_set_style_text_color(shop_xp_info_label_, lv_color_hex(0xFF9F0A), 0);
            lv_obj_set_style_bg_color(shop_equip_btn_, lv_color_hex(0x3A3A3C), 0);
            char lbuf[32];
            std::snprintf(lbuf, sizeof(lbuf), "Verrouille (%d XP)", s.required_xp);
            lv_label_set_text(shop_equip_label_, lbuf);
        }
        lv_label_set_text(shop_xp_info_label_, xinfo);
        ApplySkinVisuals();
    }

    void ConfirmShopEquip() {
        const auto& s = PELUCHE_SKINS[shop_preview_index_];
        // VERROUILLAGE XP STRICT : impossible d'équiper un accessoire non débloqué !
        if (xp_ < s.required_xp) {
            return;
        }
        skin_index_ = shop_preview_index_;
        TriggerServerAction("set_accessory", "accessory", s.id);
        CloseOverlay();
    }

    void OpenCoursesOverlay() {
        HideAllOverlays();
        overlay_ = ActiveOverlay::Courses;
        last_overlay_activity_ms_ = lv_tick_get();
        viewing_cards_ = false;
        TriggerServerAction("request_courses", nullptr, nullptr);
        RefreshCoursesUi();
        lv_obj_remove_flag(courses_root_, LV_OBJ_FLAG_HIDDEN);
    }

    std::vector<const DeviceCard*> GetFilteredCards() const {
        std::vector<const DeviceCard*> out;
        if (subjects_.empty()) return out;
        const auto& sub = subjects_[subject_idx_ % subjects_.size()];
        for (const auto& c : sub.cards) {
            if (card_filter_ < 0 || c.score == card_filter_) {
                out.push_back(&c);
            }
        }
        return out;
    }

    void StepCourseCarousel(int delta) {
        last_overlay_activity_ms_ = lv_tick_get();
        if (!viewing_cards_) {
            if (!subjects_.empty()) {
                int n = static_cast<int>(subjects_.size());
                subject_idx_ = (subject_idx_ + delta + n) % n;
            }
        } else {
            auto cards = GetFilteredCards();
            if (!cards.empty()) {
                int n = static_cast<int>(cards.size());
                card_idx_ = (card_idx_ + delta + n) % n;
            }
        }
        RefreshCoursesUi();
    }

    void RefreshCoursesUi() {
        if (subjects_.empty()) {
            lv_label_set_text(courses_header_label_, "COURS");
            lv_obj_add_flag(courses_filter_row_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(courses_open_btn_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(courses_launch_row_, LV_OBJ_FLAG_HIDDEN);
            lv_label_set_text(courses_main_title_, "Aucun cours sur ce profil");
            lv_label_set_text(courses_sub_meta_, "Importez un cours sur le web");
            return;
        }
        const auto& sub = subjects_[subject_idx_ % subjects_.size()];
        if (!viewing_cards_) {
            char hdr[40];
            std::snprintf(hdr, sizeof(hdr), "MATIERES  %d/%d", subject_idx_ + 1, static_cast<int>(subjects_.size()));
            lv_label_set_text(courses_header_label_, hdr);
            lv_obj_add_flag(courses_filter_row_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_remove_flag(courses_open_btn_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(courses_launch_row_, LV_OBJ_FLAG_HIDDEN);

            lv_label_set_text(courses_main_title_, sub.title.c_str());
            char meta[48];
            std::snprintf(meta, sizeof(meta), "%d fiches  •  %d/%d maitrisees", sub.total, sub.mastered, sub.total);
            lv_label_set_text(courses_sub_meta_, meta);
        } else {
            lv_label_set_text(courses_header_label_, sub.title.c_str());
            lv_obj_remove_flag(courses_filter_row_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_add_flag(courses_open_btn_, LV_OBJ_FLAG_HIDDEN);

            static const uint32_t kFiltCol[5] = {0x0A84FF, 0x8E8E93, 0xFF453A, 0xFF9F0A, 0x30D158};
            for (int i = 0; i < 5; ++i) {
                bool sel = (i == 0 && card_filter_ < 0) || (i > 0 && card_filter_ == (i - 1));
                lv_obj_set_style_bg_color(courses_filter_btns_[i], lv_color_hex(sel ? kFiltCol[i] : 0x2C2C2E), 0);
            }

            auto cards = GetFilteredCards();
            if (cards.empty()) {
                lv_obj_add_flag(courses_launch_row_, LV_OBJ_FLAG_HIDDEN);
                lv_label_set_text(courses_main_title_, "Aucune fiche dans ce filtre");
                lv_label_set_text(courses_sub_meta_, "Touche Tout ou un autre niveau");
            } else {
                if (card_idx_ >= static_cast<int>(cards.size())) card_idx_ = 0;
                const auto* c = cards[card_idx_];
                lv_obj_remove_flag(courses_launch_row_, LV_OBJ_FLAG_HIDDEN);
                lv_label_set_text(courses_main_title_, c->title.c_str());
                char meta[48];
                std::snprintf(meta, sizeof(meta), "Fiche %d/%d  •  Maitrise %d/3",
                              card_idx_ + 1, static_cast<int>(cards.size()), c->score);
                lv_label_set_text(courses_sub_meta_, meta);
            }
        }
    }

    void LaunchSelectedCard(const char* mode) {
        auto cards = GetFilteredCards();
        if (cards.empty()) return;
        const auto* c = cards[card_idx_ % cards.size()];
        char json[200];
        std::snprintf(json, sizeof(json),
                      "{\"peluche_action\":\"start_node_mode\",\"nodeId\":\"%s\",\"mode\":\"%s\"}",
                      c->id.c_str(), mode);
        ScheduleMcp(std::string(json));
        active_mode_ = mode;
        strict_mode_ = (std::strcmp(mode, "challenge") == 0);
        discussion_active_ = true;
        last_user_interaction_ms_ = NowMs();
        emotion_ = strict_mode_ ? Emotion::Serious : Emotion::Happy;
        CloseOverlay();
        ScheduleStartChat();
    }

    void OpenBreathingOverlay() {
        HideAllOverlays();
        overlay_ = ActiveOverlay::Breathing;
        breathing_start_ms_ = NowMs();
        last_user_interaction_ms_ = breathing_start_ms_;
        breath_last_phase_ = -1;
        breath_last_rem_s_ = -1;
        TriggerServerAction("toggle_pause", nullptr, nullptr);
        lv_obj_remove_flag(breath_root_, LV_OBJ_FLAG_HIDDEN);
        AnimateBreathing(breathing_start_ms_);
    }

    void TriggerServerAction(const char* action, const char* key, const char* value) {
        char json[160];
        if (key && value) {
            std::snprintf(json, sizeof(json), "{\"peluche_action\":\"%s\",\"%s\":\"%s\"}", action, key, value);
        } else {
            std::snprintf(json, sizeof(json), "{\"peluche_action\":\"%s\"}", action);
        }
        ScheduleMcp(std::string(json));
    }
};
