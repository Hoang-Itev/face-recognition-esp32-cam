"""
Tầng 6: AWS Production Adapters (S3, SQS, AWS IoT Core TLS 8883, SES), Caddy Security & CloudWatch Logs.
Phủ 100% mã test C-01 -> C-04 theo TEST_SPEC.md.

CONTRACT BẮT BUỘC CHO `backend/app/cloud.py` & `infra/Caddyfile` & `docker-compose.prod.yml`:
1. `S3StorageAdapter(bucket_name, region_name, boto_client=None)`:
   - `await upload_bytes(s3_key: str, data: bytes, content_type: str = "image/jpeg") -> str`
   - `await get_presigned_url(s3_key: str, expires_in: int = 300) -> str`
   - `await delete_object(s3_key: str) -> None`
2. `SQSQueueAdapter(queue_url, region_name, boto_client=None)`:
   - `await enqueue_spoof_job(attendance_id: str, employee_id: str, s3_key: str, device_id: str, enqueued_perf_ts: float)`
   - `await poll_and_process(handler_fn, max_messages: int = 10, wait_time_seconds: int = 20) -> int`
     * Chỉ gọi `delete_message` khi `handler_fn(payload)` trả về `True` (đã xử lý xong hoặc đã chuyển NEED_REVIEW ở lần retry thứ 3).
     * Khi `handler_fn(payload)` trả về `False` (lỗi tạm thời dưới 3 lần) -> KHÔNG gọi `delete_message`.
3. `AWSIoTMQTTAdapter(endpoint, client_id, root_ca_path, cert_path, private_key_path, port=8883)`:
   - Đọc và kiểm tra đủ 3 file chứng chỉ X.509 trước khi cấu hình TLS cổng 8883 (`build_tls_config()`).
4. `TelegramSESNotifyAdapter(bot_token, chat_id, ses_sender, region_name, ses_client=None)`:
   - `await send_email(recipients: list[str], subject: str, body_html: str, body_text: str = "")`
5. Cấu hình hạ tầng:
   - `infra/Caddyfile` (tại gốc repo): chặn 403 `/internal/*`, proxy `/api/*` & `/ws/*` -> `api:8000`, serve `frontend/dist`.
   - `docker-compose.prod.yml` (tại gốc repo): cấu hình logging driver `awslogs` cho CloudWatch Logs.
"""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from app.cloud import (
    AWSIoTMQTTAdapter,
    S3StorageAdapter,
    SQSQueueAdapter,
    TelegramSESNotifyAdapter,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


# ===========================================================================
# C-01: Adapter Amazon S3 (Upload, Presigned URL 300s, Delete)
# ===========================================================================
@pytest.mark.asyncio
async def test_C01_s3_storage_adapter_upload_presign_delete():
    mock_s3 = MagicMock()
    mock_s3.generate_presigned_url.return_value = "https://my-bucket.s3.amazonaws.com/attendance/a.jpg?X-Amz-Expires=300"

    adapter = S3StorageAdapter(bucket_name="attendance-prod-bucket", region_name="ap-southeast-1", boto_client=mock_s3)

    # Upload
    key = await adapter.upload_bytes("attendance/a.jpg", b"\xff\xd8fake-jpeg", content_type="image/jpeg")
    assert key == "attendance/a.jpg"
    mock_s3.put_object.assert_called_once_with(
        Bucket="attendance-prod-bucket",
        Key="attendance/a.jpg",
        Body=b"\xff\xd8fake-jpeg",
        ContentType="image/jpeg",
    )

    # Presigned URL TTL 300s
    url = await adapter.get_presigned_url("attendance/a.jpg", expires_in=300)
    assert "X-Amz-Expires=300" in url
    mock_s3.generate_presigned_url.assert_called_once_with(
        "get_object",
        Params={"Bucket": "attendance-prod-bucket", "Key": "attendance/a.jpg"},
        ExpiresIn=300,
    )

    # Delete khi xóa nhân viên
    await adapter.delete_object("attendance/a.jpg")
    mock_s3.delete_object.assert_called_once_with(Bucket="attendance-prod-bucket", Key="attendance/a.jpg")


# ===========================================================================
# C-02: Adapter Amazon SQS (Payload 5 khóa & chỉ delete_message khi hoàn tất)
# ===========================================================================
@pytest.mark.asyncio
async def test_C02_sqs_adapter_payload_and_safe_delete_message():
    mock_sqs = MagicMock()
    queue_url = "https://sqs.ap-southeast-1.amazonaws.com/123456789012/spoof-queue"
    adapter = SQSQueueAdapter(queue_url=queue_url, region_name="ap-southeast-1", boto_client=mock_sqs)

    # 1. Enqueue đủ 5 khóa bắt buộc
    await adapter.enqueue_spoof_job(
        attendance_id="att-1",
        employee_id="emp-1",
        s3_key="attendance/1.jpg",
        device_id="cam01",
        enqueued_perf_ts=1234.56,
    )
    mock_sqs.send_message.assert_called_once()
    sent_kwargs = mock_sqs.send_message.call_args.kwargs
    assert sent_kwargs["QueueUrl"] == queue_url
    sent_body = json.loads(sent_kwargs["MessageBody"])
    assert set(sent_body.keys()) >= {"attendance_id", "employee_id", "s3_key", "device_id", "enqueued_perf_ts"}

    # 2. Poll 2 tin: tin 1 xử lý xong (True -> delete), tin 2 lỗi tạm thời (False -> KHÔNG delete)
    mock_sqs.receive_message.return_value = {
        "Messages": [
            {"ReceiptHandle": "rh-ok", "Body": json.dumps({**sent_body, "attendance_id": "att-ok"})},
            {"ReceiptHandle": "rh-retry", "Body": json.dumps({**sent_body, "attendance_id": "att-retry"})},
        ]
    }

    async def _handler(payload: dict) -> bool:
        return payload["attendance_id"] == "att-ok"

    processed = await adapter.poll_and_process(_handler, max_messages=10, wait_time_seconds=20)
    assert processed == 2
    mock_sqs.receive_message.assert_called_once_with(
        QueueUrl=queue_url,
        MaxNumberOfMessages=10,
        WaitTimeSeconds=20,
    )
    # Chỉ được xóa duy nhất rh-ok; rh-retry phải giữ nguyên để SQS retry / đẩy DLQ
    mock_sqs.delete_message.assert_called_once_with(QueueUrl=queue_url, ReceiptHandle="rh-ok")


# ===========================================================================
# C-03: Adapter AWS IoT Core (TLS 8883 đọc đủ 3 file X.509) & Amazon SES
# ===========================================================================
@pytest.mark.asyncio
async def test_C03_aws_iot_tls_8883_certs_and_ses_daily_email(tmp_path: Path):
    # Tạo 3 file cert giả để kiểm tra xác thực tồn tại đường dẫn
    ca_file = tmp_path / "AmazonRootCA1.pem"
    cert_file = tmp_path / "device.cert.pem"
    key_file = tmp_path / "device.private.key"
    for f in (ca_file, cert_file, key_file):
        f.write_text("-----BEGIN TEST-----\nMOCK\n-----END TEST-----\n", encoding="utf-8")

    # Thiếu 1 trong 3 file cert -> phải báo FileNotFoundError ngay khi khởi tạo/build TLS
    with pytest.raises(FileNotFoundError):
        bad_iot = AWSIoTMQTTAdapter(
            endpoint="xxx-ats.iot.ap-southeast-1.amazonaws.com",
            client_id="ec2-backend",
            root_ca_path=str(ca_file),
            cert_path=str(tmp_path / "missing.pem"),
            private_key_path=str(key_file),
        )
        bad_iot.build_tls_config()

    # Đủ 3 file cert -> cấu hình đúng cổng 8883 + đủ 3 đường dẫn X.509
    iot = AWSIoTMQTTAdapter(
        endpoint="xxx-ats.iot.ap-southeast-1.amazonaws.com",
        client_id="ec2-backend",
        root_ca_path=str(ca_file),
        cert_path=str(cert_file),
        private_key_path=str(key_file),
        port=8883,
    )
    tls_cfg = iot.build_tls_config()
    assert tls_cfg["port"] == 8883
    assert tls_cfg["ca_certs"] == str(ca_file)
    assert tls_cfg["certfile"] == str(cert_file)
    assert tls_cfg["keyfile"] == str(key_file)

    # Amazon SES gửi báo cáo ngày (HTML + Text)
    mock_ses = MagicMock()
    mock_ses.send_email.return_value = {"MessageId": "ses-msg-001"}
    notify = TelegramSESNotifyAdapter(
        bot_token="fake-bot-token",
        chat_id="12345",
        ses_sender="noreply@company.vn",
        region_name="ap-southeast-1",
        ses_client=mock_ses,
    )
    await notify.send_email(
        recipients=["admin@company.vn"],
        subject="[Báo cáo chấm công] 2026-01-05",
        body_html="<h1>Báo cáo ngày</h1><p>Có mặt: 10</p>",
        body_text="Báo cáo ngày - Có mặt: 10",
    )
    mock_ses.send_email.assert_called_once()
    ses_kwargs = mock_ses.send_email.call_args.kwargs
    assert ses_kwargs["Source"] == "noreply@company.vn"
    assert ses_kwargs["Destination"]["ToAddresses"] == ["admin@company.vn"]
    assert "Báo cáo chấm công" in ses_kwargs["Message"]["Subject"]["Data"]
    assert "Html" in ses_kwargs["Message"]["Body"]


# ===========================================================================
# C-04: Bảo mật Caddy (chặn 403 /internal/*) & Cấu hình CloudWatch (awslogs)
# ===========================================================================
def test_C04_caddyfile_security_and_cloudwatch_logging_config():
    caddy_path = REPO_ROOT / "infra" / "Caddyfile"
    prod_compose_path = REPO_ROOT / "docker-compose.prod.yml"

    assert caddy_path.exists(), "Thiếu file infra/Caddyfile"
    assert prod_compose_path.exists(), "Thiếu file docker-compose.prod.yml"

    caddy_text = caddy_path.read_text(encoding="utf-8")
    assert "/internal/*" in caddy_text, "Caddyfile phải khớp route /internal/*"
    assert "403" in caddy_text, "Caddyfile phải chặn 403 mọi truy cập Internet vào /internal/*"
    assert "api:8000" in caddy_text, "Caddyfile phải proxy /api/* và /ws/* về api:8000"
    assert "/api/*" in caddy_text and "/ws/*" in caddy_text
    assert "file_server" in caddy_text, "Caddyfile phải phục vụ trực tiếp bản build tĩnh React (không Nginx/Amplify)"

    compose_text = prod_compose_path.read_text(encoding="utf-8")
    assert "caddy" in compose_text.lower(), "docker-compose.prod.yml phải có service Caddy"
    assert "awslogs" in compose_text, "docker-compose.prod.yml phải cấu hình CloudWatch logging driver (awslogs)"
    assert "awslogs-region" in compose_text and "awslogs-group" in compose_text