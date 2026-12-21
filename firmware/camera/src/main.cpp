// MADAR-1 camera controller (Freenove ESP32-WROVER)
#include <Arduino.h>
#include "esp_camera.h"
#include "img_converters.h"
#include "FS.h"
#include "SD_MMC.h"
#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include "soc/soc.h"
#include "soc/rtc_cntl_reg.h"
#include <esp_now.h>
#include <esp_wifi.h>
#include "esp_idf_version.h"
#include "secrets.h"   // copy firmware/common/secrets.example.h to secrets.h

// Wi-Fi (leave WIFI_SSID empty to use the camera's own network)
const char* WIFI_SSID   = CAM_WIFI_SSID;
const char* WIFI_PASS   = CAM_WIFI_PASS;
const char* UNI_USER    = CAM_UNI_USER;   // only for uni (WPA2-Enterprise) Wi-Fi
const char* UNI_PASS    = CAM_UNI_PASS;
const char* SERVER_URL  = CAM_SERVER_URL;   // dashboard link for uploads, or ""
const char* INGEST_KEY  = CAM_INGEST_KEY;
const bool  OWN_HOTSPOT = true;
const char* AP_NAME     = CAM_AP_NAME;
const char* AP_PASS     = CAM_AP_PASS;
const int   WIFI_CH     = 1;              // must match the ground station

// ESP-NOW photo downlink to the C3 ground station (MAC set in secrets.h)
uint8_t GROUND_MAC[6] = MAC_GROUND_C3;
// Commands only from the main ESP32 (MAC set in secrets.h). Set all zeros to accept any board (testing).
uint8_t MAIN_MAC[6]   = MAC_MAIN_ESP32;

// Picture: full size 640x480, black and white
const int FLIP_V   = 0;   // 1 = upside down
const int MIRROR_H = 0;   // 1 = mirror left/right
const bool BLACK_WHITE = true;   // true = black and white on every sensor (OV2640 uses its grayscale effect)

// Automatic photos to the ground station (the dashboard does the image processing)
const uint32_t AUTO_PHOTO_SEC = 10;    // a photo every 10 s (0 = off, only CAP commands)
const uint32_t REF_RESEND_SEC = 120;   // resend the reference photo every 2 min so a late dashboard still gets it

// Link to main ESP32 (GPIO15 is used by the SD card)
#define LINK_RX 13
#define LINK_TX 33

// Freenove ESP32-WROVER camera pins
#define PWDN_GPIO_NUM  -1
#define RESET_GPIO_NUM -1
#define XCLK_GPIO_NUM  21
#define SIOD_GPIO_NUM  26
#define SIOC_GPIO_NUM  27
#define Y9_GPIO_NUM    35
#define Y8_GPIO_NUM    34
#define Y7_GPIO_NUM    39
#define Y6_GPIO_NUM    36
#define Y5_GPIO_NUM    19
#define Y4_GPIO_NUM    18
#define Y3_GPIO_NUM     5
#define Y2_GPIO_NUM     4
#define VSYNC_GPIO_NUM 25
#define HREF_GPIO_NUM  23
#define PCLK_GPIO_NUM  22

HardwareSerial Link(2);
WebServer web(80);
bool camOK = false, camJpeg = true, sdOK = false;
pixformat_t camFmt = PIXFORMAT_JPEG;
uint16_t camPID = 0;
uint32_t nCaptures = 0, nSaved = 0;
String linkBuf, usbBuf;

const char* sensorName(uint16_t pid) {
  switch (pid) {
    case 0x26: return "OV2640";  case 0x36: return "OV3660";  case 0x56: return "OV5640";
    case 0x77: return "OV7725";  case 0x76: return "OV7670";  case 0x2145: return "GC2145";
    case 0x9b: return "GC0308";  case 0x232a: return "GC032A";
    default: return "unknown";
  }
}

