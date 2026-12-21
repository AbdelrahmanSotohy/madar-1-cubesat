// MADAR-1 LoRa wiring finder (ESP32-C3 SuperMini)
// Tries every way the 6 wired pins could be connected to SCK / MISO / MOSI / NSS
// and reports the combination where the SX1278 answers with its ID 0x12.
#include <Arduino.h>
#include <SPI.h>

const int PINS[] = {3, 4, 5, 6, 7, 10};   // the pins you wired to the LoRa module
const int N = 6;

uint8_t tryRead(int sck, int miso, int mosi, int nss) {
  SPI.end();
  for (int i = 0; i < N; i++) { pinMode(PINS[i], OUTPUT); digitalWrite(PINS[i], HIGH); }  // RST/NSS idle high
  pinMode(miso, INPUT);
  delay(5);
  SPI.begin(sck, miso, mosi, nss);
  pinMode(nss, OUTPUT); digitalWrite(nss, HIGH);
  SPI.beginTransaction(SPISettings(500000, MSBFIRST, SPI_MODE0));
  digitalWrite(nss, LOW);
  SPI.transfer(0x42);
  uint8_t v = SPI.transfer(0x00);
  digitalWrite(nss, HIGH);
  SPI.endTransaction();
  return v;
}

void scan() {
  int found = 0, nonzero = 0;
  Serial.println("Scanning all wiring combinations...");
  for (int a = 0; a < N; a++) for (int b = 0; b < N; b++) for (int c = 0; c < N; c++) for (int d = 0; d < N; d++) {
    if (a == b || a == c || a == d || b == c || b == d || c == d) continue;
    uint8_t v = tryRead(PINS[a], PINS[b], PINS[c], PINS[d]);
    if (v == 0x12) {
      found++;
      Serial.printf(">>> FOUND: SCK=%d  MISO=%d  MOSI=%d  NSS=%d  (ID 0x12)\n", PINS[a], PINS[b], PINS[c], PINS[d]);
    } else if (v != 0x00 && v != 0xFF) nonzero++;
  }
  if (found) Serial.println("Use the FOUND pins in main.cpp. The remaining two pins are RST and DIO0.");
  else Serial.printf("No combination answered 0x12 (%d gave other values). The module is not getting power,\n"
                     "a wire is broken, or it is not an SX1278 (Ra-02). Measure 3.3V at the module.\n", nonzero);
}

void setup() {
  Serial.begin(115200);
  delay(2000);
  scan();
  Serial.println("Type S and Enter to scan again.");
}

void loop() {
  if (Serial.available()) { char c = Serial.read(); if (c == 'S' || c == 's') scan(); }
}
