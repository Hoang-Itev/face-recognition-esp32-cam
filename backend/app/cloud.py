"""
Adapter chuyển đổi linh hoạt Local <-> AWS Production qua biến môi trường:
  - STORAGE_BACKEND: local | s3
  - QUEUE_BACKEND:   local | sqs
  - MQTT_BACKEND:    local | aws_iot
  - NOTIFY_BACKEND:  console | telegram_ses
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import shutil
import ssl
import uuid
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any, Callable

import httpx

from app.config import get_config

logger = logging.getLogger(__name__)

try:
    from botocore.exceptions import ClientError as _BotoClientError
except ImportError:  # pragma: no cover - cho phép chạy test mock trên host chưa cài boto3
    class _BotoClientError(Exception):
        response: dict[str, Any] = {}


class _SyncOrAsyncBool:
    """Cho phép gọi đồng bộ (`storage.delete_object(k)`) lẫn `await adapter.delete_object(k)`."""

    def __init__(self, value: bool):
        self._value = bool(value)

    def __bool__(self) -> bool:
        return self._value

    def __eq__(self, other: object) -> bool:
        if isinstance(other, _SyncOrAsyncBool):
            return self._value == other._value
        return self._value == other

    def __repr__(self) -> str:
        return repr(self._value)

    def __await__(self):
        async def _resolve() -> bool:
            return self._value

        return _resolve().__await__()


def _mqtt_topic_matches(pattern: str, topic: str) -> bool:
    pat_parts = pattern.split("/")
    top_parts = topic.split("/")
    for i, p in enumerate(pat_parts):
        if p == "#":
            return True
        if i >= len(top_parts):
            return False
        if p != "+" and p != top_parts[i]:
            return False
    return len(pat_parts) == len(top_parts)


# ===========================================================================
# 1. STORAGE ADAPTER (local | s3)
# ===========================================================================
class StorageAdapter(ABC):
    @abstractmethod
    def put_bytes(self, key: str, data: bytes, content_type: str = "image/jpeg") -> str:
        """Lưu bytes theo key và trả về key đã chuẩn hóa."""

    @abstractmethod
    def get_bytes(self, key: str) -> bytes | None:
        """Đọc bytes theo key, trả None nếu không tồn tại."""

    @abstractmethod
    def delete_object(self, key: str) -> Any:
        """Xóa 1 object, trả True nếu đã xóa."""

    @abstractmethod
    def delete_prefix(self, prefix: str) -> int:
        """Xóa toàn bộ object bắt đầu bằng prefix, trả số lượng đã xóa."""

    @abstractmethod
    def get_url(self, key: str, expires_in: int = 300) -> str:
        """Trả URL truy cập ảnh (local route hoặc S3 presigned URL)."""


class LocalStorageAdapter(StorageAdapter):
    def __init__(self, base_dir: str | Path):
        self.base_dir = Path(base_dir).resolve()
        self.base_dir.mkdir(parents=True, exist_ok=True)

    def _safe_path(self, key: str) -> Path:
        clean_key = key.lstrip("/").replace("\\", "/")
        target = (self.base_dir / clean_key).resolve()
        if self.base_dir != target and self.base_dir not in target.parents:
            raise ValueError(f"Storage key không hợp lệ (vượt thư mục gốc): {key}")
        return target

    def put_bytes(self, key: str, data: bytes, content_type: str = "image/jpeg") -> str:
        clean_key = key.lstrip("/").replace("\\", "/")
        path = self._safe_path(clean_key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return clean_key

    def get_bytes(self, key: str) -> bytes | None:
        path = self._safe_path(key)
        if not path.is_file():
            return None
        return path.read_bytes()

    def delete_object(self, key: str) -> bool:
        path = self._safe_path(key)
        if path.is_file():
            path.unlink()
            return True
        return False

    def delete_prefix(self, prefix: str) -> int:
        clean_prefix = prefix.lstrip("/").replace("\\", "/")
        target = self._safe_path(clean_prefix)
        removed = 0
        if target.is_dir():
            for p in target.rglob("*"):
                if p.is_file():
                    removed += 1
            shutil.rmtree(target, ignore_errors=True)
            return removed
        parent = target.parent
        if parent.is_dir():
            stem = target.name
            for p in parent.iterdir():
                if p.name.startswith(stem) and p.is_file():
                    p.unlink()
                    removed += 1
        return removed

    def get_url(self, key: str, expires_in: int = 300) -> str:
        clean_key = key.lstrip("/").replace("\\", "/")
        return f"/api/v1/media/{clean_key}"


class S3StorageAdapter(StorageAdapter):
    """AWS S3 storage adapter (dùng boto3 + Presigned URL TTL 300s)."""

    def __init__(
        self,
        bucket: str = "",
        region: str = "ap-southeast-1",
        client: Any | None = None,
        *,
        bucket_name: str | None = None,
        region_name: str | None = None,
        boto_client: Any | None = None,
    ):
        resolved_bucket = (bucket_name if bucket_name is not None else bucket).strip()
        if not resolved_bucket:
            raise ValueError("S3_BUCKET không được để trống khi STORAGE_BACKEND=s3")
        self.bucket = resolved_bucket
        self.bucket_name = resolved_bucket
        self.region = (region_name if region_name is not None else region).strip() or "ap-southeast-1"
        self.region_name = self.region
        self._client = boto_client if boto_client is not None else client

    def _get_client(self) -> Any:
        if self._client is None:
            import boto3
            from botocore.config import Config

            self._client = boto3.client(
                "s3",
                region_name=self.region,
                config=Config(signature_version="s3v4", retries={"max_attempts": 3, "mode": "standard"}),
            )
        return self._client

    @staticmethod
    def _clean_key(key: str) -> str:
        return key.lstrip("/").replace("\\", "/")

    def put_bytes(self, key: str, data: bytes, content_type: str = "image/jpeg") -> str:
        clean_key = self._clean_key(key)
        self._get_client().put_object(
            Bucket=self.bucket,
            Key=clean_key,
            Body=data,
            ContentType=content_type,
        )
        return clean_key

    async def upload_bytes(self, s3_key: str, data: bytes, content_type: str = "image/jpeg") -> str:
        return await asyncio.to_thread(self.put_bytes, s3_key, data, content_type)

    def get_bytes(self, key: str) -> bytes | None:
        clean_key = self._clean_key(key)
        try:
            resp = self._get_client().get_object(Bucket=self.bucket, Key=clean_key)
            body = resp.get("Body")
            return body.read() if body is not None else None
        except _BotoClientError as exc:
            err_code = str(exc.response.get("Error", {}).get("Code", ""))
            if err_code in ("NoSuchKey", "404", "NotFound"):
                return None
            raise

    def delete_object(self, key: str) -> _SyncOrAsyncBool:
        clean_key = self._clean_key(key)
        try:
            self._get_client().delete_object(Bucket=self.bucket, Key=clean_key)
            return _SyncOrAsyncBool(True)
        except _BotoClientError as exc:
            err_code = str(exc.response.get("Error", {}).get("Code", ""))
            if err_code in ("NoSuchKey", "404", "NotFound"):
                return _SyncOrAsyncBool(False)
            raise

    def delete_prefix(self, prefix: str) -> int:
        clean_prefix = self._clean_key(prefix)
        client = self._get_client()
        paginator = client.get_paginator("list_objects_v2")
        removed = 0
        for page in paginator.paginate(Bucket=self.bucket, Prefix=clean_prefix):
            contents = page.get("Contents") or []
            if not contents:
                continue
            keys = [{"Key": item["Key"]} for item in contents]
            for i in range(0, len(keys), 1000):
                batch = keys[i : i + 1000]
                resp = client.delete_objects(
                    Bucket=self.bucket,
                    Delete={"Objects": batch, "Quiet": True},
                )
                errors = resp.get("Errors") or []
                removed += len(batch) - len(errors)
                if errors:
                    logger.warning("S3 delete_prefix gặp %d lỗi cho prefix=%s", len(errors), clean_prefix)
        return removed

    def get_url(self, key: str, expires_in: int = 300) -> str:
        clean_key = self._clean_key(key)
        return str(
            self._get_client().generate_presigned_url(
                "get_object",
                Params={"Bucket": self.bucket, "Key": clean_key},
                ExpiresIn=max(60, int(expires_in)),
            )
        )

    async def get_presigned_url(self, s3_key: str, expires_in: int = 300) -> str:
        return await asyncio.to_thread(self.get_url, s3_key, expires_in)


# ===========================================================================
# 2. QUEUE ADAPTER (local | sqs)
# ===========================================================================
class QueueAdapter(ABC):
    @abstractmethod
    def send_spoof_job(self, payload: dict[str, Any]) -> bool:
        """Đưa job hậu kiểm MiniFASNetV2 vào hàng đợi."""

    @abstractmethod
    def receive_spoof_jobs(self, max_messages: int = 5, wait_seconds: int = 2) -> list[dict[str, Any]]:
        """Nhận danh sách message (mỗi item có `body` và `receipt_handle`)."""

    @abstractmethod
    def delete_message(self, receipt_handle: str) -> None:
        """Xác nhận đã xử lý xong message."""


class LocalQueueAdapter(QueueAdapter):
    """
    Ở Local, api & worker_spoof chạy ở 2 container tách biệt nên PostgreSQL
    (`attendance_logs WHERE spoof_status = 'PENDING'`) đóng vai trò hàng đợi bền vững.
    Adapter này trả no-op thành công khi enqueue; worker_spoof sẽ poll trực tiếp DB.
    """

    def send_spoof_job(self, payload: dict[str, Any]) -> bool:
        logger.debug("LocalQueueAdapter: job đã lưu DB PENDING (%s)", payload.get("attendance_id"))
        return True

    def receive_spoof_jobs(self, max_messages: int = 5, wait_seconds: int = 2) -> list[dict[str, Any]]:
        return []

    def delete_message(self, receipt_handle: str) -> None:
        return None


class SQSQueueAdapter(QueueAdapter):
    """AWS SQS queue adapter cho luồng hậu kiểm MiniFASNetV2 bất đồng bộ."""

    def __init__(
        self,
        queue_url: str,
        region: str = "ap-southeast-1",
        client: Any | None = None,
        *,
        region_name: str | None = None,
        boto_client: Any | None = None,
    ):
        if not queue_url:
            raise ValueError("SQS_QUEUE_URL không được để trống khi QUEUE_BACKEND=sqs")
        self.queue_url = queue_url.strip()
        self.region = (region_name if region_name is not None else region).strip() or "ap-southeast-1"
        self.region_name = self.region
        self._client = boto_client if boto_client is not None else client

    def _get_client(self) -> Any:
        if self._client is None:
            import boto3
            from botocore.config import Config

            self._client = boto3.client(
                "sqs",
                region_name=self.region,
                config=Config(retries={"max_attempts": 3, "mode": "standard"}),
            )
        return self._client

    def send_spoof_job(self, payload: dict[str, Any]) -> bool:
        resp = self._get_client().send_message(
            QueueUrl=self.queue_url,
            MessageBody=json.dumps(payload, ensure_ascii=False, default=str),
        )
        return bool(resp.get("MessageId")) if isinstance(resp, dict) else True

    async def enqueue_spoof_job(
        self,
        attendance_id: str,
        employee_id: str,
        s3_key: str,
        device_id: str,
        enqueued_perf_ts: float,
    ) -> bool:
        payload = {
            "attendance_id": str(attendance_id),
            "employee_id": str(employee_id),
            "s3_key": str(s3_key),
            "device_id": str(device_id),
            "enqueued_perf_ts": float(enqueued_perf_ts),
        }
        return await asyncio.to_thread(self.send_spoof_job, payload)

    def receive_spoof_jobs(self, max_messages: int = 5, wait_seconds: int = 2) -> list[dict[str, Any]]:
        n = max(1, min(10, int(max_messages)))
        wait = max(0, min(20, int(wait_seconds)))
        resp = self._get_client().receive_message(
            QueueUrl=self.queue_url,
            MaxNumberOfMessages=n,
            WaitTimeSeconds=wait,
        )
        out: list[dict[str, Any]] = []
        for msg in resp.get("Messages") or []:
            raw_body = msg.get("Body") or "{}"
            try:
                parsed = json.loads(raw_body)
            except Exception:
                parsed = {"raw": raw_body}
            attrs = msg.get("Attributes") or {}
            sent_ts_ms = None
            if "SentTimestamp" in attrs:
                try:
                    sent_ts_ms = int(attrs["SentTimestamp"])
                except Exception:
                    sent_ts_ms = None
            out.append(
                {
                    "message_id": msg.get("MessageId"),
                    "receipt_handle": msg["ReceiptHandle"],
                    "body": parsed,
                    "sent_timestamp_ms": sent_ts_ms,
                }
            )
        return out

    async def poll_and_process(
        self,
        handler_fn: Callable[[dict[str, Any]], Any],
        max_messages: int = 10,
        wait_time_seconds: int = 20,
    ) -> int:
        messages = await asyncio.to_thread(
            self.receive_spoof_jobs,
            max_messages=max_messages,
            wait_seconds=wait_time_seconds,
        )
        processed = 0
        for msg in messages:
            try:
                res = handler_fn(msg["body"])
                done = await res if inspect.isawaitable(res) else bool(res)
            except Exception as exc:
                logger.exception("Lỗi xử lý SQS message_id=%s: %s", msg.get("message_id"), exc)
                done = False
            if done:
                await asyncio.to_thread(self.delete_message, msg["receipt_handle"])
            processed += 1
        return processed

    def delete_message(self, receipt_handle: str) -> None:
        if not receipt_handle:
            return
        self._get_client().delete_message(
            QueueUrl=self.queue_url,
            ReceiptHandle=receipt_handle,
        )


# ===========================================================================
# 3. MQTT ADAPTER (local | aws_iot)
# ===========================================================================
class MQTTAdapter(ABC):
    @abstractmethod
    def connect(self) -> None:
        """Mở kết nối broker."""

    @abstractmethod
    def publish(self, topic: str, payload: dict[str, Any], qos: int = 1, retain: bool = False) -> bool:
        """Gửi JSON payload lên topic MQTT."""

    @abstractmethod
    def subscribe(self, topic: str, callback: Callable[[str, dict[str, Any]], None], qos: int = 1) -> None:
        """Đăng ký lắng nghe topic MQTT."""

    @abstractmethod
    def disconnect(self) -> None:
        """Đóng kết nối sạch."""

    async def send_command(self, device_id: str, action: str, **kwargs: Any) -> str:
        cmd_id = str(kwargs.pop("cmd_id", None) or f"cmd-{uuid.uuid4().hex[:12]}")
        payload: dict[str, Any] = {"cmd_id": cmd_id, "action": action, **kwargs}
        self.publish(f"devices/{device_id}/command", payload, qos=1)
        return cmd_id

    async def send_feedback(
        self,
        device_id: str,
        status: str,
        employee_name: str | None = None,
    ) -> None:
        payload: dict[str, Any] = {"status": status}
        if employee_name is not None:
            payload["employee_name"] = employee_name
        self.publish(f"devices/{device_id}/feedback", payload, qos=1)


class LocalMQTTAdapter(MQTTAdapter):
    def __init__(self, host: str = "mosquitto", port: int = 1883, client_id: str = "attendance-backend"):
        self.host = host
        self.port = int(port)
        self.client_id = client_id
        self._client: Any = None
        self._callbacks: list[tuple[str, Callable[[str, dict[str, Any]], None]]] = []

    def _topic_matches(self, pattern: str, topic: str) -> bool:
        return _mqtt_topic_matches(pattern, topic)

    def connect(self) -> None:
        import paho.mqtt.client as mqtt

        if self._client is not None:
            return
        client = mqtt.Client(
            callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
            client_id=self.client_id,
        )

        def _on_connect(cl, userdata, flags, reason_code, properties=None):
            logger.info("LocalMQTTAdapter kết nối %s:%s (rc=%s)", self.host, self.port, reason_code)
            for pattern, _ in self._callbacks:
                cl.subscribe(pattern, qos=1)

        def _on_message(cl, userdata, msg):
            try:
                payload = json.loads(msg.payload.decode("utf-8"))
            except Exception:
                payload = {"raw": msg.payload.decode("utf-8", errors="replace")}
            for pattern, cb in self._callbacks:
                if _mqtt_topic_matches(pattern, msg.topic):
                    try:
                        cb(msg.topic, payload)
                    except Exception as exc:
                        logger.exception("Lỗi callback MQTT topic=%s: %s", msg.topic, exc)

        client.on_connect = _on_connect
        client.on_message = _on_message
        client.reconnect_delay_set(min_delay=1, max_delay=30)
        client.connect_async(self.host, self.port, keepalive=60)
        client.loop_start()
        self._client = client

    def publish(self, topic: str, payload: dict[str, Any], qos: int = 1, retain: bool = False) -> bool:
        if self._client is None:
            logger.warning("LocalMQTTAdapter chưa connect, bỏ qua publish %s", topic)
            return False
        info = self._client.publish(topic, json.dumps(payload), qos=qos, retain=retain)
        return info.rc == 0

    def subscribe(self, topic: str, callback: Callable[[str, dict[str, Any]], None], qos: int = 1) -> None:
        self._callbacks.append((topic, callback))
        if self._client is not None:
            self._client.subscribe(topic, qos=qos)

    def disconnect(self) -> None:
        if self._client is not None:
            try:
                self._client.loop_stop()
                self._client.disconnect()
            finally:
                self._client = None


class AWSIoTMQTTAdapter(MQTTAdapter):
    """AWS IoT Core MQTT adapter qua TLS 8883 + chứng chỉ X.509."""

    def __init__(
        self,
        endpoint: str,
        client_id: str,
        root_ca: str = "",
        cert: str = "",
        private_key: str = "",
        port: int = 8883,
        *,
        root_ca_path: str | None = None,
        cert_path: str | None = None,
        private_key_path: str | None = None,
    ):
        self.endpoint = endpoint.strip()
        self.client_id = client_id.strip() or "ec2-backend"
        self.root_ca = (root_ca_path if root_ca_path is not None else root_ca).strip()
        self.cert = (cert_path if cert_path is not None else cert).strip()
        self.private_key = (private_key_path if private_key_path is not None else private_key).strip()
        self.port = int(port)
        self._client: Any = None
        self._callbacks: list[tuple[str, Callable[[str, dict[str, Any]], None]]] = []

    def build_tls_config(self) -> dict[str, Any]:
        for label, fpath in (
            ("IOT_ROOT_CA_PATH", self.root_ca),
            ("IOT_CERT_PATH", self.cert),
            ("IOT_PRIVATE_KEY_PATH", self.private_key),
        ):
            if not fpath or not Path(fpath).is_file():
                raise FileNotFoundError(f"Không tìm thấy chứng chỉ {label}: {fpath}")
        return {
            "endpoint": self.endpoint,
            "port": self.port,
            "ca_certs": self.root_ca,
            "certfile": self.cert,
            "keyfile": self.private_key,
        }

    def connect(self) -> None:
        import paho.mqtt.client as mqtt

        if self._client is not None:
            return
        if not self.endpoint:
            raise ValueError("IOT_ENDPOINT không được để trống khi MQTT_BACKEND=aws_iot")
        tls_cfg = self.build_tls_config()

        client = mqtt.Client(
            callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
            client_id=self.client_id,
        )
        client.tls_set(
            ca_certs=tls_cfg["ca_certs"],
            certfile=tls_cfg["certfile"],
            keyfile=tls_cfg["keyfile"],
            cert_reqs=ssl.CERT_REQUIRED,
            tls_version=ssl.PROTOCOL_TLS_CLIENT,
        )
        client.tls_insecure_set(False)

        def _on_connect(cl, userdata, flags, reason_code, properties=None):
            logger.info("AWSIoTMQTTAdapter kết nối %s:%s (rc=%s)", self.endpoint, self.port, reason_code)
            for pattern, _ in self._callbacks:
                cl.subscribe(pattern, qos=1)

        def _on_disconnect(cl, userdata, disconnect_flags, reason_code, properties=None):
            logger.warning("AWSIoTMQTTAdapter ngắt kết nối (rc=%s)", reason_code)

        def _on_message(cl, userdata, msg):
            try:
                payload = json.loads(msg.payload.decode("utf-8"))
            except Exception:
                payload = {"raw": msg.payload.decode("utf-8", errors="replace")}
            for pattern, cb in self._callbacks:
                if _mqtt_topic_matches(pattern, msg.topic):
                    try:
                        cb(msg.topic, payload)
                    except Exception as exc:
                        logger.exception("Lỗi callback AWS IoT MQTT topic=%s: %s", msg.topic, exc)

        client.on_connect = _on_connect
        client.on_disconnect = _on_disconnect
        client.on_message = _on_message
        client.reconnect_delay_set(min_delay=1, max_delay=30)
        client.connect_async(self.endpoint, self.port, keepalive=60)
        client.loop_start()
        self._client = client

    def publish(self, topic: str, payload: dict[str, Any], qos: int = 1, retain: bool = False) -> bool:
        if self._client is None:
            logger.warning("AWSIoTMQTTAdapter chưa connect, bỏ qua publish %s", topic)
            return False
        # AWS IoT Core hỗ trợ QoS 0 & 1 (không hỗ trợ QoS 2)
        safe_qos = 1 if int(qos) >= 1 else 0
        info = self._client.publish(
            topic,
            json.dumps(payload, ensure_ascii=False),
            qos=safe_qos,
            retain=retain,
        )
        return info.rc == 0

    def subscribe(self, topic: str, callback: Callable[[str, dict[str, Any]], None], qos: int = 1) -> None:
        self._callbacks.append((topic, callback))
        if self._client is not None:
            safe_qos = 1 if int(qos) >= 1 else 0
            self._client.subscribe(topic, qos=safe_qos)

    def disconnect(self) -> None:
        if self._client is not None:
            try:
                self._client.loop_stop()
                self._client.disconnect()
            finally:
                self._client = None


# ===========================================================================
# 4. NOTIFIER ADAPTER (console | telegram_ses)
# ===========================================================================
class NotifierAdapter(ABC):
    @abstractmethod
    async def send_alert(self, title: str, message: str, image_bytes: bytes | None = None) -> bool:
        """Gửi cảnh báo tức thời (Telegram / Console)."""

    @abstractmethod
    async def send_email(
        self,
        recipients: list[str],
        subject: str,
        body_html: str,
        body_text: str = "",
    ) -> bool:
        """Gửi email báo cáo cuối ngày (Amazon SES / Console)."""

    async def send_telegram(
        self,
        event_type: str,
        text: str,
        image_bytes: bytes | None = None,
    ) -> bool:
        return await self.send_alert(event_type, text, image_bytes=image_bytes)


class ConsoleNotifier(NotifierAdapter):
    async def send_alert(self, title: str, message: str, image_bytes: bytes | None = None) -> bool:
        size_kb = round(len(image_bytes) / 1024, 1) if image_bytes else 0.0
        logger.info("[ALERT][%s] %s (image=%.1f KB)", title, message, size_kb)
        return True

    async def send_email(
        self,
        recipients: list[str],
        subject: str,
        body_html: str,
        body_text: str = "",
    ) -> bool:
        logger.info("[EMAIL] To=%s | Subject=%s | Len=%d bytes", recipients, subject, len(body_html))
        return True


class TelegramSESNotifier(NotifierAdapter):
    """Gửi cảnh báo tức thời qua Telegram Bot API và báo cáo cuối ngày qua Amazon SES."""

    def __init__(
        self,
        bot_token: str,
        chat_id: str,
        sender_email: str = "",
        region: str = "ap-southeast-1",
        ses_client: Any | None = None,
        *,
        ses_sender: str | None = None,
        region_name: str | None = None,
    ):
        self.bot_token = bot_token.strip()
        self.chat_id = str(chat_id).strip()
        self.sender_email = (ses_sender if ses_sender is not None else sender_email).strip()
        self.ses_sender = self.sender_email
        self.region = (region_name if region_name is not None else region).strip() or "ap-southeast-1"
        self.region_name = self.region
        self._ses_client = ses_client

    def _get_ses_client(self) -> Any:
        if self._ses_client is None:
            import boto3
            from botocore.config import Config

            self._ses_client = boto3.client(
                "ses",
                region_name=self.region,
                config=Config(retries={"max_attempts": 3, "mode": "standard"}),
            )
        return self._ses_client

    async def send_alert(self, title: str, message: str, image_bytes: bytes | None = None) -> bool:
        if not self.bot_token or not self.chat_id:
            logger.warning("Thiếu TELEGRAM_BOT_TOKEN hoặc TELEGRAM_CHAT_ID, bỏ qua gửi Telegram (%s)", title)
            return False

        clean_title = (title or "").strip()
        clean_msg = (message or "").strip()
        full_text = f"[{clean_title}]\n{clean_msg}" if clean_title and clean_title not in clean_msg else (clean_msg or clean_title)
        base_url = f"https://api.telegram.org/bot{self.bot_token}"

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                if image_bytes:
                    resp = await client.post(
                        f"{base_url}/sendPhoto",
                        data={"chat_id": self.chat_id, "caption": full_text[:1024]},
                        files={"photo": ("evidence.jpg", image_bytes, "image/jpeg")},
                    )
                else:
                    resp = await client.post(
                        f"{base_url}/sendMessage",
                        json={"chat_id": self.chat_id, "text": full_text[:4096]},
                    )
            if resp.status_code != 200:
                logger.warning("Telegram API lỗi HTTP %s: %s", resp.status_code, resp.text[:300])
                return False
            data = resp.json()
            if not data.get("ok", False):
                logger.warning("Telegram API trả ok=false: %s", data)
                return False
            return True
        except Exception as exc:
            logger.warning("Không gửi được cảnh báo Telegram (%s): %s", title, exc)
            return False

    async def send_email(
        self,
        recipients: list[str],
        subject: str,
        body_html: str,
        body_text: str = "",
    ) -> bool:
        clean_recipients = [str(r).strip() for r in (recipients or []) if str(r).strip()]
        if not self.sender_email or not clean_recipients:
            logger.warning("Thiếu SES_SENDER_EMAIL hoặc recipients, bỏ qua gửi email")
            return False

        def _send_sync() -> bool:
            resp = self._get_ses_client().send_email(
                Source=self.sender_email,
                Destination={"ToAddresses": clean_recipients},
                Message={
                    "Subject": {"Data": subject, "Charset": "UTF-8"},
                    "Body": {
                        "Html": {"Data": body_html, "Charset": "UTF-8"},
                        "Text": {"Data": body_text or subject, "Charset": "UTF-8"},
                    },
                },
            )
            return bool(resp.get("MessageId"))

        try:
            return await asyncio.to_thread(_send_sync)
        except Exception as exc:
            logger.warning("Không gửi được email Amazon SES: %s", exc)
            return False


TelegramSESNotifyAdapter = TelegramSESNotifier


# ===========================================================================
# FACTORY HELPERS
# ===========================================================================
def get_storage() -> StorageAdapter:
    cfg = get_config()
    if cfg.storage_backend == "s3":
        return S3StorageAdapter(bucket=cfg.s3_bucket, region=cfg.aws_region)
    return LocalStorageAdapter(base_dir=cfg.local_storage_dir)


def get_queue() -> QueueAdapter:
    cfg = get_config()
    if cfg.queue_backend == "sqs":
        return SQSQueueAdapter(queue_url=cfg.sqs_queue_url, region=cfg.aws_region)
    return LocalQueueAdapter()


def get_mqtt(client_id_suffix: str = "") -> MQTTAdapter:
    cfg = get_config()
    cid = f"{cfg.iot_client_id}{client_id_suffix}" if client_id_suffix else cfg.iot_client_id
    if cfg.mqtt_backend == "aws_iot":
        return AWSIoTMQTTAdapter(
            endpoint=cfg.iot_endpoint,
            client_id=cid,
            root_ca=cfg.iot_root_ca_path,
            cert=cfg.iot_cert_path,
            private_key=cfg.iot_private_key_path,
        )
    return LocalMQTTAdapter(host=cfg.mqtt_host, port=cfg.mqtt_port, client_id=cid)


def get_notifier() -> NotifierAdapter:
    cfg = get_config()
    if cfg.notify_backend == "telegram_ses":
        return TelegramSESNotifier(
            bot_token=cfg.telegram_bot_token,
            chat_id=cfg.telegram_chat_id,
            sender_email=cfg.ses_sender_email,
            region=cfg.aws_region,
        )
    return ConsoleNotifier()