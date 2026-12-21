// MADAR-1 gyro test (MPU6050 on SDA 21 / SCL 22)
#include <Arduino.h>
#include <Wire.h>

int SDA_PIN = 21, SCL_PIN = 22;
uint8_t addr = 0;

uint8_t readReg(uint8_t reg) {
  Wire.beginTransmission(addr); Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return 0xFF;
  if (Wire.requestFrom(addr, (uint8_t)1) != 1) return 0xFF;
  return Wire.read();
}

bool findGyro(int sda, int scl) {
  Wire.end();
  Wire.begin(sda, scl);
  Wire.setTimeOut(20);
  Serial.printf("\nScanning SDA=%d SCL=%d :", sda, scl);
  int n = 0; addr = 0;
  for (uint8_t a = 1; a < 127; a++) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) { Serial.printf(" 0x%02X", a); n++; if (a == 0x68 || a == 0x69) addr = a; }
  }
  if (!n) Serial.print(" nothing");
  Serial.println();
  return addr != 0;
}

void setup() {
  Serial.begin(115200);
  delay(800);
  Serial.println("\n=== MADAR-1 gyro test ===");
  pinMode(21, INPUT); pinMode(22, INPUT);
  Serial.printf("Idle line levels: pin21=%d pin22=%d (both should be 1)\n", digitalRead(21), digitalRead(22));

  if (findGyro(21, 22)) { SDA_PIN = 21; SCL_PIN = 22; }
  else if (findGyro(22, 21)) { SDA_PIN = 22; SCL_PIN = 21; Serial.println(">> Found with SDA/SCL SWAPPED - swap the two wires"); }

  if (!addr) {
    Serial.println("\nGYRO NOT FOUND");
    if (digitalRead(21) == 0 || digitalRead(22) == 0) Serial.println("A line reads 0 -> module has no power/GND, or a wire is shorted to GND");
    else Serial.println("Lines high but no reply -> check SDA/SCL go to the right pins, or the module is faulty");
    return;
  }

  uint8_t who = readReg(0x75);
  Serial.printf("Found at 0x%02X, WHO_AM_I=0x%02X (%s)\n", addr, who,
    who == 0x68 ? "MPU6050" : who == 0x70 ? "MPU6500" : who == 0x71 ? "MPU9250" : who == 0x72 ? "MPU6052C" : "unknown/clone");
  Wire.beginTransmission(addr); Wire.write(0x6B); Wire.write(0x00); Wire.endTransmission();
  Serial.println("Now tilt and rotate the board:");
}

void loop() {
  if (!addr) { delay(3000); if (findGyro(21, 22)) setup(); return; }
  Wire.beginTransmission(addr); Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(addr, (uint8_t)14) != 14) { Serial.println("read failed"); delay(500); return; }
  int16_t r[7]; for (int i = 0; i < 7; i++) r[i] = (Wire.read() << 8) | Wire.read();
  float ax = r[0] / 16384.0, ay = r[1] / 16384.0, az = r[2] / 16384.0;
  float roll = atan2(ay, az) * 57.3, pitch = atan2(-ax, sqrt(ay * ay + az * az)) * 57.3;
  Serial.printf("acc %.2f %.2f %.2f g | gyro %.1f %.1f %.1f dps | roll %.1f pitch %.1f | %.1f C\n",
    ax, ay, az, r[4] / 131.0, r[5] / 131.0, r[6] / 131.0, roll, pitch, r[3] / 340.0 + 36.53);
  delay(200);
}
