// MADAR-1 LoRa node (ESP32-C3 SuperMini + SX1278 Ra-02)
// Ground-station gateway: every packet received is printed as one JSON line for the dashboard.
// "CMD,..." lines from USB are transmitted and repeated every ~2 s until the satellite ACKs (max 70 s),
// because the satellite only listens during its GROUND window.
#include <Arduino.h>
#include <SPI.h>
#include <LoRa.h>
#include "madar_secure.h"
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include "esp_idf_version.h"

// Wiring (SuperMini -> Ra-02):  3.3 -> 3.3V   G -> GND
#define PIN_SCK   4
#define PIN_MISO  5
#define PIN_MOSI  6
#define PIN_NSS   7
#define PIN_RST   3
#define PIN_DIO0 10

// Radio settings (must match the satellite)
#define LORA_FREQ    433E6
#define LORA_SF      9
#define LORA_BW      125E3
#define LORA_CR      5
#define LORA_SYNC    0x12
#define LORA_TXPOWER 17

// ESP-NOW photo downlink from the camera (its hotspot MAC, set in secrets.h) on Wi-Fi channel 1
#define WIFI_CH 1
const uint8_t CAMERA_MAC[6] = MAC_CAMERA;
// ESP-NOW backup link to the main ESP32 (MAC set in secrets.h): telemetry in, commands out
uint8_t MAIN_MAC[6] = MAC_MAIN_ESP32;
#define PRINT_IMG true        // send finished photos to the dashboard as IMG lines (base64)

String serialLine;
bool loraOK = false;
uint32_t rxCount = 0, txCount = 0;

struct Pending { String line; String seq; uint32_t first, last; bool used; };
Pending pend[8];
const uint32_t RETRY_MS = 2000, GIVEUP_MS = 70000;

// Reads the chip version register directly. 0x12 means the SX1278 is wired and powered correctly.
uint8_t readVersion(bool resetFirst) {
  pinMode(PIN_NSS, OUTPUT);
  if (resetFirst) {
    pinMode(PIN_RST, OUTPUT);
    digitalWrite(PIN_RST, LOW);  delay(10);
    digitalWrite(PIN_RST, HIGH); delay(100);
  }
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  digitalWrite(PIN_NSS, LOW);
  SPI.transfer(0x42 & 0x7F);
  uint8_t v = SPI.transfer(0x00);
  digitalWrite(PIN_NSS, HIGH);
  SPI.endTransaction();
  return v;
}

String jsonEscape(const String& s) {
  String o;
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '"' || c == '\\') { o += '\\'; o += c; }
    else if (c >= 32 && c < 127) o += c;
  }
  return o;
}

// ---------------------------------------------------------------- ESP-NOW photo receiver
struct __attribute__((packed)) ImgHdr { char magic[2]; uint8_t kind; char ev[11]; uint16_t idx, total; uint32_t size, crc; };
const size_t MAX_IMG = 80 * 1024;
uint8_t* imgBuf = nullptr;
uint8_t* outBuf = nullptr;                 // finished photo is copied here so the next one can arrive
uint8_t* gotMap = nullptr;                 // which packets have arrived
volatile bool imgReady = false;
volatile uint32_t imgSize = 0, imgCrc = 0, imgStart = 0, foreignNow = 0;
volatile uint16_t imgTotal = 0, imgGot = 0;
volatile uint8_t imgKind = 0;
char imgEv[11] = "";

uint32_t crc32(const uint8_t* d, size_t n) {
  uint32_t c = 0xFFFFFFFF;
  for (size_t i = 0; i < n; i++) { c ^= d[i]; for (int k = 0; k < 8; k++) c = (c >> 1) ^ (0xEDB88320 & -(c & 1)); }
  return ~c;
}

// text packets from the main ESP32 wait here until loop() handles them
struct NowMsg { char d[251]; };
NowMsg nowQ[8]; volatile int nowHead = 0, nowTail = 0;

