import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useConfirmation } from "./ConfirmationDialog";
import { api } from "../lib/api";
import { explainError } from "../lib/explainError";
import { useI18n } from "../lib/i18n";
import { FREE_APP_LIMIT } from "../lib/installPlan";
import {
  changeRenewal, expiresSoon, forgetInstall, listHistory, renew, renewalEvent, type ClaimOperation, type InstallRecord,
} from "../lib/renewals";
import {
  APPLE_ID_LOGIN_REQUIRED, isPersonalTeam, type AppleIdConfig, type AppleQuota, type DeviceInfo, type DeviceSync,
} from "../types";

interface Props {
  devices: DeviceInfo[];
  appleId: AppleIdConfig | null;
  /** True while an installation or renewal uses the device. */
  busy: boolean;
  claim: ClaimOperation;
  reconnect: () => Promise<boolean>;
  onRestore: (id: string) => Promise<void>;
  notify: (message: string, type?: "success" | "error") => void;
}

const button = "rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-40 text-slate-200 px-2 py-1 cursor-pointer disabled:cursor-default";
const QUOTA_LIFETIME = 5 * 60_000;
let quotaCache: { account: string; at: number; value: AppleQuota } | null = null;
window.addEventListener(renewalEvent, () => { quotaCache = null; });

function timeLeft(expiresAt: string, vi: boolean) {
  const hours = Math.floor((Date.parse(expiresAt) - Date.now()) / 3_600_000);
  if (hours < 0) return vi ? "Đã hết hạn" : "Expired";
  if (hours < 24) return vi ? `Còn ${hours} giờ` : `${hours} h left`;
  const days = Math.floor(hours / 24);
  return vi ? `Còn ${days} ngày` : `${days} days left`;
}

function Meter({ label, used, max }: { label: string; used: number; max: number }) {
  const full = used >= max;
  return (
    <div className="min-w-36 flex-1 space-y-1">
      <div className="flex justify-between gap-2 text-[11px] text-slate-300">
        <span className="truncate">{label}</span>
        <span className={`tabular-nums ${full ? "text-amber-300" : ""}`}>{used}/{max}</span>
      </div>
      <div role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={max}
        className="h-1.5 overflow-hidden rounded-full bg-white/10">
        <div className={`h-full rounded-full ${full ? "bg-amber-400" : "bg-indigo-400"}`} style={{ width: `${Math.min(100, used / max * 100)}%` }} />
      </div>
    </div>
  );
}

