// MADAR-1 main controller (ESP32 DevKit) - 60 s mission cycle
#include <Arduino.h>
#include <Wire.h>
#include <SPI.h>
#include <SD.h>
#include <LoRa.h>
#include <Adafruit_INA219.h>
#include <DHT.h>
#include <ESP32Servo.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include "madar_secure.h"

#define LORA_NSS    5
#define LORA_RST   14
#define LORA_DIO0  26
#define SD_CS      15
#define IMU_SDA    21
#define IMU_SCL    22
#define INA_SDA    32
#define INA_SCL    33
#define PIN_LDR    34
#define PIN_DHT     4
#define RADAR_RX   16
#define RADAR_TX   17
#define SERVO_PIN   2

// ESP-NOW: backup link to the ground station + commands to the camera, Wi-Fi channel 1
#define WIFI_CH 1
uint8_t GROUND_MAC[6] = MAC_GROUND_C3;   // from secrets.h
uint8_t CAMERA_MAC[6] = MAC_CAMERA;      // from secrets.h
#define NOW_SLEEP true        // true = Wi-Fi off in SUN and ECLIPSE (saves power), on in PAYLOAD and GROUND

// sail / parachute release servo (the ESP32 can't tell which servo is fitted, so set SERVO_360)
#define SERVO_360   false     // false = normal 180 deg servo, true = 360 deg continuous servo
#define LOCK_ANGLE  0         // 180 servo: holds the loops
#define OPEN_ANGLE  180       // 180 servo: lets them go
#define DEPLOY_DEG  720       // 360 servo: how far to turn on DEPLOY (2 full turns)
#define SPIN_SPEED  60        // 360 servo: % of full speed
#define SWEEP_MS    500       // 180 servo: time for each 0 <-> 180 swing during SPIN
#define ARM_WINDOW  120000    // DEPLOY only within 2 min after ARM (same as the dashboard)

#define AUTO_POWERTEST true   // true = run stage 1 + stage 2 automatically at boot (set false for the dashboard demo)
#define RADIO_TEST     false  // true = stay in GROUND mode and send telemetry by radio every second (range / link test)

enum Mode { SUN = 0, NADIR = 1, GROUND = 2, SAFE = 3 };
const char* MODE_NAME[] = { "SUN", "PAYLOAD", "GROUND", "ECLIPSE" };
const uint32_t MODE_MS[] = { 26667, 16667, 6667, 10000 };

Adafruit_INA219 ina;
DHT dht(PIN_DHT, DHT22);
HardwareSerial Radar(2);
bool inaOK = false, imuOK = false, loraOK = false, sdOK = false, nowOK = false, wifiOn = false;
int mode = -1;
bool cycleOn = true, radarOn = true, baseline = false;
uint32_t seq = 0, events = 0, lastTlm = 0, lastDet = 0, modeStart = 0, lastDht = 0;
uint16_t health = 0;
float tempC = NAN, rollOff = 0, pitchOff = 0;
uint32_t tlmPeriod = 1000, sailArmedAt = 0;
bool sailArmed = false, sailDeployed = false;
int turnMs = 1000;            // 360 servo: ms for one full turn (set from the dashboard with SERVO_TIME)
Servo servo;
String usbLine, lastAckLine;
void enterMode(int m);

uint8_t IMU = 0x68;
void imuWrite(uint8_t reg, uint8_t v) { Wire.beginTransmission(IMU); Wire.write(reg); Wire.write(v); Wire.endTransmission(); }
void imuSleep(bool s) { if (imuOK) imuWrite(0x6B, s ? 0x40 : 0x00); }
bool imuRead(float& ax, float& ay, float& az, float& gx, float& gy, float& gz) {
  if (!imuOK) return false;
  Wire.beginTransmission(IMU); Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(IMU, (uint8_t)14) != 14) return false;
  int16_t r[7]; for (int i = 0; i < 7; i++) r[i] = (Wire.read() << 8) | Wire.read();
  ax = r[0] / 16384.0; ay = r[1] / 16384.0; az = r[2] / 16384.0;
  gx = r[4] / 131.0;   gy = r[5] / 131.0;   gz = r[6] / 131.0;
  return true;
}