bool tryInit(framesize_t size, pixformat_t fmt) {
  camera_config_t c = {};
  c.ledc_channel = LEDC_CHANNEL_0; c.ledc_timer = LEDC_TIMER_0;
  c.pin_d0 = Y2_GPIO_NUM; c.pin_d1 = Y3_GPIO_NUM; c.pin_d2 = Y4_GPIO_NUM; c.pin_d3 = Y5_GPIO_NUM;
  c.pin_d4 = Y6_GPIO_NUM; c.pin_d5 = Y7_GPIO_NUM; c.pin_d6 = Y8_GPIO_NUM; c.pin_d7 = Y9_GPIO_NUM;
  c.pin_xclk = XCLK_GPIO_NUM; c.pin_pclk = PCLK_GPIO_NUM; c.pin_vsync = VSYNC_GPIO_NUM;
  c.pin_href = HREF_GPIO_NUM; c.pin_sccb_sda = SIOD_GPIO_NUM; c.pin_sccb_scl = SIOC_GPIO_NUM;
  c.pin_pwdn = PWDN_GPIO_NUM; c.pin_reset = RESET_GPIO_NUM;
  c.xclk_freq_hz = (fmt == PIXFORMAT_JPEG) ? 20000000 : 10000000;   // slower clock stops EV-EOF-OVF in RGB565
  c.pixel_format = fmt;
  c.jpeg_quality = 12;
  bool psram = psramFound();
  c.frame_size = psram ? size : FRAMESIZE_QVGA;
  c.fb_count = (psram && fmt == PIXFORMAT_JPEG) ? 2 : 1;
  c.fb_location = psram ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM;
  c.grab_mode = (c.fb_count > 1) ? CAMERA_GRAB_LATEST : CAMERA_GRAB_WHEN_EMPTY;
  return esp_camera_init(&c) == ESP_OK;
}

const char* fmtName(pixformat_t f) {
  return f == PIXFORMAT_JPEG ? "JPEG" : f == PIXFORMAT_YUV422 ? "YUV422" : f == PIXFORMAT_RGB565 ? "RGB565" : "GRAY";
}

// Sensors without hardware JPEG (e.g. GC0308) send raw frames that are compressed in software.
// The GC0308 clips bright areas to pink in colour modes, so greyscale is the default.
bool initCamera(framesize_t size, pixformat_t prefer) {
  pixformat_t order[] = { PIXFORMAT_JPEG, prefer, PIXFORMAT_YUV422, PIXFORMAT_RGB565, PIXFORMAT_GRAYSCALE };
  bool ok = false;
  for (pixformat_t f : order) {
    if (tryInit(size, f)) { camFmt = f; ok = true; break; }
    esp_camera_deinit();
    delay(100);
  }
  if (!ok) { Serial.println("[cam] init FAILED"); return false; }
  camJpeg = (camFmt == PIXFORMAT_JPEG);
  sensor_t* s = esp_camera_sensor_get();
  camPID = s->id.PID;
  Serial.printf("[cam] OK, %s (PID 0x%x), %s -> %s JPEG, PSRAM %s\n", sensorName(camPID), camPID,
                fmtName(camFmt), camJpeg ? "hardware" : "software", psramFound() ? "yes" : "NO");
  if (s->set_whitebal) s->set_whitebal(s, 1);
  if (s->set_exposure_ctrl) s->set_exposure_ctrl(s, 1);
  if (s->set_gain_ctrl) s->set_gain_ctrl(s, 1);
  if (s->set_vflip) s->set_vflip(s, FLIP_V);
  if (s->set_hmirror) s->set_hmirror(s, MIRROR_H);
  if (BLACK_WHITE && camJpeg && s->set_special_effect) s->set_special_effect(s, 2);   // 2 = grayscale (OV2640 / OV3660)
  if (s->set_framesize) s->set_framesize(s, FRAMESIZE_VGA);
  return true;
}

framesize_t sizeFromName(const String& n) {
  if (n == "QVGA") return FRAMESIZE_QVGA;
  if (n == "SVGA") return FRAMESIZE_SVGA;
  if (n == "XGA")  return FRAMESIZE_XGA;
  if (n == "UXGA") return FRAMESIZE_UXGA;
  return FRAMESIZE_VGA;
}

// SD card in 1-bit mode: CLK 14, CMD 15, D0 2
bool initSD() {
  if (!SD_MMC.begin("/sdcard", true)) { Serial.println("[sd] no card"); return false; }
  Serial.printf("[sd] OK, %llu MB free\n", (SD_MMC.totalBytes() - SD_MMC.usedBytes()) / (1024 * 1024));
  return true;
}

struct Shot { uint8_t* buf = nullptr; size_t len = 0; int w = 0, h = 0; camera_fb_t* fb = nullptr; bool owned = false; };

