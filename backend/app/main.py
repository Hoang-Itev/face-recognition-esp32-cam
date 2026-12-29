"""
FastAPI app factory `create_app(...)` hỗ trợ inject dependency cho unit/integration test
và chạy production qua `uvicorn app.main:app`.
"""

from __future__ import annotations

import asyncio
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Callable

import numpy as np
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.ai_models import SpoofModels
from app import identity
from app.ai_pipeline import AttendancePipeline
from app.telegram_delivery import run_delivery
from app.cloud import get_mqtt, get_notifier, get_queue, get_storage
from app.config import get_config, get_default_settings
from app.db import close_db_pool, create_db_pool, get_all_settings, search_preview_embedding
from app.routes_api import AttendanceService, EnrollManager, internal_router, router as api_router
from app.routes_ws import MQTTHandler, WSManager, router as ws_router

logger = logging.getLogger(__name__)


async def _clone_pool_for_current_loop(src_pool: Any) -> Any:
    """Tạo pool PostgreSQL tạm trên event loop hiện tại khi pool inject thuộc loop khác (TestClient)."""
    import asyncpg

    connect_args = tuple(getattr(src_pool, "_connect_args", ()) or ())
    connect_kwargs = dict(getattr(src_pool, "_connect_kwargs", {}) or {})
    init_fn = getattr(src_pool, "_init", None)
    if connect_args or connect_kwargs:
        return await asyncpg.create_pool(
            *connect_args,
            min_size=1,
            max_size=5,
            init=init_fn,
            **connect_kwargs,
        )
    return await create_db_pool()