int tx[3], ty[3], tv[3], nTargets = 0;
uint8_t rbuf[30]; int rpos = 0; uint32_t lastRadarFrame = 0, lastRad = 0;
int16_t ldSigned(uint16_t raw) { return (raw & 0x8000) ? (raw - 0x8000) : -(int16_t)raw; }
void radarPoll() {
  while (Radar.available()) {
    uint8_t b = Radar.read();
    if (rpos == 0 && b != 0xAA) continue;
    rbuf[rpos++] = b;
    if (rpos == 4 && !(rbuf[1] == 0xFF && rbuf[2] == 0x03 && rbuf[3] == 0x00)) { rpos = 0; continue; }
    if (rpos == 30) {
      rpos = 0;
      if (rbuf[28] != 0x55 || rbuf[29] != 0xCC) continue;
      nTargets = 0;
      for (int i = 0; i < 3; i++) {
        uint8_t* p = rbuf + 4 + i * 8;
        uint16_t rx = p[0] | (p[1] << 8), ry = p[2] | (p[3] << 8), rv = p[4] | (p[5] << 8);
        if (rx == 0 && ry == 0) continue;
        tx[nTargets] = ldSigned(rx); ty[nTargets] = ldSigned(ry); tv[nTargets] = ldSigned(rv);
        nTargets++;
      }
      health |= 1 << 3; lastRadarFrame = millis();
    }
  }
}

void scanBus(TwoWire& w, const char* name) {
  String s = "LOG,i2c " + String(name) + ":";
  int n = 0;
  for (uint8_t a = 1; a < 127; a++) { w.beginTransmission(a); if (w.endTransmission() == 0) { s += " 0x" + String(a, HEX); n++; } }
  Serial.println(n ? s : s + " nothing found");
}

void sdLog(const String& s) {
  if (!sdOK) return;
  File f = SD.open("/madar_log.csv", FILE_APPEND);
  if (f) { f.println(String(millis()) + "," + s); f.close(); }
}

// ---------------------------------------------------------------- ESP-NOW
struct NowMsg { uint8_t from; char d[251]; };          // from: 1 ground station, 2 camera
NowMsg nowQ[6]; volatile int nowHead = 0, nowTail = 0;

void onNow(const uint8_t* mac, const uint8_t* data, int len) {
  uint8_t who = !memcmp(mac, GROUND_MAC, 6) ? 1 : !memcmp(mac, CAMERA_MAC, 6) ? 2 : 0;
  if (!who || len <= 0 || len > 250) return;                        // only our own boards
  int n = (nowHead + 1) % 6;
  if (n == nowTail) return;
  nowQ[nowHead].from = who; memcpy(nowQ[nowHead].d, data, len); nowQ[nowHead].d[len] = 0;
  nowHead = n;
}
#if ESP_ARDUINO_VERSION_MAJOR >= 3
void onNowRecv(const esp_now_recv_info_t* info, const uint8_t* data, int len) { onNow(info->src_addr, data, len); }
#else
void onNowRecv(const uint8_t* mac, const uint8_t* data, int len) { onNow(mac, data, len); }
#endif

void setChannel() {
  esp_wifi_set_promiscuous(true);
  esp_wifi_set_channel(WIFI_CH, WIFI_SECOND_CHAN_NONE);
  esp_wifi_set_promiscuous(false);
}

void addPeer(uint8_t* mac) {
  esp_now_peer_info_t p = {};
  memcpy(p.peer_addr, mac, 6); p.channel = 0; p.ifidx = WIFI_IF_STA; p.encrypt = false;
  esp_now_add_peer(&p);
}

void initNow() {
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  setChannel();
  nowOK = esp_now_init() == ESP_OK;
  if (nowOK) { esp_now_register_recv_cb(onNowRecv); addPeer(GROUND_MAC); addPeer(CAMERA_MAC); }
  wifiOn = nowOK;
  Serial.printf("LOG,ESP-NOW %s, my MAC %s, channel %d\n", nowOK ? "ready" : "FAILED", WiFi.macAddress().c_str(), WIFI_CH);
}