void onMainPacket(const uint8_t* data, int len) {
  if (len <= 0 || len > 250) return;
  int n = (nowHead + 1) % 8;
  if (n == nowTail) return;
  memcpy(nowQ[nowHead].d, data, len); nowQ[nowHead].d[len] = 0;
  nowHead = n;
}

void onImgPacket(const uint8_t* mac, const uint8_t* data, int len) {
  if (!memcmp(mac, MAIN_MAC, 6)) { onMainPacket(data, len); return; }
  if (memcmp(mac, CAMERA_MAC, 6) != 0) { foreignNow++; return; }     // not our boards
  if (len < (int)sizeof(ImgHdr) || data[0] != 'M' || data[1] != 'I' || imgReady) return;
  ImgHdr h; memcpy(&h, data, sizeof h);
  if (h.size > MAX_IMG || h.total == 0 || h.idx >= h.total) return;
  bool fresh = strncmp(h.ev, imgEv, sizeof imgEv) != 0 || h.kind != imgKind || h.crc != imgCrc || imgTotal == 0;
  if (fresh) {
    memcpy(imgEv, h.ev, sizeof imgEv); imgEv[10] = 0;
    imgKind = h.kind; imgSize = h.size; imgCrc = h.crc; imgTotal = h.total; imgGot = 0; imgStart = millis();
    memset(gotMap, 0, (h.total + 7) / 8);
  }
  if (gotMap[h.idx / 8] & (1 << (h.idx % 8))) return;
  const int CHUNK = 250 - sizeof(ImgHdr);
  size_t n = len - sizeof h;
  if ((size_t)h.idx * CHUNK + n > imgSize) return;
  memcpy(imgBuf + (size_t)h.idx * CHUNK, data + sizeof h, n);
  gotMap[h.idx / 8] |= 1 << (h.idx % 8);
  if (++imgGot == imgTotal) imgReady = true;
}

#if ESP_ARDUINO_VERSION_MAJOR >= 3
void onNowRecv(const esp_now_recv_info_t* info, const uint8_t* data, int len) { onImgPacket(info->src_addr, data, len); }
#else
void onNowRecv(const uint8_t* mac, const uint8_t* data, int len) { onImgPacket(mac, data, len); }
#endif

void initEspNow() {
  imgBuf = (uint8_t*)malloc(MAX_IMG);
  outBuf = (uint8_t*)malloc(MAX_IMG);
  gotMap = (uint8_t*)malloc(MAX_IMG / 200 / 8 + 8);
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_promiscuous(true);
  esp_wifi_set_channel(WIFI_CH, WIFI_SECOND_CHAN_NONE);
  esp_wifi_set_promiscuous(false);
  bool ok = imgBuf && outBuf && gotMap && esp_now_init() == ESP_OK;
  if (ok) {
    esp_now_register_recv_cb(onNowRecv);
    esp_now_peer_info_t p = {};
    memcpy(p.peer_addr, MAIN_MAC, 6); p.channel = 0; p.ifidx = WIFI_IF_STA; p.encrypt = false;
    ok = esp_now_add_peer(&p) == ESP_OK;
  }
  Serial.printf("LOG,ESP-NOW %s on channel %d, photos from the camera, backup link to the main ESP32\n", ok ? "ready" : "FAILED", WIFI_CH);
}

const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
String b64(const uint8_t* d, size_t n) {
  String o; o.reserve((n + 2) / 3 * 4);
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = d[i] << 16 | (i + 1 < n ? d[i + 1] << 8 : 0) | (i + 2 < n ? d[i + 2] : 0);
    o += B64[v >> 18 & 63]; o += B64[v >> 12 & 63];
    o += i + 1 < n ? B64[v >> 6 & 63] : '='; o += i + 2 < n ? B64[v & 63] : '=';
  }
  return o;
}

