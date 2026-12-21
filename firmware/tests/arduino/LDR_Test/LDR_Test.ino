
#define LDR_PIN 34

const int NUM_SAMPLES = 10;

void setup() {
  Serial.begin(115200);

  // Configure ESP32 analog input
  analogReadResolution(12);
  analogSetPinAttenuation(LDR_PIN, ADC_11db);

  pinMode(LDR_PIN, INPUT);

  Serial.println("MADAR-1 Light Sensor Test");
  Serial.println("-------------------------");
}

void loop() {

  long total = 0;

  // Average 10 measurements
  for (int i = 0; i < NUM_SAMPLES; i++) {
    total += analogRead(LDR_PIN);
    delay(10);
  }

  int lightValue = total / NUM_SAMPLES;

  Serial.print("LDR Raw Value: ");
  Serial.print(lightValue);
  Serial.print(" / 4095");

  // Provisional thresholds based on earlier tests
  if (lightValue <= 1000) {
    Serial.println(" | BRIGHT");
  }
  else if (lightValue <= 3000) {
    Serial.println(" | MODERATE");
  }
  else {
    Serial.println(" | DARK");
  }

  delay(500);
}
