#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <PubSubClient.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include "esp_camera.h"
#include "esp_timer.h"

#include "config.h"
#include "secrets.h"

#ifdef USE_CLOUD_TLS
  #include <WiFiClientSecure.h>
  #include <time.h>
  #include <sys/time.h>
  #include <esp_netif.h>
  WiFiClientSecure mqttNetClient;
  static bool g_timeSynced = false;
#else
  WiFiClient mqttNetClient;
#endif

#if ENABLE_SERIAL_DEBUG
  #define LOGF(...) Serial.printf(__VA_ARGS__)
  #define LOGLN(x)  Serial.println(x)
#else
  #define LOGF(...) do {} while (0)
  #define LOGLN(x)  do {} while (0)
#endif

// ---------------------------------------------------------------------------
// Trạng thái thiết bị & Topic MQTT
// ---------------------------------------------------------------------------
enum class DeviceMode {
  IDLE,
  LIVE_PREVIEW,
  ENROLL,
  ATTENDANCE
};

static DeviceMode g_mode = DeviceMode::IDLE;
static uint8_t g_flashLevel = 0;

static String g_topicTelemetry;
static String g_topicStatus;
static String g_topicCommand;
static String g_topicAck;
static String g_topicFeedback;

static PubSubClient g_mqtt(mqttNetClient);
static WebSocketsClient g_ws;
static unsigned long g_idleSinceMs = 0;
static bool g_wsEnabled = false;
static bool g_wsConnected = false;

// Cờ tác vụ chạy ngoài callback MQTT (tránh block/deadlock PubSubClient)
static bool g_pendingSnapshot = false;
static String g_snapshotCmdId;
static bool g_pendingReboot = false;
static unsigned long g_rebootAtMs = 0;

// Nháy LED feedback không chặn loop
static uint8_t g_blinkRemaining = 0;
static uint16_t g_blinkIntervalMs = 120;
static unsigned long g_lastBlinkMs = 0;
static bool g_ledOn = false;

// Buffer WebSocket tái sử dụng trong PSRAM
static uint8_t* g_wsSendBuf = nullptr;
static size_t g_wsSendBufCap = 0;

// ---------------------------------------------------------------------------
// Keep at most two JPEGs in flight: overlap upload with inference, never queue
// a long burst behind a slow uplink. The server may process only the newest.
struct StreamWindow {
  uint32_t sent = 0, through = 0;
  uint32_t progressMs = 0, sendMs[2] = {};
  uint8_t slow = 0, fast = 0;
  bool compress = false;

  void reset() {
    through = sent;  // keep sequence across reconnects and mode changes
    slow = fast = 0;
    compress = false;
  }
  uint32_t pending() const { return sent - through; }
  bool stalled(uint32_t now) const {
    return pending() && now - progressMs >= FRAME_ACK_TIMEOUT_MS;
  }
  uint32_t beginSend(uint32_t now) {
    if (!pending()) progressMs = now;
    ++sent;
    sendMs[sent % 2] = now;
    return sent;
  }
  uint32_t accept(uint32_t seq, uint32_t now, uint32_t& rtt) {
    // Unsigned distance rejects old/duplicate ACKs, including at rollover.
    const uint32_t advanced = seq - through;
    if (!advanced || advanced > pending()) return 0;
    through = seq;
    progressMs = now;
    rtt = now - sendMs[seq % 2];
    return advanced;
  }
  void adapt(uint32_t rtt, float serverMs) {
    // Residual includes transit, waits in queues and browser relay.
    const float wait = rtt - serverMs;
    if (!compress) {
      slow = wait > 260 ? slow + 1 : 0;
      if (slow >= 4) { compress = true; slow = 0; }
    } else {
      fast = wait < 145 ? fast + 1 : 0;
      if (fast >= 30) { compress = false; fast = 0; }
    }
  }
};

static StreamWindow g_stream;
static uint8_t g_quality = CAMERA_JPEG_QUALITY;
static uint32_t g_winAcks = 0, g_maxSendMs = 0;
static float g_serverTotalMs = 0;
static float g_rttSamples[RING_BUF_SIZE];
static uint8_t g_rttCount = 0;
static uint8_t g_rttIdx = 0;

static uint32_t g_winSentFrames = 0;
static uint32_t g_winDroppedFrames = 0;
static int64_t g_winStartUs = 0;

static unsigned long g_lastFrameMs = 0;
static unsigned long g_lastTelemetryMs = 0;
static unsigned long g_lastMqttRetryMs = 0;
static unsigned long g_lastWifiRetryMs = 0;

