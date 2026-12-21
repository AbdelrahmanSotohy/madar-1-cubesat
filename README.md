# MADAR-1 CubeSat

**MADAR** stands for **M**ovement **A**nalysis, **D**etection **A**nd Autonomous **R**eporting.

MADAR-1 is a 1U CubeSat ground demonstrator built for the **SatForge 2026** competition, where our team was a **finalist**.

<img src="docs/images/madar-1-assembled.jpg" alt="MADAR-1 assembled, with the LoRa antenna and side solar panels" width="360">

![Ground station dashboard](docs/images/dashboard-overview.png)

## What it does

A small satellite that watches an area should not report every false alarm. MADAR-1 uses two sensors that check each other:

1. A mmWave radar looks for moving targets.
2. When it sees one, the main computer asks the camera for a photo.
3. The photo is sent to the ground station, which compares it with a reference photo to confirm the detection.
4. Telemetry and alerts go to the ground over LoRa, with ESP-NOW as a backup link.

The satellite also runs mission power modes, measures its own power use, and carries a servo-released drag sail for end-of-life.

This is a bench and ground demonstrator. It is not flight hardware and it has not been tested in space conditions.

## System overview

### Subsystems and hardware

| Subsystem | Hardware |
|---|---|
| Main computer (C&DH) | ESP32 DevKit |
| Payload: detection | HLK-LD2450 24 GHz mmWave radar (UART) |
| Payload: imaging | Freenove ESP32-WROVER camera board (GC0308 sensor), its own ESP32 |
| Communications | SX1278 Ra-02 LoRa module, 433 MHz, plus ESP-NOW (Wi-Fi channel 1) |
| Attitude sensing | MPU6500 gyro/accelerometer (I²C) |
| Power | 1-cell LiPo battery, TP4056 charger, MT3608 boost to 5 V, 3 solar panels, INA219 current/voltage sensor |
| Thermal | DHT22 temperature and humidity sensor |
| Sun sensing | LDR on an ADC pin |
| Mechanisms | MG90S servo that releases the drag sail |
| Data storage | microSD socket (not working in the final build, see Limitations) |
| Ground station | ESP32-C3 SuperMini with a second Ra-02 LoRa module, plus a Node.js web dashboard |

![Circuit diagram (Cirkit Designer)](docs/images/circuit-cirkit-designer.png)

![Hardware: frame, sail release servo and sail](docs/images/hardware-sail-and-frame.jpg)

The CAD assembly is in `cad/MADAR-01_Full_Assy_U.STEP` (exported from SolidWorks). The dashboard shows a mesh of the same model.

### Communication

- **LoRa:** 433 MHz, spreading factor 9, 125 kHz bandwidth, coding rate 4/5, sync word 0x12.
- **ESP-NOW backup:** the main ESP32 sends every downlink on both LoRa and ESP-NOW. The ground station sends every command on both links and drops duplicates.
- **Photos:** the camera sends JPEG photos to the ground station over ESP-NOW in 250-byte packets with a CRC32 check. The ground station passes them to the dashboard over USB.
- **Dashboard link:** the ESP32-C3 is plugged into a laptop. The dashboard reads it with Web Serial in Chrome or Edge, or with `tools/serial_bridge.py`.

### Security

Both boards use the mbedTLS library that comes with the ESP32 core.

