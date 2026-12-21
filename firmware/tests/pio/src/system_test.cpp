// MADAR-1 full system test: LoRa, gyro, DHT22, LDR, INA219, LD2450 radar
#include <Arduino.h>
#include <Wire.h>
#include <SPI.h>
#include <DHT.h>
#include <Adafruit_INA219.h>
#include <math.h>

#define LORA_CS    5
#define LORA_RST  14
#define LORA_SCK  18
#define LORA_MISO 19
#define LORA_MOSI 23
#define MPU_ADDR  0x68
#define IMU_SDA   21
#define IMU_SCL   22
#define INA_SDA   32
#define INA_SCL   33
#define DHTPIN     4
#define LDR_PIN   34
#define RADAR_RX  16
#define RADAR_TX  17
#define RADAR_BAUD 256000

DHT dht(DHTPIN, DHT22);
Adafruit_INA219 ina;
HardwareSerial Radar(2);
SPISettings loraSPI(1000000, MSBFIRST, SPI_MODE0);

bool gyroReady = false, inaReady = false;
float tempC = NAN, hum = NAN;
unsigned long lastPrint = 0, lastDht = 0, lastFrame = 0;

// ---------------- LoRa
uint8_t loraReg(uint8_t a) {
  SPI.beginTransaction(loraSPI);
  digitalWrite(LORA_CS, LOW); SPI.transfer(a & 0x7F); uint8_t v = SPI.transfer(0); digitalWrite(LORA_CS, HIGH);
  SPI.endTransaction();
  return v;
}

// ---------------- Gyro
bool mpuWrite(uint8_t r, uint8_t v) { Wire.beginTransmission(MPU_ADDR); Wire.write(r); Wire.write(v); return Wire.endTransmission() == 0; }
bool mpuRead(uint8_t r, uint8_t* buf, uint8_t n) {
  Wire.beginTransmission(MPU_ADDR); Wire.write(r);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(MPU_ADDR, n) != n) return false;
  for (int i = 0; i < n; i++) buf[i] = Wire.read();
  return true;
}

// ---------------- Radar (LD2450)
uint8_t frame[30]; int pos = 0;
uint8_t lastGood[30];
unsigned long validFrames = 0, framesThisSec = 0;
const uint8_t HDR[4] = { 0xAA, 0xFF, 0x03, 0x00 };

int decodeSigned(uint16_t raw) { int m = raw & 0x7FFF; return (raw & 0x8000) ? m : -m; }
uint16_t rd16(const uint8_t* f, int i) { return f[i] | (f[i + 1] << 8); }

void pollRadar() {
  while (Radar.available()) {
    uint8_t b = Radar.read();
    if (pos < 4) {
      if (b == HDR[pos]) frame[pos++] = b;
      else { pos = (b == 0xAA) ? 1 : 0; if (pos) frame[0] = b; }
      continue;
    }
    frame[pos++] = b;
    if (pos == 30) {
      if (frame[28] == 0x55 && frame[29] == 0xCC) { memcpy(lastGood, frame, 30); validFrames++; framesThisSec++; lastFrame = millis(); }
      pos = 0;
    }
  }
}

void printRadar() {
  if (validFrames == 0 || millis() - lastFrame > 3000) {
    Serial.printf("Radar  : FAIL - no valid frames (total %lu)\n", validFrames);
    return;
  }
  Serial.printf("Radar  : PASS - %lu frames/s, total %lu\n", framesThisSec, validFrames);
  int n = 0;
  for (int i = 0; i < 3; i++) {
    int o = 4 + i * 8;
    uint16_t rx = rd16(lastGood, o), ry = rd16(lastGood, o + 2), rv = rd16(lastGood, o + 4), rr = rd16(lastGood, o + 6);
    if (!rx && !ry && !rv && !rr) continue;
    n++;
    int x = decodeSigned(rx), y = decodeSigned(ry), v = decodeSigned(rv);
    Serial.printf("         T%d  x=%5d mm  y=%5d mm  dist=%.2f m  speed=%4d cm/s%s\n",
                  i + 1, x, y, sqrtf((float)x * x + (float)y * y) / 1000.0f, v, abs(v) > 15 ? "  <- MOVING" : "");
  }
  if (!n) Serial.println("         no targets");
}

// ---------------- setup / loop
void setup() {
  Serial.begin(115200);
  delay(1000);
  Serial.println("\n===== MADAR-1 SYSTEM TEST =====");

  pinMode(LORA_CS, OUTPUT); digitalWrite(LORA_CS, HIGH);
  pinMode(LORA_RST, OUTPUT);
  SPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI, LORA_CS);
  digitalWrite(LORA_RST, LOW); delay(10); digitalWrite(LORA_RST, HIGH); delay(100);

  Wire.begin(IMU_SDA, IMU_SCL);
  uint8_t id = 0;
  if (mpuRead(0x75, &id, 1)) {
    Serial.printf("Gyro WHO_AM_I: 0x%02X\n", id);
    if (id == 0x68 || id == 0x70 || id == 0x71 || id == 0x73) gyroReady = mpuWrite(0x6B, 0x00) && mpuWrite(0x1B, 0x00);
  }

  Wire1.begin(INA_SDA, INA_SCL);
  inaReady = ina.begin(&Wire1);

  dht.begin();

  analogReadResolution(12);
  analogSetPinAttenuation(LDR_PIN, ADC_11db);
  pinMode(LDR_PIN, INPUT);

  Radar.setRxBufferSize(1024);
  Radar.begin(RADAR_BAUD, SERIAL_8N1, RADAR_RX, RADAR_TX);
}

void loop() {
  pollRadar();

  if (millis() - lastDht >= 2000) {
    lastDht = millis();
    hum = dht.readHumidity(); tempC = dht.readTemperature();
  }

  if (millis() - lastPrint < 1000) return;
  lastPrint = millis();

  Serial.printf("\n---- t=%lus ----\n", millis() / 1000);

  uint8_t ver = loraReg(0x42);
  Serial.printf("LoRa   : 0x%02X %s\n", ver, ver == 0x12 ? "PASS" : "FAIL");

  uint8_t g[6];
  if (gyroReady && mpuRead(0x43, g, 6)) {
    int16_t x = (g[0] << 8) | g[1], y = (g[2] << 8) | g[3], z = (g[4] << 8) | g[5];
    Serial.printf("Gyro   : PASS  X=%.2f Y=%.2f Z=%.2f deg/s\n", x / 131.0, y / 131.0, z / 131.0);
  } else Serial.println("Gyro   : FAIL");

  if (isnan(tempC) || isnan(hum)) Serial.println("Temp   : FAIL - DHT22 read failed");
  else Serial.printf("Temp   : PASS  %.1f C  humidity %.1f %%\n", tempC, hum);

  long tot = 0;
  for (int i = 0; i < 10; i++) { tot += analogRead(LDR_PIN); pollRadar(); delay(2); }
  int ldr = tot / 10;
  Serial.printf("Light  : %d / 4095  %s\n", ldr, ldr <= 1000 ? "BRIGHT" : ldr <= 3000 ? "MODERATE" : "DARK");

  if (inaReady) Serial.printf("INA219 : PASS  %.2f V  %.1f mA  %.0f mW\n", ina.getBusVoltage_V(), ina.getCurrent_mA(), ina.getPower_mW());
  else Serial.println("INA219 : FAIL - not found on SDA32/SCL33");

  printRadar();
  framesThisSec = 0;
}
