
#include <Wire.h>

#define MPU_ADDR 0x68
#define SDA_PIN 21
#define SCL_PIN 22

bool gyroReady = false;

bool writeRegister(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

bool readRegister(uint8_t reg, uint8_t &value) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);

  if (Wire.endTransmission(false) != 0)
    return false;

  if (Wire.requestFrom(MPU_ADDR, 1) != 1)
    return false;

  value = Wire.read();
  return true;
}

bool readGyro(float &gx, float &gy, float &gz) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x43);

  if (Wire.endTransmission(false) != 0)
    return false;

  if (Wire.requestFrom(MPU_ADDR, 6) != 6)
    return false;

  int16_t rawX = (Wire.read() << 8) | Wire.read();
  int16_t rawY = (Wire.read() << 8) | Wire.read();
  int16_t rawZ = (Wire.read() << 8) | Wire.read();

  gx = rawX / 131.0;
  gy = rawY / 131.0;
  gz = rawZ / 131.0;

  return true;
}

void setup() {
  Serial.begin(115200);
  Wire.begin(SDA_PIN, SCL_PIN);

  delay(1000);

  Serial.println("MADAR-1 GYROSCOPE TEST");

  uint8_t id = 0;

  if (readRegister(0x75, id)) {
    Serial.print("WHO_AM_I: 0x");
    Serial.println(id, HEX);

    if (id == 0x70 || id == 0x68 ||
        id == 0x71 || id == 0x73) {

      bool wakeOK = writeRegister(0x6B, 0x00);
      bool rangeOK = writeRegister(0x1B, 0x00);

      gyroReady = wakeOK && rangeOK;
    }
  }

  if (gyroReady) {
    Serial.println("GYROSCOPE INITIALIZED");
  } else {
    Serial.println("GYROSCOPE INITIALIZATION FAILED");
  }
}

void loop() {
  float gx, gy, gz;

  if (gyroReady && readGyro(gx, gy, gz)) {
    Serial.print("GYRO X: ");
    Serial.print(gx, 2);

    Serial.print(" | Y: ");
    Serial.print(gy, 2);

    Serial.print(" | Z: ");
    Serial.print(gz, 2);

    Serial.println(" deg/s");
  } else {
    Serial.println("GYRO READ FAILED");
  }

  delay(1000);
}

