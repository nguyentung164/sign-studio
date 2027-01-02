import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { AppleIdAnswer, AppleIdPromptEvent } from "../types";

const secondary = "rounded-lg bg-[#202534] px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-[#272d40] cursor-pointer";
const primary = "rounded-lg bg-indigo-500 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer";

/** Questions Apple asks while signing in or preparing an installation. */
export function AppleIdPrompt() {
  const [prompt, setPrompt] = useState<AppleIdPromptEvent | null>(null);

  useEffect(() => {
    const unlisten = listen<AppleIdPromptEvent | null>("apple-id-prompt", ({ payload }) => setPrompt(payload));
    return () => void unlisten.then((stop) => stop());
  }, []);

  return prompt && <PromptDialog key={prompt.id} prompt={prompt} onDone={() => setPrompt(null)} />;
}

function PromptDialog({ prompt, onDone }: { prompt: AppleIdPromptEvent; onDone: () => void }) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [code, setCode] = useState("");
  const [serials, setSerials] = useState<string[]>([]);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const answer = (value: AppleIdAnswer) => {
    void api.appleIdAnswer(prompt.id, value);
    onDone();
  };
  const twoFactor = prompt.kind === "two_factor";
  const canEnterCode = twoFactor && !prompt.chooseMethod;
  const number = twoFactor ? prompt.numbers.find(({ id }) => id === prompt.selectedNumber) : undefined;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="apple-prompt-title"
      onCancel={(event) => {
        event.preventDefault();
        answer({ type: "cancel" });
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl bg-[#181c27] p-5 text-slate-200 shadow-2xl shadow-black/70 ring-1 ring-white/10 backdrop:bg-[#070910]/75"
    >
      <form
        className="space-y-3.5 text-xs"
        onSubmit={(event) => {
          event.preventDefault();
          if (!twoFactor) answer({ type: "revoke", serials });
          else if (canEnterCode && code.length === 6) answer({ type: "code", code });
        }}
      >
        <h2 id="apple-prompt-title" className="text-sm font-bold text-white">
          {t(twoFactor ? "apple_2fa_title" : "apple_limit_title")}
        </h2>
        {twoFactor ? (
          <>
            <p className="leading-relaxed text-slate-300">
              {prompt.chooseMethod ? t("apple_2fa_choose") : prompt.sms
                ? `${t("apple_2fa_sms_sent")} ••${number?.lastDigits ?? ""}`
                : t("apple_2fa_device")}
            </p>
            {prompt.lastError && <p role="alert" className="break-words text-rose-300">{prompt.lastError}</p>}
            {canEnterCode && (
              <input
                autoFocus
                inputMode="numeric"
                autoComplete="one-time-code"
                aria-label={t("apple_2fa_title")}
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="000000"
                className="w-full rounded-xl bg-[#0b0d12] px-3 py-2.5 text-center font-mono text-xl tracking-[0.4em] text-white placeholder:text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
              />
            )}
            <div className="flex flex-wrap gap-2">
              {canEnterCode && <button type="button" className={secondary} onClick={() => answer({ type: "resend" })}>{t("apple_2fa_resend")}</button>}
              {(prompt.sms || prompt.chooseMethod) && (
                <button type="button" className={secondary} onClick={() => answer({ type: "devices" })}>{t("apple_2fa_use_device")}</button>
              )}
              {prompt.numbers.filter(({ id }) => id !== prompt.selectedNumber).map(({ id, lastDigits }) => (
                <button key={id} type="button" className={secondary} onClick={() => answer({ type: "sms", numberId: id })}>
                  {t("apple_2fa_use_sms")} ••{lastDigits}
                </button>
              ))}
            </div>
          </>
        ) : (
          <>
            <p className="leading-relaxed text-slate-300">{t("apple_limit_desc")}</p>
            <ul className="space-y-1.5">
              {prompt.certificates.map((certificate) => (
                <li key={certificate.serial}>
                  <label className="flex cursor-pointer items-center gap-2.5 rounded-lg bg-[#11141c] px-3 py-2">
                    <input
                      type="checkbox"
                      className="size-4 accent-indigo-500"
                      checked={serials.includes(certificate.serial)}
                      onChange={(event) => setSerials((previous) => event.target.checked
                        ? [...previous, certificate.serial]
                        : previous.filter((serial) => serial !== certificate.serial))}
                    />
                    <span className="min-w-0">
                      <span className="block truncate font-semibold">{certificate.machineName || certificate.name}</span>
                      <span className="block truncate text-[11px] text-slate-400">{certificate.name}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className={secondary} onClick={() => answer({ type: "cancel" })}>{t("cancel")}</button>
          {twoFactor
            ? canEnterCode && <button type="submit" className={primary} disabled={code.length !== 6}>{t("apple_2fa_confirm")}</button>
            : <button type="submit" disabled={serials.length === 0}
                className="rounded-lg bg-rose-500/80 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer">{t("apple_limit_revoke")}</button>}
        </div>
      </form>
    </dialog>
  );
}
