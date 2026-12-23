"""
Tầng 3: Database PostgreSQL 16 + pgvector, Ràng buộc Toàn vẹn & SQL View v_daily_timesheets.
Phủ 100% mã test D-01 -> D-10 theo TEST_SPEC.md.
Chạy 100% trên PostgreSQL thật (nạp từ db/init.sql) — CẤM MOCK DB.

CONTRACT BẮT BUỘC CHO `backend/app/db.py`:
1. `await search_best_embedding(pool, query_vec: list[float] | np.ndarray) -> dict | None`:
   - Truy vấn Cosine 1:N trực tiếp trên `face_embeddings` JOIN `employees` WHERE `employees.is_active = TRUE`.
   - Lấy điểm Cosine MAX trên các ảnh đơn (KHÔNG dùng CENTROID).
   - Trả về dict `{"employee_id": UUID, "full_name": str, "score": float}` của nhân viên khớp nhất (hoặc None nếu DB trống).
2. `await get_absent_employees(pool, work_date: date) -> list[dict]`:
   - Trả về danh sách nhân viên thỏa mãn:
     `is_active = TRUE AND is_enrolled = TRUE`
     AND thứ trong tuần (ISODOW 1..7) thuộc `shifts.work_days`
     AND chưa có dòng nào trong `v_daily_timesheets` của `work_date`.
   - Mỗi item chứa ít nhất `"employee_id"` (hoặc `"id"`) và `"full_name"`.
"""

from __future__ import annotations

from datetime import date, time

import asyncpg
import numpy as np
import pytest

from app.db import get_absent_employees, search_best_embedding
from tests.conftest import make_unit_vector, vn_dt

# 2026-01-05 là Thứ 2 (ISODOW=1, ngày làm việc); 2026-01-10 là Thứ 7 (ISODOW=6, ngày nghỉ)
MON_WORKDAY = date(2026, 1, 5)
SAT_WEEKEND = date(2026, 1, 10)


async def _get_timesheet_row(pool: asyncpg.Pool, employee_id, work_date: date):
    async with pool.acquire() as conn:
        return await conn.fetchrow(
            "SELECT * FROM v_daily_timesheets WHERE employee_id = $1 AND work_date = $2;",
            employee_id,
            work_date,
        )


# ===========================================================================
# D-01: Truy vấn pgvector 1:N (không CENTROID, chỉ is_active = TRUE)
# ===========================================================================
@pytest.mark.asyncio
async def test_D01_pgvector_1n_no_centroid_and_active_only(db_pool, db_factory):
    # 1. Xác minh schema KHÔNG có cột is_centroid và chặn pose_type = 'CENTROID'
    async with db_pool.acquire() as conn:
        has_col = await conn.fetchval(
            """
            SELECT EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_name = 'face_embeddings' AND column_name = 'is_centroid'
            );
            """
        )
        assert has_col is False, "Bảng face_embeddings KHÔNG được có cột is_centroid"

    emp_active = await db_factory.create_employee(full_name="Active Staff", is_active=True)
    emp_inactive = await db_factory.create_employee(full_name="Inactive Staff", is_active=False)

    vec_target = make_unit_vector(seed=10)
    vec_close = vec_target * 0.92 + make_unit_vector(seed=11) * 0.39
    vec_close = vec_close / np.linalg.norm(vec_close)
    vec_far = make_unit_vector(seed=99)

    with pytest.raises(asyncpg.CheckViolationError):
        await db_factory.add_embedding(emp_active, vec_target, pose_type="CENTROID")

    # Nhân viên inactive có vector GIỐNG HỆT vec_target, nhưng phải bị bỏ qua
    await db_factory.add_embedding(emp_inactive, vec_target, pose_type="FRONTAL")
    await db_factory.add_embedding(emp_active, vec_far, pose_type="LEFT")
    await db_factory.add_embedding(emp_active, vec_close, pose_type="FRONTAL")

    best = await search_best_embedding(db_pool, vec_target)
    assert best is not None
    assert best["employee_id"] == emp_active, "Phải lọc bỏ is_active=FALSE và trả đúng nhân viên active"
    expected_cos = float(np.dot(vec_target, vec_close))
    assert abs(float(best["score"]) - expected_cos) < 1e-3


