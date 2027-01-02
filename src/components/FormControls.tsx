import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Eye, EyeOff, Minus } from "lucide-react";

export interface SelectOption {
  value: string;
  label: string;
  sublabel?: string;
  badge?: string;
  badgeTone?: "emerald" | "indigo" | "amber" | "sky" | "neutral";
}

interface TonalSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
  align?: "left" | "right";
  compact?: boolean;
}

const badgeToneMap: Record<NonNullable<SelectOption["badgeTone"]>, string> = {
  emerald: "bg-emerald-500/15 text-emerald-300",
  indigo: "bg-indigo-500/20 text-indigo-300",
  amber: "bg-amber-500/15 text-amber-300",
  sky: "bg-sky-500/15 text-sky-300",
  neutral: "bg-white/[0.08] text-slate-300",
};

/**
 * 100% Borderless custom dropdown matching SignStudio's tonal dark surface system.
 * Eliminates ugly OS-native <select> popups on macOS WebKit and Windows WebView2.
 */
export const TonalSelect: React.FC<TonalSelectProps> = ({
  value,
  onChange,
  options,
  placeholder = "-- Select --",
  disabled = false,
  className = "",
  triggerClassName = "",
  align = "left",
  compact = false,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value) ?? null;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => !disabled && setOpen((o) => !o)}
        className={`w-full flex items-center justify-between gap-2 text-left transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
          compact
            ? "px-3 py-1.5 rounded-lg text-xs"
            : "px-3 py-2 rounded-xl text-xs"
        } ${
          open
            ? "bg-[#272d40] ring-2 ring-indigo-500/45 text-white"
            : "bg-[#202534] hover:bg-[#272d40] text-slate-100"
        } ${triggerClassName}`}
      >
        <span className="flex items-center gap-2 min-w-0 flex-1">
          {selected?.badge && (
            <span
              className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold shrink-0 ${
                badgeToneMap[selected.badgeTone ?? "neutral"]
              }`}
            >
              {selected.badge}
            </span>
          )}
          <span className={`truncate ${selected ? "text-white font-medium" : "text-slate-400"}`}>
            {selected ? selected.label : placeholder}
          </span>
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform duration-150 ${
            open ? "rotate-180 text-indigo-300" : ""
          }`}
        />
      </button>

      {open && (
        <div
          className={`absolute z-50 mt-1.5 min-w-full w-max max-w-[380px] max-h-64 overflow-y-auto rounded-xl bg-[#181c27] p-1.5 shadow-2xl shadow-black/65 ring-1 ring-white/[0.04] ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          {options.length === 0 ? (
            <div className="px-3 py-2.5 text-xs text-slate-500 text-center">{placeholder}</div>
          ) : (
            <div className="space-y-0.5">
              {options.map((opt) => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                    className={`w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-2.5 transition-colors cursor-pointer ${
                      isSelected
                        ? "bg-indigo-500/22 text-white"
                        : "text-slate-200 hover:bg-[#242a3b]"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {opt.badge && (
                          <span
                            className={`px-1.5 py-0.5 rounded-md text-[9.5px] font-semibold shrink-0 ${
                              badgeToneMap[opt.badgeTone ?? "neutral"]
                            }`}
                          >
                            {opt.badge}
                          </span>
                        )}
                        <span className="text-xs font-medium truncate">{opt.label}</span>
                      </div>
                      {opt.sublabel && (
                        <div className="text-[10.5px] text-slate-400 font-mono truncate mt-0.5">
                          {opt.sublabel}
                        </div>
                      )}
                    </div>
                    {isSelected && <Check className="w-3.5 h-3.5 text-indigo-300 shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

interface TonalCheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  ariaLabel?: string;
  title?: string;
  tone?: "indigo" | "emerald" | "sky";
  disabled?: boolean;
  stopPropagation?: boolean;
}

const checkboxToneMap: Record<NonNullable<TonalCheckboxProps["tone"]>, string> = {
  indigo: "bg-indigo-500 text-white shadow-[0_0_12px_rgba(124,108,255,0.45)]",
  emerald: "bg-emerald-500 text-slate-950 shadow-[0_0_12px_rgba(52,211,153,0.4)]",
  sky: "bg-sky-400 text-slate-950 shadow-[0_0_12px_rgba(56,189,248,0.45)]",
};

/**
 * 100% Borderless animated tonal checkbox.
 */
export const TonalCheckbox: React.FC<TonalCheckboxProps> = ({
  checked,
  indeterminate = false,
  onChange,
  label,
  ariaLabel,
  title,
  tone = "indigo",
  disabled = false,
  stopPropagation = false,
}) => {
  const active = checked || indeterminate;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? "mixed" : checked}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      onClick={(e) => {
        if (stopPropagation) e.stopPropagation();
        if (!disabled) onChange(!checked);
      }}
      className="inline-flex items-center gap-2 text-left cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed group focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 rounded-[6px]"
    >
      <span
        className={`w-[17px] h-[17px] rounded-[5.5px] flex items-center justify-center transition-all duration-150 shrink-0 ${
          active
            ? checkboxToneMap[tone]
            : "bg-[#262c3e] group-hover:bg-[#31384f] text-transparent"
        }`}
      >
        {indeterminate ? (
          <Minus key="indeterminate" className="check-pop w-3 h-3 stroke-[3]" />
        ) : checked ? (
          <Check key="checked" className="check-pop w-3 h-3 stroke-[3]" />
        ) : (
          <Check className="w-3 h-3 stroke-[3]" />
        )}
      </span>
      {label && (
        <span className="text-xs text-slate-200 group-hover:text-white transition-colors select-none">
          {label}
        </span>
      )}
    </button>
  );
};

interface TonalSwitchProps {
  checked: boolean;
  labelledBy?: string;
  onChange?: (checked: boolean) => void;
  tone?: "indigo" | "emerald" | "sky";
}

const switchToneMap: Record<NonNullable<TonalSwitchProps["tone"]>, string> = {
  indigo: "bg-indigo-500",
  emerald: "bg-emerald-500",
  sky: "bg-sky-400",
};

export const TonalSwitch: React.FC<TonalSwitchProps> = ({
  checked,
  labelledBy,
  onChange,
  tone = "indigo",
}) => {
  const inner = (
    <span
      className={`w-9 h-5 rounded-full relative inline-flex items-center transition-colors duration-150 shrink-0 ${
        checked ? switchToneMap[tone] : "bg-white/[0.14]"
      }`}
    >
      <span
        className={`w-4 h-4 rounded-full bg-white shadow-sm transition-transform duration-150 ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
      />
    </span>
  );

  if (!onChange) return inner;
  return (
    <button
      type="button"
      role="switch"
      aria-labelledby={labelledBy}
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="cursor-pointer inline-flex"
    >
      {inner}
    </button>
  );
};

interface TonalSliderProps {
  min: number;
  max: number;
  value: number;
  onChange: (value: number) => void;
}

/**
 * 100% Borderless custom gradient range slider.
 */
export const TonalSlider: React.FC<TonalSliderProps> = ({ min, max, value, onChange }) => {
  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1, max - min)) * 100));
  return (
    <div className="relative flex items-center h-5 select-none">
      <div className="w-full h-1.5 rounded-full bg-[#0b0d12] overflow-hidden">
        <div
          className="h-full rounded-full bg-gradient-to-r from-[#7c6cff] to-[#38bdf8]"
          style={{ width: `${pct}%` }}
        />
      </div>
      <div
        className="w-4 h-4 rounded-full bg-white shadow-md shadow-indigo-500/40 absolute pointer-events-none -translate-x-1/2 transition-transform"
        style={{ left: `${pct}%` }}
      />
      <input
        type="range"
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
      />
    </div>
  );
};

interface TonalPasswordInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  inputClassName?: string;
}

/**
 * Borderless password input with integrated show/hide toggle.
 */
export const TonalPasswordInput: React.FC<TonalPasswordInputProps> = ({
  value,
  onChange,
  placeholder,
  className = "",
  inputClassName = "",
}) => {
  const [visible, setVisible] = useState(false);
  return (
    <div className={`relative ${className}`}>
      <input
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={`w-full pl-3 pr-9 py-2 rounded-xl bg-[#202534] hover:bg-[#272d40] text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/45 transition-colors ${inputClassName}`}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
        tabIndex={-1}
      >
        {visible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
      </button>
    </div>
  );
};
