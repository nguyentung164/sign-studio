import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "lucide-react";
import { useI18n } from "../lib/i18n";

interface WindowControlsProps {
  windowsStyle: boolean;
  /** Linux: draw rounded corners + hairline border ourselves (transparent window). */
  roundedFrame?: boolean;
  onError: (message: string) => void;
}

export function WindowControls({ windowsStyle, roundedFrame = false, onError }: WindowControlsProps) {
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
    { label: t("window_minimize"), Icon: Minus, run: () => getCurrentWindow().minimize() },
    {
      label: t(maximized ? "window_restore" : "window_maximize"),
      Icon: maximized ? Copy : Square,
      run: () => getCurrentWindow().toggleMaximize(),
    },
    { label: t("window_close"), Icon: X, run: () => getCurrentWindow().close(), close: true },
  ];

  return (
    <div className={`ml-1 flex shrink-0 items-center ${windowsStyle ? "" : "gap-1"}`}>
      {actions.map(({ label, Icon, run, close }) => (
        <button
          key={label}
          type="button"
          title={label}
          aria-label={label}
          onClick={() => void run().catch((error: unknown) => onError(String(error)))}
          className={`grid h-8 cursor-pointer place-items-center text-slate-300 transition-colors focus-visible:outline-2 focus-visible:outline-indigo-400 ${windowsStyle
            ? "w-10 rounded-sm"
            : "w-8 rounded-full bg-white/[0.05]"} ${close
            ? "hover:bg-red-600 hover:text-white"
            : "hover:bg-white/[0.12] hover:text-white"}`}
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
