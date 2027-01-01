import React, { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  CheckCircle2,
  Cloud,
  ExternalLink,
  FileKey2,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { TonalCheckbox, TonalPasswordInput, TonalSelect } from "./FormControls";
import { api, pickFiles } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type {
  AscCertificate,
  AscConfig,
  AscDevice,
  DeviceInfo,
  VaultCertificate,
  VaultProfile,
} from "../types";

interface AppleAccountDialogProps {
  certificates: VaultCertificate[];
  profiles: VaultProfile[];
  ascConfig: AscConfig | null;
  credentialMigrationPending: boolean;
  connectedDevices: DeviceInfo[];
  onRefreshVault: () => Promise<void>;
  onNotify: (msg: string, type?: "success" | "error") => void;
  onClose: () => void;
  /** Messages: the page behind an open dialog is covered. */
  children?: React.ReactNode;
}

export const AppleAccountDialog: React.FC<AppleAccountDialogProps> = ({
  certificates,
  profiles,
  ascConfig,
  credentialMigrationPending,
  connectedDevices,
  onRefreshVault,
  onNotify,
  onClose,
  children,
}) => {
  const { lang, t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  // Import P12 state
  const [p12Path, setP12Path] = useState("");
  const [p12Password, setP12Password] = useState("");
  const [importingCert, setImportingCert] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // App Store Connect API (.p8) state
  const [issuerId, setIssuerId] = useState(ascConfig?.issuerId ?? "");
  const [keyId, setKeyId] = useState(ascConfig?.keyId ?? "");
  const [p8Path, setP8Path] = useState(ascConfig?.privateKeyPath ?? "");

  useEffect(() => {
    if (ascConfig) {
      setIssuerId((prev) => prev || ascConfig.issuerId);
      setKeyId((prev) => prev || ascConfig.keyId);
      setP8Path((prev) => prev || ascConfig.privateKeyPath);
    }
  }, [ascConfig]);
  const [ascDevices, setAscDevices] = useState<AscDevice[]>([]);
  const [ascCerts, setAscCerts] = useState<AscCertificate[]>([]);
  const [loadingAsc, setLoadingAsc] = useState(false);
  const [editingKey, setEditingKey] = useState(false);

  // Push Profile creator form
  const [newAppName, setNewAppName] = useState("ThreadsPulse");
  const [newBundleId, setNewBundleId] = useState("com.nqt.threads");
  const [newAppGroup, setNewAppGroup] = useState("group.com.nqt.threads");
  const [selectedAscCertId, setSelectedAscCertId] = useState("");
  const [selectedAscDeviceIds, setSelectedAscDeviceIds] = useState<string[]>([]);
  const [enablePush, setEnablePush] = useState(true);
  const [enableComm, setEnableComm] = useState(true);
  const [enableTimeSensitive, setEnableTimeSensitive] = useState(true);
  const [creatingProfile, setCreatingProfile] = useState(false);

  const openApplePage = (url: string) => {
    void openUrl(url).catch((e: unknown) => onNotify(String(e), "error"));
  };

  const handlePickP12 = async () => {
    const files = await pickFiles({
      title: t("choose_p12"),
      filters: [{ name: "PKCS#12 Certificate", extensions: ["p12", "pfx"] }],
    });
    if (files[0]) setP12Path(files[0]);
  };

  const handleImportP12 = async () => {
    if (!p12Path) return;
    setImportingCert(true);
    try {
      await api.importCertificate(p12Path, p12Password);
      setP12Path("");
      setP12Password("");
      await onRefreshVault();
      onNotify(
        lang === "vi" ? "Đã nhập chứng chỉ .p12 vào kho!" : "Certificate imported into Vault!",
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setImportingCert(false);
    }
  };

  const handleImportProfile = async () => {
    const files = await pickFiles({
      title: t("import_profile"),
      multiple: true,
      filters: [{ name: "Provisioning Profile", extensions: ["mobileprovision"] }],
    });
    if (files.length === 0) return;
    try {
      for (const f of files) {
        await api.importProfile(f);
      }
      await onRefreshVault();
      onNotify(
        lang === "vi"
          ? `Đã nhập ${files.length} hồ sơ cấp phép!`
          : `Imported ${files.length} provisioning profile(s)!`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    }
  };

  const handlePickP8 = async () => {
    try {
      const [path] = await pickFiles({
        title: t("asc_select_p8"),
        filters: [{ name: "Apple API Key", extensions: ["p8"] }],
      });
      if (!path) return;
      setP8Path(path);
      const fileName = path.split(/[\\/]/).pop() ?? "";
      const match = /^AuthKey_([A-Z0-9]{10})\.p8$/i.exec(fileName);
      if (match) setKeyId(match[1].toUpperCase());
    } catch (e: unknown) {
      onNotify(String(e), "error");
    }
  };

  const handleSaveAndSyncAsc = async () => {
    const issuer = issuerId.trim();
    const key = keyId.trim().toUpperCase();
    const configChanged = ascConfig?.issuerId !== issuer || ascConfig.keyId !== key
      || Boolean(p8Path && ascConfig.privateKeyPath !== p8Path);
    if (!issuer || !key || (configChanged && !p8Path)) {
      onNotify(
        lang === "vi" ? "Nhập Issuer ID, Key ID và chọn tệp .p8." : "Enter the Issuer ID, Key ID, and select your .p8 file.",
        "error"
      );
      return;
    }
    setLoadingAsc(true);
    try {
      if (configChanged) {
        const saved = await api.saveAscConfig(issuer, key, p8Path);
        setP8Path(saved.privateKeyPath);
        setEditingKey(false);
      }
      const [devs, certs] = await Promise.all([
        api.ascListDevices(),
        api.ascListCertificates(),
      ]);
      setAscDevices(devs);
      setAscCerts(certs);
      setSelectedAscDeviceIds(devs.filter((d) => d.status === "ENABLED").map((d) => d.id));
      const dist = certs.find((c) => c.certificateType.includes("DISTRIBUTION")) ?? certs[0];
      setSelectedAscCertId(dist?.id ?? "");
      await onRefreshVault();
      onNotify(
        lang === "vi"
          ? `Đã đồng bộ Apple! Tìm thấy ${devs.length} thiết bị & ${certs.length} chứng chỉ.`
          : `Connected to Apple! Found ${devs.length} devices & ${certs.length} certs.`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoadingAsc(false);
    }
  };

  const handleRegisterConnectedDevice = async (dev: DeviceInfo) => {
    setLoadingAsc(true);
    try {
      await api.ascRegisterDevice(dev.name, dev.udid);
      const devs = await api.ascListDevices();
      setAscDevices(devs);
      setSelectedAscDeviceIds(devs.filter((d) => d.status === "ENABLED").map((d) => d.id));
      onNotify(
        lang === "vi"
          ? `Đã đăng ký ${dev.name} lên Apple Developer!`
          : `Registered ${dev.name} (${dev.udid}) on Apple Developer!`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setLoadingAsc(false);
    }
  };

  const handleCreatePushProfile = async () => {
    if (!newBundleId.trim() || !selectedAscCertId || selectedAscDeviceIds.length === 0) {
      onNotify(
        lang === "vi"
          ? "Hãy đồng bộ Apple API, chọn chứng chỉ Distribution và ít nhất 1 thiết bị."
          : "Sync Apple API first, pick a Distribution cert and at least 1 device.",
        "error"
      );
      return;
    }
    setCreatingProfile(true);
    try {
      const prof = await api.ascCreatePushProfile({
        appName: newAppName.trim() || newBundleId.trim(),
        bundleId: newBundleId.trim(),
        appGroupId: newAppGroup.trim(),
        certificateId: selectedAscCertId,
        deviceIds: selectedAscDeviceIds,
        enablePush,
        enableCommunication: enableComm,
        enableTimeSensitive,
      });
      await onRefreshVault();
      onNotify(
        lang === "vi"
          ? `Đã tạo & nhập Push Profile "${prof.name}"!`
          : `Created & imported Push Profile "${prof.name}"!`,
        "success"
      );
    } catch (e: unknown) {
      onNotify(String(e), "error");
    } finally {
      setCreatingProfile(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="apple-account-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-4xl overflow-hidden rounded-2xl bg-[#11141c] text-slate-200 shadow-2xl shadow-black/70 ring-1 ring-white/10 backdrop:bg-[#070910]/75 backdrop:backdrop-blur-sm"
    >
      <div className="flex max-h-[90dvh] flex-col">
            <header className="flex shrink-0 items-center justify-between gap-3 px-4 pt-3.5 pb-2.5">
              <div className="flex min-w-0 items-center gap-2 flex-wrap">
                <h2 id="apple-account-title" className="text-sm font-bold text-white flex items-center gap-2">
                  <Cloud className="w-4 h-4 text-indigo-400" />
                  {t("asc_title")}
                </h2>
                {ascConfig && (
                  <span className="text-emerald-300 text-[11px] font-semibold flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> {t("asc_configured")} · {ascConfig.keyId}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
              {ascConfig && (
                <button
                  type="button"
                  aria-expanded={editingKey}
                  onClick={() => setEditingKey((open) => !open)}
                  className="px-2.5 py-1 rounded-lg bg-[#202534] hover:bg-[#272d40] text-[11px] font-semibold text-slate-200 cursor-pointer"
                >
                  {t(editingKey ? "cancel" : "asc_change_key")}
                </button>
              )}
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t("update_close")}
                  className="grid size-7 place-items-center rounded-lg text-slate-400 hover:bg-white/[0.08] hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400 cursor-pointer"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>
            </header>
        <div className="min-h-0 space-y-2.5 overflow-y-auto px-4 pb-4">
          {credentialMigrationPending && (
            <div className="rounded-xl bg-amber-500/12 p-3 text-xs text-amber-200 flex items-center justify-between gap-3">
              <span>{t("credential_migration")}</span>
              <button className="rounded-lg bg-amber-500/18 px-3 py-1.5 shrink-0 hover:bg-amber-500/25 cursor-pointer" onClick={() => void onRefreshVault().catch((error: unknown) => onNotify(String(error), "error"))}>
                {t("refresh")}
              </button>
            </div>
          )}
          {/* APPLE DEVELOPER CONNECTION */}
          <div className="p-3 rounded-xl bg-gradient-to-br from-[#191d30] to-[#161a26] space-y-2.5">
            <p className="text-[11px] text-slate-400">{t("asc_desc")}</p>

            {(!ascConfig || editingKey) && (
              <>
                <p className="text-[11px] leading-relaxed text-slate-300">
                  {t("asc_setup_hint")}{" "}
                  <button
                    type="button"
                    onClick={() => openApplePage("https://appstoreconnect.apple.com/access/integrations/api")}
                    className="inline-flex items-center gap-1 font-semibold text-indigo-300 hover:text-indigo-200 cursor-pointer"
                  >
                    {t("asc_open_apple")} <ExternalLink className="w-3 h-3" />
                  </button>
                </p>
            <div className="grid grid-cols-[1fr_0.6fr_1.4fr] gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">{t("asc_issuer")}</label>
                <input
                  type="text"
                  value={issuerId}
                  onChange={(e) => setIssuerId(e.target.value)}
                  disabled={loadingAsc}
                  placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#0b0d12]/70 text-xs text-white font-mono placeholder:text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">{t("asc_key_id")}</label>
                <input
                  type="text"
                  value={keyId}
                  onChange={(e) => setKeyId(e.target.value)}
                  disabled={loadingAsc}
                  placeholder="ABC1234567"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#0b0d12]/70 text-xs text-white font-mono placeholder:text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">{t("asc_p8_label")}</label>
                <div className="flex gap-2">
                  <button
                    onClick={handlePickP8}
                    disabled={loadingAsc}
                    className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#0b0d12]/70 hover:bg-[#202534] text-xs text-slate-300 truncate text-left cursor-pointer"
                  >
                    {p8Path ? p8Path.split(/[\\/]/).pop() : t(ascConfig ? "asc_secure_key" : "asc_select_p8")}
                  </button>
                  <button
                    onClick={handleSaveAndSyncAsc}
                    disabled={loadingAsc}
                    className="px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    {loadingAsc ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    {t("guide_connect_apple")}
                  </button>
                </div>
              </div>
            </div>

              </>
            )}

            {ascConfig && !editingKey && (
              <details onToggle={(event) => { if (event.currentTarget.open && ascCerts.length === 0 && !loadingAsc) void handleSaveAndSyncAsc(); }}>
                <summary className="w-fit cursor-pointer text-[11px] font-semibold text-slate-400 hover:text-white">{t("asc_manual")}</summary>
                {loadingAsc && <Loader2 className="mt-2 w-4 h-4 animate-spin text-indigo-300" />}
                {ascCerts.length > 0 && <div className="pt-3 space-y-2.5">
            {/* Unregistered connected devices quick-add */}
            {ascDevices.length > 0 &&
              connectedDevices.some(
                (cd) => !ascDevices.some((ad) => ad.udid.toLowerCase() === cd.udid.toLowerCase())
              ) && (
                <div className="p-3 rounded-xl bg-amber-500/12 flex items-center justify-between gap-3 flex-wrap">
                  <span className="text-xs text-amber-200">{t("asc_unregistered")}</span>
                  <div className="flex gap-2 flex-wrap">
                    {connectedDevices
                      .filter(
                        (cd) =>
                          !ascDevices.some((ad) => ad.udid.toLowerCase() === cd.udid.toLowerCase())
                      )
                      .map((cd) => (
                        <button
                          key={cd.udid}
                          onClick={() => handleRegisterConnectedDevice(cd)}
                          className="px-2.5 py-1 rounded-lg bg-amber-500/22 hover:bg-amber-500/32 text-amber-100 text-xs font-semibold cursor-pointer"
                        >
                          + {t("asc_register")} {cd.name}
                        </button>
                      ))}
                  </div>
                </div>
              )}

                <div className="grid grid-cols-4 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("asc_app_label")}
                    </label>
                    <input
                      type="text"
                      value={newAppName}
                      onChange={(e) => setNewAppName(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#0b0d12]/70 text-xs text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("asc_bundle_id")}
                    </label>
                    <input
                      type="text"
                      value={newBundleId}
                      onChange={(e) => {
                        setNewBundleId(e.target.value);
                        setNewAppGroup(`group.${e.target.value}`);
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#0b0d12]/70 text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("asc_app_group")}
                    </label>
                    <input
                      type="text"
                      value={newAppGroup}
                      onChange={(e) => setNewAppGroup(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#0b0d12]/70 text-xs text-white font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/45"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t("asc_cert")}
                    </label>
                    <TonalSelect
                      value={selectedAscCertId}
                      onChange={setSelectedAscCertId}
                      align="right"
                      triggerClassName="bg-[#0b0d12]/70 hover:bg-[#202534]"
                      options={ascCerts.map((c) => ({
                        value: c.id,
                        label: c.displayName || c.name,
                        badge: c.certificateType.includes("DISTRIBUTION") ? "Dist" : "Dev",
                        badgeTone: c.certificateType.includes("DISTRIBUTION")
                          ? "emerald"
                          : "amber",
                      }))}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between flex-wrap gap-3">
                  <div className="flex items-center gap-4 text-xs text-slate-200 flex-wrap">
                    <TonalCheckbox
                      checked={enablePush}
                      onChange={setEnablePush}
                      label="Push Notifications"
                      tone="emerald"
                    />
                    <TonalCheckbox
                      checked={enableComm}
                      onChange={setEnableComm}
                      label={`Communication (${t("badge_photos")})`}
                      tone="emerald"
                    />
                    <TonalCheckbox
                      checked={enableTimeSensitive}
                      onChange={setEnableTimeSensitive}
                      label="Time-Sensitive"
                      tone="emerald"
                    />
                    <span className="text-[11px] text-slate-400">
                      ({selectedAscDeviceIds.length} {t("asc_selected_devs")})
                    </span>
                  </div>

                  <button
                    onClick={handleCreatePushProfile}
                    disabled={creatingProfile}
                    className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-emerald-500 to-sky-500 hover:brightness-110 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    {creatingProfile ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    {t("asc_generate")}
                  </button>
                </div>
                </div>}
              </details>
            )}
          </div>

          {/* Managed automatically once Apple is connected, so folded away by default */}
          <details open={!ascConfig} className="space-y-2.5">
            <summary className={ascConfig ? "w-fit cursor-pointer px-3 py-1 text-[11px] font-semibold text-slate-400 hover:text-white" : "hidden"}>
              {t("vault_stored")} ({certificates.length} · {profiles.length})
            </summary>
            {ascConfig && <p className="px-3 text-[11px] text-slate-400">{t("vault_stored_hint")}</p>}
          {/* SECTION 1: SIGNING CERTIFICATES TABLE */}
          <div className="rounded-xl bg-[#181c27] p-3 space-y-2">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-indigo-400" />
                {t("certs_section")} ({certificates.length})
              </h2>

              {/* Inline Compact Borderless .p12 Import Bar */}
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  onClick={handlePickP12}
                  className="px-3 py-1.5 rounded-lg bg-[#202534] hover:bg-[#272d40] text-xs text-slate-200 flex items-center gap-1.5 cursor-pointer"
                >
                  <FileKey2 className="w-3.5 h-3.5 text-indigo-400" />
                  {p12Path ? p12Path.split(/[\\/]/).pop() : t("choose_p12")}
                </button>
                {p12Path && <><TonalPasswordInput
                  value={p12Password}
                  onChange={setP12Password}
                  placeholder={t("p12_pass_ph")}
                  className="w-48"
                  inputClassName="py-1.5 rounded-lg"
                />
                <button
                  onClick={handleImportP12}
                  disabled={!p12Path || importingCert}
                  className="px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-40 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  {importingCert ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  {t("import_p12")}
                </button></>}
              </div>
            </div>

            <div className="rounded-xl bg-[#11141c] overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.025]">
                      <th className="py-1.5 pl-4 pr-3">{t("col_cert_name")}</th>
                      <th className="py-1.5 px-3">{t("type")}</th>
                      <th className="py-1.5 px-3">{t("source")}</th>
                      <th className="py-1.5 px-3">{t("col_team")}</th>
                      <th className="py-1.5 px-3">{t("col_validity")}</th>
                      <th className="py-1.5 px-3">{t("col_sha1")}</th>
                      <th className="py-1.5 pl-3 pr-4 text-right whitespace-nowrap">{t("actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {certificates.map((c) => (
                      <tr
                        key={c.id}
                        className="odd:bg-white/[0.015] hover:bg-white/[0.045] transition-colors"
                      >
                        <td className="py-1.5 pl-4 pr-3 text-xs font-semibold text-white">
                          {c.commonName}
                        </td>
                        <td className="py-1.5 px-3">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                              c.certType === "Distribution"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-amber-500/15 text-amber-300"
                            }`}
                          >
                            {c.certType}
                          </span>
                        </td>
                        <td className="py-1.5 px-3">
                          <span className="px-2 py-0.5 rounded-full bg-white/[0.06] text-slate-300 text-[10.5px] font-medium">
                            {c.source === "keychain" ? "macOS Keychain" : c.source === "apple_api" ? "Apple API" : ".p12 Vault"}
                          </span>
                        </td>
                        <td className="py-1.5 px-3 text-[11px] font-mono text-indigo-300">
                          {c.teamId || "—"}
                        </td>
                        <td className="py-1.5 px-3 text-xs text-slate-300">
                          {c.expiresAt && c.daysLeft < 0 ? (
                            <span className="px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 text-[10.5px] font-semibold">
                              {lang === "vi" ? "Đã hết hạn" : "Expired"}
                            </span>
                          ) : c.daysLeft > 0 ? (
                            `${c.daysLeft} ${t("days_left")}`
                          ) : (
                            t("check_validity")
                          )}
                        </td>
                        <td className="py-1.5 px-3 text-[11px] font-mono text-slate-400">
                          {c.sha1.slice(0, 12)}
                        </td>
                        <td className="py-1.5 pl-3 pr-4 text-right">
                          {c.source !== "keychain" &&
                            (confirmDeleteId === `cert:${c.id}` ? (
                              <button
                                onClick={async () => {
                                  setConfirmDeleteId(null);
                                  await api.removeCertificate(c.id);
                                  await onRefreshVault();
                                }}
                                className="px-2 py-1 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 text-rose-200 text-[10.5px] font-bold cursor-pointer"
                              >
                                {t("delete")}?
                              </button>
                            ) : (
                              <button
                                onClick={() => {
                                  setConfirmDeleteId(`cert:${c.id}`);
                                  setTimeout(
                                    () =>
                                      setConfirmDeleteId((cur) =>
                                        cur === `cert:${c.id}` ? null : cur
                                      ),
                                    3000
                                  );
                                }}
                                className="p-1.5 rounded-lg hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 cursor-pointer"
                                title={t("delete")}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* SECTION 2: PROVISIONING PROFILES TABLE */}
          <div className="rounded-xl bg-[#181c27] p-3 space-y-2">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                <Shield className="w-4 h-4 text-sky-400" />
                {t("profiles_section")} ({profiles.length})
              </h2>
              <button
                onClick={handleImportProfile}
                className="px-3 py-1.5 rounded-lg bg-sky-500/18 hover:bg-sky-500/28 text-sky-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                {t("import_profile")}
              </button>
            </div>

            {profiles.length === 0 ? (
              <div className="px-3 py-2.5 rounded-xl bg-[#11141c] text-xs text-slate-400 flex items-center justify-between gap-3 flex-wrap">
                <p>{t(ascConfig ? "no_profiles_auto" : "no_profiles")}</p>
                {!ascConfig && <button
                  type="button"
                  onClick={() => openApplePage("https://developer.apple.com/account/resources/profiles/list")}
                  className="inline-flex items-center gap-1.5 text-sky-300 hover:text-sky-200 font-semibold cursor-pointer"
                >
                  {t("open_apple_profiles")} <ExternalLink className="w-3.5 h-3.5" />
                </button>}
              </div>
            ) : (
              <div className="rounded-xl bg-[#11141c] overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.025]">
                        <th className="py-1.5 pl-4 pr-3">{t("col_profile_name")}</th>
                        <th className="py-1.5 px-3">{t("col_app_id")}</th>
                        <th className="py-1.5 px-3">{t("type")}</th>
                        <th className="py-1.5 px-3">{t("col_push")}</th>
                        <th className="py-1.5 px-3">{t("col_groups")}</th>
                        <th className="py-1.5 px-3">{t("col_sender_photo")}</th>
                        <th className="py-1.5 px-3">{t("col_devices_exp")}</th>
                        <th className="py-1.5 pl-3 pr-4 text-right whitespace-nowrap">{t("actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {profiles.map((p) => (
                        <tr
                          key={p.id}
                          className="odd:bg-white/[0.015] hover:bg-white/[0.045] transition-colors"
                        >
                          <td className="py-1.5 pl-4 pr-3 text-xs font-semibold text-white">
                            {p.name}
                          </td>
                          <td className="py-1.5 px-3 text-[11px] font-mono text-slate-300">
                            {p.appId}
                          </td>
                          <td className="py-1.5 px-3">
                            <span className="whitespace-nowrap px-2 py-0.5 rounded-full bg-indigo-500/18 text-indigo-300 text-[10.5px] font-semibold">
                              {p.profileType}
                            </span>
                          </td>
                          <td className="py-1.5 px-3">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                                p.apsEnvironment === "production"
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-amber-500/15 text-amber-300"
                              }`}
                            >
                              {p.apsEnvironment ?? t("none")}
                            </span>
                          </td>
                          <td className="py-1.5 px-3">
                            <span
                              title={p.appGroups.join(", ")}
                              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                                p.appGroups.length > 0
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-white/[0.06] text-slate-400"
                              }`}
                            >
                              {p.appGroups.length > 0 ? `${p.appGroups.length} ✓` : "0"}
                            </span>
                          </td>
                          <td className="py-1.5 px-3">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                                p.communicationNotifications
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-white/[0.06] text-slate-400"
                              }`}
                            >
                              {p.communicationNotifications ? `${t("yes")} ✓` : t("no")}
                            </span>
                          </td>
                          <td className="py-1.5 px-3 text-xs text-slate-300 whitespace-nowrap">
                            {p.expiresAt && p.daysLeft < 0 ? (
                              <span className="px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 text-[10.5px] font-semibold">
                                {lang === "vi" ? "Đã hết hạn" : "Expired"}
                              </span>
                            ) : (
                              <>
                                {p.provisionedDevices.length} {t("devices_word")} · {p.daysLeft}{" "}
                                {t("days_left")}
                              </>
                            )}
                          </td>
                          <td className="py-1.5 pl-3 pr-4 text-right">
                            {confirmDeleteId === `prof:${p.id}` ? (
                              <button
                                onClick={async () => {
                                  setConfirmDeleteId(null);
                                  await api.removeProfile(p.id);
                                  await onRefreshVault();
                                }}
                                className="px-2 py-1 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 text-rose-200 text-[10.5px] font-bold cursor-pointer"
                              >
                                {t("delete")}?
                              </button>
                            ) : (
                              <button
                                onClick={() => {
                                  setConfirmDeleteId(`prof:${p.id}`);
                                  setTimeout(
                                    () =>
                                      setConfirmDeleteId((cur) =>
                                        cur === `prof:${p.id}` ? null : cur
                                      ),
                                    3000
                                  );
                                }}
                                className="p-1.5 rounded-lg hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 cursor-pointer"
                                title={t("delete")}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
          </details>
        </div>
      </div>
      {children}
    </dialog>
  );
};
