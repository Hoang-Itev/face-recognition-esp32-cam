#pragma once

// Bỏ comment dòng dưới ở GĐ 6 khi chuyển sang AWS IoT Core (TLS 8883) & WSS (443)
#define USE_CLOUD_TLS

// Đặt về 0 khi chạy benchmark độ trễ để tránh nhiễu từ Serial
#define ENABLE_SERIAL_DEBUG      1
#define SERIAL_BAUD              115200

// --- Sơ đồ chân AI Thinker ESP32-CAM (OV2640) ---
#define PWDN_GPIO_NUM            32
#define RESET_GPIO_NUM           -1
#define XCLK_GPIO_NUM            0
#define SIOD_GPIO_NUM            26
#define SIOC_GPIO_NUM            27
#define Y9_GPIO_NUM              35
#define Y8_GPIO_NUM              34
#define Y7_GPIO_NUM              39
#define Y6_GPIO_NUM              36
#define Y5_GPIO_NUM              21
#define Y4_GPIO_NUM              19
#define Y3_GPIO_NUM              18
#define Y2_GPIO_NUM              5
#define VSYNC_GPIO_NUM           25
#define HREF_GPIO_NUM            23
#define PCLK_GPIO_NUM            22

// --- Đèn Flash (GPIO 4) & LED trạng thái onboard (GPIO 33, active LOW) ---
#define FLASH_LED_PIN            4
#define STATUS_LED_PIN           33
#define FLASH_PWM_CHANNEL        7
#define FLASH_PWM_FREQ           5000
#define FLASH_PWM_RES            8

// --- Cấu hình Camera OV2640 ---
#define CAMERA_FRAME_SIZE        FRAMESIZE_VGA   // 640x480 khóa cứng
#define CAMERA_JPEG_QUALITY      12              // 10-15: nét mặt rõ & gói JPEG ~18-28KB

// --- Chu kỳ vận hành & Đo lường ---
#define TELEMETRY_INTERVAL_MS    30000UL         // Heartbeat 30s
#define MQTT_KEEPALIVE_SEC       30              // Dành thêm thời gian cho WSS khi mạng chậm
#define MQTT_BUFFER_BYTES        1024
#define FRAME_INTERVAL_MS        100UL           // Tối đa 10 FPS, giảm theo phản hồi của cloud
#define FRAME_ACK_TIMEOUT_MS     8000UL          // Không có tiến triển thì mở lại WSS
#define PREVIEW_JPEG_QUALITY     15              // Nén thêm chỉ khi LIVE_PREVIEW nghẽn mạng
#define RING_BUF_SIZE            32              // Ring buffer 32 ô tính T_RTT_ESP & drop_rate
#define WS_SEND_BUF_INIT_BYTES   (96 * 1024)     // Buffer tái sử dụng trong PSRAM (chống phân mảnh heap)
#define WS_SEND_BUF_MAX_BYTES    (200 * 1024)
#define WIFI_RETRY_MS            5000UL
#define MQTT_RETRY_MS            3000UL
// IDLE keeps only the existing connection alive, never the video stream.
#define WS_IDLE_GRACE_MS         (5UL * 60UL * 1000UL)
