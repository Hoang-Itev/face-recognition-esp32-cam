import {useEffect, useState} from "react";
import {createPortal} from "react-dom";
import {api, Employee, TelegramStatus} from "../api";
import {useConfirm, useToast} from "../optical";

export function TelegramLink({employee,close}:{employee:Employee;close:()=>void}) {
  const [info,setInfo] = useState<TelegramStatus>();
  const [qr,setQr] = useState<{qr:string;binding:string}>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const {confirm}=useConfirm();
  const toast=useToast();
  useEffect(()=>{
    let alive=true;
    const read=async()=>{
      try{
        const current=await api.telegramStatus(employee.id);
        if(alive) {
          setInfo(current);
          if(qr && current.binding !== qr.binding) {
            setQr(undefined);
            setError("Mã đã hết hạn hoặc thay đổi. Hãy tạo lại.");
          }
        }
      }catch{if(alive)setError("Không đọc được trạng thái liên kết.")}
    };
    if (!busy) void read();
    const timer=qr&&!busy ? window.setInterval(read,2000):undefined;
    return ()=>{alive=false;window.clearInterval(timer)};
  },[employee.id,qr,busy]);
  async function act(action:"start"|"confirm"|"remove"){
    if(action==="remove" && !await confirm({title:"Gỡ liên kết Telegram?",body:employee.full_name,
      confirmLabel:"Gỡ liên kết",destructive:true})) return;
    setBusy(true);setError("");
    try{
      if(action==="start") setQr(await api.startTelegram(employee.id));
      else if(info?.binding){
        setInfo(await api.manageTelegram(employee.id,action,info.binding));
        setQr(undefined);
        toast.push("success",action==="confirm"?"Đã liên kết Telegram":"Đã gỡ liên kết");
      }
    }catch(e){setError(e instanceof Error?e.message:"Không hoàn tất thao tác.")}
    finally{setBusy(false)}
  }
  return createPortal(
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-graphite/50 p-4">
      <section role="dialog" aria-modal="true" aria-label="Liên kết Telegram"
        className="max-h-[92vh] w-full max-w-md space-y-4 overflow-y-auto rounded-lg bg-paper-50 p-6 shadow-elev-3">
        <header><p className="type-caption text-accent">Telegram cá nhân</p>
          <h2 className="type-h2">{employee.full_name} · {employee.employee_code}</h2></header>
        {!info && !error && <p>Đang kiểm tra…</p>}
        {info && (info.linked ? <p>Đã liên kết với <strong>{info.label}</strong>.</p>
          : info.label ? <div className="rounded-md bg-paper-200 p-4 text-sm">
            <strong>{info.label}</strong>
            <p>Mã đối chiếu <b className="font-mono-num">{info.binding?.slice(0,6).toUpperCase()}</b></p>
            <p>Chỉ xác nhận khi mã trên điện thoại của nhân viên trùng với mã này.</p></div>
          : !info.enabled ? <p>Chưa cấu hình bot Telegram trên máy chủ.</p>
          : qr ? <div className="text-center text-sm">
            <img src={qr.qr} className="mx-auto w-56" alt="Mã QR liên kết Telegram dùng một lần" />
            <p>Quét mã bằng điện thoại của nhân viên rồi nhấn <strong>Start</strong>. Mã có hiệu lực 2 phút.</p></div>
          : <p className="text-sm">Tạo mã riêng để nhân viên nhận thông báo và xác nhận lượt chấm công.</p>)}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button className="btn-secondary px-3 py-2" disabled={busy} onClick={close}>Đóng</button>
          {info?.binding && <button className="btn-secondary px-3 py-2" disabled={busy} onClick={()=>act("remove")}>
            {info.linked?"Gỡ liên kết":"Hủy mã"}</button>}
          {info?.enabled && !info.linked && (!qr || info.label) &&
            <button className="btn-primary px-3 py-2" disabled={busy} onClick={()=>act(info.label?"confirm":"start")}>
              {busy?"Đang xử lý…":info.label?"Xác nhận liên kết":"Tạo mã QR"}</button>}
        </div>
      </section>
    </div>,document.body);
}
