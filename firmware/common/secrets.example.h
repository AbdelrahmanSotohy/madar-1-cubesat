// MADAR-1 secrets template.
// Copy this file to secrets.h in the same folder and fill in your own values.
// secrets.h is listed in .gitignore and must never be committed.
// See "Generating your own keys" in the README.
#pragma once

// ---- Link security (satellite <-> ground station) ----
// AES-128 key for encrypted commands (16 bytes) and HMAC-SHA256 key for signed telemetry (16 bytes).
// Use the SAME secrets.h for the satellite and the ground station.
#define MADAR_AES_KEY  { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, \
                         0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00 }
#define MADAR_HMAC_KEY { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, \
                         0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00 }

// ---- ESP-NOW peer MAC addresses ----
// Each board prints its own MAC on the serial monitor at boot (or use firmware/tests/pio, env espnow_camera_test).
// The camera uses its access-point (hotspot) MAC.
#define MAC_MAIN_ESP32  { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00 }
#define MAC_GROUND_C3   { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00 }
#define MAC_CAMERA      { 0x00, 0x00, 0x00, 0x00, 0x00, 0x00 }

// ---- Camera Wi-Fi ----
// The camera makes its own hotspot when CAM_WIFI_SSID is empty. Password: at least 8 characters.
#define CAM_AP_NAME     "MADAR-CAM"
#define CAM_AP_PASS     "change-me-please"
// Optional: join an existing network instead (leave empty to use the hotspot)
#define CAM_WIFI_SSID   ""
#define CAM_WIFI_PASS   ""
#define CAM_UNI_USER    ""      // only for WPA2-Enterprise networks
#define CAM_UNI_PASS    ""
// Optional: dashboard URL for direct photo uploads over Wi-Fi, and its INGEST_KEY
#define CAM_SERVER_URL  ""
#define CAM_INGEST_KEY  ""