// ---------------------------------------------------------------------------
// Tiện ích chung
// ---------------------------------------------------------------------------
static const char* modeToString(DeviceMode m) {
  switch (m) {
    case DeviceMode::LIVE_PREVIEW: return "LIVE_PREVIEW";
    case DeviceMode::ENROLL:       return "ENROLL";
    case DeviceMode::ATTENDANCE:   return "ATTENDANCE";
    case DeviceMode::IDLE:
    default:                       return "IDLE";
  }
}

static bool parseMode(const char* s, DeviceMode& out) {
  if (!s) return false;
  if (strcmp(s, "IDLE") == 0)         { out = DeviceMode::IDLE; return true; }
  if (strcmp(s, "LIVE_PREVIEW") == 0) { out = DeviceMode::LIVE_PREVIEW; return true; }
  if (strcmp(s, "ENROLL") == 0)       { out = DeviceMode::ENROLL; return true; }
  if (strcmp(s, "ATTENDANCE") == 0)   { out = DeviceMode::ATTENDANCE; return true; }
  return false;
}

static inline void writeU32LE(uint8_t* dst, uint32_t val) {
  dst[0] = (uint8_t)(val & 0xFF);
  dst[1] = (uint8_t)((val >> 8) & 0xFF);
  dst[2] = (uint8_t)((val >> 16) & 0xFF);
  dst[3] = (uint8_t)((val >> 24) & 0xFF);
}

static void initFlashAndStatusLed() {
  pinMode(STATUS_LED_PIN, OUTPUT);
  digitalWrite(STATUS_LED_PIN, HIGH);  // active LOW -> tắt

#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(FLASH_LED_PIN, FLASH_PWM_FREQ, FLASH_PWM_RES);
  ledcWrite(FLASH_LED_PIN, 0);
#else
  ledcSetup(FLASH_PWM_CHANNEL, FLASH_PWM_FREQ, FLASH_PWM_RES);
  ledcAttachPin(FLASH_LED_PIN, FLASH_PWM_CHANNEL);
  ledcWrite(FLASH_PWM_CHANNEL, 0);
#endif
}

static void setFlashLevel(uint8_t level) {
  g_flashLevel = level;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(FLASH_LED_PIN, g_flashLevel);
#else
  ledcWrite(FLASH_PWM_CHANNEL, g_flashLevel);
#endif
}

static void triggerStatusBlink(uint8_t pulses, uint16_t intervalMs) {
  g_blinkRemaining = pulses * 2;
  g_blinkIntervalMs = intervalMs;
  g_lastBlinkMs = 0;
}

static void updateStatusBlink() {
  if (g_blinkRemaining == 0) return;
  unsigned long now = millis();
  if (now - g_lastBlinkMs < g_blinkIntervalMs) return;
  g_lastBlinkMs = now;
  g_ledOn = !g_ledOn;
  digitalWrite(STATUS_LED_PIN, g_ledOn ? LOW : HIGH);
  g_blinkRemaining--;
  if (g_blinkRemaining == 0) {
    g_ledOn = false;
    digitalWrite(STATUS_LED_PIN, HIGH);
  }
}

static void resetMetricsWindow() {
  g_winAcks = g_maxSendMs = 0;
  g_serverTotalMs = 0;
  g_winSentFrames = 0;
  g_winDroppedFrames = 0;
  g_winStartUs = esp_timer_get_time();
  g_rttCount = 0;
  g_rttIdx = 0;
}

static float computeRttP50Ms() {
  if (g_rttCount == 0) return 0.0f;
  float tmp[RING_BUF_SIZE];
  uint8_t n = g_rttCount;
  for (uint8_t i = 0; i < n; i++) tmp[i] = g_rttSamples[i];
  // Insertion sort (không cấp phát heap)
  for (uint8_t i = 1; i < n; i++) {
    float key = tmp[i];
    int j = i - 1;
    while (j >= 0 && tmp[j] > key) {
      tmp[j + 1] = tmp[j];
      j--;
    }
    tmp[j + 1] = key;
  }
  return tmp[n / 2];
}

// ---------------------------------------------------------------------------
// Khởi tạo Camera OV2640 (VGA 640x480 + PSRAM)
// ---------------------------------------------------------------------------
static bool initCamera() {
  camera_config_t config;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;
  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;
  config.pin_xclk = XCLK_GPIO_NUM;
  config.pin_pclk = PCLK_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;
  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size = CAMERA_FRAME_SIZE;
  config.jpeg_quality = CAMERA_JPEG_QUALITY;
  config.fb_location = CAMERA_FB_IN_PSRAM;
  config.grab_mode = CAMERA_GRAB_LATEST;

  if (psramFound()) {
    config.fb_count = 2;
  } else {
    config.fb_count = 1;
    config.fb_location = CAMERA_FB_IN_DRAM;
    config.jpeg_quality = 16;
    LOGLN("[WARN] Khong phat hien PSRAM, ha xuong 1 framebuffer DRAM");
  }

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    LOGF("[ERR] esp_camera_init that bai: 0x%x\n", err);
    return false;
  }

  sensor_t* s = esp_camera_sensor_get();
  if (s) {
    s->set_framesize(s, CAMERA_FRAME_SIZE);
    s->set_quality(s, CAMERA_JPEG_QUALITY);
    s->set_whitebal(s, 1);
    s->set_awb_gain(s, 1);
    s->set_exposure_ctrl(s, 1);
    s->set_gain_ctrl(s, 1);
  }
  return true;
}

