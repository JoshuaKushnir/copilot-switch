import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { protect, unprotect } from "./dpapi.mjs";

const EMPTY = () => ({ version: 1, activeId: null, accounts: [] });

export function defaultStorePath() {
  const base =
    process.env.COPILOT_SWITCH_HOME ||
    path.join(process.env.APPDATA || path.join(os.homedir(), ".config"), "copilot-switch");
  return path.join(base, "accounts.json");
}

export class Store {
  constructor(file = defaultStorePath()) {
    this.file = file;
    this.data = EMPTY();
  }

  load() {
    if (fs.existsSync(this.file)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      } catch (err) {
        throw new Error(`store is not valid JSON: ${this.file} (${err.message})`);
      }
      this.data = { ...EMPTY(), ...parsed };
    } else {
      this.data = EMPTY();
    }
    if (!Array.isArray(this.data.accounts)) this.data.accounts = [];
    return this;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return this;
  }

  accounts() {
    return this.data.accounts;
  }

  find(ref) {
    if (!ref) return null;
    const needle = String(ref).toLowerCase();
    return (
      this.data.accounts.find((a) => a.id === ref) ||
      this.data.accounts.find((a) => a.label && a.label.toLowerCase() === needle) ||
      this.data.accounts.find((a) => a.login && a.login.toLowerCase() === needle) ||
      null
    );
  }

  active() {
    return this.data.accounts.find((a) => a.id === this.data.activeId) || null;
  }

  setActive(id) {
    const account = this.data.accounts.find((a) => a.id === id);
    if (!account) throw new Error(`no such account: ${id}`);
    this.data.activeId = id;
    return account;
  }

  // Adds or replaces an account with the same login+host so re-adding refreshes the token.
  upsert({ login, host = "github.com", token, label }) {
    const existing = this.data.accounts.find(
      (a) => a.login.toLowerCase() === login.toLowerCase() && a.host === host
    );
    const secret = protect(token);
    if (existing) {
      existing.token = secret;
      if (label) existing.label = label;
      existing.updatedAt = new Date().toISOString();
      if (!this.data.activeId) this.data.activeId = existing.id;
      return existing;
    }
    const account = {
      id: crypto.randomUUID(),
      label: label || login,
      login,
      host,
      token: secret,
      addedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      health: null,
    };
    this.data.accounts.push(account);
    if (!this.data.activeId) this.data.activeId = account.id;
    return account;
  }

  remove(ref) {
    const account = this.find(ref);
    if (!account) throw new Error(`no such account: ${ref}`);
    this.data.accounts = this.data.accounts.filter((a) => a.id !== account.id);
    if (this.data.activeId === account.id) {
      this.data.activeId = this.data.accounts[0]?.id || null;
    }
    return account;
  }

  token(account) {
    if (!account) throw new Error("no account");
    return unprotect(account.token);
  }

  setHealth(id, health) {
    const account = this.data.accounts.find((a) => a.id === id);
    if (account) account.health = health;
  }
}