// finished photo -> USB: IMG,<event>,<ref|img>,<part>,<parts>,<base64> ... then IMGEND
void pollImage() {
  static uint32_t lastForeign = 0;
  if (foreignNow != lastForeign && foreignNow % 50 == 1) Serial.printf("LOG,ESP-NOW ignored %lu packet(s) from other boards\n", (unsigned long)foreignNow);
  lastForeign = foreignNow;
  if (imgTotal && !imgReady && millis() - imgStart > 5000) {
    Serial.printf("LOG,photo %s incomplete (%u/%u packets), dropped\n", imgEv, imgGot, imgTotal);
    imgTotal = 0;
  }
  if (!imgReady) return;
  // copy out and free the receive buffer straight away
  uint32_t size = imgSize, crc = imgCrc, ms = millis() - imgStart; uint16_t total = imgTotal;
  char ev[11]; memcpy(ev, imgEv, sizeof ev);
  const char* kind = imgKind ? "ref" : "img";
  memcpy(outBuf, imgBuf, size);
  imgTotal = 0; imgReady = false;
  bool good = crc32(outBuf, size) == crc;
  Serial.printf("LOG,photo %s %s received: %lu bytes, %u packets, %lu ms, %s\n", ev, kind, (unsigned long)size,
                total, (unsigned long)ms, good ? "checksum OK" : "CHECKSUM BAD");
  if (good && PRINT_IMG) {
    const size_t PART = 600;                                  // 600 bytes -> 800 base64 characters per line
    int parts = (size + PART - 1) / PART;
    for (int i = 0; i < parts; i++) {
      size_t n = min(PART, (size_t)size - i * PART);
      Serial.printf("IMG,%s,%s,%d,%d,", ev, kind, i, parts);
      Serial.println(b64(outBuf + i * PART, n));
    }
    Serial.printf("IMGEND,%s,%s,%lu\n", ev, kind, (unsigned long)size);
  }
}

String seqOf(const String& cmd);
void ackReceived(const String& ack);

// every command goes out on LoRa and ESP-NOW; the satellite runs it once and ACKs on both
void transmit(const String& line) {
  bool enc = SECURE && line.startsWith("CMD,");
  String pkt = enc ? encryptCmd(line, seqOf(line).toInt()) : line;
  bool nowSent = pkt.length() <= 250 && esp_now_send(MAIN_MAC, (const uint8_t*)pkt.c_str(), pkt.length()) == ESP_OK;
  if (loraOK) {
    LoRa.idle();
    LoRa.beginPacket();
    LoRa.print(pkt);
    LoRa.endPacket();
    LoRa.receive();
  }
  txCount++;
  Serial.println("LOG,sent " + line + (enc ? " (encrypted)" : "") + " by" + (loraOK ? " LoRa" : "") + (nowSent ? " ESP-NOW" : ""));
}

// the same packet usually arrives twice (LoRa + ESP-NOW): forward only the first
String recent[12]; uint32_t recentAt[12]; int recentPos = 0;
bool isDuplicate(const String& s) {
  for (int i = 0; i < 12; i++) if (recent[i] == s && millis() - recentAt[i] < 5000) return true;
  recent[recentPos] = s; recentAt[recentPos] = millis(); recentPos = (recentPos + 1) % 12;
  return false;
}

// one packet from the satellite -> one JSON line for the dashboard
void handleDownlink(String payload, bool lora, int rssi, float snr) {
  payload.trim();
  if (SECURE) {
    String clean;
    if (!verifyPacket(payload, clean)) {
      static uint32_t ignored = 0, lastNote = 0; ignored++;
      if (millis() - lastNote > 3000) { lastNote = millis(); Serial.printf("LOG,ignored %lu packet(s) not from MADAR-1 or bad signature\n", (unsigned long)ignored); }
      return;
    }
    payload = clean;
  }
  if (isDuplicate(payload)) return;
  rxCount++;
  if (payload.startsWith("ACK,")) ackReceived(payload);
  String line = "{\"link\":\"espnow\"";
  if (lora) line = "{\"rssi\":" + String(rssi) + ",\"snr\":" + String(snr, 1) + ",\"link\":\"lora\"";
  if (payload.startsWith("{")) line += ",\"pkt\":" + payload + "}";
  else line += ",\"raw\":\"" + jsonEscape(payload) + "\"}";
  Serial.println(line);
}