bool grab(Shot& sh, bool dropStale) {
  camera_fb_t* fb = esp_camera_fb_get();
  if (fb && dropStale) { esp_camera_fb_return(fb); fb = esp_camera_fb_get(); }
  if (!fb) return false;
  sh.w = fb->width; sh.h = fb->height;
  if (fb->format == PIXFORMAT_JPEG) { sh.fb = fb; sh.buf = fb->buf; sh.len = fb->len; sh.owned = false; return true; }
  bool ok = frame2jpg(fb, 80, &sh.buf, &sh.len);
  esp_camera_fb_return(fb);
  sh.owned = ok; sh.fb = nullptr;
  return ok;
}

void release(Shot& sh) {
  if (sh.owned && sh.buf) free(sh.buf);
  else if (sh.fb) esp_camera_fb_return(sh.fb);
  sh = Shot();
}

bool saveJpeg(const String& id, const Shot& sh) {
  if (!sdOK) return false;
  File f = SD_MMC.open("/" + id + ".jpg", FILE_WRITE);
  if (!f) return false;
  size_t w = f.write(sh.buf, sh.len);
  f.close();
  return w == sh.len;
}

void uploadJpeg(const String& id, const Shot& sh) {
  if (WiFi.status() != WL_CONNECTED || strlen(SERVER_URL) == 0) return;
  String url = String(SERVER_URL) + "/api/image?event=" + id + "&source=camera";
  HTTPClient http;
  WiFiClientSecure tls;
  if (url.startsWith("https")) { tls.setInsecure(); http.begin(tls, url); } else http.begin(url);
  http.addHeader("Content-Type", "image/jpeg");
  if (strlen(INGEST_KEY)) http.addHeader("X-API-Key", INGEST_KEY);
  int code = http.POST(sh.buf, sh.len);
  Serial.printf("[up] %s -> HTTP %d\n", id.c_str(), code);
  http.end();
}

// ---------------------------------------------------------------- ESP-NOW photo downlink
// each packet: header + up to 224 bytes of the JPEG
struct __attribute__((packed)) ImgHdr { char magic[2]; uint8_t kind; char ev[11]; uint16_t idx, total; uint32_t size, crc; };
const int CHUNK = 250 - sizeof(ImgHdr);
bool nowOK = false;
volatile int sendState = 0;               // 0 waiting, 1 ok, 2 failed
uint8_t* refBuf = nullptr; size_t refLen = 0;
volatile bool nowCmdReady = false;
char nowCmd[64];
uint8_t cmdFrom[6], replyTo[6];
bool replyPeer = false;

bool mainSet() { for (int i = 0; i < 6; i++) if (MAIN_MAC[i]) return true; return false; }

void onCmd(const uint8_t* mac, const uint8_t* data, int len) {
  if (nowCmdReady || len <= 0 || len >= (int)sizeof nowCmd) return;
  if (mainSet() && memcmp(mac, MAIN_MAC, 6) != 0) return;            // only our main ESP32
  memcpy(nowCmd, data, len); nowCmd[len] = 0;
  memcpy(cmdFrom, mac, 6);
  nowCmdReady = true;
}
#if ESP_ARDUINO_VERSION_MAJOR >= 3
void onRecv(const esp_now_recv_info_t* info, const uint8_t* data, int len) { onCmd(info->src_addr, data, len); }
#else
void onRecv(const uint8_t* mac, const uint8_t* data, int len) { onCmd(mac, data, len); }
#endif

#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 5, 0)
void onSent(const wifi_tx_info_t*, esp_now_send_status_t st) { sendState = st == ESP_NOW_SEND_SUCCESS ? 1 : 2; }
#else
void onSent(const uint8_t*, esp_now_send_status_t st) { sendState = st == ESP_NOW_SEND_SUCCESS ? 1 : 2; }
#endif

uint32_t crc32(const uint8_t* d, size_t n) {
  uint32_t c = 0xFFFFFFFF;
  for (size_t i = 0; i < n; i++) { c ^= d[i]; for (int k = 0; k < 8; k++) c = (c >> 1) ^ (0xEDB88320 & -(c & 1)); }
  return ~c;
}

void initEspNow() {
  if (esp_now_init() != ESP_OK) { Serial.println("[now] init FAILED"); return; }
  esp_now_register_send_cb(onSent);
  esp_now_register_recv_cb(onRecv);
  esp_now_peer_info_t p = {};
  memcpy(p.peer_addr, GROUND_MAC, 6);
  p.channel = 0;                          // 0 = the channel the camera is on (WIFI_CH)
  p.ifidx = (WiFi.getMode() == WIFI_AP) ? WIFI_IF_AP : WIFI_IF_STA;
  p.encrypt = false;
  nowOK = esp_now_add_peer(&p) == ESP_OK;
  uint8_t ch; wifi_second_chan_t sc; esp_wifi_get_channel(&ch, &sc);
  Serial.printf("[now] %s, channel %d, sending to %02X:%02X:%02X:%02X:%02X:%02X\n", nowOK ? "ready" : "peer FAILED", ch,
                GROUND_MAC[0], GROUND_MAC[1], GROUND_MAC[2], GROUND_MAC[3], GROUND_MAC[4], GROUND_MAC[5]);
}