void wifiPower(bool on) {
  if (!nowOK || on == wifiOn) return;
  if (on) { esp_wifi_start(); setChannel(); } else esp_wifi_stop();
  wifiOn = on;
}

void nowSend(uint8_t* mac, const String& s) {
  if (nowOK && wifiOn && s.length() <= 250) esp_now_send(mac, (const uint8_t*)s.c_str(), s.length());
}

void camSend(const String& s) {
  wifiPower(true);
  nowSend(CAMERA_MAC, s);
  Serial.println("LOG,to camera: " + s);
}

// every downlink goes out on LoRa and ESP-NOW; the ground station drops the duplicate
void radioSend(const String& s) {
  String pkt = SECURE ? signPacket(s) : s;
  nowSend(GROUND_MAC, pkt);
  if (!loraOK) return;
  LoRa.idle(); LoRa.beginPacket(); LoRa.print(pkt); LoRa.endPacket();
  if (baseline || mode == GROUND) LoRa.receive(); else LoRa.sleep();   // keep the power state of the current mode
}

void moveServo(int angle) {
  servo.attach(SERVO_PIN, 500, 2400);
  servo.write(constrain(angle, 0, 180));
  delay(800);
  servo.detach();                                                    // no holding current, no jitter
}

// 360 servo: turn by a number of degrees (negative = backwards), timed
void spinServo(int deg) {
  if (deg == 0) return;
  servo.attach(SERVO_PIN, 500, 2500);
  servo.writeMicroseconds(1500 + (deg > 0 ? 1 : -1) * SPIN_SPEED * 10);
  delay((uint32_t)abs(deg) * turnMs / 360);
  servo.writeMicroseconds(1500);
  delay(100);
  servo.detach();
}

// SPIN,<s>: 180 servo swings 0 <-> 180 for s seconds (shakes the bands loose), 360 servo spins for s seconds
void spinFor(float sec) {
  uint32_t end = millis() + (uint32_t)(sec * 1000);
  servo.attach(SERVO_PIN, 500, 2500);
  if (SERVO_360) {
    servo.writeMicroseconds(1500 + SPIN_SPEED * 10);
    while (millis() < end) delay(10);
    servo.writeMicroseconds(1500);
    delay(100);
  } else {
    bool open = true;
    while (millis() < end) { servo.write(open ? OPEN_ANGLE : LOCK_ANGLE); open = !open; delay(SWEEP_MS); }
    servo.write(LOCK_ANGLE);
    delay(600);
  }
  servo.detach();
}

// SERVO,<deg>: 180 servo goes to that angle, 360 servo turns by that many degrees
void servoCmd(int deg) { if (SERVO_360) spinServo(deg); else moveServo(deg); }

void out(const String& s) {
  Serial.println(s);
  if (mode == GROUND) radioSend(s);
}

// power results are queued and radioed down in the next GROUND window (battery-only test, no USB)
String powerQueue[16]; int powerQ = 0;
void powerOut(const String& s) {
  Serial.println(s);
  if (mode == GROUND) { radioSend(s); return; }
  if (powerQ < 16) powerQueue[powerQ++] = s;
}
void flushPowerQueue() {
  for (int i = 0; i < powerQ; i++) { radioSend(powerQueue[i]); delay(20); }
  powerQ = 0;
}

float sumMA = 0, peakMA = 0, sumV = 0, cycleJ = 0; uint32_t nSamples = 0, lastSample = 0;
int testStage = 0, testCycles = 0;            // 0 off, 1 baseline, 2 optimized
float stE[2][4], stT[2][4];

void startPowerTest() {
  memset(stE, 0, sizeof stE); memset(stT, 0, sizeof stT);
  testStage = 1; testCycles = 0; baseline = true; cycleOn = true;
  cycleJ = 0; nSamples = 0; sumMA = sumV = peakMA = 0; mode = -1;
  powerOut("LOG,power ===== AUTO POWER TEST: 2 cycles BASELINE then 2 cycles OPTIMIZED (about 4 min) =====");
  enterMode(SUN);
}

