"""Two printable worksheets. Keep dates, minutes and durations numeric."""

from collections import defaultdict
from datetime import timedelta
import io

import xlsxwriter

from app.config import VN_TZ


def month_start(day):
    return day.replace(day=1)


def month_end(day):
    return month_start(month_start(day) + timedelta(days=32)) - timedelta(days=1)


def local_time(dt):
    return dt.astimezone(VN_TZ).replace(tzinfo=None) if dt else None


def build_book(start, end, logs, roster, labels):
    stream = io.BytesIO()
    wb = xlsxwriter.Workbook(
        stream,
        {"in_memory": True, "strings_to_formulas": False, "strings_to_urls": False},
    )
    wb.set_properties({"title": "Bảng công nhân viên", "author": "Optical Studio"})

    def fmt(**args):
        return wb.add_format(
            {"font_name": "Calibri", "font_size": 11, "valign": "vcenter", **args}
        )

    title = fmt(
        font_color="white", bg_color="#173450", bold=True, font_size=16, indent=1
    )
    note = fmt(font_color="#184F56", bg_color="#D9EFEB", indent=1)
    head = fmt(
        font_color="white",
        bg_color="#126C72",
        bold=True,
        align="center",
        text_wrap=True,
    )
    formats = {}

    def style(band, kind, first):
        key = band, kind, first
        if key not in formats:
            formats[key] = fmt(
                bg_color=("#F0F6FB" if band else "#FFFFFF"),
                font_color="#19344A",
                bold=kind == "name",
                text_wrap=kind in ("name", "text"),
                align="left" if kind in ("name", "text") else "center",
                num_format={
                    "date": "dd/mm/yyyy",
                    "time": "hh:mm:ss",
                    "duration": "[h]:mm",
                    "int": "#,##0",
                }.get(kind, "General"),
                top=1 if first else 0,
                top_color="#94B2C5",
            )
        return formats[key]

    def sheet(name, heading, hint, columns, rows):
        ws = wb.add_worksheet(name)
        ws.hide_gridlines(2)
        ws.set_landscape()
        ws.set_paper(9)
        ws.fit_to_pages(1, 0)
        ws.set_margins(0.25, 0.25, 0.45, 0.45)
        ws.set_footer("&LOptical Studio&R&P / &N")
        ws.repeat_rows(0, 3)
        ws.freeze_panes(4, 3)
        ws.set_tab_color("#126C72" if name == "Ngày" else "#173450")
        last = len(columns) - 1
        ws.merge_range(0, 0, 0, last, heading, title)
        ws.merge_range(1, 0, 1, last, hint, note)
        ws.set_row(0, 34)
        ws.set_row(1, 24)
        ws.set_row(2, 6)
        ws.set_row(3, 36)
        for j, (label, width, _) in enumerate(columns):
            ws.set_column(j, j, width)
            ws.write(3, j, label, head)
        prev = None
        band = 1
        for i, row in enumerate(rows, 4):
            new = row[1] != prev
            if new:
                band = 1 - band
                prev = row[1]
            ws.set_row(i, 36 if new else 31)
            for j, val in enumerate(row):
                ws.write(i, j, val, style(band, columns[j][2], new))
        if rows:
            ws.autofilter(3, 0, 3 + len(rows), last)
        else:
            ws.merge_range(4, 0, 4, last, "Không có dữ liệu phù hợp.", note)

    employees = {r["employee_id"]: r for r in roster}
    employees.update({r["employee_id"]: r for r in logs})
    grouped = defaultdict(list)
    for r in logs:
        grouped[r["employee_id"], month_start(r["work_date"])].append(r)
    daily = []
    monthly = []
    for eid, r in sorted(employees.items(), key=lambda item: item[1]["employee_code"]):
        person = [
            r["employee_code"],
            r["full_name"],
            r["department"] or "—",
            r["shift_name"],
        ]
        m = month_start(start)
        while m <= end:
            group = sorted(grouped[eid, m], key=lambda row: row["work_date"])
            for a in group:
                if start <= a["work_date"] <= end:
                    status = labels.get(a["display_status"], a["display_status"])
                    daily.append(
                        [
                            a["work_date"],
                            *person,
                            local_time(a["check_in_at"]),
                            local_time(a["check_out_at"]),
                            a["work_minutes"],
                            a["late_minutes"],
                            a["early_leave_minutes"],
                            a["overtime_minutes"],
                            a["punch_count"],
                            status,
                            "Tạm tính" if a["provisional"] else "",
                            "Có" if a["has_manual_entry"] else "",
                        ]
                    )

            def total(field):
                return sum(a[field] or 0 for a in group)

            minutes = total("work_minutes")
            monthly.append(
                [
                    m.strftime("%m/%Y"),
                    *person,
                    len(group),
                    minutes,
                    minutes / 1440,
                    total("late_minutes"),
                    total("early_leave_minutes"),
                    total("overtime_minutes"),
                    sum(not a["check_out_at"] or not a["check_in_at"] for a in group),
                    sum(bool(a["provisional"]) for a in group),
                    sum(bool(a["has_manual_entry"]) for a in group),
                ]
            )
            m = month_end(m) + timedelta(days=1)
    who = [
        ("Mã NV", 15, "text"),
        ("Nhân viên", 29, "name"),
        ("Phòng ban", 20, "text"),
        ("Ca", 20, "text"),
    ]
    extras = [
        ("Đi trễ\n(phút)", 13, "int"),
        ("Về sớm\n(phút)", 13, "int"),
        ("Tăng ca\n(phút)", 14, "int"),
    ]
    sheet(
        "Ngày",
        f"Bảng công theo ngày    {start:%d/%m/%Y} – {end:%d/%m/%Y}",
        "Các ngày có lượt hợp lệ. Ô giờ trống nghĩa là chưa có lượt vào hoặc ra tương ứng.",
        [
            ("Ngày", 18, "date"),
            *who,
            ("Giờ vào", 14, "time"),
            ("Giờ ra", 14, "time"),
            ("Làm việc\n(phút)", 15, "int"),
            *extras,
            ("Số lượt", 12, "int"),
            ("Trạng thái", 24, "text"),
            ("Hậu kiểm", 15, "text"),
            ("Bổ sung tay", 16, "text"),
        ],
        daily,
    )
    sheet(
        "Tháng",
        f"Tổng hợp tháng    {month_start(start):%d/%m/%Y} – {month_end(end):%d/%m/%Y}",
        "Tổng theo tháng dương lịch, gồm cả công tạm tính. Ngày có lượt chưa chắc đã đủ giờ vào và ra.",
        [
            ("Tháng", 15, "text"),
            *who,
            ("Ngày có lượt", 15, "int"),
            ("Tổng phút\nlàm việc", 16, "int"),
            ("Tổng giờ\n[giờ]:phút", 16, "duration"),
            *extras,
            ("Ngày thiếu lượt", 16, "int"),
            ("Ngày tạm tính", 16, "int"),
            ("Ngày có bổ sung", 17, "int"),
        ],
        monthly,
    )
    wb.close()
    return stream.getvalue()