// kind 0 = detection photo, 1 = reference photo
bool sendImage(const String& id, const uint8_t* buf, size_t len, uint8_t kind) {
  if (!nowOK || !len) return false;
  uint32_t t0 = millis();
  ImgHdr h = {};
  h.magic[0] = 'M'; h.magic[1] = 'I'; h.kind = kind;
  strncpy(h.ev, id.c_str(), sizeof h.ev - 1);
  h.total = (len + CHUNK - 1) / CHUNK; h.size = len; h.crc = crc32(buf, len);
  uint8_t pkt[250];
  int fails = 0;
  for (uint16_t i = 0; i < h.total; i++) {
    h.idx = i;
    size_t n = min((size_t)CHUNK, len - (size_t)i * CHUNK);
    memcpy(pkt, &h, sizeof h);
    memcpy(pkt + sizeof h, buf + (size_t)i * CHUNK, n);
    bool ok = false;
    for (int tryNo = 0; tryNo < 4 && !ok; tryNo++) {
      sendState = 0;
      if (esp_now_send(GROUND_MAC, pkt, sizeof h + n) != ESP_OK) { delay(5); continue; }
      uint32_t w = millis();
      while (sendState == 0 && millis() - w < 50) delay(1);
      ok = sendState == 1;
    }
    if (!ok && ++fails > 10) { Serial.printf("[now] %s gave up at packet %u (ground station not answering)\n", id.c_str(), i); return false; }
  }
  Serial.printf("[now] %s %s sent: %u bytes, %u packets, %lu ms, %d lost\n", id.c_str(), kind ? "reference" : "photo",
                (unsigned)len, h.total, (unsigned long)(millis() - t0), fails);
  return fails == 0;
}

void takeReference() {
  Shot sh;
  if (!camOK || !grab(sh, camJpeg)) { Serial.println("[ref] capture failed"); return; }
  if (refBuf) free(refBuf);
  refBuf = (uint8_t*)(psramFound() ? ps_malloc(sh.len) : malloc(sh.len));
  if (refBuf) { memcpy(refBuf, sh.buf, sh.len); refLen = sh.len; }
  Serial.printf("[ref] reference photo stored, %u bytes\n", (unsigned)refLen);
  release(sh);
}

uint32_t lastAuto = 0, lastRefSend = 0, nAuto = 0;

void autoPhotos() {
  if (!camOK || !nowOK) return;
  if (refBuf && (lastRefSend == 0 || millis() - lastRefSend > REF_RESEND_SEC * 1000UL)) {
    lastRefSend = millis();
    sendImage("REF", refBuf, refLen, 1);
  }
  if (AUTO_PHOTO_SEC == 0 || millis() - lastAuto < AUTO_PHOTO_SEC * 1000UL) return;
  lastAuto = millis();
  Shot sh;
  if (!grab(sh, camJpeg)) return;
  char id[8]; snprintf(id, sizeof id, "A%04lu", (unsigned long)(++nAuto % 10000));
  sendImage(id, sh.buf, sh.len, 0);
  release(sh);
}

void reply(const String& s) {
  Link.println(s); Serial.println("[link] -> " + s);
  if (replyPeer) esp_now_send(replyTo, (const uint8_t*)s.c_str(), s.length());   // answer the main ESP32 by ESP-NOW too
}

void handleLine(String line, bool fromLink);

// a command arrived by ESP-NOW: remember who sent it so the reply goes back there
void pollNowCmd() {
  if (!nowCmdReady) return;
  if (!replyPeer || memcmp(replyTo, cmdFrom, 6) != 0) {
    if (replyPeer && memcmp(replyTo, GROUND_MAC, 6) != 0) esp_now_del_peer(replyTo);
    memcpy(replyTo, cmdFrom, 6);
    esp_now_peer_info_t p = {};
    memcpy(p.peer_addr, replyTo, 6);
    p.channel = 0; p.ifidx = (WiFi.getMode() == WIFI_AP) ? WIFI_IF_AP : WIFI_IF_STA; p.encrypt = false;
    replyPeer = esp_now_add_peer(&p) == ESP_OK || esp_now_is_peer_exist(replyTo);
  }
  Serial.printf("[now] command from %02X:%02X:%02X:%02X:%02X:%02X: %s\n", cmdFrom[0], cmdFrom[1], cmdFrom[2], cmdFrom[3], cmdFrom[4], cmdFrom[5], nowCmd);
  String c = nowCmd;
  nowCmdReady = false;
  handleLine(c, true);
}