void printSummary() {
  float tb = 0, to = 0;
  powerOut("LOG,power ===== POWER TEST RESULT (average of 2 cycles) =====");
  powerOut("LOG,power MODE      BASELINE    OPTIMIZED   SAVED");
  for (int m = 0; m < 4; m++) {
    float pb = stT[0][m] > 0 ? stE[0][m] / stT[0][m] * 1000 : 0, po = stT[1][m] > 0 ? stE[1][m] / stT[1][m] * 1000 : 0;
    tb += stE[0][m]; to += stE[1][m];
    char line[120];
    snprintf(line, sizeof line, "LOG,power %-8s  %6.0f mW   %6.0f mW   %5.1f %%", MODE_NAME[m], pb, po, pb > 0 ? (pb - po) / pb * 100 : 0);
    powerOut(line);
  }
  tb /= 2; to /= 2;
  char line[140];
  snprintf(line, sizeof line, "LOG,power CYCLE     %6.2f J     %6.2f J     %5.1f %%   (%.2f vs %.2f mWh per 60 s)", tb, to, tb > 0 ? (tb - to) / tb * 100 : 0, tb / 3.6, to / 3.6);
  powerOut(line);
  powerOut("LOG,power ===== TEST DONE - now running OPTIMIZED =====");
}

void samplePower() {
  if (!inaOK || millis() - lastSample < 100) return;
  lastSample = millis();
  float ma = ina.getCurrent_mA(), v = ina.getBusVoltage_V();
  sumMA += ma; sumV += v; nSamples++;
  if (ma > peakMA) peakMA = ma;
}

void reportPower(int m) {
  if (!inaOK || nSamples == 0 || m < 0) return;
  float avgMA = sumMA / nSamples, avgV = sumV / nSamples, sec = (millis() - modeStart) / 1000.0;
  float mw = avgMA * avgV, joules = mw / 1000.0 * sec;
  cycleJ += joules;
  if (testStage) { stE[testStage - 1][m] += joules; stT[testStage - 1][m] += sec; }
  String s = "LOG,power " + String(baseline ? "BASELINE " : "OPTIMIZED ") + MODE_NAME[m] + " avg=" + String(avgMA, 1) + "mA peak=" +
             String(peakMA, 1) + "mA V=" + String(avgV, 3) + " P=" + String(mw, 0) + "mW t=" + String(sec, 1) + "s E=" + String(joules, 2) + "J";
  powerOut(s); sdLog(s);
  if (m == SAFE) {
    s = "LOG,power " + String(baseline ? "BASELINE" : "OPTIMIZED") + " cycle total E=" + String(cycleJ, 2) + "J (" + String(cycleJ / 3.6, 2) + " mWh)";
    powerOut(s); sdLog(s); cycleJ = 0;
    if (testStage && ++testCycles == 2) {
      if (testStage == 1) { testStage = 2; testCycles = 0; baseline = false; powerOut("LOG,power ----- stage 1 done, starting OPTIMIZED -----"); }
      else { testStage = 0; printSummary(); }
    }
  }
  sumMA = sumV = peakMA = 0; nSamples = 0;
}

void enterMode(int m) {
  reportPower(mode);
  mode = m; modeStart = millis();
  bool wifiNeeded = baseline || !NOW_SLEEP || m == NADIR || m == GROUND;
  wifiPower(wifiNeeded);
  if (baseline) {
    setCpuFrequencyMhz(240); imuSleep(false);
    if (loraOK) LoRa.receive();
    out("LOG,mode " + String(MODE_NAME[m]) + " (baseline: all on)");
    if (m == GROUND) { flushPowerQueue(); camSend("PING"); }
    return;
  }
  switch (m) {
    case SUN:    setCpuFrequencyMhz(240); imuSleep(false); if (loraOK) LoRa.sleep();   break;
    case NADIR:  setCpuFrequencyMhz(240); imuSleep(false); if (loraOK) LoRa.sleep();   break;
    case GROUND: setCpuFrequencyMhz(240); imuSleep(false); if (loraOK) LoRa.receive(); break;
    case SAFE:   imuSleep(true); if (loraOK) LoRa.sleep(); setCpuFrequencyMhz(80);     break;
  }
  out("LOG,mode " + String(MODE_NAME[m]));
  if (m == GROUND) { flushPowerQueue(); camSend("PING"); }
}

