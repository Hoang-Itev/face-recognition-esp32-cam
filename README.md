# Optical Studio · ESP32-CAM Attendance System

Employees check in and out using face recognition. An ESP32-CAM streams JPEG frames to a FastAPI server, and a React kiosk guides each person through a head movement. A background worker then checks the captured image for signs of spoofing.

**PTIT Ho Chi Minh City · Group 7** &nbsp; | &nbsp; C++ · Python · ONNX Runtime · React · PostgreSQL · AWS

[How it works](#how-it-works) · [Run 23 tests](#try-it-without-hardware) · [Model evaluation](#model-evaluation) · [Local setup](#local-setup) · [AWS deployment](#aws-deployment)

![Vietnamese dashboard showing two cameras, recent check-ins, review status and a seven-day punctuality chart](docs/assets/dashboard.png)

*The React dashboard running with synthetic employee records and simulated camera events. The interface is in Vietnamese.*

## How it works

The kiosk needs to show the next instruction while a person is still in front of the camera. Waiting for every old frame, image upload and spoof check would make that feedback stale. The system handles live guidance and attendance review separately.

```mermaid
flowchart TB
    CAM["ESP32-CAM"] <-->|"Commands and telemetry"| MQ["MQTT broker"]
    MQ <--> API["FastAPI + ONNX Runtime"]
    CAM -->|"JPEG over WebSocket"| API
    UI["React kiosk and admin"] <-->|"REST and WebSocket"| API
    API -->|"Attendance record"| DB[("PostgreSQL")]
    API -->|"Face crop"| STORE["Image storage"]
    API -->|"Pending check"| JOB["Review queue"]
    JOB --> WORKER["Anti-spoof worker"]
    STORE --> WORKER
    WORKER -->|"Verdict"| DB
    WORKER -->|"Alerts"| ALERT["Notifier"]
```

1. **Enroll.** An operator previews the camera, starts guided capture and checks for a matching face before saving a new employee. The kiosk also has a preview mode for testing recognition and spoof checks without writing attendance records.
2. **Track and challenge.** The server keeps the latest frame for each camera. It tracks up to three faces by default, buffers two frontal samples per track and prompts the person to turn, look up or look down. The 106 facial landmarks help estimate head pose.
3. **Identify.** After the challenge succeeds, MobileFaceNet produces two 128-dimensional embeddings. The pipeline normalizes each vector, averages them, normalizes the result and searches enrolled templates by cosine similarity. The attendance service checks for duplicate scans across cameras.
4. **Review.** The service saves a crop from the most frontal buffered frame and creates a `PENDING` record. The worker can confirm the record, flag it for review or invalidate it as a suspected spoof. Its database update only applies while the record is pending, so a repeated delivery cannot overwrite a completed verdict.

### Engineering decisions

| Question | Implementation |
| --- | --- |
| What happens if inference falls behind the camera? | [WebSocket handling](backend/app/routes_ws.py) replaces an unprocessed frame with the newest one. [Firmware](esp32_firmware/esp32_firmware.ino) uses acknowledgements to limit frames in flight. |
| How does the kiosk keep people separate? | The [tracking state machine](backend/app/ai_pipeline.py) keeps a face ID, frontal samples and challenge progress per track. [Pipeline tests](backend/tests/test_02_pipeline.py) cover missed frames, timeouts and repeat scans. |
| How are biometric templates handled? | With [PolyProtect](backend/app/polyprotect.py) enabled, per-employee polynomial parameters transform 128 values into 42 with a window of 5 and overlap of 2. [Matching](backend/app/db.py) applies each candidate's parameters to the query. Stored photos still require separate access and retention controls. |
| Can an operator change the spoof model? | [Settings](backend/SPOOF.md) validates the selected ONNX model and saves its thresholds together. Kiosk checks use the new selection on the next frame. Workers pick it up at the next batch. |

## Try it without hardware

Use Python 3.11 or 3.12 in a fresh virtual environment. These tests use synthetic inputs and mock inference sessions. They need no camera, database, AWS account or model downloads.

```sh
git clone https://github.com/Hoang-Itev/face-recognition-esp32-cam.git
cd face-recognition-esp32-cam/backend
python -m pip install -r requirements.txt
python -m pytest -q tests/test_02_pipeline.py tests/test_07_polyprotect.py tests/test_yolo_detector.py tests/test_spoof_models.py::test_default_minifas_lazy tests/test_spoof_models.py::test_cdc_channels_and_reuse
```

The 23 checks cover tracking and liveness, template matching, YOLO box coordinates and the two spoof model adapters. To explore the [full test suite](backend/tests), use a **disposable** PostgreSQL database with pgvector and set `TEST_DATABASE_URL` explicitly. The [database fixture](backend/tests/conftest.py) clears application tables before and after tests.

## Model evaluation

We fine-tuned a YOLO face detector on WIDER FACE and trained a separate presentation attack classifier on a subset of [CelebA-Spoof](https://arxiv.org/abs/2007.12342). Both run on the server. The camera handles capture and transport.

For the classifier, we adapted **Central Difference Convolution** from [Yu et al., CVPR 2020, Eq. 3](https://openaccess.thecvf.com/content_CVPR_2020/papers/Yu_Searching_Central_Difference_Convolutional_Networks_for_Face_Anti-Spoofing_CVPR_2020_paper.pdf#page=3) in the first convolution of an ImageNet-pretrained MobileNetV3-Large. With θ = 0.7, the center weight of each kernel becomes `w_center − 0.7 × sum(w)`. We folded this change into a standard convolution for ONNX export. The model learns two image labels, **spoof** and **real**.

- **Data.** We removed conflicting labels and excluded three identities shared with the test split from the training pool. Training used 245,760 images, evenly split between the two classes. Training, validation and test IDs were disjoint.
- **Training.** We expanded each face box by 2.7×, resized to 128 × 128 and fine-tuned all layers with AdamW and cross-entropy on two Tesla T4 GPUs. Validation selected epoch 13. Training stopped after epoch 21.
- **Evaluation.** We chose a single real-score threshold of 0.65008 on validation and kept it fixed for the held-out test. Rates are per image, pooled across attack types.

| Split | Images | Attacks accepted (APCER) | Genuine faces rejected (BPCER) | Mean error (ACER) |
| --- | ---: | ---: | ---: | ---: |
| Validation | 20,480 | 0.181% | 0.090% | 0.135% |
| Held-out test | 30,720 | 23.218% | 0.209% | 11.713% |

**Main limitation.** The classifier incorrectly accepted 5,017 of 21,608 attack images on the held-out test. This gap makes camera-specific testing with prints and screen replays a priority. These numbers describe the classifier alone. The kiosk also uses a movement challenge, and the application has a separate review band. A controlled comparison with the original convolution is still needed to isolate the effect of CDC.

## Local setup

Run the following steps from the repository root. For the full demo, use Docker Compose v2, Node.js 22, an AI Thinker ESP32-CAM and compatible ONNX weights. The weights and training notebooks are maintained outside this repository. If you just ran the tests above, return to the repository root with `cd ..`.

### 1. Configure the services

Copy `.env.example` to `.env` for a fresh local installation. Set your own database password in both `POSTGRES_PASSWORD` and `DATABASE_URL`. Generate separate random values for `JWT_SECRET`, `INTERNAL_SECRET` and `POLYPROTECT_MASTER_KEY`. Keep the master key stable after enrollment.

Use a bcrypt hash for `ADMIN_PASSWORD_HASH`. With the Python dependencies above installed, this command prompts for a password and prints the hash. Enclose the hash in single quotes in `.env` so Compose preserves the dollar signs.

```sh
python -c "import bcrypt,getpass; print(bcrypt.hashpw(getpass.getpass().encode(),bcrypt.gensalt()).decode())"
```

Keep the local services on a trusted, isolated network. The development MQTT broker allows anonymous connections. Use fresh credentials for each installation and keep private keys out of version control.

### 2. Supply inference weights

Place the selected files in `backend/weights/`. The default camera path uses the four files in the first column.

| Default file | Purpose | Optional alternative |
| --- | --- | --- |
| `yunet.onnx` | Face detection | `best.onnx` with `FACE_DETECTOR=yolo` · [YOLO setup](backend/YOLO.md) |
| `landmark_106.onnx` | Landmarks and pose | — |
| `recognition_v2.onnx` | MobileFaceNet embeddings | — |
| `MiniFASNetV2.onnx` | Presentation attack detection | `ptit_mnv3l_cdc_128.onnx` · [Switch models](backend/SPOOF.md) |

### 3. Start the application

```sh
docker compose up -d --build
docker compose ps
cd frontend
npm ci
npm run dev
```

Open the [dashboard](http://localhost:5173) and [API health endpoint](http://localhost:8000/api/v1/health). Check that `db_ok` is true. Verify camera inference in the kiosk separately. The health endpoint alone cannot confirm a working model or camera.

### 4. Connect a camera

1. Sign in, open **Thiết bị** and register the camera. Save the returned device ID and token.
2. Open [the Arduino sketch](esp32_firmware/esp32_firmware.ino) and select **AI Thinker ESP32-CAM**. Install PubSubClient, WebSockets by Links2004 and ArduinoJson.
3. For local use, comment out `#define USE_CLOUD_TLS` in [config.h](esp32_firmware/config.h). Create an untracked `esp32_firmware/secrets.h` with `WIFI_SSID`, `WIFI_PASSWORD` (2.4 GHz), `DEVICE_ID` and `DEVICE_TOKEN`. Set `SERVER_HOST` and `MQTT_HOST` to the computer's LAN IP. Set `SERVER_PORT` to `8000` and `MQTT_PORT` to `1883`.
4. Flash the board and check the serial monitor at 115200 baud. In **Kiosk**, open **Xem thử** to verify the stream before enrolling a consenting participant.

## AWS deployment

| Component | Local | AWS |
| --- | --- | --- |
| Camera commands and telemetry | Mosquitto | AWS IoT Core using device certificates |
| Web and frame transport | Vite, FastAPI, WebSockets | Caddy on EC2, HTTPS and WSS |
| Attendance records | PostgreSQL 16 with pgvector | Amazon RDS for PostgreSQL |
| Evidence and background jobs | Local files and pending database rows | S3 and SQS |
| Notifications | Console | Telegram alerts and daily email via SES |

On an **already provisioned** EC2 host, [deploy.sh](infra/deploy.sh) fast-forwards `main`, rebuilds changed services and checks their health. [Rollback](infra/rollback.sh) restores an application release. Database migrations, camera firmware and model files have separate lifecycles.

See the [deployment runbook](infra/DEPLOY.md), [production Compose file](docker-compose.prod.yml) and [release tests](infra/tests/release-images.sh).

---

**Optical Studio** · Academic team project · Posts and Telecommunications Institute of Technology, Ho Chi Minh City · Group 7