static bool ensureWsBuffer(size_t needed) {
  if (needed > WS_SEND_BUF_MAX_BYTES) return false;
  if (g_wsSendBuf != nullptr && g_wsSendBufCap >= needed) return true;

  size_t newCap = (needed < WS_SEND_BUF_INIT_BYTES) ? WS_SEND_BUF_INIT_BYTES : needed;
  uint8_t* ptr = nullptr;
  if (psramFound()) {
    ptr = (uint8_t*)(g_wsSendBuf ? ps_realloc(g_wsSendBuf, newCap) : ps_malloc(newCap));
  } else {
    ptr = (uint8_t*)realloc(g_wsSendBuf, newCap);
  }
  if (!ptr) return false;
  g_wsSendBuf = ptr;
  g_wsSendBufCap = newCap;
  return true;
}

// ---------------------------------------------------------------------------
// WebSocket Streaming (/ws/camera/{device_id}?token=...)
// ---------------------------------------------------------------------------
static void onWsEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      g_stream.reset();
      g_wsConnected = true;
      LOGLN("[WS] Da ket noi camera stream");
      break;

    case WStype_DISCONNECTED:
      g_wsConnected = false;
      LOGLN("[WS] Ngat ket noi camera stream");
      break;

    case WStype_TEXT: {
      JsonDocument doc;
      if (deserializeJson(doc, payload, length) != DeserializationError::Ok) {
        return;
      }
      if (!doc["frame_seq"].is<uint32_t>()) break;
      uint32_t rtt = 0;
      const uint32_t advanced = g_stream.accept(doc["frame_seq"].as<uint32_t>(), millis(), rtt);
      if (!advanced) break;
      g_winDroppedFrames += advanced - 1;
      g_winAcks++;
      const float serverMs = doc["t_server_ms"] | 0.0f;
      g_serverTotalMs += serverMs;
      if (g_mode == DeviceMode::LIVE_PREVIEW) g_stream.adapt(rtt, serverMs);
      g_rttSamples[g_rttIdx] = rtt;
      g_rttIdx = (g_rttIdx + 1) % RING_BUF_SIZE;
      if (g_rttCount < RING_BUF_SIZE) g_rttCount++;
      break;
    }

    default:
      break;
  }
}

static void startWebSocket() {
  if (g_wsEnabled) return;
  String wsPath = "/ws/camera/";
  wsPath += DEVICE_ID;
  wsPath += "?token=";
  wsPath += DEVICE_TOKEN;

#ifdef USE_CLOUD_TLS
  g_ws.beginSslWithCA(SERVER_HOST, SERVER_PORT, wsPath.c_str(), WEB_ROOT_CA);
#else
  g_ws.begin(SERVER_HOST, SERVER_PORT, wsPath.c_str());
#endif
  g_ws.onEvent(onWsEvent);
  g_ws.setReconnectInterval(3000);
  g_ws.enableHeartbeat(15000, 6000, 2);
  g_wsEnabled = true;
  g_wsConnected = false;
  LOGF("[WS] Bat dau mo ket noi %s:%d\n", SERVER_HOST, SERVER_PORT);
}

static void stopWebSocket() {
  if (!g_wsEnabled) return;
  g_ws.disconnect();
  g_wsEnabled = false;
  g_wsConnected = false;
  g_stream.reset();
}

static void updateJpegQuality() {
  const uint8_t target = (g_mode == DeviceMode::LIVE_PREVIEW && g_stream.compress)
                         ? PREVIEW_JPEG_QUALITY : CAMERA_JPEG_QUALITY;
  if (target == g_quality) return;
  sensor_t* sensor = esp_camera_sensor_get();
  if (sensor && sensor->set_quality(sensor, target) == 0) {
    g_quality = target;
    LOGF("[CAM] JPEG quality=%u\n", (unsigned)target);
  }
}

static void applyDeviceMode(DeviceMode newMode) {
  if (newMode == DeviceMode::IDLE && g_mode != DeviceMode::IDLE) {
    g_idleSinceMs = millis();
  }
  if (g_mode != newMode) {
    g_stream.reset();
    resetMetricsWindow();
  }
  g_mode = newMode;
  updateJpegQuality();
  if (g_mode == DeviceMode::IDLE) {
    // No reconnects while idle. Reuse an established TLS session on a quick return.
    if (!g_wsConnected || WS_IDLE_GRACE_MS == 0) stopWebSocket();
  } else {
    startWebSocket();
  }
  LOGF("[MODE] Chuyen sang %s\n", modeToString(g_mode));
}