void readTemp() {
  if (millis() - lastDht < 2000) return;
  if (mode == SAFE && !baseline && !isnan(tempC)) return;
  lastDht = millis();
  float t = dht.readTemperature();
  if (!isnan(t) && t > -40 && t < 85) { tempC = t; health |= 1 << 6; }
}

void sendTelemetry() {
  float vbat = inaOK ? ina.getBusVoltage_V() : 0, ima = inaOK ? ina.getCurrent_mA() : 0;
  float ax = 0, ay = 0, az = 1, gx = 0, gy = 0, gz = 0;
  bool imu = (mode != SAFE || baseline) && imuRead(ax, ay, az, gx, gy, gz);
  float roll = imu ? atan2(ay, az) * 57.3 - rollOff : 0, pitch = imu ? atan2(-ax, sqrt(ay * ay + az * az)) * 57.3 - pitchOff : 0;
  float t = isnan(tempC) ? temperatureRead() : tempC;
  String s = "TLM," + String(++seq) + "," + String(mode) + "," + String(vbat, 3) + "," + String((int)round(ima)) + "," +
             String(vbat, 2) + "," + String(t, 1) + "," + String(analogRead(PIN_LDR)) + "," +
             String(gx, 1) + "," + String(gy, 1) + "," + String(gz, 1) + "," + String(roll, 1) + "," + String(pitch, 1) + ",0," +
             "0,0," + String(sailDeployed ? 1 : 0) + "," + String(health) + "," + String(sdOK ? (uint32_t)(SD.usedBytes() / 1048576) : 0) + "," + String(millis());
  out(s);
}

void checkDetection() {
  if (!radarOn) return;
  radarPoll();
  bool moving = false;
  for (int i = 0; i < nTargets; i++) if (abs(tv[i]) > 15) moving = true;
  if (!moving || millis() - lastDet < 5000) return;
  lastDet = millis();
  char ev[8]; snprintf(ev, sizeof ev, "E%04lu", (unsigned long)++events);
  String s = "DET," + String(++seq) + "," + ev + "," + String(nTargets);
  for (int i = 0; i < nTargets; i++) s += "," + String(tx[i]) + "," + String(ty[i]) + "," + String(tv[i]);
  out(s); sdLog(s);
  camSend("CAP," + String(ev));                                      // camera takes the detection photo and sends it to the ground
}

