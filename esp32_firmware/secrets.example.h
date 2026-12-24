#pragma once

// --- Wi-Fi 2.4GHz ---
#define WIFI_SSID        "Hoangdv"
#define WIFI_PASSWORD    "12347890"

// --- Định danh thiết bị (lấy sau khi gọi POST /api/v1/devices) ---
#define DEVICE_ID        "cam01"
#define DEVICE_TOKEN     "4wUkZR9HMekjiLREFj5lE4NsE8PDkn31"

// --- Backend API & WebSocket ---
// LAN (GĐ 4): IPv4 máy tính chạy Docker (xem bằng lệnh `ipconfig`), cổng 8000
// Cloud (GĐ 6): tên miền EC2 (VD: "attendance.yourdomain.com"), cổng 443
#define SERVER_HOST      "192.168.137.1"
#define SERVER_PORT      8000

// --- MQTT Broker ---
// LAN (GĐ 4): cùng IPv4 máy tính chạy Mosquitto, cổng 1883
// Cloud (GĐ 6): AWS IoT Core endpoint, cổng 8883
#define MQTT_HOST        "192.168.137.1"
#define MQTT_PORT        1883

// --- Chứng chỉ X.509 cho AWS IoT Core & TLS (chỉ điền ở GĐ 6 khi bật USE_CLOUD_TLS) ---
// --- Chứng chỉ X.509 cho AWS IoT Core & TLS (chỉ điền ở GĐ 6 khi bật USE_CLOUD_TLS) ---
// --- Chứng chỉ X.509 cho AWS IoT Core & TLS (chỉ điền ở GĐ 6 khi bật USE_CLOUD_TLS) ---
#ifdef USE_CLOUD_TLS
static const char AWS_ROOT_CA[] PROGMEM = R"EOF(
-----BEGIN CERTIFICATE-----
PASTE_AMAZON_ROOT_CA_1_HERE
-----END CERTIFICATE-----
)EOF";

static const char AWS_DEVICE_CERT[] PROGMEM = R"EOF(
-----BEGIN CERTIFICATE-----
PASTE_DEVICE_CERT_PEM_HERE
-----END CERTIFICATE-----
)EOF";

static const char AWS_PRIVATE_KEY[] PROGMEM = R"EOF(
-----BEGIN RSA PRIVATE KEY-----
PASTE_DEVICE_PRIVATE_KEY_HERE
-----END RSA PRIVATE KEY-----
)EOF";

// Root CA cho WebSocket/HTTPS tới Caddy trên EC2 (mặc định Let's Encrypt dùng ISRG Root X1)
static const char WEB_ROOT_CA[] PROGMEM = R"EOF(
-----BEGIN CERTIFICATE-----
PASTE_ISRG_ROOT_X1_PEM_HERE
-----END CERTIFICATE-----
)EOF";
#endif