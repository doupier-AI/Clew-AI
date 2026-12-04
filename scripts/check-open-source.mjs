import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
const root = new URL("../", import.meta.url);
const paths = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
const suspicious = [];
for (const path of paths) {
  if (/(?:^|\/)(?:\.env(?:\.|$)|.*\.(?:sqlite|db|pem|key)$)/.test(path) && !path.endsWith(".example")) suspicious.push(path);
  const bytes = await readFile(new URL(path, root));
  if (bytes.length < 2_000_000 && /(?:(?<![a-zA-Z0-9_-])sk-[a-zA-Z0-9_-]{25,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/.test(bytes.toString("utf8"))) suspicious.push(path);
}
const lock = JSON.parse(await readFile(new URL("package-lock.json", root), "utf8"));
const licenses = new Map(), review = [];
for (const [path, dependency] of Object.entries(lock.packages)) {
  if (!path.includes("node_modules/") || dependency.dev || dependency.link) continue;
  let license = dependency.license ?? "UNKNOWN";
  if (license === "UNKNOWN") for (const file of ["LICENSE", "license", "LICENSE.md"]) {
    const contents = await readFile(new URL(`${path}/${file}`, root), "utf8").catch(() => "");
    if (contents.includes("Permission is hereby granted, free of charge")) { license = "MIT (license file)"; break; }
  }
  licenses.set(license, (licenses.get(license) ?? 0) + 1);
  if (path.endsWith("node_modules/@fingerprintjs/fingerprintjs")) {
    const major = Number(String(dependency.version ?? "").split(".")[0]);
    if (!Number.isInteger(major) || major < 5 || !/^MIT(?:\s|$)/.test(license)) {
      review.push({ path, version: dependency.version ?? "unknown", license, reason: "@fingerprintjs/fingerprintjs must stay >=5.0.0 (pure MIT, never 4.x BSL-1.1)" });
      continue;
    }
  }
  if (license === "UNKNOWN" || (/(?:^|[^A-Z])(?:[AL]?GPL|SSPL|BUSL|BSL)/.test(license) && !/\bMIT OR\b|\bOR MIT\b/.test(license))) review.push({ path, license });
}
console.log(JSON.stringify({ scannedTrackedFiles: paths.length, possibleSecretFiles: [...new Set(suspicious)], productionDependencyLicenses: Object.fromEntries(licenses), requiresLicenseReview: review }, null, 2));
if (suspicious.length || review.length) process.exitCode = 1;