# ===========================================================================
# D-02: Ca biên Đi trễ (Ca 08:00-17:00, ân hạn 10 phút)
# ===========================================================================
@pytest.mark.asyncio
async def test_D02_late_minutes_boundary(db_pool, db_factory):
    emp_on_time = await db_factory.create_employee(full_name="Dung Gio")
    emp_late = await db_factory.create_employee(full_name="Di Tre")

    # 08:10:00 (+07) -> đúng mốc ân hạn 10p => late_minutes = 0
    await db_factory.add_attendance(emp_on_time, vn_dt(MON_WORKDAY, 8, 10, 0), MON_WORKDAY)
    await db_factory.add_attendance(emp_on_time, vn_dt(MON_WORKDAY, 17, 0, 0), MON_WORKDAY)

    # 08:11:00 (+07) -> vượt ân hạn => late_minutes = 11 (tính từ gốc 08:00, KHÔNG phải 1)
    await db_factory.add_attendance(emp_late, vn_dt(MON_WORKDAY, 8, 11, 0), MON_WORKDAY)
    await db_factory.add_attendance(emp_late, vn_dt(MON_WORKDAY, 17, 0, 0), MON_WORKDAY)

    row_ok = await _get_timesheet_row(db_pool, emp_on_time, MON_WORKDAY)
    row_late = await _get_timesheet_row(db_pool, emp_late, MON_WORKDAY)

    assert row_ok["late_minutes"] == 0
    assert row_ok["status"] == "PRESENT"
    assert row_late["late_minutes"] == 11
    assert row_late["status"] == "LATE"


# ===========================================================================
# D-03: Công thức giờ làm: Chặn đầu vào/ra & Không trừ nghỉ trưa
# ===========================================================================
@pytest.mark.asyncio
async def test_D03_work_minutes_clamp_ot_and_no_lunch_deduction(db_pool, db_factory):
    emp_a = await db_factory.create_employee(full_name="Vao Som Khong OT")
    emp_b = await db_factory.create_employee(full_name="Vao Som Co OT")

    # (a) Vào 07:40, ra 17:10 (OT threshold 30p) -> effective 08:00..17:00 => work=540, OT=0
    await db_factory.add_attendance(emp_a, vn_dt(MON_WORKDAY, 7, 40), MON_WORKDAY)
    await db_factory.add_attendance(emp_a, vn_dt(MON_WORKDAY, 17, 10), MON_WORKDAY)

    # (b) Vào 07:40, ra 17:31 -> effective 08:00..17:31 => work=571, OT=31
    await db_factory.add_attendance(emp_b, vn_dt(MON_WORKDAY, 7, 40), MON_WORKDAY)
    await db_factory.add_attendance(emp_b, vn_dt(MON_WORKDAY, 17, 31), MON_WORKDAY)

    row_a = await _get_timesheet_row(db_pool, emp_a, MON_WORKDAY)
    row_b = await _get_timesheet_row(db_pool, emp_b, MON_WORKDAY)

    assert row_a["overtime_minutes"] == 0
    assert row_a["work_minutes"] == 540, "Phải đúng 540 phút (9h), KHÔNG trừ nghỉ trưa"
    assert row_b["overtime_minutes"] == 31
    assert row_b["work_minutes"] == 571


