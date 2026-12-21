// MADAR-1 link security (shared by the satellite and the ground station)
// Telemetry  sat -> ground : MD1,<payload>,<hmac 8 bytes hex>              (readable, cannot be faked)
// Commands   ground -> sat : MD1C,<seq>,<aes-gcm ciphertext hex>,<tag hex> (secret, cannot be faked)
#pragma once
#include <Arduino.h>
#include "mbedtls/gcm.h"
#include "mbedtls/md.h"
#include "secrets.h"   // copy secrets.example.h to secrets.h and fill in your own keys

#define SECURE   true        // false = plain packets (use if the secure link gives trouble)
#define TEAM_TAG "MD1"

// shared secret keys come from secrets.h (git-ignored) - same file for both boards
static const uint8_t AES_KEY[16]  = MADAR_AES_KEY;
static const uint8_t HMAC_KEY[16] = MADAR_HMAC_KEY;

static String toHex(const uint8_t* b, size_t n) {
  static const char* H = "0123456789abcdef";
  String s; s.reserve(n * 2);
  for (size_t i = 0; i < n; i++) { s += H[b[i] >> 4]; s += H[b[i] & 15]; }
  return s;
}
static int fromHex(const String& s, uint8_t* out, size_t max) {
  if (s.length() % 2 || s.length() / 2 > max) return -1;
  for (size_t i = 0; i < s.length() / 2; i++) {
    char h = s[2 * i], l = s[2 * i + 1];
    int a = isdigit(h) ? h - '0' : (tolower(h) - 'a' + 10), b = isdigit(l) ? l - '0' : (tolower(l) - 'a' + 10);
    if (a < 0 || a > 15 || b < 0 || b > 15) return -1;
    out[i] = (a << 4) | b;
  }
  return s.length() / 2;
}

static String hmac8(const String& msg) {
  uint8_t mac[32];
  mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), HMAC_KEY, sizeof HMAC_KEY,
                  (const uint8_t*)msg.c_str(), msg.length(), mac);
  return toHex(mac, 8);
}

// sat -> ground
static String signPacket(const String& payload) {
  String body = String(TEAM_TAG) + "," + payload;
  return body + "," + hmac8(body);
}
// returns true and the payload if the signature is right
static bool verifyPacket(const String& pkt, String& payload) {
  if (!pkt.startsWith(String(TEAM_TAG) + ",")) return false;
  int k = pkt.lastIndexOf(',');
  if (k < 0) return false;
  String body = pkt.substring(0, k), tag = pkt.substring(k + 1);
  if (tag != hmac8(body)) return false;
  payload = body.substring(strlen(TEAM_TAG) + 1);
  return true;
}

static void makeIv(uint32_t seq, uint8_t iv[12]) {
  memset(iv, 0, 12);
  memcpy(iv, "MD1C", 4);
  iv[8] = seq >> 24; iv[9] = seq >> 16; iv[10] = seq >> 8; iv[11] = seq;
}

// ground -> sat: plain "CMD,<seq>,NAME[,arg]" -> "MD1C,<seq>,<ct>,<tag>"
static String encryptCmd(const String& cmd, uint32_t seq) {
  uint8_t iv[12], ct[200], tag[16];
  size_t n = min((size_t)cmd.length(), sizeof ct);
  makeIv(seq, iv);
  String aad = "MD1C," + String(seq);
  mbedtls_gcm_context g; mbedtls_gcm_init(&g);
  mbedtls_gcm_setkey(&g, MBEDTLS_CIPHER_ID_AES, AES_KEY, 128);
  mbedtls_gcm_crypt_and_tag(&g, MBEDTLS_GCM_ENCRYPT, n, iv, 12, (const uint8_t*)aad.c_str(), aad.length(),
                            (const uint8_t*)cmd.c_str(), ct, 16, tag);
  mbedtls_gcm_free(&g);
  return aad + "," + toHex(ct, n) + "," + toHex(tag, 16);
}

// returns true and the plain command if the packet is genuine
static bool decryptCmd(const String& pkt, String& cmd, uint32_t& seq) {
  if (!pkt.startsWith("MD1C,")) return false;
  int a = pkt.indexOf(','), b = pkt.indexOf(',', a + 1), c = pkt.indexOf(',', b + 1);
  if (b < 0 || c < 0) return false;
  seq = pkt.substring(a + 1, b).toInt();
  uint8_t ct[200], tag[16], pt[201], iv[12];
  int n = fromHex(pkt.substring(b + 1, c), ct, sizeof ct);
  if (n <= 0 || fromHex(pkt.substring(c + 1), tag, 16) != 16) return false;
  makeIv(seq, iv);
  String aad = pkt.substring(0, b);
  mbedtls_gcm_context g; mbedtls_gcm_init(&g);
  mbedtls_gcm_setkey(&g, MBEDTLS_CIPHER_ID_AES, AES_KEY, 128);
  int r = mbedtls_gcm_auth_decrypt(&g, n, iv, 12, (const uint8_t*)aad.c_str(), aad.length(), tag, 16, ct, pt);
  mbedtls_gcm_free(&g);
  if (r != 0) return false;
  pt[n] = 0; cmd = String((char*)pt);
  return true;
}
