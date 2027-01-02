import type { GithubAssetInfo, IpaInfo } from "../types";

export interface BaseIpa {
  path: string;
  name: string;
  version: string;
  /** Release repository this IPA was last built with. */
  repo?: string;
}

const KEY = "signstudio_recent_ipas";
const LIMIT = 8;

export function recentIpas(): BaseIpa[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((ipa) => typeof ipa?.path === "string") : [];
  } catch {
    return [];
  }
}

function save(ipas: BaseIpa[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(ipas.slice(0, LIMIT)));
  } catch {
    // Recent files are a convenience, so a full or blocked store is fine.
  }
}

export const toBaseIpa = (ipa: IpaInfo): BaseIpa => ({ path: ipa.path, name: ipa.displayName, version: ipa.version });

export function rememberIpa(ipa: BaseIpa) {
  const previous = recentIpas();
  const known = previous.find((entry) => entry.path === ipa.path);
  save([{ ...known, ...ipa }, ...previous.filter((entry) => entry.path !== ipa.path)]);
}

export function forgetIpa(path: string) {
  save(recentIpas().filter((entry) => entry.path !== path));
}

/**
 * Picks the release files that work on a stock device: a finished IPA if there is one, otherwise one
 * build of each package. Rootless builds load libraries relative to the app, rootful ones do not.
 */
export function defaultAssets(assets: GithubAssetInfo[]): string[] {
  const ipas = assets.filter((asset) => asset.kind === "ipa");
  const ipa = ipas.find((asset) => /sideload/i.test(asset.name)) ?? ipas[0];
  if (ipa) return [ipa.downloadUrl];

  const packages = new Map<string, { rank: number; url: string }>();
  for (const asset of assets) {
    const match = /^(.+?)_.+_iphoneos-(arm64e|arm64|arm)\.deb$/i.exec(asset.name);
    if (!match) continue;
    const rank = ["arm64", "arm", "arm64e"].indexOf(match[2].toLowerCase());
    const current = packages.get(match[1]);
    if (!current || rank < current.rank) packages.set(match[1], { rank, url: asset.downloadUrl });
  }
  // A fix that loads inside app extensions. Without it, sideloaded notifications lose their content.
  const fixes = assets.filter((asset) => asset.kind === "dylib" && /pluginsinject/i.test(asset.name)).map((asset) => asset.downloadUrl);
  if (packages.size > 0) return [...packages.values()].map((entry) => entry.url).concat(fixes);

  const tweaks = assets.filter((asset) => asset.kind === "deb" || asset.kind === "dylib");
  const tweak = tweaks.find((asset) => /rootless/i.test(asset.name)) ?? tweaks[0];
  return tweak ? [...new Set([tweak.downloadUrl, ...fixes])] : [];
}