# ===========================================================================
# D-04: Ca biên Về sớm (ân hạn 5p) & min_checkout_gap_minutes (30p)
# ===========================================================================
@pytest.mark.asyncio
async def test_D04_early_leave_boundary_and_min_checkout_gap(db_pool, db_factory):
    emp_grace = await db_factory.create_employee(full_name="Ve Dung An Han")
    emp_early = await db_factory.create_employee(full_name="Ve Som")
    emp_short = await db_factory.create_employee(full_name="Quet Gan Nhau")

    # Ra 16:55:00 -> trong ân hạn 5p => early_leave = 0
    await db_factory.add_attendance(emp_grace, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY)
    await db_factory.add_attendance(emp_grace, vn_dt(MON_WORKDAY, 16, 55, 0), MON_WORKDAY)

    # Ra 16:54:00 -> vượt ân hạn => early_leave = 6
    await db_factory.add_attendance(emp_early, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY)
    await db_factory.add_attendance(emp_early, vn_dt(MON_WORKDAY, 16, 54, 0), MON_WORKDAY)

    # Cam AUTO quét 08:00 và 08:15 (cách 15p < 30p) -> check_out_at phải là NULL
    await db_factory.add_attendance(emp_short, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, event_type="AUTO")
    await db_factory.add_attendance(emp_short, vn_dt(MON_WORKDAY, 8, 15), MON_WORKDAY, event_type="AUTO")

    r_grace = await _get_timesheet_row(db_pool, emp_grace, MON_WORKDAY)
    r_early = await _get_timesheet_row(db_pool, emp_early, MON_WORKDAY)
    r_short = await _get_timesheet_row(db_pool, emp_short, MON_WORKDAY)

    assert r_grace["early_leave_minutes"] == 0
    assert r_early["early_leave_minutes"] == 6
    assert r_short["check_in_at"] == vn_dt(MON_WORKDAY, 8, 0)
    assert r_short["check_out_at"] is None


# ===========================================================================
# D-05: Camera ép vai trò IN_ONLY / OUT_ONLY bỏ qua min_checkout_gap
# ===========================================================================
@pytest.mark.asyncio
async def test_D05_explicit_in_only_out_only_camera_roles(db_pool, db_factory):
    emp = await db_factory.create_employee(full_name="Explicit Role")
    cam_in = await db_factory.create_device(device_id="cam_in", role="IN_ONLY")
    cam_out = await db_factory.create_device(device_id="cam_out", role="OUT_ONLY")

    await db_factory.add_attendance(emp, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, device_uuid=cam_in, event_type="CHECK_IN")
    await db_factory.add_attendance(emp, vn_dt(MON_WORKDAY, 8, 10), MON_WORKDAY, device_uuid=cam_out, event_type="CHECK_OUT")

    row = await _get_timesheet_row(db_pool, emp, MON_WORKDAY)
    assert row["check_in_at"] == vn_dt(MON_WORKDAY, 8, 0)
    assert row["check_out_at"] == vn_dt(MON_WORKDAY, 8, 10)
    assert row["work_minutes"] == 10


# ===========================================================================
# D-06: Tính động của View khi hủy/khôi phục công (is_valid)
# ===========================================================================
@pytest.mark.asyncio
async def test_D06_dynamic_view_reflects_is_valid_toggles(db_pool, db_factory):
    emp = await db_factory.create_employee(full_name="Toggle Valid")
    log1 = await db_factory.add_attendance(emp, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, event_type="AUTO")
    log2 = await db_factory.add_attendance(emp, vn_dt(MON_WORKDAY, 8, 5), MON_WORKDAY, event_type="AUTO")

    r0 = await _get_timesheet_row(db_pool, emp, MON_WORKDAY)
    assert r0["check_in_at"] == vn_dt(MON_WORKDAY, 8, 0)

    # Hủy log 08:00 -> View lập tức đôn 08:05 lên làm check_in_at
    async with db_pool.acquire() as conn:
        await conn.execute("UPDATE attendance_logs SET is_valid = FALSE WHERE id = $1;", log1)
    r1 = await _get_timesheet_row(db_pool, emp, MON_WORKDAY)
    assert r1["check_in_at"] == vn_dt(MON_WORKDAY, 8, 5)

    # Hủy luôn log 08:05 -> biến mất khỏi View
    async with db_pool.acquire() as conn:
        await conn.execute("UPDATE attendance_logs SET is_valid = FALSE WHERE id = $1;", log2)
    r2 = await _get_timesheet_row(db_pool, emp, MON_WORKDAY)
    assert r2 is None

    # Khôi phục log1 -> trở lại nguyên vẹn
    async with db_pool.acquire() as conn:
        await conn.execute("UPDATE attendance_logs SET is_valid = TRUE WHERE id = $1;", log1)
    r3 = await _get_timesheet_row(db_pool, emp, MON_WORKDAY)
    assert r3 is not None and r3["check_in_at"] == vn_dt(MON_WORKDAY, 8, 0)