static void streamOneFrame() {
  if (g_mode == DeviceMode::IDLE || !g_wsEnabled || !g_wsConnected) return;
  unsigned long nowMs = millis();
  if (g_stream.stalled(nowMs)) {
    LOGLN("[WS] Qua han ACK, mo lai luong anh");
    g_ws.disconnect();  // library retries after its reconnect interval
    return;
  }
  if (g_stream.pending() >= 2 || nowMs - g_lastFrameMs < FRAME_INTERVAL_MS) return;
  updateJpegQuality();
  g_lastFrameMs = nowMs;

  int64_t tCapUs = esp_timer_get_time();
  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) {
    LOGLN("[WARN] Khong lay duoc framebuffer camera");
    return;
  }

  size_t packetLen = 8 + fb->len;
  if (!ensureWsBuffer(WEBSOCKETS_MAX_HEADER_SIZE + packetLen)) {
    LOGF("[WARN] Thieu bo dem JPEG (%u bytes)\n", (unsigned)fb->len);
    esp_camera_fb_return(fb);
    return;
  }

  // Reserve the library's header inside reusable PSRAM. The application
  // payload remains <uint32 seq, uint32 capture_ms, JPEG> little-endian.
  uint8_t* packet = g_wsSendBuf + WEBSOCKETS_MAX_HEADER_SIZE;
  writeU32LE(packet + 4, (uint32_t)(tCapUs / 1000ULL));
  memcpy(packet + 8, fb->buf, fb->len);
  esp_camera_fb_return(fb);

  const uint32_t start = millis();
  writeU32LE(packet, g_stream.beginSend(start));
  const bool sent = g_ws.sendBIN(g_wsSendBuf, packetLen, true);
  const uint32_t elapsed = millis() - start;
  if (elapsed > g_maxSendMs) g_maxSendMs = elapsed;
  if (sent) {
    g_winSentFrames++;
  } else {
    g_winDroppedFrames++;
    LOGLN("[WS] Gui JPEG that bai, mo lai luong anh");
    g_ws.disconnect();
  }
}

// ---------------------------------------------------------------------------
// MQTT Control Plane (status, telemetry, command, ack, feedback)
// ---------------------------------------------------------------------------
static void publishAck(const String& cmdId, bool ok, const char* errorMsg = nullptr) {
  if (!g_mqtt.connected()) return;
  JsonDocument doc;
  doc["cmd_id"] = cmdId;
  doc["ok"] = ok;
  doc["mode"] = modeToString(g_mode);
  doc["flash_level"] = g_flashLevel;
  if (errorMsg != nullptr) {
    doc["error"] = errorMsg;
  }
  char out[320];
  size_t n = serializeJson(doc, out, sizeof(out));
  g_mqtt.publish(g_topicAck.c_str(), (const uint8_t*)out, n, false);
}

static void publishTelemetry() {
  if (!g_mqtt.connected()) return;

  int64_t nowUs = esp_timer_get_time();
  float winSec = (float)(nowUs - g_winStartUs) / 1000000.0f;
  float captureFps = (winSec > 0.2f && g_mode != DeviceMode::IDLE)
                         ? ((float)g_winSentFrames / winSec)
                         : 0.0f;
  float dropRate = (g_winSentFrames > 0)
                       ? min(1.0f, (float)g_winDroppedFrames / (float)g_winSentFrames)
                       : 0.0f;
  float rttP50 = computeRttP50Ms();

  JsonDocument doc;
  doc["mode"] = modeToString(g_mode);
  doc["wifi_rssi"] = WiFi.RSSI();
  doc["free_heap_kb"] = (uint32_t)(ESP.getFreeHeap() / 1024);
  doc["flash_level"] = g_flashLevel;
  doc["uptime_sec"] = (uint32_t)(nowUs / 1000000ULL);
  doc["capture_fps"] = roundf(captureFps * 100.0f) / 100.0f;
  doc["rtt_p50_ms"] = roundf(rttP50 * 100.0f) / 100.0f;
  doc["drop_rate"] = roundf(dropRate * 1000.0f) / 1000.0f;

  doc["ack_fps"] = winSec > 0.2f ? roundf(100.0f * g_winAcks / winSec) / 100.0f : 0.0f;
  doc["server_avg_ms"] = g_winAcks ? roundf(g_serverTotalMs / g_winAcks) : 0;
  doc["send_max_ms"] = g_maxSendMs;
  doc["jpeg_q"] = g_quality;
  doc["max_block_kb"] = ESP.getMaxAllocHeap() / 1024;
  char out[512];
  size_t n = serializeJson(doc, out, sizeof(out));
  g_mqtt.publish(g_topicTelemetry.c_str(), (const uint8_t*)out, n, false);
  LOGF("[TELEMETRY] %s\n", out);
  resetMetricsWindow();
}