- **Commands (ground to satellite):** encrypted with AES-128-GCM. The 12-byte IV is built from the command number, and a 16-byte tag rejects changed or fake commands. The satellite rejects any command number it has already seen, which blocks replayed commands.
- **Telemetry (satellite to ground):** readable, but each packet is signed with HMAC-SHA256 (cut to 8 bytes) plus a team tag. The ground station drops packets with a wrong signature.
- The keys live in `firmware/common/secrets.h`, which is not part of this repository. See [Generating your own keys](#generating-your-own-keys).

### Power modes

The satellite runs a 60-second demo cycle that stands in for one orbit:

| Mode | Time per cycle | What is switched off in optimised mode |
|---|---|---|
| SUN | 26.7 s | Wi-Fi off, LoRa radio asleep |
| PAYLOAD | 16.7 s | LoRa radio asleep (radar and camera active) |
| GROUND | 6.7 s | nothing: telemetry and commands are exchanged here |
| ECLIPSE | 10 s | Wi-Fi off, LoRa asleep, gyro asleep, CPU at 80 MHz |

In **baseline** mode everything stays on. The `POWERTEST` command runs two baseline cycles and two optimised cycles, measured by the INA219.

## Results

All numbers below come from our own bench tests.

**Competition:** finalist, SatForge 2026.

**Power test 1** (serial log, average of 2 cycles per setting):

| Mode | Baseline | Optimised | Saved |
|---|---|---|---|
| SUN | 871 mW | 804 mW | 7.6 % |
| PAYLOAD | 869 mW | 807 mW | 7.1 % |
| GROUND | 872 mW | 862 mW | 1.1 % |
| ECLIPSE | 869 mW | 785 mW | 9.6 % |
| **60 s cycle** | **52.21 J** | **48.51 J** | **7.1 %** |

![Power test 1](docs/images/power-test-serial-7.1-percent.png)

**Power test 2** (recorded on the dashboard): 40.15 J baseline, 39.75 J optimised per 60 s cycle, which is **1.0 %** less. The results differ a lot between runs, so more runs are needed before the saving can be called reliable.

![Power test 2](docs/images/power-test-dashboard-1.0-percent.png)

**Other bench readings:**

- Radar: 11 frames per second; a moving target tracked at 0.82 m.
- During a 19.5-minute telemetry session: battery 3.67–3.78 V, average current 179 mA, temperature 19.6–20.4 °C.

![System test serial output](docs/images/system-test-serial.png)
![Radar scope on the dashboard](docs/images/radar-scope.png)

A photo from the satellite camera (640×480, black and white):

![Camera frame](docs/images/camera-frame.png)

## Folder structure

```
firmware/
  common/              madar_secure.h (link security), secrets.example.h (copy to secrets.h)
  satellite-main/      main ESP32 flight software (PlatformIO)
  ground-station-c3/   ESP32-C3 LoRa + ESP-NOW gateway (PlatformIO)
  camera/              ESP32-WROVER camera controller (PlatformIO)
  tests/pio/           bench tests for the main ESP32 (system, gyro, servo, ESP-NOW)
  tests/lora-c3-scan/  wiring check for the C3 LoRa module
  tests/arduino/       single-sensor test sketches (Arduino IDE)
ground-station/        Node.js server + web dashboard (no npm install needed)
  public/              dashboard page, scripts, 3D model, bundled libraries
  tools/               serial_bridge.py for browsers without Web Serial
cad/                   SolidWorks STEP export of the assembly
docs/images/           photos, screenshots and the circuit diagram
```

## Generating your own keys

1. Copy `firmware/common/secrets.example.h` to `firmware/common/secrets.h`.
2. Make two new random 16-byte keys, one for `MADAR_AES_KEY` and one for `MADAR_HMAC_KEY`:

   ```bash
   python3 -c "import secrets; print(', '.join(f'0x{b:02x}' for b in secrets.token_bytes(16)))"
   ```

   Run it twice and paste each output between the braces.
3. Fill in the three MAC addresses. Each board prints its own MAC at boot. The `espnow_camera_test` env in `firmware/tests/pio` also prints it.
4. Set `CAM_AP_PASS` to a new password of at least 8 characters.
5. Use the **same** `secrets.h` for all boards. Never commit it: it is listed in `.gitignore`.

## Build and flash the firmware

You need [PlatformIO](https://platformio.org/) (VS Code extension or CLI). After creating `secrets.h`:

```bash
cd firmware/satellite-main     && pio run -t upload && pio device monitor
cd firmware/ground-station-c3  && pio run -t upload
cd firmware/camera             && pio run -t upload
```

Bench tests: `cd firmware/tests/pio && pio run -e system_test -t upload` (other envs: `gyro_test`, `servo_test`, `espnow_camera_test`).
The sketches in `firmware/tests/arduino/` open directly in the Arduino IDE.

Before a demo, set `AUTO_POWERTEST` to `false` in `firmware/satellite-main/src/main.cpp` if you do not want the power test to run at every boot.

## Run the ground station

You need Node.js 18 or newer. There are no packages to install.

```bash
cd ground-station
node server.js
```

Open http://localhost:3000 in Chrome or Edge, click **USB** and choose the ESP32-C3's port.

Optional keys: copy `.env.example` to `.env` and set `INGEST_KEY` and `COMMAND_KEY`. Then start with `node --env-file=.env server.js` (Node 20.6+), or set them as environment variables or hosting secrets. If they are set, type `COMMAND_KEY` in the dashboard's Settings before sending commands. Without keys the server is open to anyone who can reach it, so only run it keyless on your own computer.

For Firefox or Safari, use the serial bridge instead:

```bash
pip install pyserial
python tools/serial_bridge.py --port COM5 --server http://localhost:3000
```

The dashboard also has a clearly labelled simulator for showing the interface without hardware.

## Limitations

- It is a ground demonstrator: off-the-shelf boards, a 3D-printed frame, no radiation, vacuum or vibration testing.
- The microSD card did not mount in the final build, so on-board logging was not used.
- The satellite only listens for LoRa commands during its GROUND window (about 7 s per minute). The ground station repeats each command for up to 70 s to reach it, so commands can take up to a minute to be answered.
- The power saving was 7.1 % in one test and 1.0 % in another; it needs more runs.
- During testing the main ESP32 once stopped sending telemetry after about 27 minutes. The firmware has no watchdog yet.
- Photo confirmation is simple change detection against a reference frame; it is not object recognition.
- Link keys are pre-shared and the HMAC tag is cut to 8 bytes to keep packets small.
- ESP-NOW only works over short range.

## Team

- Abdelrahman Sotohy
- Abdulrahman Alshimmari
- Maher Mahroum

Author: Abdelrahman Sotohy · [GitHub](https://github.com/AbdelrahmanSotohy) · [LinkedIn](https://www.linkedin.com/in/abdelrahman-sotohy-6986b8369/)

## License

MIT, see [LICENSE](LICENSE). Third-party libraries keep their own licenses: see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
