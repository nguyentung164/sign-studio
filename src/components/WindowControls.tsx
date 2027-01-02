import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "lucide-react";
import { useI18n } from "../lib/i18n";

interface WindowControlsProps {
  /** Linux: draw rounded corners + hairline border ourselves (transparent window). */
  roundedFrame?: boolean;
  onError: (message: string) => void;
}

export function WindowControls({ roundedFrame = false, onError }: WindowControlsProps) {
  const { t } = useI18n();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const appWindow = getCurrentWindow();
    let disposed = false;
    const syncMaximized = () => {
      void appWindow.isMaximized().then((value) => {
        if (!disposed) setMaximized(value);
      }).catch(() => {});
    };
    const unlisten = appWindow.onResized(syncMaximized).catch(() => null);
    syncMaximized();
    return () => {
      disposed = true;
      void unlisten.then((off) => off?.()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("rounded-frame", roundedFrame);
    root.toggleAttribute("data-window-maximized", roundedFrame && maximized);
    return () => {
      root.classList.remove("rounded-frame");
      root.removeAttribute("data-window-maximized");
    };
  }, [roundedFrame, maximized]);

  const actions = [
    {
      label: t("window_minimize"),
      Icon: Minus,
      iconClass: "w-3.5 h-3.5 stroke-[1.75]",
      run: () => getCurrentWindow().minimize(),
    },
    {
      label: t(maximized ? "window_restore" : "window_maximize"),
      Icon: maximized ? Copy : Square,
      iconClass: "w-3 h-3 stroke-[1.75]",
      run: () => getCurrentWindow().toggleMaximize(),
    },
    {
      label: t("window_close"),
      Icon: X,
      iconClass: "w-3.5 h-3.5 stroke-[1.75]",
      run: () => getCurrentWindow().close(),
      close: true,
    },
  ];

  return (
    <div className="flex h-10 shrink-0 items-center gap-1 pl-1.5 pr-2">
      {actions.map(({ label, Icon, iconClass, run, close }) => (
        <button
          key={label}
          type="button"
          data-tauri-drag-region="false"
          title={label}
          aria-label={label}
          onClick={() => void run().catch((error: unknown) => onError(String(error)))}
          className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition active:scale-95 focus-visible:outline-2 focus-visible:outline-indigo-400 ${
            close
              ? "hover:bg-rose-500/85 hover:text-white"
              : "hover:bg-[#202534] hover:text-white"
          }`}
        >
          <Icon className={iconClass} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
