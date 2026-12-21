// MADAR-1 servo release test (MG90S on GPIO2) - opens all arms / parachute
// Type: LOCK, OPEN, ARM, DEPLOY, or an angle 0-180 to fine-tune
#include <Arduino.h>
#include <ESP32Servo.h>

#define SERVO_PIN   2
#define LOCK_ANGLE  0      // horn holds the release loops
#define OPEN_ANGLE  180    // loops slide off the horn
#define ARM_WINDOW  60000  // DEPLOY only works within 60 s after ARM

Servo servo;
String usbLine;
uint32_t armedAt = 0;
bool armed = false;

void moveTo(int angle) {
  servo.attach(SERVO_PIN, 500, 2400);
  servo.write(angle);
  delay(800);                 // give it time to get there
  servo.detach();             // no holding current, no jitter
  Serial.printf("servo -> %d deg\n", angle);
}

void setup() {
  Serial.begin(115200);
  delay(500);
  ESP32PWM::allocateTimer(0);
  servo.setPeriodHertz(50);
  moveTo(LOCK_ANGLE);
  Serial.println("\n=== MADAR-1 servo release test ===");
  Serial.println("Commands: LOCK  OPEN  ARM  DEPLOY  or a number 0-180");
}

void loop() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c != '\n' && c != '\r') { if (usbLine.length() < 20) usbLine += c; continue; }
    usbLine.trim(); usbLine.toUpperCase();
    if (usbLine == "LOCK") { armed = false; moveTo(LOCK_ANGLE); }
    else if (usbLine == "OPEN") moveTo(OPEN_ANGLE);
    else if (usbLine == "ARM") { armed = true; armedAt = millis(); Serial.println("ARMED - send DEPLOY within 60 s"); }
    else if (usbLine == "DEPLOY") {
      if (armed && millis() - armedAt < ARM_WINDOW) { Serial.println("DEPLOYING"); moveTo(OPEN_ANGLE); armed = false; }
      else Serial.println("refused - send ARM first");
    }
    else if (usbLine.length() && isDigit(usbLine[0])) moveTo(constrain(usbLine.toInt(), 0, 180));
    usbLine = "";
  }
}
