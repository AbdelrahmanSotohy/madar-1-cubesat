// MADAR-1 test: main ESP32 -> camera over ESP-NOW (no wires)
// Prints this board's MAC, sends PING to the camera every 5 s, and CAP when you type it.
#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include "esp_mac.h"
#include "esp_idf_version.h"
#include "secrets.h"   // copy firmware/common/secrets.example.h to secrets.h

#define WIFI_CH 1
uint8_t CAMERA_MAC[6] = MAC_CAMERA;   // camera hotspot MAC, from secrets.h

volatile int sendState = 0;           // 0 waiting, 1 delivered, 2 failed
volatile bool gotReply = false;
char replyBuf[100];
String usbLine;
uint32_t lastPing = 0, nCap = 0, sent = 0, delivered = 0;

#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 5, 0)
void onSent(const wifi_tx_info_t*, esp_now_send_status_t st) { sendState = st == ESP_NOW_SEND_SUCCESS ? 1 : 2; }
#else
void onSent(const uint8_t*, esp_now_send_status_t st) { sendState = st == ESP_NOW_SEND_SUCCESS ? 1 : 2; }
#endif

void onData(const uint8_t* mac, const uint8_t* data, int len) {
  if (memcmp(mac, CAMERA_MAC, 6) != 0 || gotReply) return;
  len = min(len, (int)sizeof replyBuf - 1);
  memcpy(replyBuf, data, len); replyBuf[len] = 0;
  gotReply = true;
}
#if ESP_ARDUINO_VERSION_MAJOR >= 3
void onRecv(const esp_now_recv_info_t* info, const uint8_t* data, int len) { onData(info->src_addr, data, len); }
#else
void onRecv(const uint8_t* mac, const uint8_t* data, int len) { onData(mac, data, len); }
#endif

void sendToCamera(const String& msg) {
  sendState = 0; sent++;
  uint32_t t0 = millis();
  esp_err_t e = esp_now_send(CAMERA_MAC, (const uint8_t*)msg.c_str(), msg.length());
  while (e == ESP_OK && sendState == 0 && millis() - t0 < 100) delay(1);
  bool ok = e == ESP_OK && sendState == 1;
  if (ok) delivered++;
  Serial.printf("-> camera: %-12s %s  (%lu/%lu delivered)\n", msg.c_str(), ok ? "DELIVERED" : "NOT DELIVERED (camera off / wrong channel?)",
                (unsigned long)delivered, (unsigned long)sent);
}

void setup() {
  Serial.begin(115200);
  delay(800);
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_promiscuous(true);
  esp_wifi_set_channel(WIFI_CH, WIFI_SECOND_CHAN_NONE);
  esp_wifi_set_promiscuous(false);

  uint8_t mac[6]; esp_read_mac(mac, ESP_MAC_WIFI_STA);
  Serial.println("\n===== MADAR-1 main ESP32 -> camera ESP-NOW test =====");
  Serial.printf("This board's MAC: %02X:%02X:%02X:%02X:%02X:%02X   code: {0x%02X,0x%02X,0x%02X,0x%02X,0x%02X,0x%02X}\n",
                mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);

  bool ok = esp_now_init() == ESP_OK;
  if (ok) {
    esp_now_register_send_cb(onSent);
    esp_now_register_recv_cb(onRecv);
    esp_now_peer_info_t p = {};
    memcpy(p.peer_addr, CAMERA_MAC, 6);
    p.channel = WIFI_CH; p.ifidx = WIFI_IF_STA; p.encrypt = false;
    ok = esp_now_add_peer(&p) == ESP_OK;
  }
  Serial.printf("ESP-NOW %s on channel %d. Sending PING every 5 s. Type CAP to take a photo.\n", ok ? "ready" : "FAILED", WIFI_CH);
}

void loop() {
  if (millis() - lastPing > 5000) { lastPing = millis(); sendToCamera("PING"); }
  if (gotReply) { Serial.printf("<- camera: %s\n", replyBuf); gotReply = false; }
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      usbLine.trim(); usbLine.toUpperCase();
      if (usbLine == "CAP") { char id[12]; snprintf(id, sizeof id, "T%04lu", (unsigned long)++nCap); sendToCamera("CAP," + String(id)); }
      else if (usbLine.length()) sendToCamera(usbLine);
      usbLine = "";
    } else if (usbLine.length() < 60) usbLine += c;
  }
  delay(5);
}