void capture(String id) {
  id.trim();
  if (id.length() == 0) id = "E" + String(nCaptures + 1);
  if (!camOK) { reply("ERR," + id + ",NOCAM"); return; }
  uint32_t t0 = millis();
  Shot shot;
  if (!grab(shot, camJpeg)) { reply("ERR," + id + ",GRAB"); return; }
  nCaptures++;
  bool saved = saveJpeg(id, shot);
  if (saved) nSaved++;
  uint32_t ms = millis() - t0;
  Serial.printf("[cam] %s %dx%d %u bytes, %lu ms, %s\n", id.c_str(), shot.w, shot.h, (unsigned)shot.len,
                (unsigned long)ms, saved ? "saved to SD" : "not saved");
  reply("OK," + id + "," + String(shot.len) + "," + String(ms) + (saved ? ",SD" : ",NOSD"));
  uploadJpeg(id, shot);
  if (refBuf) { sendImage(id, refBuf, refLen, 1); delay(150); }   // reference first, then the detection photo
  sendImage(id, shot.buf, shot.len, 0);
  release(shot);
}

void handleLine(String line, bool fromLink) {
  line.trim();
  if (line.length() == 0) return;
  if (!fromLink) Serial.println("[usb] " + line);
  int comma = line.indexOf(',');
  String cmd = (comma < 0 ? line : line.substring(0, comma)); cmd.toUpperCase();
  String arg = (comma < 0 ? "" : line.substring(comma + 1));
  if (cmd == "CAP") capture(arg);
  else if (cmd == "PING") reply("PONG");
  else if (cmd == "REF") { takeReference(); lastRefSend = 0; reply("OK,REF," + String(refLen)); }
  else if (cmd == "STAT") {
    reply("STAT,cam=" + String(camOK) + ",sensor=" + sensorName(camPID) + ",fmt=" + fmtName(camFmt) + ",sd=" + String(sdOK) + ",caps=" + String(nCaptures) + ",saved=" + String(nSaved));
    if (WiFi.getMode() == WIFI_AP) Serial.println("[wifi] http://" + WiFi.softAPIP().toString() + "/");
    else if (WiFi.status() == WL_CONNECTED) Serial.println("[wifi] http://" + WiFi.localIP().toString() + "/");
  } else if (cmd == "FMT") {             // FMT,YUV  FMT,RGB  FMT,GRAY  (restarts the camera)
    arg.toUpperCase();
    pixformat_t f = arg == "RGB" ? PIXFORMAT_RGB565 : arg == "GRAY" ? PIXFORMAT_GRAYSCALE : PIXFORMAT_YUV422;
    esp_camera_deinit(); delay(100);
    camOK = initCamera(FRAMESIZE_VGA, f);
    reply("OK,FMT," + String(fmtName(camFmt)));
  } else if (cmd == "FLIP" || cmd == "MIRROR") {   // FLIP,1  MIRROR,1
    sensor_t* s = esp_camera_sensor_get();
    if (s && cmd == "FLIP" && s->set_vflip) s->set_vflip(s, arg.toInt());
    if (s && cmd == "MIRROR" && s->set_hmirror) s->set_hmirror(s, arg.toInt());
    reply("OK," + cmd + "," + arg);
  } else if (cmd == "RES") {
    arg.toUpperCase();
    sensor_t* s = esp_camera_sensor_get();
    if (s) { s->set_framesize(s, sizeFromName(arg)); reply("OK,RES," + arg); }
  } else reply("ERR,UNKNOWN," + cmd);
}

void pollSerial(Stream& in, String& buf, bool fromLink) {
  while (in.available()) {
    char c = in.read();
    if (c == '\n' || c == '\r') { if (buf.length()) handleLine(buf, fromLink); buf = ""; }
    else if (buf.length() < 64) buf += c;
  }
}

