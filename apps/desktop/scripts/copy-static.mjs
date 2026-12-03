// The setup and splash pages are plain files next to the compiled main process, with the web app's icon
import { cpSync, mkdirSync } from "node:fs";

const dist = new URL("../dist/static/", import.meta.url);
mkdirSync(dist, { recursive: true });
cpSync(new URL("../static/", import.meta.url), dist, { recursive: true });
cpSync(new URL("../../web/public/icon-512.png", import.meta.url), new URL("icon.png", dist));
