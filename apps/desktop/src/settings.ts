// The desktop app's own state in userData/desktop.json: generated secrets and the ports it settled on. Which models run,
// and their keys, are Reelsaw's own settings (Settings → System → Models), kept in its database like any install's.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { paths } from "./paths.js";

type Stored = {
  authSecret: string;
  pgPassword: string;
  appPort?: number;
  pgPort?: number;
  speachesPort?: number;
};

const file = () => path.join(paths.userData(), "desktop.json");

function save(s: Stored) {
  mkdirSync(paths.userData(), { recursive: true });
  writeFileSync(file(), JSON.stringify(s, null, 2), { mode: 0o600 });
}

export const settings = {
  get(): Stored {
    if (existsSync(file())) return JSON.parse(readFileSync(file(), "utf8")) as Stored;
    const fresh: Stored = { authSecret: randomBytes(32).toString("hex"), pgPassword: randomBytes(24).toString("hex") };
    save(fresh);
    return fresh;
  },
  update(patch: Partial<Stored>) {
    save({ ...this.get(), ...patch });
  },
};