static void executeSnapshotUpload(const String& cmdId) {
  // Xả 1 frame đệm cũ để lấy ảnh mới nhất ngay tại thời điểm bấm Snapshot
  camera_fb_t* stale = esp_camera_fb_get();
  if (stale) esp_camera_fb_return(stale);

  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) {
    publishAck(cmdId, false, "camera_capture_failed");
    return;
  }

  HTTPClient http;
  String url;
#ifdef USE_CLOUD_TLS
  WiFiClientSecure httpClient;
  httpClient.setCACert(WEB_ROOT_CA);
  String portPart = (SERVER_PORT == 443) ? "" : (String(":") + String(SERVER_PORT));
  url = String("https://") + SERVER_HOST + portPart +
        "/api/v1/devices/" + DEVICE_ID + "/snapshot";
#else
  WiFiClient httpClient;
  url = String("http://") + SERVER_HOST + ":" + String(SERVER_PORT) +
        "/api/v1/devices/" + DEVICE_ID + "/snapshot";
#endif

  http.setTimeout(8000);
  bool ok = false;
  int httpCode = -1;
  if (http.begin(httpClient, url)) {
    http.addHeader("Content-Type", "image/jpeg");
    http.addHeader("X-Device-Token", DEVICE_TOKEN);
    httpCode = http.POST(fb->buf, fb->len);
    ok = (httpCode >= 200 && httpCode < 300);
    http.end();
  }
  esp_camera_fb_return(fb);

  if (ok) {
    LOGF("[SNAPSHOT] Da gui len RAM server (HTTP %d), giu nguyen mode=%s\n",
         httpCode, modeToString(g_mode));
    publishAck(cmdId, true);
  } else {
    char errBuf[48];
    snprintf(errBuf, sizeof(errBuf), "http_post_failed_%d", httpCode);
    LOGF("[SNAPSHOT] Loi gui anh (%s)\n", errBuf);
    publishAck(cmdId, false, errBuf);
  }
}

static void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) {
    LOGF("[MQTT] Loi parse JSON tren %s: %s\n", topic, err.c_str());
    return;
  }

  if (strcmp(topic, g_topicCommand.c_str()) == 0) {
    String cmdId = doc["cmd_id"] | "";
    const char* action = doc["action"] | "";
    LOGF("[MQTT CMD] action=%s cmd_id=%s\n", action, cmdId.c_str());

    if (strcmp(action, "SET_MODE") == 0) {
      DeviceMode target;
      if (parseMode(doc["mode"] | "", target)) {
        applyDeviceMode(target);
        publishAck(cmdId, true);
      } else {
        publishAck(cmdId, false, "invalid_mode");
      }
    } else if (strcmp(action, "SET_FLASH") == 0 || strcmp(action, "FLASH") == 0) {
      int lvl = doc["flash_level"] | 0;
      lvl = constrain(lvl, 0, 255);
      setFlashLevel((uint8_t)lvl);
      publishAck(cmdId, true);
    } else if (strcmp(action, "SNAPSHOT") == 0) {
      g_snapshotCmdId = cmdId;
      g_pendingSnapshot = true;
    } else if (strcmp(action, "REBOOT") == 0) {
      publishAck(cmdId, true);
      g_pendingReboot = true;
      g_rebootAtMs = millis() + 300;
    } else {
      publishAck(cmdId, false, "unknown_action");
    }
  } else if (strcmp(topic, g_topicFeedback.c_str()) == 0) {
    const char* st = doc["status"] | "";
    const char* empName = doc["employee_name"] | "";
    LOGF("[FEEDBACK] status=%s name=%s\n", st, empName);
    if (strcmp(st, "SUCCESS") == 0) {
      triggerStatusBlink(1, 250);
    } else if (strcmp(st, "DEBOUNCE") == 0) {
      triggerStatusBlink(2, 120);
    } else {
      triggerStatusBlink(4, 90);  // UNKNOWN / LIVENESS_FAIL
    }
  }
}