void handleJpg() {
  Shot shot;
  if (!grab(shot, false)) { web.send(500, "text/plain", "capture failed"); return; }
  web.setContentLength(shot.len);
  web.send(200, "image/jpeg", "");
  web.client().write(shot.buf, shot.len);
  release(shot);
}

void handleRoot() {
  web.send(200, "text/html",
    "<html><body style='background:#111;color:#eee;font-family:sans-serif;text-align:center'>"
    "<h3>MADAR-1 camera</h3><p><a style='color:#9cf' href='/files'>Saved pictures on SD card</a></p>"
    "<img id=i src='/capture.jpg' style='max-width:95vw'>"
    "<script>setInterval(()=>{i.src='/capture.jpg?t='+Date.now()},1500)</script></body></html>");
}

// list the SD card pictures so they can be opened/downloaded over Wi-Fi
void handleFiles() {
  String h = "<html><body style='background:#111;color:#eee;font-family:sans-serif'><h3>SD card</h3>";
  if (!sdOK) h += "<p>No SD card.</p>";
  else {
    File root = SD_MMC.open("/");
    for (File f = root.openNextFile(); f; f = root.openNextFile()) {
      String n = f.name(); if (n.startsWith("/")) n = n.substring(1);
      if (!f.isDirectory() && n.endsWith(".jpg"))
        h += "<p><a style='color:#9cf' href='/sd?f=" + n + "'>" + n + "</a> (" + String(f.size() / 1024) + " kB)</p>";
    }
  }
  web.send(200, "text/html", h + "<p><a style='color:#9cf' href='/'>Back</a></p></body></html>");
}

void handleSdFile() {
  String n = web.arg("f");
  if (!sdOK || n.indexOf("..") >= 0 || !n.endsWith(".jpg")) { web.send(404, "text/plain", "not found"); return; }
  File f = SD_MMC.open("/" + n);
  if (!f) { web.send(404, "text/plain", "not found"); return; }
  web.streamFile(f, "image/jpeg");
  f.close();
}

void startWifi() {
  bool joined = false;
  if (strlen(WIFI_SSID)) {
    WiFi.mode(WIFI_STA);
    if (strlen(UNI_USER)) WiFi.begin(WIFI_SSID, WPA2_AUTH_PEAP, UNI_USER, UNI_USER, UNI_PASS);
    else WiFi.begin(WIFI_SSID, WIFI_PASS);
    Serial.print("[wifi] connecting");
    for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) { delay(500); Serial.print('.'); }
    Serial.println();
    joined = WiFi.status() == WL_CONNECTED;
    if (!joined) Serial.println("[wifi] could not join " + String(WIFI_SSID));
  }
  if (!joined && !OWN_HOTSPOT) return;
  if (!joined) {
    WiFi.disconnect(true);
    WiFi.mode(WIFI_AP);
    WiFi.softAP(AP_NAME, AP_PASS, WIFI_CH);
    Serial.println("[wifi] own network \"" + String(AP_NAME) + "\" (password in secrets.h)");
  }
  web.on("/", handleRoot);
  web.on("/capture.jpg", handleJpg);
  web.on("/files", handleFiles);
  web.on("/sd", handleSdFile);
  web.begin();
  Serial.println("[wifi] open http://" + (joined ? WiFi.localIP() : WiFi.softAPIP()).toString() + "/");
  if (joined && camOK && strlen(SERVER_URL)) capture("REF0000");
}

void setup() {
  WRITE_PERI_REG(RTC_CNTL_BROWN_OUT_REG, 0);
  Serial.begin(115200);
  delay(300);
  Serial.println("\n=== MADAR-1 camera controller ===");
  Link.begin(115200, SERIAL_8N1, LINK_RX, LINK_TX);
  camOK = initCamera(FRAMESIZE_VGA, PIXFORMAT_GRAYSCALE);   // full size, black and white
  sdOK = initSD();
  startWifi();
  initEspNow();
  delay(1500);                 // let auto exposure settle before the reference photo
  takeReference();
  reply("READY,cam=" + String(camOK) + ",sd=" + String(sdOK) + ",now=" + String(nowOK));
  Serial.printf("Auto photo every %lu s to the ground station. Type CAP,E0001 for a photo now, REF for a new reference photo, STAT for status.\n", (unsigned long)AUTO_PHOTO_SEC);
}

void loop() {
  pollNowCmd();
  autoPhotos();
  pollSerial(Link, linkBuf, true);
  pollSerial(Serial, usbBuf, false);
  if (WiFi.getMode() != WIFI_OFF) web.handleClient();
  delay(2);
}