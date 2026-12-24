// Formerly downloaded a Node sidecar for Tauri. The desktop shell now stages the native
// open-harness binary instead — never quietly fall back to the legacy Node runtime.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

await import(pathToFileURL(resolve(import.meta.dirname, "prepare-runtime.mjs")).href);