# ===========================================================================
# D-07: Bổ sung giờ thủ công (Manual Override)
# ===========================================================================
@pytest.mark.asyncio
async def test_D07_manual_checkout_override_updates_view(db_pool, db_factory):
    emp = await db_factory.create_employee(full_name="Quen Checkout")
    await db_factory.add_attendance(emp, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, event_type="AUTO")

    before = await _get_timesheet_row(db_pool, emp, MON_WORKDAY)
    assert before["check_out_at"] is None
    assert before["work_minutes"] == 0

    await db_factory.add_attendance(
        emp,
        vn_dt(MON_WORKDAY, 17, 0),
        MON_WORKDAY,
        event_type="CHECK_OUT",
        spoof_status="SKIPPED",
        is_valid=True,
        is_manual=True,
        manual_by="admin",
        manual_note="Quên quét ra cuối ngày",
    )

    after = await _get_timesheet_row(db_pool, emp, MON_WORKDAY)
    assert after["check_out_at"] == vn_dt(MON_WORKDAY, 17, 0)
    assert after["work_minutes"] == 540
    assert after["early_leave_minutes"] == 0
    assert after["overtime_minutes"] == 0
    assert after["has_manual_entry"] is True


# ===========================================================================
# D-08: Truy vấn vắng mặt (ABSENT) động — chỉ tính is_active & is_enrolled
# ===========================================================================
@pytest.mark.asyncio
async def test_D08_dynamic_absent_excludes_unenrolled_and_offday(db_pool, db_factory):
    weekend_shift = await db_factory.create_shift(name="Ca Cuoi Tuan", work_days=[6, 7])

    nv1_present = await db_factory.create_employee(full_name="NV1 Di Lam", is_enrolled=True)
    nv2_absent = await db_factory.create_employee(full_name="NV2 Vang Mat", is_enrolled=True)
    _nv3_no_face = await db_factory.create_employee(full_name="NV3 Chua Enroll", is_enrolled=False, enrolled_count=0)
    _nv4_offday = await db_factory.create_employee(full_name="NV4 Ngay Nghi", shift_id=weekend_shift, is_enrolled=True)

    await db_factory.add_attendance(nv1_present, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY)

    absent_list = await get_absent_employees(db_pool, MON_WORKDAY)
    absent_ids = [row.get("employee_id") or row.get("id") for row in absent_list]
    assert absent_ids == [nv2_absent], f"Chỉ duy nhất NV2 được tính ABSENT, thực tế: {absent_ids}"

    # Không được chèn dòng giả nào vào attendance_logs
    async with db_pool.acquire() as conn:
        total_logs = await conn.fetchval("SELECT COUNT(*) FROM attendance_logs;")
    assert total_logs == 1


# ===========================================================================
# D-09: Đi làm ngày nghỉ cuối tuần (ngoài work_days) -> 100% tính OT
# ===========================================================================
@pytest.mark.asyncio
async def test_D09_weekend_work_counted_fully_as_overtime(db_pool, db_factory):
    emp = await db_factory.create_employee(full_name="Tang Ca Thu 7")
    await db_factory.add_attendance(emp, vn_dt(SAT_WEEKEND, 9, 0), SAT_WEEKEND)
    await db_factory.add_attendance(emp, vn_dt(SAT_WEEKEND, 12, 30), SAT_WEEKEND)

    row = await _get_timesheet_row(db_pool, emp, SAT_WEEKEND)
    assert row["late_minutes"] == 0
    assert row["early_leave_minutes"] == 0
    assert row["work_minutes"] == 210
    assert row["overtime_minutes"] == 210