void handleCommand(String line, bool fromRadio = false) {
  line.trim();
  if (!line.startsWith("CMD,")) return;
  int a = line.indexOf(','), b = line.indexOf(',', a + 1), c = line.indexOf(',', b + 1);
  String cs = line.substring(a + 1, b);
  String name = c > 0 ? line.substring(b + 1, c) : line.substring(b + 1);
  String arg = c > 0 ? line.substring(c + 1) : "";
  int ok = 1;
  if (name == "PING") {}
  else if (name == "SCAN")      { scanBus(Wire, "gyro 21/22"); scanBus(Wire1, "ina 32/33"); }
  else if (name == "MODE")      { int m = arg.toInt(); if (m == 4) { cycleOn = true; enterMode(SUN); } else if (m < 0 || m > 3) ok = 0; else { cycleOn = false; enterMode(m); } }
  else if (name == "CYCLE")     { cycleOn = true; enterMode(SUN); }
  else if (name == "RADAR")     radarOn = arg.toInt() != 0;
  else if (name == "POWERTEST") startPowerTest();
  else if (name == "BASELINE")  { testStage = 0; baseline = true;  cycleOn = true; cycleJ = 0; nSamples = 0; sumMA = sumV = peakMA = 0; mode = -1; enterMode(SUN); }
  else if (name == "OPTIMIZED") { testStage = 0; baseline = false; cycleOn = true; cycleJ = 0; nSamples = 0; sumMA = sumV = peakMA = 0; mode = -1; enterMode(SUN); }
  else if (name == "CAPTURE")   { char ev[8]; snprintf(ev, sizeof ev, "C%04lu", (unsigned long)(seq % 10000)); camSend("CAP," + String(ev)); }
  else if (name == "TLM_RATE")  { int r = arg.toInt(); if (r >= 1 && r <= 60) tlmPeriod = r * 1000UL; else ok = 0; }
  else if (name == "ZERO_ATT")  { float ax, ay, az, gx, gy, gz; if (imuRead(ax, ay, az, gx, gy, gz)) { rollOff = atan2(ay, az) * 57.3; pitchOff = atan2(-ax, sqrt(ay * ay + az * az)) * 57.3; } else ok = 0; }
  else if (name == "SAIL_ARM")  { sailArmed = true; sailArmedAt = millis(); out("LOG,sail ARMED, send SAIL_DEPLOY within 2 min"); }
  else if (name == "SAIL_DISARM") { sailArmed = false; sailDeployed = false; if (!SERVO_360) moveServo(LOCK_ANGLE); out("LOG,sail disarmed"); }
  else if (name == "SAIL_DEPLOY") {
    if (sailArmed && millis() - sailArmedAt < ARM_WINDOW) {
      out("LOG,sail DEPLOYING");
      if (SERVO_360) spinServo(DEPLOY_DEG); else moveServo(OPEN_ANGLE);
      sailArmed = false; sailDeployed = true;
    }
    else { ok = 0; out("LOG,sail deploy refused: send SAIL_ARM first"); }
  }
  else if (name == "SERVO")      { int d = arg.toInt(); if (d < -1080 || d > 1080 || (!SERVO_360 && d < 0)) ok = 0; else { servoCmd(d); out("LOG,servo " + String(SERVO_360 ? "turned " : "at ") + String(d) + " deg"); } }
  else if (name == "SPIN")       { float t = arg.toFloat(); if (t >= 0.5 && t <= 20) { out("LOG,servo spinning " + String(t, 1) + " s"); spinFor(t); } else ok = 0; }
  else if (name == "SERVO_TIME") { int t = arg.toInt(); if (t >= 100 && t <= 5000) { turnMs = t; out("LOG,servo one turn = " + String(t) + " ms"); } else ok = 0; }
  else if (name == "SD_DUMP") {
    if (!sdOK) ok = 0;
    else { File f = SD.open("/madar_log.csv"); while (f && f.available()) Serial.println("LOG,sd " + f.readStringUntil('\n')); if (f) f.close(); }
  }
  else if (name == "WHEEL" || name == "WHEEL_STOP") { ok = 0; out("LOG,no reaction wheel fitted"); }
  else if (name == "REBOOT")    {}
  else ok = 0;
  String ack = "ACK," + name + "," + String(ok) + "," + cs;
  lastAckLine = ack;
  out(ack);
  if (fromRadio && mode != GROUND) radioSend(ack);
  if (name == "REBOOT") { delay(500); ESP.restart(); }
}

uint32_t lastRadioSeq = 0;
String lastCmd, lastAck;

// a command from the ground station, by LoRa or ESP-NOW (the same command often arrives on both)
void handleUplink(String p, const String& via) {
  p.trim();
  if (SECURE) {
    String cmd; uint32_t cseq;
    if (!decryptCmd(p, cmd, cseq)) { Serial.println("LOG,radio rejected: not ours or wrong key (" + via + ")"); return; }
    if (cmd == lastCmd) { radioSend(lastAck); return; }                       // repeated or second link: answer again, don't run twice
    bool ping = cmd.indexOf(",PING") > 0;
    if (!ping && cseq <= lastRadioSeq) { Serial.println("LOG,radio rejected: replayed command #" + String(cseq)); return; }
    if (!ping) lastRadioSeq = cseq;
    Serial.println("LOG,radio cmd ok " + via + " " + cmd);
    lastCmd = cmd; handleCommand(cmd, true); lastAck = lastAckLine;
    return;
  }
  Serial.println("LOG,radio rx " + via + " " + p);
  if (p.startsWith("CMD,")) {
    if (p == lastCmd) { radioSend(lastAck); return; }
    lastCmd = p; handleCommand(p, true); lastAck = lastAckLine;
  }
  else if (p.startsWith("PING")) radioSend("LOG,pong " + via);
}

void readRadio() {
  if (!loraOK || !LoRa.parsePacket()) return;
  String p; while (LoRa.available()) p += (char)LoRa.read();
  handleUplink(p, "lora rssi=" + String(LoRa.packetRssi()));
}

