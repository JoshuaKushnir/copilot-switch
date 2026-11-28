import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const helper = path.resolve(here, "..", "scripts", "dpapi.ps1");

let available = null;

function callHelper(mode, buf) {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, mode],
    { input: buf.toString("base64"), encoding: "utf8", windowsHide: true, timeout: 30000 }
  );
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`dpapi ${mode} failed: ${(r.stderr || "").trim()}`);
  return Buffer.from(String(r.stdout).trim(), "base64");
}

export function dpapiAvailable() {
  if (available !== null) return available;
  if (process.platform !== "win32") return (available = false);
  try {
    const sealed = callHelper("protect", Buffer.from("copilot-switch-probe", "utf8"));
    const opened = callHelper("unprotect", sealed);
    available = opened.toString("utf8") === "copilot-switch-probe";
  } catch {
    available = false;
  }
  return available;
}

// Returns a storable record. Windows uses DPAPI (per-user, per-machine); elsewhere
// it falls back to base64 and the store reports scheme "plain".
export function protect(text) {
  if (dpapiAvailable()) {
    return { scheme: "dpapi", data: callHelper("protect", Buffer.from(text, "utf8")).toString("base64") };
  }
  return { scheme: "plain", data: Buffer.from(text, "utf8").toString("base64") };
}

export function unprotect(record) {
  if (!record || typeof record.data !== "string") throw new Error("missing secret record");
  const buf = Buffer.from(record.data, "base64");
  if (record.scheme === "dpapi") return callHelper("unprotect", buf).toString("utf8");
  if (record.scheme === "plain") return buf.toString("utf8");
  throw new Error(`unknown secret scheme: ${record.scheme}`);
}