#ifdef USE_CLOUD_TLS
// Keep the DHCP lease. Normally try the hotspot resolver first. On timeout
// prefer public DNS, keeping the original resolver for restricted networks.
static void configureTimeDNS(bool publicFirst) {
  esp_netif_t* sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
  if (!sta) {
    LOGLN("[DNS] Chua co WiFi STA, giu cau hinh hien tai");
    return;
  }
  const IPAddress google(8, 8, 8, 8), cloudflare(1, 1, 1, 1);
  const IPAddress primary = WiFi.dnsIP(0);
  auto setDNS = [sta](esp_netif_dns_type_t slot, IPAddress addr) {
    esp_netif_dns_info_t info = {};
    info.ip.type = ESP_IPADDR_TYPE_V4;
    info.ip.u_addr.ip4.addr = static_cast<uint32_t>(addr);
    if (esp_netif_set_dns_info(sta, slot, &info) != ESP_OK) {
      LOGF("[DNS] Khong dat duoc may chu %s\n", addr.toString().c_str());
    }
  };
  if (publicFirst || !static_cast<uint32_t>(primary)) {
    if (static_cast<uint32_t>(primary) && primary != google) {
      setDNS(ESP_NETIF_DNS_BACKUP, primary);
    } else {
      setDNS(ESP_NETIF_DNS_BACKUP, cloudflare);
    }
    setDNS(ESP_NETIF_DNS_MAIN, google);
    setDNS(ESP_NETIF_DNS_FALLBACK, WiFi.dnsIP(1) == cloudflare ? IPAddress(8, 8, 4, 4) : cloudflare);
  } else {
    // Some hotspots only supply one DNS address. Avoid an empty middle slot.
    if (!static_cast<uint32_t>(WiFi.dnsIP(1))) {
      setDNS(ESP_NETIF_DNS_BACKUP, primary == google ? cloudflare : google);
    }
    setDNS(ESP_NETIF_DNS_FALLBACK, WiFi.dnsIP(1) == google ? cloudflare : google);
  }
  LOGF("[DNS] Chinh %s | du phong %s\n", WiFi.dnsIP(0).toString().c_str(),
       WiFi.dnsIP(2).toString().c_str());
}

static void startTimeAttempt(uint32_t attempt) {
  // Each configTzTime call starts SNTP asynchronously. All names have static lifetime.
  switch (attempt % 3) {
    case 0:
      LOGLN("[NTP] Dang thu time.google.com");
      configTzTime("ICT-7", "time.google.com", "time1.google.com", "time2.google.com");
      break;
    case 1:
      // Addresses from the previously tested firmware. Only a fallback, not pinned forever.
      LOGLN("[NTP] Dang thu IPv4 truc tiep");
      configTzTime("ICT-7", "216.239.35.0", "216.239.35.4", "216.239.35.8");
      break;
    default:
      LOGLN("[NTP] Dang thu pool.ntp.org");
      configTzTime("ICT-7", "pool.ntp.org", "0.pool.ntp.org", "1.pool.ntp.org");
  }
}

#if ENABLE_SERIAL_DEBUG
// USB/UART recovery only during initial clock setup. No network time-setting endpoint.
// A round trip rejects impossible dates instead of silently normalizing them.
static bool setVietnamTime(const char* line) {
  if (strlen(line) != 24 || strncmp(line, "TIME ", 5) != 0) return false;
  struct tm local = {};
  char* end = strptime(line + 5, "%Y-%m-%d %H:%M:%S", &local);
  if (!end || *end || local.tm_year + 1900 < 2025) return false;
  local.tm_isdst = -1;
  const time_t epoch = mktime(&local);
  char normalized[20];
  if (epoch < 0 ||
      !strftime(normalized, sizeof(normalized), "%Y-%m-%d %H:%M:%S", &local) ||
      strcmp(normalized, line + 5) != 0) return false;
  const struct timeval tv = {epoch, 0};
  return settimeofday(&tv, nullptr) == 0;
}

static void readClockFromSerial(bool enabled) {
  static char line[25];
  static size_t len = 0;
  // Bound time per loop even with noisy serial input. Ignore an entire overlong line.
  for (int n = 0; n < 64 && Serial.available(); ++n) {
    const int c = Serial.read();
    if (!enabled) { len = 0; continue; }
    if (c == '\n' || c == '\r') {
      if (!len) continue;
      bool valid = false;
      if (len < sizeof(line)) {
        line[len] = '\0';
        valid = setVietnamTime(line);
      }
      len = 0;
      if (valid) {
        LOGLN("[TIME] Da nhan gio Viet Nam tu Serial");
        return;
      }
      LOGLN("[TIME] Sai gio. Nhap TIME YYYY-MM-DD HH:MM:SS va nhan Enter");
    } else if (len < sizeof(line)) {
      line[len++] = c > 0 && c < 128 ? (char)c : '?';
    }
  }
}
#endif