export function InstallHistory({ devices, appleId, busy, claim, reconnect, notify, onRestore }: Props) {
  const { lang } = useI18n();
  const confirm = useConfirmation();
  const vi = lang === "vi";
  const forgetLabel = vi ? "Bỏ theo dõi" : "Forget";
  const [rows, setRows] = useState<InstallRecord[]>([]);
  const [sync, setSync] = useState<Record<string, DeviceSync>>({});
  const [quota, setQuota] = useState<AppleQuota | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [refreshing, setRefreshing] = useState(0);
  const generation = useRef(0);
  const account = appleId ? `${appleId.email}:${appleId.teamId}` : null;
  const personal = isPersonalTeam(appleId);
  const connectedUdids = devices.filter((d) => d.paired).map((d) => d.udid).sort().join(",");
  const disabled = busy || working;

  const reload = useCallback(async () => {
    const request = ++generation.current;
    setRefreshing((count) => count + 1);
    try {
      const found: Record<string, DeviceSync> = {};
      // Settle interrupted installs before reading the list. An offline or busy device keeps its last known state.
      await Promise.all(connectedUdids.split(",").filter(Boolean).map(async (udid) => {
        const result = await api.syncHistory(udid).catch(() => null);
        if (result) found[udid] = result;
      }));
      const items = await listHistory();
      if (request !== generation.current) return;
      setSync(found);
      setRows(items);
    } catch (error) { notify(String(error), "error"); }
    finally { setRefreshing((count) => count - 1); }
  }, [connectedUdids, notify]);

  useEffect(() => {
    if (busy) return;
    void reload();
    window.addEventListener(renewalEvent, reload);
    return () => { generation.current++; window.removeEventListener(renewalEvent, reload); };
  }, [reload, busy]);

  const loadQuota = useCallback(async (force = false) => {
    if (!account) return;
    if (!force && quotaCache?.account === account && Date.now() - quotaCache.at < QUOTA_LIFETIME) {
      setQuota(quotaCache.value);
      setQuotaError(null);
      return;
    }
    try {
      const value = await api.appleQuota();
      quotaCache = { account, at: Date.now(), value };
      setQuota(value);
      setQuotaError(null);
    } catch (error) { setQuota(null); setQuotaError(String(error)); }
  }, [account]);

  useEffect(() => {
    setQuota(null);
    setQuotaError(null);
    if (!busy) void loadQuota();
  }, [loadQuota, busy]);

  if (!rows.length && !appleId) return null;
  const device = (row: InstallRecord) => devices.find((d) => d.udid === row.udid && d.paired);
  const presence = (row: InstallRecord) => sync[row.udid]?.presence.find((item) => item.id === row.id)?.state;
  const renewable = (row: InstallRecord) => row.renewable && row.status === "installed" && !!device(row)
    && (presence(row) ?? "present") === "present";
  const candidates = rows.filter(renewable);

  const perform = async (task: () => Promise<void>) => {
    if (disabled) return;
    setWorking(true);
    try { await task(); }
    catch (error) { notify(String(error), "error"); }
    finally { await reload(); setWorking(false); }
  };
  const renewRows = (items: InstallRecord[]) => perform(async () => {
    const release = claim();
    if (!release) throw new Error("Installation in progress.");
    try {
      const failures: string[] = [];
      for (const item of items) {
        try {
          try { await renew(item.id); }
          catch (error) {
            if (String(error) !== APPLE_ID_LOGIN_REQUIRED || !await reconnect()) throw error;
            await renew(item.id);
          }
        } catch (error) {
          failures.push(`${item.name} · ${explainError(error, lang)}`);
          if (String(error) === APPLE_ID_LOGIN_REQUIRED) break;
        }
      }
      if (failures.length) notify(failures.join("\n"), "error");
      else notify(vi ? `Đã gia hạn ${items.length} ứng dụng` : `Renewed ${items.length} app${items.length > 1 ? "s" : ""}`);
    } finally { release(); }
  });

  return (
    <section aria-busy={disabled} className="rounded-xl bg-[#181c27] px-3 py-2.5 text-xs space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto font-bold text-white">{vi ? "Ứng dụng đã cài bằng SignStudio" : "Apps installed with SignStudio"}</h2>
        {candidates.length > 1 && <button type="button" className={button} disabled={disabled} onClick={() => void renewRows(candidates)}>
          {vi ? "Gia hạn tất cả" : "Renew all"} ({candidates.length})
        </button>}
        <button type="button" disabled={disabled || refreshing > 0} className={button}
          onClick={() => { void reload(); void loadQuota(true); }} aria-label={vi ? "Làm mới" : "Refresh"}>
          <RefreshCw className={"size-3.5 " + (disabled || refreshing > 0 ? "animate-spin" : "")} />
        </button>
      </div>

      {appleId && (
        <div className="space-y-1.5 rounded-lg bg-[#11141c] px-2.5 py-2">
          <div className="flex flex-wrap items-end gap-x-5 gap-y-2">
            {personal && devices.filter((d) => sync[d.udid]).map((d) => (
              <Meter key={d.udid} label={`${vi ? "App miễn phí" : "Free apps"} · ${d.name}`} used={sync[d.udid].teamApps} max={FREE_APP_LIMIT} />
            ))}
            {quota?.maxAppIds != null && quota.availableAppIds != null &&
              <Meter label="App ID" used={Math.max(0, quota.maxAppIds - quota.availableAppIds)} max={quota.maxAppIds} />}
            {quota && quota.maxAppIds == null && <p className="text-[11px] text-slate-400">
              {vi ? `${quota.appIds.length} App ID · Apple không đặt giới hạn cho team này` : `${quota.appIds.length} App IDs · no limit reported for this team`}</p>}
            {!quota && !quotaError && <p className="text-[11px] text-slate-400">{vi ? "Đang đọc hạn mức từ Apple..." : "Reading limits from Apple..."}</p>}
          </div>
          {quotaError && <p className="flex flex-wrap items-center gap-2 text-[11px] text-amber-200">
            {explainError(quotaError, lang)}
            {quotaError === APPLE_ID_LOGIN_REQUIRED && <button type="button" className={button} disabled={disabled}
              onClick={() => void reconnect().then((ok) => { if (ok) void loadQuota(true); })}>{vi ? "Đăng nhập lại" : "Sign in again"}</button>}
          </p>}
          {!!quota?.appIds.length && quota.maxAppIds != null && <details className="text-[11px] text-slate-400">
            <summary className="cursor-pointer">{vi ? "Xem App ID và ngày trả lại" : "App IDs and release dates"}</summary>
            <p className="mt-1">{vi ? "Gỡ app không trả lại App ID ngay. App ID chỉ trống khi hết hạn." : "Removing an app does not free its App ID. It is released when it expires."}</p>
            <ul className="mt-1 max-h-32 space-y-0.5 overflow-auto">
              {quota.appIds.map((id) => <li key={id.identifier} className="flex justify-between gap-3">
                <span className="break-all">{id.identifier}</span>
                {id.expiresAt && <span className="shrink-0 tabular-nums">{new Date(id.expiresAt).toLocaleDateString()}</span>}
              </li>)}
            </ul>
          </details>}
        </div>
      )}

      {rows.length === 0 ? <p className="text-slate-400">
        {vi ? "Chưa có app nào. Cài một IPA để theo dõi thời hạn và gia hạn tại đây." : "No apps yet. Install an IPA to track and renew it here."}
      </p> : <>
        <ul className="max-h-72 divide-y divide-white/5 overflow-auto">
          {rows.map((row) => {
            const target = device(row);
            const installed = row.status === "installed";
            const state = presence(row);
            const warn = !installed || expiresSoon(row) || state === "missing" || state === "changed";
            const status = !installed
              ? row.status === "failed" ? (vi ? "Lần cài lỗi" : "Attempt failed") : (vi ? "Chưa rõ kết quả" : "Result unknown")
              : state === "missing" ? (vi ? "Đã gỡ khỏi máy" : "Removed from device")
              : state === "changed" ? (vi ? "Đã cập nhật ngoài SignStudio" : "Updated outside SignStudio")
              : row.expiresAt ? timeLeft(row.expiresAt, vi) : (vi ? "Đã cài" : "Installed");
            return <li key={row.id} className="flex flex-wrap items-center gap-2 py-1.5">
              <div className="min-w-44 flex-1">
                <p className="text-white"><span className="font-semibold">{row.name}</span> <span className="text-slate-400">{row.version}</span></p>
                <p className="break-all text-[11px] text-slate-400" title={`${row.source} ${row.teamId} · …${row.udid.slice(-6)} · ${new Date(row.updatedAt).toLocaleString()}`}>
                  {target?.name ?? `${vi ? "Chưa cắm máy" : "Not connected"} · …${row.udid.slice(-6)}`} · {row.bundleId}
                </p>
              </div>
              <span title={row.expiresAt ? new Date(row.expiresAt).toLocaleString() : undefined}
                className={warn ? "text-amber-300" : "text-emerald-300"}>{status}</span>
              {!installed && <button type="button" className={button} disabled={disabled} onClick={() => void perform(() => onRestore(row.id))}>
                {vi ? "Đưa lại vào hàng đợi" : "Add back to queue"}
              </button>}
              {installed && row.renewable && <>
                <label className="flex items-center gap-1.5 text-slate-200">
                  <input type="checkbox" className="accent-indigo-500" disabled={disabled || (!row.automatic && (state === "missing" || state === "changed"))} checked={row.automatic}
                    onChange={(event) => { const enabled = event.currentTarget.checked; void perform(() => changeRenewal(row.id, enabled)); }} />
                  {vi ? "Tự gia hạn" : "Auto-renew"}
                </label>
                <button type="button" className={button} disabled={disabled || !renewable(row)} onClick={() => void renewRows([row])}>{vi ? "Gia hạn" : "Renew"}</button>
              </>}
              <button type="button" className={button} disabled={disabled} onClick={() => void perform(async () => {
                if (await confirm({
                  title: row.name,
                  message: vi ? "Bỏ theo dõi app này? App trên máy được giữ nguyên nhưng sẽ không tự gia hạn nữa." :
                    "Stop tracking this app? It stays on the device but is no longer renewed.",
                  confirmLabel: forgetLabel,
                })) await forgetInstall(row.id);
              })}>{forgetLabel}</button>
            </li>;
          })}
        </ul>
        {rows.some((row) => row.renewable) && <p className="text-[11px] text-slate-500">
          {vi ? "Tự gia hạn chạy trong 48 giờ cuối, khi SignStudio đang mở, máy đã cắm và IPA gốc còn trên máy tính." :
            "Auto-renew runs in the last 48 hours while SignStudio is open, the device is connected and the original IPA is available."}
        </p>}
      </>}
    </section>
  );
}