String seqOf(const String& cmd) {            // CMD,<seq>,NAME[,arg]
  int a = cmd.indexOf(','), b = cmd.indexOf(',', a + 1);
  return cmd.substring(a + 1, b);
}

void queueCmd(const String& line) {
  for (auto& p : pend) if (!p.used) {
    p = { line, seqOf(line), millis(), millis(), true };
    transmit(line);
    return;
  }
  Serial.println("LOG,command queue full");
}

void ackReceived(const String& ack) {        // ACK,NAME,ok,seq
  String seq = ack.substring(ack.lastIndexOf(',') + 1);
  for (auto& p : pend) if (p.used && p.seq == seq) {
    p.used = false;
    Serial.printf("LOG,cmd #%s acked after %.1f s\n", seq.c_str(), (millis() - p.first) / 1000.0);
  }
}

void retryPending() {
  for (auto& p : pend) {
    if (!p.used) continue;
    if (millis() - p.first > GIVEUP_MS) { p.used = false; Serial.println("LOG,cmd #" + p.seq + " no ACK, gave up"); continue; }
    if (millis() - p.last > RETRY_MS + random(0, 400)) { p.last = millis(); transmit(p.line); }
  }
}

void handleLine(String line) {
  line.trim();
  if (line.length() == 0) return;
  if (line.startsWith("CMD,")) queueCmd(line);
  else if (line == "PING") { if (SECURE) queueCmd("CMD,0,PING"); else transmit("PING," + String(millis())); }
  else if (line == "STAT") Serial.printf("LOG,rx=%lu tx=%lu version=0x%02X\n", (unsigned long)rxCount, (unsigned long)txCount, readVersion(false));
  else Serial.println("LOG,commands: CMD,<seq>,<NAME>[,arg]  PING  STAT");
}

void setup() {
  Serial.begin(115200);
  delay(1500);                                  // give USB serial time to connect
  Serial.println("\nLOG,MADAR-1 LoRa node (ESP32-C3)");
  initEspNow();                                 // photos work even if the LoRa module is missing
  SPI.begin(PIN_SCK, PIN_MISO, PIN_MOSI, PIN_NSS);
  uint8_t v = readVersion(true);
  Serial.printf("LOG,SX1278 version register = 0x%02X %s\n", v,
                v == 0x12 ? "(OK)" : "(WRONG: check 3.3V at the module and the SPI wires)");
  LoRa.setSPI(SPI);
  LoRa.setPins(PIN_NSS, PIN_RST, PIN_DIO0);
  if (!LoRa.begin(LORA_FREQ)) {
    Serial.println("LOG,LoRa init FAILED, using ESP-NOW only");
    return;
  }
  loraOK = true;
  LoRa.setSpreadingFactor(LORA_SF);
  LoRa.setSignalBandwidth(LORA_BW);
  LoRa.setCodingRate4(LORA_CR);
  LoRa.setSyncWord(LORA_SYNC);
  LoRa.setTxPower(LORA_TXPOWER);
  LoRa.enableCrc();
  LoRa.receive();
  Serial.println(String("LOG,ready 433 MHz SF9 BW125, security ") + (SECURE ? "ON" : "OFF") + ". Type PING to send a test packet.");
}

void loop() {
  int size = loraOK ? LoRa.parsePacket() : 0;
  if (size) {
    String payload;
    while (LoRa.available()) payload += (char)LoRa.read();
    handleDownlink(payload, true, LoRa.packetRssi(), LoRa.packetSnr());
  }
  while (nowTail != nowHead) {
    String d = nowQ[nowTail].d;
    nowTail = (nowTail + 1) % 8;
    handleDownlink(d, false, 0, 0);
  }
  retryPending();
  pollImage();
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') { handleLine(serialLine); serialLine = ""; }
    else if (serialLine.length() < 200) serialLine += c;
  }
}