# ===========================================================================
# D-10: Ràng buộc Ca, Xóa cứng Nhân viên (CASCADE) & Xóa Thiết bị (SET NULL)
# ===========================================================================
@pytest.mark.asyncio
async def test_D10_integrity_constraints_cascade_and_set_null(db_pool, db_factory, default_shift_id):
    # (a) Ca qua đêm (end_time <= start_time) bị DB từ chối
    with pytest.raises(asyncpg.CheckViolationError):
        await db_factory.create_shift(name="Ca Qua Dem", start_t=time(22, 0), end_t=time(6, 0))

    # (b) Không cho xóa ca mặc định và không cho xóa ca đang có nhân viên
    async with db_pool.acquire() as conn:
        with pytest.raises((asyncpg.RaiseError, asyncpg.ForeignKeyViolationError)):
            await conn.execute("DELETE FROM shifts WHERE id = $1;", default_shift_id)

    custom_shift = await db_factory.create_shift(name="Ca Chieu", start_t=time(13, 0), end_t=time(18, 0))
    emp1 = await db_factory.create_employee(full_name="Staff In Shift", shift_id=custom_shift)
    async with db_pool.acquire() as conn:
        with pytest.raises(asyncpg.ForeignKeyViolationError):
            await conn.execute("DELETE FROM shifts WHERE id = $1;", custom_shift)

    # (c) Xóa cứng Nhân viên -> CASCADE sạch embeddings, attendance_logs, violations
    cam_uuid = await db_factory.create_device(device_id="cam_del_test")
    await db_factory.add_embedding(emp1, make_unit_vector(seed=1))
    log1 = await db_factory.add_attendance(emp1, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, device_uuid=cam_uuid)
    async with db_pool.acquire() as conn:
        await conn.execute(
            """
            INSERT INTO violations (type, employee_id, device_id, attendance_log_id, work_date)
            VALUES ('SPOOF_ATTEMPT', $1, $2, $3, $4);
            """,
            emp1, cam_uuid, log1, MON_WORKDAY,
        )
        await conn.execute("DELETE FROM employees WHERE id = $1;", emp1)
        assert await conn.fetchval("SELECT COUNT(*) FROM face_embeddings WHERE employee_id = $1;", emp1) == 0
        assert await conn.fetchval("SELECT COUNT(*) FROM attendance_logs WHERE employee_id = $1;", emp1) == 0
        assert await conn.fetchval("SELECT COUNT(*) FROM violations WHERE employee_id = $1;", emp1) == 0

    # (d) Xóa thiết bị -> giữ nguyên attendance_logs & violations với device_id = NULL
    emp2 = await db_factory.create_employee(full_name="Keep History")
    log2 = await db_factory.add_attendance(emp2, vn_dt(MON_WORKDAY, 8, 0), MON_WORKDAY, device_uuid=cam_uuid)
    async with db_pool.acquire() as conn:
        vio2 = await conn.fetchval(
            """
            INSERT INTO violations (type, employee_id, device_id, attendance_log_id, work_date)
            VALUES ('NEED_REVIEW', $1, $2, $3, $4)
            RETURNING id;
            """,
            emp2, cam_uuid, log2, MON_WORKDAY,
        )
        await conn.execute("DELETE FROM devices WHERE id = $1;", cam_uuid)
        assert await conn.fetchval("SELECT device_id FROM attendance_logs WHERE id = $1;", log2) is None
        assert await conn.fetchval("SELECT device_id FROM violations WHERE id = $1;", vio2) is None