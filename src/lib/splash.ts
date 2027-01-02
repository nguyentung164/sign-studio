import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";

export interface StartupTask { label: string; message: string; run: () => Promise<{ label: string; note?: boolean }> }

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** Runs the real startup work while the splash window shows each result. Returns true once the app is visible. */
export function useSplash(tasks: StartupTask[], doneMessage: string) {
  const [revealed, setRevealed] = useState(!isTauri());
  const started = useRef(false);
  const latest = useRef({ tasks, doneMessage });
  latest.current = { tasks, doneMessage };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const { tasks, doneMessage } = latest.current;
    const checks = tasks.map(({ label }) => ({ state: "", label }));
    const show = (message: string, percent: number) =>
      invoke("update_splash", { update: { message, percent, checks } }).catch(() => undefined);
    void (async () => {
      // Everything starts at once. Only the display is sequential.
      const running = tasks.map((task) => Promise.race([task.run(), wait(4000).then(() => ({ label: task.label, note: true }))])
        .catch(() => ({ label: task.label, note: true })));
      for (const [index, task] of tasks.entries()) {
        checks[index].state = "active";
        await show(task.message, Math.round(12 + index / tasks.length * 80));
        const [result] = await Promise.all([running[index], wait(380)]);
        checks[index] = { state: result.note ? "note" : "done", label: result.label };
      }
      await show(doneMessage, 100);
      await wait(700);
      await invoke("finish_splash").catch(() => undefined);
      setRevealed(true);
    })();
  }, []);
  return revealed;
}
