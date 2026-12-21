#include <SPI.h>

#define LORA_CS    5
#define LORA_RST   14
#define LORA_SCK   18
#define LORA_MISO  19
#define LORA_MOSI  23

SPISettings loraSPI(1000000, MSBFIRST, SPI_MODE0);

uint8_t readRegister(uint8_t address) {
  SPI.beginTransaction(loraSPI);

  digitalWrite(LORA_CS, LOW);
  SPI.transfer(address & 0x7F);
  uint8_t value = SPI.transfer(0x00);
  digitalWrite(LORA_CS, HIGH);

  SPI.endTransaction();
  return value;
}

void setup() {
  Serial.begin(115200);
  delay(1500);

  pinMode(LORA_CS, OUTPUT);
  digitalWrite(LORA_CS, HIGH);

  pinMode(LORA_RST, OUTPUT);
  digitalWrite(LORA_RST, HIGH);

  SPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI, LORA_CS);

  // Reset LoRa module
  digitalWrite(LORA_RST, LOW);
  delay(10);
  digitalWrite(LORA_RST, HIGH);
  delay(100);

  Serial.println("MADAR-1 LoRa Diagnostic");
  Serial.println("----------------------");
}

void loop() {
  uint8_t version = readRegister(0x42);

  Serial.print("LoRa Version Register: 0x");
  if (version < 16) Serial.print("0");
  Serial.println(version, HEX);

  if (version == 0x12) {
    Serial.println("PASS - SX1278 responding!");
  } else {
    Serial.println("FAIL - No valid SX1278 response");
  }
Serial.println();
delay(2000);
}
  