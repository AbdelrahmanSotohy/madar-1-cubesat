
#include <Arduino.h>
#include <math.h>

// ===== HLK-LD2450 RADAR =====
#define RADAR_RX 16
#define RADAR_TX 17
#define RADAR_BAUD 256000

HardwareSerial Radar(2);

uint8_t frame[30];
int position = 0;

unsigned long lastFrame = 0;
unsigned long lastPrint = 0;
unsigned long lastWarning = 0;
unsigned long validFrames = 0;

// Read unsigned 16-bit little-endian data
uint16_t read16(int index) {
  return (uint16_t)frame[index] |
         ((uint16_t)frame[index + 1] << 8);
}

// LD2450 uses a 15-bit magnitude with sign bit
int decodeSigned(uint16_t raw) {
  int magnitude = raw & 0x7FFF;
  return (raw & 0x8000) ? magnitude : -magnitude;
}

void printTargets() {
  Serial.println("---------------------------");
  Serial.println("MADAR-1 RADAR TEST");
  Serial.print("Valid frames: ");
  Serial.println(validFrames);

  int targets = 0;

  for (int i = 0; i < 3; i++) {
    int offset = 4 + i * 8;

    uint16_t rawX = read16(offset);
    uint16_t rawY = read16(offset + 2);
    uint16_t rawSpeed = read16(offset + 4);
    uint16_t resolution = read16(offset + 6);

    // Empty target slot
    if (rawX == 0 && rawY == 0 &&
        rawSpeed == 0 && resolution == 0) {
      continue;
    }

    targets++;

    int x = decodeSigned(rawX);
    int y = decodeSigned(rawY);
    int speed = decodeSigned(rawSpeed);

    float distance = sqrtf((float)x * x +
                           (float)y * y) / 1000.0f;

    Serial.print("TARGET ");
    Serial.println(i + 1);

    Serial.print("X: ");
    Serial.print(x);
    Serial.println(" mm");

    Serial.print("Y: ");
    Serial.print(y);
    Serial.println(" mm");

    Serial.print("Distance: ");
    Serial.print(distance, 2);
    Serial.println(" m");

    Serial.print("Speed: ");
    Serial.print(speed);
    Serial.println(" cm/s");
  }

  if (targets == 0) {
    Serial.println("No targets detected");
  } else {
    Serial.print("Targets detected: ");
    Serial.println(targets);
  }
}

void setup() {
  Serial.begin(115200);
  delay(1000);

  Radar.setRxBufferSize(1024);
  Radar.begin(RADAR_BAUD, SERIAL_8N1,
              RADAR_RX, RADAR_TX);

  Serial.println("MADAR-1 RADAR INITIALIZED");
  Serial.println("Waiting for radar data...");
}

void loop() {
  while (Radar.available()) {
    uint8_t incoming = Radar.read();

    // Synchronize with the 4-byte frame header
    const uint8_t header[4] = {
      0xAA, 0xFF, 0x03, 0x00
    };

    if (position < 4) {
      if (incoming == header[position]) {
        frame[position++] = incoming;
      } else {
        position = (incoming == 0xAA) ? 1 : 0;
        if (position == 1) frame[0] = incoming;
      }
      continue;
    }

    frame[position++] = incoming;

    if (position == 30) {
      if (frame[28] == 0x55 &&
          frame[29] == 0xCC) {

        validFrames++;
        lastFrame = millis();

        // Print once each second
        if (millis() - lastPrint >= 1000) {
          printTargets();
          lastPrint = millis();
        }
      }

      position = 0;
    }
  }

  if (millis() - lastFrame > 3000 &&
      millis() - lastWarning > 3000) {
    Serial.println("WARNING: No valid radar frames");
    lastWarning = millis();
  }
}
