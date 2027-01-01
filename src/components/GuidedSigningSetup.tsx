import { useState } from "react";
import { ExternalLink, LoaderCircle } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, pickFiles } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { TonalPasswordInput } from "./FormControls";

const button = "rounded-lg bg-[#242a39] px-3 py-2 text-xs font-semibold text-slate-100 hover:bg-[#30384d] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer";
const field = "w-full rounded-lg bg-[#0b0d12] px-3 py-2 text-xs text-white focus:outline-none focus:ring-2 focus:ring-indigo-400/50";
const fileName = (path: string) => path.split(/[\\/]/).pop();

interface Props {
  mode: "existing" | "apple";
  disabled: boolean;
  onRefresh: () => Promise<void>;
  onImported: (certificate: string | null, profile: string | null, finished: boolean) => void;
  onConnected: () => void;
  onCancel: () => void;
}

export function GuidedSigningSetup({ mode, disabled, onRefresh, onImported, onConnected, onCancel }: Props) {
  const { t } = useI18n();
  const [p12, setP12] = useState("");
  const [password, setPassword] = useState("");
  const [profile, setProfile] = useState("");
  const [teamKey, setTeamKey] = useState("");
  const [issuerId, setIssuerId] = useState("");
  const [keyId, setKeyId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked = busy || disabled;

  const pick = async (name: string, extensions: string[], select: (path: string) => void) => {
    try {
      const [path] = await pickFiles({ title: name, filters: [{ name, extensions }] });
      if (path) select(path);
    } catch (error) {
      setError(String(error));
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    setBusy(true);
    setError(null);
    let certificateId: string | null = null;
    let profileId: string | null = null;
    try {
      if (mode === "apple") {
        await api.saveAscConfig(issuerId.trim(), keyId.trim(), teamKey);
        await onRefresh();
        onConnected();
      } else {
        if (p12) {
          certificateId = (await api.importCertificate(p12, password)).id;
          setPassword("");
          setP12("");
        }
        if (profile) profileId = (await api.importProfile(profile)).id;
        await onRefresh();
        onImported(certificateId, profileId, true);
      }
    } catch (error) {
      if (certificateId || profileId) {
        await onRefresh().catch(() => undefined);
        onImported(certificateId, profileId, false);
      }
      setError(String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="rounded-xl bg-[#11141c] p-3.5 space-y-3 text-xs">
      {mode === "apple" ? (
        <>
          <p className="leading-relaxed text-slate-300">{t("asc_setup_hint")}</p>
          <button type="button" className={`${button} inline-flex items-center gap-1.5`} disabled={blocked}
            onClick={() => void openUrl("https://appstoreconnect.apple.com/access/integrations/api").catch((error: unknown) => setError(String(error)))}>
            {t("asc_open_apple")} <ExternalLink className="size-3.5" />
          </button>
          <div className="grid gap-2 md:grid-cols-2">
            <label className="space-y-1 text-slate-300"><span>{t("asc_issuer")}</span>
              <input required className={field} disabled={blocked} value={issuerId} onChange={(event) => setIssuerId(event.target.value)} />
            </label>
            <label className="space-y-1 text-slate-300"><span>{t("asc_key_id")}</span>
              <input required className={field} disabled={blocked} value={keyId} onChange={(event) => setKeyId(event.target.value)} />
            </label>
          </div>
          <button type="button" className={button} disabled={blocked} onClick={() => void pick(t("asc_select_p8"), ["p8"], (path) => {
            setTeamKey(path);
            const match = /^AuthKey_([A-Z0-9]{10})\.p8$/i.exec(fileName(path) ?? "");
            if (match) setKeyId(match[1].toUpperCase());
          })}>{fileName(teamKey) || t("asc_select_p8")}</button>
        </>
      ) : (
        <>
          <p className="leading-relaxed text-slate-300">{t("guide_import_explanation")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={button} disabled={blocked} onClick={() => void pick(t("choose_p12"), ["p12", "pfx"], setP12)}>{fileName(p12) || t("choose_p12")}</button>
            {p12 && <TonalPasswordInput value={password} onChange={setPassword} placeholder={t("p12_pass_ph")} />}
            <button type="button" className={button} disabled={blocked} onClick={() => void pick(t("import_profile"), ["mobileprovision"], setProfile)}>{fileName(profile) || t("import_profile")}</button>
          </div>
        </>
      )}
      {error && <p role="alert" className="break-words text-rose-300">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" disabled={blocked} className={button} onClick={onCancel}>{t("cancel")}</button>
        <button type="submit" disabled={blocked || (mode === "apple" ? !teamKey || !issuerId.trim() || !keyId.trim() : !p12 && !profile)}
          className="flex items-center gap-2 rounded-lg bg-indigo-500 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-400 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer">
          {busy && <LoaderCircle className="size-3.5 animate-spin" />}
          {t(mode === "apple" ? "guide_connect_apple" : "guide_import_action")}
        </button>
      </div>
    </form>
  );
}
