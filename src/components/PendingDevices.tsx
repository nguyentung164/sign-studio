import { Smartphone } from "lucide-react";
import { stepProgress, type PendingDevice } from "../lib/deviceEvents";
import { useI18n } from "../lib/i18n";

/** Shows what happens to a device between plugging it in and being able to select it. */
export function PendingDevices({ devices, compact = false }: { devices: PendingDevice[]; compact?: boolean }) {
  const { t } = useI18n();
  return devices.map((device) => (
    <div key={device.udid} role="status"
      className={`anim-pop relative overflow-hidden text-xs text-slate-200 ${compact ? "flex shrink-0 items-center gap-1.5 rounded-lg bg-[#202534] px-2.5 py-1.5" : "flex items-start gap-2 rounded-lg bg-[#1d2333] px-2.5 py-2"}`}>
      <Smartphone aria-hidden className={`${compact ? "size-3.5" : "size-4"} shrink-0 animate-pulse text-indigo-300`} />
      <span className="min-w-0">
        {!compact && <span className="block truncate font-semibold">{t("device_new")} · {device.connection}</span>}
        <span key={device.step} className={`anim-rise block ${compact ? "" : "text-[11px] text-slate-400"}`}>{t(`device_step_${device.step}`)}…</span>
      </span>
      <span className="absolute inset-x-0 bottom-0 h-[3px] bg-white/5">
        <span className="device-progress block h-full" style={{ width: `${stepProgress(device.step)}%` }} />
      </span>
    </div>
  ));
}
