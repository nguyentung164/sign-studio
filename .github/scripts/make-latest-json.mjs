// Builds the Tauri updater manifest (latest.json) from signed release assets.
// Usage: node make-latest-json.mjs <tag> <assets-dir> <output-file> <release-notes-file>
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";

const [tag, dir, out, notesFile] = process.argv.slice(2);
if (!tag || !dir || !out || !notesFile) {
  console.error("Usage: make-latest-json.mjs <tag> <assets-dir> <output-file> <release-notes-file>");
  process.exit(1);
}
const version = tag.replace(/^v/, "");
const repo = process.env.GITHUB_REPOSITORY || "nguyentung164/sign-studio";

const files = [];
(function walk(d) {
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
})(dir);

function find(pattern) {
  const matches = files.filter((f) => pattern.test(basename(f)));
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one asset matching ${pattern}, found ${matches.length}`);
  }
  const file = matches[0];
  if (statSync(file).size === 0) throw new Error(`Empty updater asset: ${basename(file)}`);
  if (!existsSync(`${file}.sig`)) {
    throw new Error(`Missing updater signature for ${basename(file)}`);
  }
  const signature = readFileSync(`${file}.sig`, "utf8").trim();
  if (!signature) throw new Error(`Empty updater signature for ${basename(file)}`);

  return {
    url: `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(basename(file))}`,
    signature,
  };
}

const platforms = {
  "darwin-aarch64-app": find(/_aarch64\.app\.tar\.gz$/),
  "darwin-x86_64-app": find(/_x64\.app\.tar\.gz$/),
  "windows-x86_64-nsis": find(/-setup\.exe$/),
  "windows-x86_64-msi": find(/\.msi$/),
  "linux-x86_64-appimage": find(/\.AppImage$/),
  "linux-x86_64-deb": find(/\.deb$/),
  "linux-x86_64-rpm": find(/\.rpm$/),
};

// Generic fallbacks for clients that cannot report their bundle type
platforms["darwin-aarch64"] = platforms["darwin-aarch64-app"];
platforms["darwin-x86_64"] = platforms["darwin-x86_64-app"];
platforms["windows-x86_64"] = platforms["windows-x86_64-nsis"];
platforms["linux-x86_64"] = platforms["linux-x86_64-appimage"];

const releaseNotes = readFileSync(notesFile, "utf8").trim();
const lines = releaseNotes.split(/\r?\n/);
const versionHeading = lines.findIndex((line) => line.trim() === `### SignStudio ${version}`);
const nextHeading = lines.findIndex((line, index) => index > versionHeading && /^#{1,3}\s/.test(line));
const notes = versionHeading < 0 ? releaseNotes
  : lines.slice(versionHeading + 1, nextHeading < 0 ? lines.length : nextHeading).join("\n").trim();

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms,
};
writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