static void ensureTimeSynced() {
  static bool online = false;
  static uint32_t attempt = 0, started = 0, lastLog = 0;
  if (WiFi.status() != WL_CONNECTED) {
    online = false;
    return;
  }
  const uint32_t now = millis();
  if (!online) {
    online = true;
    LOGF("[WIFI] IP %s | DNS DHCP %s\n", WiFi.localIP().toString().c_str(),
         WiFi.dnsIP(0).toString().c_str());
    configureTimeDNS(false);
    attempt = 0;
    started = lastLog = now;
    if (!g_timeSynced) startTimeAttempt(attempt);
  }
  if (g_timeSynced) return;
  // Reject the unset clock after a cold boot. Never bootstrap from a build date.
  const time_t minEpoch = 1735689600; // 2025-01-01 UTC
#if ENABLE_SERIAL_DEBUG
  if (time(nullptr) < minEpoch) readClockFromSerial(attempt > 0);
#endif
  const time_t epoch = time(nullptr);
  if (epoch >= minEpoch) {
    g_timeSynced = true;
    struct tm local = {};
    localtime_r(&epoch, &local);
    char stamp[24] = {};
    strftime(stamp, sizeof(stamp), "%Y-%m-%d %H:%M:%S", &local);
    LOGF("[TIME] Gio Viet Nam %s | San sang ket noi TLS\n", stamp);
    return;
  }
  const uint32_t timeout = attempt < 3 ? 15000UL : 60000UL;
  if (now - started >= timeout) {
    if (attempt == 0) {
      configureTimeDNS(true);
#if ENABLE_SERIAL_DEBUG
      LOGLN("[TIME] Neu mang chan NTP, nhap gio Viet Nam: TIME YYYY-MM-DD HH:MM:SS (Newline)");
#endif
    }
    startTimeAttempt(++attempt);
    started = lastLog = now;
  } else if (now - lastLog >= (attempt < 3 ? 5000UL : 15000UL)) {
    lastLog = now;
    LOGF("[NTP] Lan %lu, dang cho %lu giay | Kiem tra Internet va UDP 123\n",
         (unsigned long)attempt + 1, (unsigned long)((now - started) / 1000));
  }
}
#endif