void readNow() {
  while (nowTail != nowHead) {
    NowMsg& m = nowQ[nowTail];
    String d = m.d; uint8_t from = m.from;
    nowTail = (nowTail + 1) % 6;
    if (from == 1) handleUplink(d, "espnow");
    else { health |= 1 << 4; out("LOG,camera " + d); }                 // camera answered (PONG / OK,<photo>)
  }
}

void sendRadarMap() {
  if (mode != NADIR || !radarOn || millis() - lastRad < 1000 || millis() - lastRadarFrame > 1000) return;
  lastRad = millis();
  String s = "RAD," + String(++seq);
  for (int i = 0; i < nTargets; i++) s += "," + String(tx[i]) + "," + String(ty[i]) + "," + String(tv[i]);
  out(s);
}

void readUsb() {
  while (Serial.available()) {
    char ch = Serial.read();
    if (ch == '\n' || ch == '\r') {
      if (usbLine.length()) {
        if (usbLine.startsWith("CMD,")) handleCommand(usbLine);
        else { String u = usbLine; u.toUpperCase(); handleCommand("CMD,0," + u); }
      }
      usbLine = "";
    } else if (usbLine.length() < 120) usbLine += ch;
  }
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Radar.setRxBufferSize(1024);
  Radar.begin(256000, SERIAL_8N1, RADAR_RX, RADAR_TX);
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_LDR, ADC_11db);
  Wire.begin(IMU_SDA, IMU_SCL);
  Wire1.begin(INA_SDA, INA_SCL);
  inaOK = ina.begin(&Wire1);                                   if (inaOK) health |= 1 << 1;
  for (uint8_t a : { 0x68, 0x69 }) { Wire.beginTransmission(a); if (Wire.endTransmission() == 0) { IMU = a; imuOK = true; break; } }
  if (imuOK) { health |= 1; imuSleep(false); }
  scanBus(Wire, "gyro 21/22"); scanBus(Wire1, "ina 32/33");
  dht.begin();
  pinMode(SD_CS, OUTPUT); digitalWrite(SD_CS, HIGH);
  SPI.begin(18, 19, 23);
  LoRa.setPins(LORA_NSS, LORA_RST, LORA_DIO0);
  loraOK = LoRa.begin(433E6);
  if (loraOK) { LoRa.setSpreadingFactor(9); LoRa.setSignalBandwidth(125E3); LoRa.setCodingRate4(5); LoRa.setSyncWord(0x12); LoRa.enableCrc(); health |= 1 << 2; }
  sdOK = SD.begin(SD_CS, SPI, 4000000);                        if (sdOK) health |= 1 << 5;
  ESP32PWM::allocateTimer(0);
  servo.setPeriodHertz(50);
  if (!SERVO_360) moveServo(LOCK_ANGLE);                       health |= 1 << 8;
  health |= 1 << 10;                                           // LDR
  initNow();
  camSend("PING");
  Serial.printf("LOG,MADAR-1 main boot ina=%d imu=%d lora=%d sd=%d espnow=%d\n", inaOK, imuOK, loraOK, sdOK, nowOK);
  Serial.println("LOG,type POWERTEST to run stage 1 + 2, or BASELINE / OPTIMIZED by hand");
  if (RADIO_TEST) { cycleOn = false; enterMode(GROUND); out("LOG,RADIO_TEST: holding GROUND mode, telemetry by radio every second"); }
  else if (AUTO_POWERTEST && inaOK) startPowerTest(); else enterMode(SUN);
}

void loop() {
  if (cycleOn && millis() - modeStart >= MODE_MS[mode]) enterMode((mode + 1) % 4);
  readUsb();
  readRadio();
  readNow();
  sendRadarMap();
  if (mode == NADIR || baseline) checkDetection(); else while (Radar.available()) Radar.read();
  readTemp();
  samplePower();
  uint32_t period = (mode == SAFE && !baseline) ? max(tlmPeriod, (uint32_t)2000) : tlmPeriod;
  if (millis() - lastTlm >= period) { lastTlm = millis(); sendTelemetry(); }
  delay(mode == SAFE && !baseline ? 20 : 2);
}