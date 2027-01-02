import { useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { TonalCheckbox, TonalPasswordInput } from "./FormControls";

interface Props {
  initialEmail: string;
  onSignedIn: () => Promise<void>;
}

/** Apple ID and password form. Verification codes are handled by AppleIdPrompt. */
export function AppleIdSignIn({ initialEmail, onSignedIn }: Props) {
  const { t } = useI18n();
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.appleIdLogin(email.trim(), password, remember);
      setPassword("");
      await onSignedIn();
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-2.5">
      <p className="text-[11px] leading-relaxed text-slate-300">{t("apple_id_desc")}</p>
      <div className="grid grid-cols-2 gap-3">
        <label className="space-y-1 text-[11px] text-slate-400">
          <span className="block">{t("apple_id_email")}</span>
          <input
            type="email"
            required
            autoComplete="username"
            value={email}
            disabled={busy}
            onChange={(event) => setEmail(event.target.value)}
            className="w-full rounded-lg bg-[#0b0d12]/70 px-2.5 py-1.5 text-xs text-white placeholder:text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
          />
        </label>
        <div className="space-y-1 text-[11px] text-slate-400">
          <span className="block">{t("apple_id_password")}</span>
          <TonalPasswordInput value={password} onChange={setPassword} placeholder={t("apple_id_password")} />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TonalCheckbox checked={remember} onChange={setRemember} label={t("apple_id_remember")} />
        <div className="flex gap-2">
          {busy && (
            <button
              type="button"
              onClick={() => void api.appleIdCancel()}
              className="rounded-lg bg-[#202534] px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-[#272d40] cursor-pointer"
            >
              {t("cancel")}
            </button>
          )}
          <button
            type="submit"
            disabled={busy || !email.trim() || !password}
            className="flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {busy && <Loader2 className="size-3.5 animate-spin" />}
            {t(busy ? "apple_id_signing_in" : "apple_id_sign_in")}
          </button>
        </div>
      </div>
      {error && <p role="alert" className="break-words text-xs text-rose-300">{error}</p>}
      <p className="text-[11px] leading-relaxed text-slate-500">{t("apple_id_privacy")}</p>
    </form>
  );
}