static void ensureWifiConnected() {
  if (WiFi.status() == WL_CONNECTED) return;
  unsigned long now = millis();
  if (now - g_lastWifiRetryMs < WIFI_RETRY_MS) return;
  g_lastWifiRetryMs = now;
  LOGF("[WIFI] Dang ket noi %s...\n", WIFI_SSID);
  WiFi.disconnect(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

static uint8_t g_networkFailures = 0;
static uint32_t g_retryDelayMs = MQTT_RETRY_MS;

static void scheduleMqttRetry(bool transportFailed) {
  if (mqttNetClient.connected()) mqttNetClient.stop();
  g_lastMqttRetryMs = millis();
  if (transportFailed) g_networkFailures++;
  else g_networkFailures = 0;
  if (g_networkFailures >= 3) {
    // Refresh DHCP/DNS on a wedged hotspot without resetting the board.
    LOGLN("[WIFI] Ket noi cloud loi 3 lan, xin lai DHCP");
    g_networkFailures = 0;
    WiFi.disconnect(false);
    g_lastWifiRetryMs = millis();
    g_retryDelayMs = MQTT_RETRY_MS;
  } else if (g_retryDelayMs < 24000UL) {
    g_retryDelayMs *= 2;
  }
}

static void ensureMqttConnected() {
  if (WiFi.status() != WL_CONNECTED) return;
  if (g_mqtt.connected()) return;

  // Always free the second TLS socket before reconnecting the control plane.
  stopWebSocket();
#ifdef USE_CLOUD_TLS
  if (!g_timeSynced) return;
#endif

  unsigned long now = millis();
  if (now - g_lastMqttRetryMs < g_retryDelayMs) return;
#ifdef USE_CLOUD_TLS
  IPAddress broker;
  if (!WiFi.hostByName(MQTT_HOST, broker) || !static_cast<uint32_t>(broker)) {
    LOGLN("[DNS] Khong phan giai duoc MQTT host");
    configureTimeDNS(true);
    scheduleMqttRetry(true);
    return;
  }
  // Keep the hostname in setServer for SNI and certificate validation.
#endif

  String clientId = String("esp32-") + DEVICE_ID;
  const char* lwtPayload = "{\"status\":\"OFFLINE\"}";

  LOGF("[MQTT] Dang ket noi %s:%d...\n", MQTT_HOST, MQTT_PORT);
  // LWT QoS 1, Retained = true
  bool connected = g_mqtt.connect(
      clientId.c_str(),
      nullptr,
      nullptr,
      g_topicStatus.c_str(),
      1,
      true,
      lwtPayload
  );

  if (connected) {
    g_networkFailures = 0;
    g_retryDelayMs = MQTT_RETRY_MS;
    LOGLN("[MQTT] Ket noi thanh cong");
    g_mqtt.subscribe(g_topicCommand.c_str(), 1);
    g_mqtt.subscribe(g_topicFeedback.c_str(), 1);
    // Publish the actual mode, including after a network reconnect.
    g_mqtt.publish(g_topicStatus.c_str(), "{\"status\":\"ONLINE\"}", true);
    publishTelemetry();
    g_lastTelemetryMs = millis();
  } else {
    const int state = g_mqtt.state();
    LOGF("[MQTT] rc=%d | free=%u KB | block=%u KB\n", state,
         ESP.getFreeHeap() / 1024, ESP.getMaxAllocHeap() / 1024);
#ifdef USE_CLOUD_TLS
    char tlsErr[128] = {0};
    int errCode = mqttNetClient.lastError(tlsErr, sizeof(tlsErr));
    // A positive value can be a previous socket descriptor on Arduino-ESP32.
    if (errCode < 0) LOGF("[TLS] err=%d (%s)\n", errCode, tlsErr);
#endif
    scheduleMqttRetry(state == MQTT_CONNECT_FAILED || state == MQTT_CONNECTION_TIMEOUT);
  }
}

// ---------------------------------------------------------------------------
// setup() & loop()
// ---------------------------------------------------------------------------
void setup() {
  btStop();  // Tắt Bluetooth để giữ tối đa Internal DRAM

#if ENABLE_SERIAL_DEBUG
  Serial.begin(SERIAL_BAUD);
  delay(200);
#endif
  LOGLN("\n=== ESP32-CAM Face Attendance IoT ===");

  initFlashAndStatusLed();

  if (!initCamera()) {
    LOGLN("[FATAL] Khoi tao camera that bai, khoi dong lai sau 5s...");
    delay(5000);
    ESP.restart();
  }

  if (!ensureWsBuffer(WS_SEND_BUF_INIT_BYTES)) {
    LOGLN("[WARN] Khong cap phat duoc WS send buffer ban dau");
  }

  g_topicTelemetry = String("devices/") + DEVICE_ID + "/telemetry";
  g_topicStatus    = String("devices/") + DEVICE_ID + "/status";
  g_topicCommand   = String("devices/") + DEVICE_ID + "/command";
  g_topicAck       = String("devices/") + DEVICE_ID + "/ack";
  g_topicFeedback  = String("devices/") + DEVICE_ID + "/feedback";

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);  // Tắt modem sleep để giảm jitter độ trễ WS/MQTT
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

#ifdef USE_CLOUD_TLS
  mqttNetClient.setHandshakeTimeout(10);
  mqttNetClient.setCACert(AWS_ROOT_CA);
  mqttNetClient.setCertificate(AWS_DEVICE_CERT);
  mqttNetClient.setPrivateKey(AWS_PRIVATE_KEY);
#endif

  g_mqtt.setServer(MQTT_HOST, MQTT_PORT);
  g_mqtt.setBufferSize(MQTT_BUFFER_BYTES);
  g_mqtt.setKeepAlive(MQTT_KEEPALIVE_SEC);
  g_mqtt.setSocketTimeout(8);
  g_mqtt.setCallback(onMqttMessage);

  // Luôn boot ở trạng thái IDLE (không mở WebSocket)
  g_mode = DeviceMode::IDLE;
  resetMetricsWindow();
  LOGF("[BOOT] San sang | mode=IDLE | free_heap=%u KB | psram=%s\n",
       (unsigned)(ESP.getFreeHeap() / 1024),
       psramFound() ? "YES" : "NO");
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    stopWebSocket();
    if (g_mqtt.connected()) mqttNetClient.stop();
    ensureWifiConnected();
  }
  #ifdef USE_CLOUD_TLS
    ensureTimeSynced();
  #endif
  ensureMqttConnected();

  const bool controlReady = g_mqtt.connected() && g_mqtt.loop();

  if (g_pendingSnapshot) {
    g_pendingSnapshot = false;
    executeSnapshotUpload(g_snapshotCmdId);
  }

  if (g_pendingReboot && millis() >= g_rebootAtMs) {
    ESP.restart();
  }

  if (WiFi.status() != WL_CONNECTED || !controlReady) {
    stopWebSocket();
  } else if (g_mode != DeviceMode::IDLE) {
    if (!g_wsEnabled) startWebSocket();
  } else if (!g_wsConnected || millis() - g_idleSinceMs >= WS_IDLE_GRACE_MS) {
    stopWebSocket();
  }
  if (g_wsEnabled) {
    g_ws.loop();
    streamOneFrame();
  }

  unsigned long now = millis();
  if (controlReady && (now - g_lastTelemetryMs >= TELEMETRY_INTERVAL_MS)) {
    g_lastTelemetryMs = now;
    publishTelemetry();
  }

  updateStatusBlink();
  delay(1);  // Let network tasks run even while the ACK window is full.
}