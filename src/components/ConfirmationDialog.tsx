import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CircleHelp, TriangleAlert } from "lucide-react";
import { useI18n } from "../lib/i18n";

interface ConfirmationOptions {
  title: string;
  message: string;
  confirmLabel: string;
  tone?: "question" | "warning" | "danger";
}

type Answer = "confirm" | "alternate" | "cancel";

interface ChoiceOptions extends ConfirmationOptions {
  alternateLabel?: string;
}

interface ConfirmationRequest extends ChoiceOptions {
  resolve: (answer: Answer) => void;
}

const ConfirmationContext = createContext<((options: ChoiceOptions) => Promise<Answer>) | null>(null);

export function useConfirmationChoice() {
  const choose = useContext(ConfirmationContext);
  if (!choose) throw new Error("Confirmation dialogs require a ConfirmationProvider");
  return choose;
}

export function useConfirmation() {
  const choose = useConfirmationChoice();
  return useCallback(async (options: ConfirmationOptions) => await choose(options) === "confirm", [choose]);
}

export function ConfirmationProvider({ children }: { children: ReactNode }) {
  const pending = useRef<ConfirmationRequest[]>([]);
  const [active, setActive] = useState<ConfirmationRequest>();

  const confirm = useCallback((options: ChoiceOptions) => new Promise<Answer>((resolve) => {
    const request = { ...options, resolve };
    pending.current.push(request);
    if (pending.current.length === 1) setActive(request);
  }), []);

  useEffect(() => () => {
    for (const request of pending.current.splice(0)) request.resolve("cancel");
  }, []);

  return (
    <ConfirmationContext.Provider value={confirm}>
      {children}
      {active && <ConfirmationDialog request={active} onAnswer={(answer) => {
        if (pending.current[0] !== active) return;
        pending.current.shift();
        setActive(pending.current[0]);
        active.resolve(answer);
      }} />}
    </ConfirmationContext.Provider>
  );
}

const iconTones = {
  question: "bg-indigo-500/15 text-indigo-200",
  warning: "bg-amber-500/12 text-amber-300",
  danger: "bg-rose-500/12 text-rose-300",
};

function ConfirmationDialog({ request, onAnswer }: { request: ConfirmationRequest; onAnswer: (answer: Answer) => void }) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const messageId = useId();
  const { title, message, confirmLabel, tone = "question" } = request;
  const Icon = tone === "question" ? CircleHelp : TriangleAlert;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    cancelRef.current?.focus();
    return () => dialog?.close();
  }, [request]);

  return (
    <dialog
      ref={dialogRef}
      role={tone === "question" ? undefined : "alertdialog"}
      aria-labelledby={titleId}
      aria-describedby={messageId}
      onCancel={(event) => {
        event.preventDefault();
        onAnswer("cancel");
      }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-[460px] overflow-hidden rounded-2xl bg-(--surface-2) text-slate-200 shadow-2xl shadow-black/70 ring-1 ring-white/10 backdrop:bg-[#070910]/75 backdrop:backdrop-blur-sm"
    >
      <div className="flex max-h-[85dvh] flex-col">
        <div className="min-h-0 overflow-y-auto px-5 pt-5 pb-4">
          <div className="flex items-center gap-3">
            <span className={`grid size-9 shrink-0 place-items-center rounded-xl ${iconTones[tone]}`}>
              <Icon className="size-5" aria-hidden="true" />
            </span>
            <h2 id={titleId} className="min-w-0 text-sm font-semibold wrap-anywhere text-white">{title}</h2>
          </div>
          <p id={messageId} className="mt-3.5 text-[13px] leading-relaxed whitespace-pre-wrap wrap-anywhere select-text text-slate-300">{message}</p>
        </div>
        <footer className="flex shrink-0 flex-wrap justify-end gap-2 bg-black/10 px-5 py-3.5">
          <button ref={cancelRef} type="button" onClick={() => onAnswer("cancel")}
            className="min-h-9 cursor-pointer rounded-lg bg-(--surface-3) px-3.5 py-2 text-xs font-semibold transition-colors hover:bg-(--surface-hover) focus-visible:outline-2 focus-visible:outline-indigo-400">
            {t("cancel")}
          </button>
          {request.alternateLabel && <button type="button" onClick={() => onAnswer("alternate")}
            className="min-h-9 cursor-pointer rounded-lg bg-(--surface-3) px-3.5 py-2 text-xs font-semibold transition-colors hover:bg-(--surface-hover) focus-visible:outline-2 focus-visible:outline-indigo-400">
            {request.alternateLabel}
          </button>}
          <button type="button" onClick={() => onAnswer("confirm")}
            className={`min-h-9 cursor-pointer rounded-lg bg-linear-to-r px-3.5 py-2 text-xs font-semibold text-white transition-[filter] hover:brightness-115 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 ${tone === "danger"
              ? "from-rose-700 to-rose-600"
              : "from-indigo-600 to-[#6345c0]"}`}>
            {confirmLabel}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
