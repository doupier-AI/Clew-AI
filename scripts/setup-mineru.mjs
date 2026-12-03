import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
function run(command, args, capture = false) {
  const result = spawnSync(command, args, { windowsHide: true, stdio: capture ? "pipe" : "inherit", encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error(`MinerU setup failed: ${result.error?.message ?? result.stderr ?? result.status}`);
  return result.stdout?.trim();
}
await mkdir(join(root, ".runtime"), { recursive: true });
let python = option("--reuse");
if (!python) {
  const environment = join(root, ".runtime", "mineru-4.2.3");
  run(option("--python") || "python", ["-m", "venv", environment]);
  python = join(environment, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  run(python, ["-m", "pip", "install", "-r", join(root, "scripts", "mineru", "requirements.txt")]);
}
python = resolve(python);
const versions = JSON.parse(run(python, ["-c", "import importlib.metadata as m,json; print(json.dumps({p:m.version(p) for p in ['mineru','docvortex','mineru-llama-cpp']}))"], true));
for (const [name, version] of Object.entries({ mineru: "4.2.3", docvortex: "0.6.26", "mineru-llama-cpp": "0.2.3" })) {
  if (versions[name] !== version) throw new Error(`Expected ${name} ${version}; found ${versions[name]}`);
}
const settings = { python,
  ...(option("--mineru-home") ? { mineruHome: resolve(option("--mineru-home")) } : {}),
  ...(option("--hf-home") ? { huggingfaceHome: resolve(option("--hf-home")) } : {}) };
await writeFile(join(root, ".runtime", "mineru.json"), JSON.stringify(settings, null, 2) + "\n");
console.log("MinerU 4.2.3 configured. Model assets are reused when available; first PDF parse may download missing assets.");
