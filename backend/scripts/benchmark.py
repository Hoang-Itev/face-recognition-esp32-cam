#!/usr/bin/env python3
"""
Công cụ đo hiệu năng (FPS & Latency Breakdown) cho đồ án Chấm công Khuôn mặt IoT.

Bám sát 4 chuẩn & bài báo cốt lõi:
  1. Liu, Li & Gruteser (2019), ACM MobiCom  -> Latency Breakdown (Decode/Det/Lmk/Align/Recog/Net)
  2. Reddi et al. (2020), MLPerf Inference   -> Warm-up (N=50) + Steady-State (N=300 x 5 runs)
  3. Dean & Barroso (2013), CACM             -> Mean +- Std, P50 (Median), P95, P99 (Tail Latency)
  4. Almes et al. (1999), IETF RFC 2681      -> Đo khứ hồi (RTT) 1 đồng hồ đơn điệu (perf_counter)

3 chế độ chạy:
  1) Đo AI Pipeline thuần (so sánh công bằng Local vs EC2, 1/2/3 khuôn mặt):
     python backend/scripts/benchmark.py pipeline --input snap_test.jpg --faces 1 --warmup 50 --frames 300 --runs 5 --include-spoof

  2) Phát lại luồng Camera WSS như ESP32-CAM (Phép đo 1 + Ring Buffer 32 ô + tùy chọn Phép đo 3 ping Kiosk):
     python backend/scripts/benchmark.py ws-replay --url wss://DOMAIN/ws/camera/esp32-cam-01?token=TOKEN --input snap_test.jpg --warmup 50 --frames 300 --runs 5 --target-fps 10

  3) Tổng hợp thống kê Mean +- Std / P50 / P95 / P99 từ mọi file CSV (xuất bảng Markdown Chương 4):
     python backend/scripts/benchmark.py analyze --csv bench_results/pipeline_1face.csv
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import math
import struct
import sys
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np

# Cho phép import trực tiếp `app.*` khi chạy từ thư mục gốc repo hoặc trong container
ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))


# ---------------------------------------------------------------------------
# Thống kê phân vị (Dean & Barroso 2013; RFC 2681)
# ---------------------------------------------------------------------------
def summarize_series(values: list[float]) -> dict[str, float]:
    if not values:
        return {"n": 0, "mean": 0.0, "std": 0.0, "p50": 0.0, "p95": 0.0, "p99": 0.0, "min": 0.0, "max": 0.0}
    arr = np.asarray(values, dtype=np.float64)
    return {
        "n": int(arr.size),
        "mean": float(np.mean(arr)),
        "std": float(np.std(arr, ddof=1)) if arr.size > 1 else 0.0,
        "p50": float(np.percentile(arr, 50)),
        "p95": float(np.percentile(arr, 95)),
        "p99": float(np.percentile(arr, 99)),
        "min": float(np.min(arr)),
        "max": float(np.max(arr)),
    }


def format_markdown_table(title: str, stats_map: dict[str, dict[str, float]], unit: str = "ms") -> str:
    lines = [
        f"### {title}",
        "",
        f"| Chỉ số ({unit}) | N | Mean ± Std | P50 (Median) | P95 | P99 | Min / Max |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]
    for name, s in stats_map.items():
        lines.append(
            f"| `{name}` | {s['n']} | {s['mean']:.2f} ± {s['std']:.2f} | "
            f"{s['p50']:.2f} | {s['p95']:.2f} | {s['p99']:.2f} | {s['min']:.2f} / {s['max']:.2f} |"
        )
    return "\n".join(lines)


def write_csv_batch(path: Path, rows: list[dict[str, Any]]) -> None:
    if not rows:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = list(rows[0].keys())
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


# ---------------------------------------------------------------------------
# Chuẩn bị bộ ảnh VGA (640x480) tái lập công bằng (1 / 2 / 3 khuôn mặt)
# ---------------------------------------------------------------------------
def _compose_multi_face_vga(base_bgr: np.ndarray, faces: int) -> np.ndarray:
    vga = cv2.resize(base_bgr, (640, 480), interpolation=cv2.INTER_AREA)
    if faces <= 1:
        return vga
    canvas = np.full((480, 640, 3), 24, dtype=np.uint8)
    slot_w = 640 // faces
    tile_h = min(480, int(round(slot_w * 1.15)))
    y0 = (480 - tile_h) // 2
    tile = cv2.resize(base_bgr, (slot_w - 8, tile_h), interpolation=cv2.INTER_AREA)
    for i in range(faces):
        x0 = i * slot_w + 4
        canvas[y0 : y0 + tile_h, x0 : x0 + tile.shape[1]] = tile
    return canvas


def load_vga_jpegs(input_path: Path, faces: int = 1, jpeg_quality: int = 80) -> list[bytes]:
    paths: list[Path] = []
    if input_path.is_dir():
        for ext in ("*.jpg", "*.jpeg", "*.png"):
            paths.extend(sorted(input_path.glob(ext)))
    elif input_path.is_file():
        paths = [input_path]
    else:
        raise FileNotFoundError(f"Không tìm thấy ảnh/thư mục đầu vào: {input_path}")

    if not paths:
        raise ValueError(f"Thư mục không có ảnh JPG/PNG: {input_path}")

    jpegs: list[bytes] = []
    for p in paths:
        img = cv2.imread(str(p), cv2.IMREAD_COLOR)
        if img is None or img.size == 0:
            continue
        vga = _compose_multi_face_vga(img, faces=faces)
        ok, buf = cv2.imencode(".jpg", vga, [int(cv2.IMWRITE_JPEG_QUALITY), int(jpeg_quality)])
        if ok:
            jpegs.append(buf.tobytes())

    if not jpegs:
        raise RuntimeError("Không nạp được ảnh hợp lệ nào từ đầu vào.")
    return jpegs


# ---------------------------------------------------------------------------
# CHẾ ĐỘ 1: PIPELINE (Liu et al. 2019 + MLPerf)
# ---------------------------------------------------------------------------
def run_pipeline_benchmark(args: argparse.Namespace) -> None:
    from app.ai_models import AIModelBundle, align_face_5pts, crop_face_with_scale

    weights_dir = Path(args.weights_dir)
    bundle = AIModelBundle(weights_dir)
    spoof_model = bundle.ensure_spoof_model() if args.include_spoof else None

    jpegs = load_vga_jpegs(Path(args.input), faces=args.faces, jpeg_quality=args.jpeg_quality)
    print(f"[pipeline] Đã nạp {len(jpegs)} ảnh mẫu VGA (faces={args.faces}, weights={weights_dir})")

    # Pha 1: Warm-up (Reddi et al., 2020 — loại bỏ thời gian nạp ONNX & bộ đệm CPU)
    print(f"[pipeline] Warm-up {args.warmup} frame...")
    for i in range(args.warmup):
        raw = jpegs[i % len(jpegs)]
        frame = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
        dets = bundle.detect(frame)[: args.max_faces]
        for d in dets:
            lmk = bundle.infer_landmarks(frame, d["bbox"])
            aligned = align_face_5pts(frame, lmk["kps5"])
            if hasattr(bundle.recog_model, "embed_aligned"):
                _ = bundle.recog_model.embed_aligned(aligned)
            else:
                _ = bundle.embed(frame, lmk["kps5"])
            if spoof_model is not None:
                crop = crop_face_with_scale(frame, d["bbox"], scale=2.7)
                _ = spoof_model.infer(crop)

    # Pha 2: Steady-State (N frame x R runs độc lập)
    all_rows: list[dict[str, Any]] = []
    run_fps_list: list[float] = []

    for run_idx in range(1, args.runs + 1):
        t_run_start = time.perf_counter()
        for f_idx in range(1, args.frames + 1):
            raw = jpegs[(f_idx - 1) % len(jpegs)]
            t0 = time.perf_counter()
            frame = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
            t1 = time.perf_counter()

            dets = bundle.detect(frame)[: args.max_faces]
            t2 = time.perf_counter()

            t_lmk = 0.0
            t_align = 0.0
            t_recog = 0.0
            t_minifas = 0.0

            for d in dets:
                tl0 = time.perf_counter()
                lmk = bundle.infer_landmarks(frame, d["bbox"])
                tl1 = time.perf_counter()
                t_lmk += (tl1 - tl0) * 1000.0

                ta0 = time.perf_counter()
                aligned = align_face_5pts(frame, lmk["kps5"])
                ta1 = time.perf_counter()
                t_align += (ta1 - ta0) * 1000.0

                tr0 = time.perf_counter()
                if hasattr(bundle.recog_model, "embed_aligned"):
                    _ = bundle.recog_model.embed_aligned(aligned)
                else:
                    _ = bundle.embed(frame, lmk["kps5"])
                tr1 = time.perf_counter()
                t_recog += (tr1 - tr0) * 1000.0

                if spoof_model is not None:
                    ts0 = time.perf_counter()
                    crop = crop_face_with_scale(frame, d["bbox"], scale=2.7)
                    _ = spoof_model.infer(crop)
                    ts1 = time.perf_counter()
                    t_minifas += (ts1 - ts0) * 1000.0

            t_end = time.perf_counter()
            t_decode_ms = (t1 - t0) * 1000.0
            t_det_ms = (t2 - t1) * 1000.0
            # T_pipeline realtime KHÔNG tính T_minifas vì MiniFASNetV2 chạy bất đồng bộ qua SQS
            t_pipeline_ms = t_decode_ms + t_det_ms + t_lmk + t_align + t_recog

            all_rows.append(
                {
                    "run": run_idx,
                    "frame_idx": f_idx,
                    "faces_detected": len(dets),
                    "jpeg_size_bytes": len(raw),
                    "t_decode_ms": round(t_decode_ms, 3),
                    "t_det_ms": round(t_det_ms, 3),
                    "t_lmk_ms": round(t_lmk, 3),
                    "t_align_ms": round(t_align, 3),
                    "t_recog_ms": round(t_recog, 3),
                    "t_pipeline_ms": round(t_pipeline_ms, 3),
                    "t_minifas_ms": round(t_minifas, 3),
                    "t_wall_ms": round((t_end - t0) * 1000.0, 3),
                }
            )

        elapsed = time.perf_counter() - t_run_start
        if args.include_spoof:
            run_pipe_sec = sum(r["t_pipeline_ms"] for r in all_rows[-args.frames :]) / 1000.0
            eff_fps = args.frames / max(run_pipe_sec, 1e-6)
        else:
            eff_fps = args.frames / max(elapsed, 1e-6)
        run_fps_list.append(eff_fps)
        print(f"  Run {run_idx}/{args.runs}: Effective FPS = {eff_fps:.2f} (elapsed={elapsed:.2f}s)")

    out_dir = Path(args.out_dir)
    out_csv = out_dir / f"pipeline_{args.faces}face.csv"
    write_csv_batch(out_csv, all_rows)

    cols = ["t_decode_ms", "t_det_ms", "t_lmk_ms", "t_align_ms", "t_recog_ms", "t_pipeline_ms"]
    if args.include_spoof:
        cols.append("t_minifas_ms")
    stats_map = {c: summarize_series([float(r[c]) for r in all_rows]) for c in cols}
    fps_stats = summarize_series(run_fps_list)

    md = format_markdown_table(
        f"AI Pipeline Latency Breakdown ({args.faces} khuôn mặt | N={len(all_rows)} frames, {args.runs} runs)",
        stats_map,
    )
    md += (
        f"\n\n**Effective FPS ({args.runs} runs):** "
        f"`{fps_stats['mean']:.2f} ± {fps_stats['std']:.2f} FPS` "
        f"(P50={fps_stats['p50']:.2f}, Min={fps_stats['min']:.2f}, Max={fps_stats['max']:.2f})\n"
    )
    print("\n" + md)

    summary = {"config": vars(args), "fps": fps_stats, "latency_ms": stats_map}
    (out_dir / f"pipeline_{args.faces}face_summary.json").write_text(
        json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (out_dir / f"pipeline_{args.faces}face_report.md").write_text(md, encoding="utf-8")
    print(f"Đã lưu CSV & báo cáo tại: {out_dir}")


# ---------------------------------------------------------------------------
# CHẾ ĐỘ 2: WS-REPLAY (Phép đo 1: ESP32-CAM <-> Server + Ring Buffer 32 ô)
# ---------------------------------------------------------------------------
async def _measure_kiosk_rtt(kiosk_url: str, count: int = 50) -> list[float]:
    import websockets

    rtts: list[float] = []
    async with websockets.connect(kiosk_url, max_size=4 * 1024 * 1024) as ws:
        for i in range(count):
            t0 = time.perf_counter()
            await ws.send(json.dumps({"type": "ping", "client_ts": i}))
            while True:
                msg = await asyncio.wait_for(ws.recv(), timeout=5.0)
                if isinstance(msg, str):
                    data = json.loads(msg)
                    if data.get("type") == "pong" and data.get("client_ts") == i:
                        rtts.append((time.perf_counter() - t0) * 1000.0)
                        break
            await asyncio.sleep(0.05)
    return rtts


async def _run_ws_replay_async(args: argparse.Namespace) -> None:
    import websockets

    jpegs = load_vga_jpegs(Path(args.input), faces=args.faces, jpeg_quality=args.jpeg_quality)
    interval = 1.0 / max(0.5, float(args.target_fps))
    ring_size = 32

    all_rows: list[dict[str, Any]] = []
    run_metrics: list[dict[str, float]] = []

    for run_idx in range(1, args.runs + 1):
        # Ring buffer 32 ô lưu {seq, t_send, jpeg_size, is_warmup} tránh tràn RAM khi drop-frame
        ring: list[dict[str, Any] | None] = [None] * ring_size
        sent_steady = 0
        acked_steady = 0
        overwritten_dropped = 0
        t_steady_start = 0.0
        t_steady_end = 0.0
        done_sending = asyncio.Event()

        async with websockets.connect(args.url, max_size=4 * 1024 * 1024) as ws:
            async def _receiver() -> None:
                nonlocal acked_steady, t_steady_end
                while True:
                    try:
                        timeout = 1.5 if done_sending.is_set() else 10.0
                        msg = await asyncio.wait_for(ws.recv(), timeout=timeout)
                    except asyncio.TimeoutError:
                        if done_sending.is_set():
                            break
                        continue
                    except Exception:
                        break
                    t_ack = time.perf_counter()
                    if not isinstance(msg, str):
                        continue
                    data = json.loads(msg)
                    seq = data.get("frame_seq")
                    if seq is None:
                        continue
                    slot = ring[int(seq) % ring_size]
                    if slot is None or slot["seq"] != int(seq):
                        continue
                    ring[int(seq) % ring_size] = None
                    if slot["is_warmup"]:
                        continue

                    t_rtt_ms = (t_ack - slot["t_send"]) * 1000.0
                    t_server_ms = float(data.get("t_server_ms") or 0.0)
                    t_net_2way_ms = max(0.0, t_rtt_ms - t_server_ms)
                    acked_steady += 1
                    t_steady_end = t_ack
                    all_rows.append(
                        {
                            "run": run_idx,
                            "frame_seq": int(seq),
                            "status": data.get("status", ""),
                            "jpeg_size_bytes": slot["jpeg_size"],
                            "t_rtt_esp_ms": round(t_rtt_ms, 3),
                            "t_server_ms": round(t_server_ms, 3),
                            "t_net_2way_ms": round(t_net_2way_ms, 3),
                        }
                    )

            recv_task = asyncio.create_task(_receiver())
            total_frames = args.warmup + args.frames
            for seq in range(1, total_frames + 1):
                is_warmup = seq <= args.warmup
                raw = jpegs[(seq - 1) % len(jpegs)]
                t_send = time.perf_counter()
                if seq == args.warmup + 1:
                    t_steady_start = t_send
                if not is_warmup:
                    sent_steady += 1

                idx = seq % ring_size
                prev = ring[idx]
                if prev is not None and not prev["is_warmup"]:
                    overwritten_dropped += 1
                ring[idx] = {"seq": seq, "t_send": t_send, "jpeg_size": len(raw), "is_warmup": is_warmup}

                header = struct.pack("<II", seq, 0)
                await ws.send(header + raw)

                next_due = t_send + interval
                sleep_s = next_due - time.perf_counter()
                if sleep_s > 0:
                    await asyncio.sleep(sleep_s)

            t_send_end = time.perf_counter()
            done_sending.set()
            await recv_task

        send_dur = max(1e-6, t_send_end - t_steady_start)
        eff_dur = max(1e-6, (t_steady_end - t_steady_start) if t_steady_end > t_steady_start else send_dur)
        capture_fps = sent_steady / send_dur
        effective_fps = acked_steady / eff_dur
        drop_rate = max(0.0, (sent_steady - acked_steady) / max(1, sent_steady) * 100.0)
        run_metrics.append(
            {
                "capture_fps": capture_fps,
                "effective_fps": effective_fps,
                "drop_rate_pct": drop_rate,
                "overwritten_ring": overwritten_dropped,
            }
        )
        print(
            f"  Run {run_idx}/{args.runs}: Capture={capture_fps:.2f} FPS | "
            f"Effective={effective_fps:.2f} FPS | Drop={drop_rate:.1f}% ({acked_steady}/{sent_steady})"
        )

    kiosk_rtts: list[float] = []
    if args.kiosk_url:
        print(f"[ws-replay] Đo T_RTT_Web ({args.ping_count} gói ping/pong)...")
        kiosk_rtts = await _measure_kiosk_rtt(args.kiosk_url, count=args.ping_count)

    out_dir = Path(args.out_dir)
    write_csv_batch(out_dir / "ws_replay.csv", all_rows)

    stats_map = {
        "t_rtt_esp_ms": summarize_series([r["t_rtt_esp_ms"] for r in all_rows]),
        "t_server_ms": summarize_series([r["t_server_ms"] for r in all_rows]),
        "t_net_2way_ms": summarize_series([r["t_net_2way_ms"] for r in all_rows]),
    }
    if kiosk_rtts:
        stats_map["t_rtt_web_ms"] = summarize_series(kiosk_rtts)

    md = format_markdown_table(
        f"WSS Camera End-to-End Latency (target={args.target_fps} FPS, {args.runs} runs)",
        stats_map,
    )
    cap_s = summarize_series([m["capture_fps"] for m in run_metrics])
    eff_s = summarize_series([m["effective_fps"] for m in run_metrics])
    drop_s = summarize_series([m["drop_rate_pct"] for m in run_metrics])
    md += (
        f"\n\n- **Capture FPS:** `{cap_s['mean']:.2f} ± {cap_s['std']:.2f}`\n"
        f"- **Effective FPS:** `{eff_s['mean']:.2f} ± {eff_s['std']:.2f}`\n"
        f"- **Drop rate:** `{drop_s['mean']:.2f}% ± {drop_s['std']:.2f}%`\n"
    )
    print("\n" + md)
    (out_dir / "ws_replay_report.md").write_text(md, encoding="utf-8")


# ---------------------------------------------------------------------------
# CHẾ ĐỘ 3: ANALYZE (Tổng hợp CSV bất kỳ -> Bảng Chương 4)
# ---------------------------------------------------------------------------
def run_analyze(args: argparse.Namespace) -> None:
    csv_path = Path(args.csv)
    if not csv_path.is_file():
        raise FileNotFoundError(f"Không tìm thấy file CSV: {csv_path}")

    with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        rows = list(reader)

    if not rows:
        print("CSV rỗng, không có dữ liệu.")
        return

    skip_cols = {"run", "frame_idx", "frame_seq", "faces_detected", "jpeg_size_bytes", "wifi_rssi"}
    numeric_cols: dict[str, list[float]] = {}
    for col in rows[0].keys():
        if col in skip_cols:
            continue
        vals: list[float] = []
        for r in rows:
            raw = (r.get(col) or "").strip()
            if not raw:
                continue
            try:
                v = float(raw)
                if math.isfinite(v):
                    vals.append(v)
            except ValueError:
                vals = []
                break
        if vals:
            numeric_cols[col] = vals

    stats_map = {k: summarize_series(v) for k, v in numeric_cols.items()}
    md = format_markdown_table(f"Phân tích thống kê: {csv_path.name}", stats_map)

    if all(k in stats_map for k in ("t_net_2way_ms", "t_server_ms")):
        t_cap = stats_map.get("t_capture_ms", {}).get("p50", 0.0)
        t_web = stats_map.get("t_rtt_web_ms", {}).get("p50", 0.0)
        t_ren = stats_map.get("t_render_ms", {}).get("p50", 0.0)
        t_g2g_p50 = (
            t_cap
            + 0.5 * stats_map["t_net_2way_ms"]["p50"]
            + stats_map["t_server_ms"]["p50"]
            + 0.5 * t_web
            + t_ren
        )
        md += f"\n\n> **Ước lượng $T_{{G2G}}$ (P50, giả định mạng đối xứng 1/2 RTT):** `{t_g2g_p50:.2f} ms`\n"

    print(md)
    if args.out_md:
        Path(args.out_md).write_text(md, encoding="utf-8")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Benchmark FPS & Latency (MLPerf / RFC 2681 / Tail Latency)")
    sub = p.add_subparsers(dest="cmd", required=True)

    p1 = sub.add_parser("pipeline", help="Đo độ trễ phân rã & Effective FPS của AI Pipeline")
    p1.add_argument("--input", default="snap_test.jpg", help="File ảnh hoặc thư mục chứa 350 ảnh VGA")
    p1.add_argument("--weights-dir", default="backend/weights", help="Thư mục chứa 4 file ONNX")
    p1.add_argument("--faces", type=int, default=1, choices=[1, 2, 3], help="Số khuôn mặt giả lập trong khung VGA")
    p1.add_argument("--max-faces", type=int, default=3, help="Giới hạn max_faces_per_frame")
    p1.add_argument("--warmup", type=int, default=50, help="Số frame làm nóng (MLPerf = 50)")
    p1.add_argument("--frames", type=int, default=300, help="Số frame đo ổn định mỗi lượt (300)")
    p1.add_argument("--runs", type=int, default=5, help="Số lượt lặp độc lập (5)")
    p1.add_argument("--jpeg-quality", type=int, default=80, help="Chất lượng nén JPEG VGA")
    p1.add_argument("--include-spoof", action="store_true", help="Đo tách riêng thời gian MiniFASNetV2")
    p1.add_argument("--out-dir", default="bench_results", help="Thư mục xuất CSV & Markdown")

    p2 = sub.add_parser("ws-replay", help="Phát lại khung VGA qua WSS /ws/camera đo E2E & drop_rate")
    p2.add_argument("--url", required=True, help="URL WebSocket camera, VD: wss://domain/ws/camera/esp32-01?token=...")
    p2.add_argument("--kiosk-url", default="", help="URL WebSocket kiosk (tùy chọn) để đo ping/pong T_RTT_Web")
    p2.add_argument("--input", default="snap_test.jpg", help="File ảnh hoặc thư mục chứa bộ ảnh VGA")
    p2.add_argument("--faces", type=int, default=1, choices=[1, 2, 3])
    p2.add_argument("--target-fps", type=float, default=10.0, help="Tốc độ gửi frame mục tiêu")
    p2.add_argument("--warmup", type=int, default=50)
    p2.add_argument("--frames", type=int, default=300)
    p2.add_argument("--runs", type=int, default=5)
    p2.add_argument("--ping-count", type=int, default=50)
    p2.add_argument("--jpeg-quality", type=int, default=80)
    p2.add_argument("--out-dir", default="bench_results")

    p3 = sub.add_parser("analyze", help="Tổng hợp Mean +- Std / P50 / P95 / P99 từ file CSV")
    p3.add_argument("--csv", required=True, help="Đường dẫn file CSV cần phân tích")
    p3.add_argument("--out-md", default="", help="Xuất bảng Markdown ra file (tùy chọn)")
    return p


def main() -> None:
    args = build_parser().parse_args()
    if args.cmd == "pipeline":
        run_pipeline_benchmark(args)
    elif args.cmd == "ws-replay":
        asyncio.run(_run_ws_replay_async(args))
    elif args.cmd == "analyze":
        run_analyze(args)


if __name__ == "__main__":
    main()