def create_app(
    db_pool: Any = None,
    mqtt_client: Any = None,
    notify_client: Any = None,
    storage_client: Any = None,
    ai_models: Any = None,
    clock_fn: Callable[[], float] | None = None,
    pipeline_factory: Callable[[str], Any] | None = None,
    queue_client: Any = None,
) -> FastAPI:
    cfg = get_config()
    db_injected = db_pool is not None
    mqtt_injected = mqtt_client is not None
    ai_injected = ai_models is not None or pipeline_factory is not None

    storage = storage_client if storage_client is not None else get_storage()
    queue = queue_client if queue_client is not None else get_queue()
    notify = notify_client if notify_client is not None else get_notifier()
    clock = clock_fn if clock_fn is not None else time.monotonic

    ws_manager = WSManager()
    mqtt_handler = MQTTHandler(
        db_pool=db_pool,
        mqtt_client=mqtt_client,
        notify_client=notify,
        ws_manager=ws_manager,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        logging.basicConfig(level=cfg.log_level)
        loop = asyncio.get_running_loop()
        app.state.event_loop = loop
        owned_pool = False
        owned_mqtt = False
        original_pool = None
        cloned_pool = None
        cleanup_task: asyncio.Task | None = None

        if app.state.db_pool is None:
            app.state.db_pool = await create_db_pool()
            owned_pool = True
            mqtt_handler.db_pool = app.state.db_pool
            enroll_mgr._db_pool = app.state.db_pool
            att_service.db_pool = app.state.db_pool
        else:
            pool_loop = getattr(app.state.db_pool, "_loop", None)
            if pool_loop is not None and pool_loop is not loop:
                original_pool = app.state.db_pool
                cloned_pool = await _clone_pool_for_current_loop(original_pool)
                app.state.db_pool = cloned_pool
                mqtt_handler.db_pool = cloned_pool
                enroll_mgr._db_pool = cloned_pool
                att_service.db_pool = cloned_pool

        await identity.bootstrap(app.state.db_pool)
        # HTTPX INFO includes the bot token embedded in Telegram request URLs.
        logging.getLogger("httpx").setLevel(logging.WARNING)
        try:
            app.state.settings_cache = await get_all_settings(app.state.db_pool)
        except Exception as exc:
            logger.warning("Không nạp được system_settings lúc startup: %s", exc)

        # Nạp model ONNX khi chạy server thật (không nạp khi test inject mock)
        if not ai_injected and app.state.ai_models is None:
            from app.ai_models import AIModelBundle, face_detector_name

            weights_path = Path(cfg.weights_dir)
            required = face_detector_name() != "yunet"
            if required or weights_path.is_dir():
                try:
                    app.state.ai_models = AIModelBundle(weights_dir=weights_path)
                    app.state.spoof_models = app.state.ai_models.spoof_models
                    logger.info("Đã nạp AIModelBundle từ %s, detector=%s, spoof_model=%s",
                                weights_path, type(app.state.ai_models.detector).__name__,
                                app.state.settings_cache["spoof_model"])
                except Exception as exc:
                    if required:
                        raise
                    logger.warning("Chưa nạp được AIModelBundle (%s): %s", weights_path, exc)

        # Kết nối MQTT broker khi chạy server thật (tránh mở socket thừa trong pytest)
        if not mqtt_injected and not db_injected and app.state.mqtt_client is None:
            mqtt = get_mqtt("-api")
            app.state.mqtt_client = mqtt
            mqtt_handler.mqtt_client = mqtt

            def _on_status(topic: str, payload: dict[str, Any]) -> None:
                parts = topic.split("/")
                if len(parts) >= 3:
                    asyncio.run_coroutine_threadsafe(
                        mqtt_handler.handle_status(parts[1], payload), loop
                    )

            def _on_telemetry(topic: str, payload: dict[str, Any]) -> None:
                parts = topic.split("/")
                if len(parts) >= 3:
                    asyncio.run_coroutine_threadsafe(
                        mqtt_handler.handle_telemetry(parts[1], payload), loop
                    )

            def _on_ack(topic: str, payload: dict[str, Any]) -> None:
                parts = topic.split("/")
                if len(parts) >= 3:
                    asyncio.run_coroutine_threadsafe(
                        mqtt_handler.handle_ack(parts[1], payload), loop
                    )

            mqtt.subscribe("devices/+/status", _on_status, qos=1)
            mqtt.subscribe("devices/+/telemetry", _on_telemetry, qos=0)
            mqtt.subscribe("devices/+/ack", _on_ack, qos=1)
            try:
                mqtt.connect()
                owned_mqtt = True
            except Exception as exc:
                logger.warning("Không kết nối được MQTT broker: %s", exc)

        async def _enroll_cleanup_loop() -> None:
            while True:
                await asyncio.sleep(5.0)
                try:
                    expired = await enroll_mgr.cleanup_expired()
                    if expired:
                        logger.info("Tự hủy phiên ENROLL hết hạn (90s): %s", expired)
                except Exception as exc:
                    logger.warning("Lỗi dọn phiên ENROLL: %s", exc)

        cleanup_task = asyncio.create_task(_enroll_cleanup_loop())
        delivery = None
        if getattr(notify, "defer_telegram", False) is True:
            delivery = asyncio.create_task(run_delivery(app.state.db_pool, app.state.storage, notify))

        personal = None
        if not db_injected and identity.bot_token():
            personal = asyncio.create_task(identity.run_personal(app.state.db_pool, ws_manager))
        try:
            yield
        finally:
            if personal:
                personal.cancel()
                await asyncio.gather(personal, return_exceptions=True)
            if delivery:
                delivery.cancel()
                await asyncio.gather(delivery, return_exceptions=True)
            if cleanup_task is not None:
                cleanup_task.cancel()
                try:
                    await cleanup_task
                except asyncio.CancelledError:
                    pass
            if owned_mqtt and app.state.mqtt_client is not None:
                app.state.mqtt_client.disconnect()
            if cloned_pool is not None:
                await close_db_pool(cloned_pool)
                app.state.db_pool = original_pool
                mqtt_handler.db_pool = original_pool
                enroll_mgr._db_pool = original_pool
                att_service.db_pool = original_pool
            elif owned_pool:
                await close_db_pool(app.state.db_pool)

    app = FastAPI(title="ESP32-CAM Face Attendance IoT", version="1.0.0", lifespan=lifespan)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # Khởi tạo đồng bộ toàn bộ app.state (tương thích ASGITransport không chạy lifespan)
    app.state.db_pool = db_pool
    app.state.storage = storage
    app.state.queue = queue
    app.state.notify = notify
    app.state.mqtt_client = mqtt_client
    app.state.ai_models = ai_models
    app.state.clock_fn = clock
    app.state.pipeline_factory = pipeline_factory
    app.state.pipelines = {}
    app.state.snapshots = {}
    app.state.settings_cache = get_default_settings()
    app.state.settings_lock = asyncio.Lock()
    app.state.spoof_models = getattr(ai_models, "spoof_models", None) or SpoofModels(Path(cfg.weights_dir))
    app.state.event_loop = None

    enroll_mgr = EnrollManager(
        ai_models_getter=lambda: app.state.ai_models,
        settings_getter=lambda: app.state.settings_cache,
        clock_fn=clock,
        db_pool=db_pool,
        mqtt_handler=mqtt_handler,
        ws_manager=ws_manager,
    )
    att_service = AttendanceService(
        db_pool=db_pool,
        storage=storage,
        queue=queue,
        ws_manager=ws_manager,
    )

    def _get_pipeline(device_id: str) -> Any:
        if device_id in app.state.pipelines:
            return app.state.pipelines[device_id]
        if app.state.pipeline_factory is not None:
            pipe = app.state.pipeline_factory(device_id)
            app.state.pipelines[device_id] = pipe
            return pipe
        bundle = app.state.ai_models
        if bundle is None or not hasattr(bundle, "detector"):
            return None

        def _sync_match(vec: np.ndarray) -> dict[str, Any] | None:
            loop = app.state.event_loop
            if loop is None or app.state.db_pool is None:
                return None
            fut = asyncio.run_coroutine_threadsafe(
                search_preview_embedding(app.state.db_pool, vec),
                loop,
            )
            return fut.result(timeout=5.0)

        # Dùng cùng adapter hậu kiểm khi bật SPOOF_TEST
        spoof_proxy = getattr(bundle, "spoof_models", None)
        if spoof_proxy is None and hasattr(bundle, "infer_spoof"):
            class _LazySpoofProxy:
                def infer(self, crop_27x_bgr: np.ndarray) -> float:
                    return bundle.infer_spoof(crop_27x_bgr)
            spoof_proxy = _LazySpoofProxy()

        pipe = AttendancePipeline(
            detector=bundle.detector,
            landmark_model=bundle.landmark_model,
            recog_model=bundle.recog_model,
            spoof_model=spoof_proxy,
            match_fn=_sync_match,
            preview_match_fn=_sync_match,
            settings_getter=lambda: app.state.settings_cache,
        )
        app.state.pipelines[device_id] = pipe
        return pipe

    app.state.ws_manager = ws_manager
    app.state.mqtt_handler = mqtt_handler
    app.state.enroll_manager = enroll_mgr
    app.state.attendance_service = att_service
    app.state.get_pipeline = _get_pipeline

    app.include_router(api_router, prefix="/api/v1")
    app.include_router(internal_router)
    app.include_router(ws_router)
    return app


app = create_app()