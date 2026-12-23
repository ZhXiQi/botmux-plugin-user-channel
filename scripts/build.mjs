/**
 * Build Botmux-installable plugin package layout:
 *
 *   dist/user-channel/package.json   <- plugin manifest (botmux.id, keywords, files)
 *   dist/user-channel/README.md      <- documentation
 *   dist/user-channel/LICENSE        <- MIT license
 *   dist/user-channel/dist/...       <- runtime entrypoints (core/service/cli/server/dashboard)
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const id = metadata.botmux?.id || metadata.name;
const out = join(root, "dist");
const packageRoot = join(out, id);
const runtime = join(packageRoot, "dist");

await rm(out, { recursive: true, force: true });
await mkdir(runtime, { recursive: true });
await cp(join(root, "src"), runtime, { recursive: true });

// BotMux reloads server/settings.js by mtime in its long-running Dashboard,
// but ESM dependencies at unversioned URLs stay cached across upgrades.
// Put the settings adapter and its dependency graph at content-addressed URLs.
const settingsGraph = [
  "server/settings.js", "core/config.js", "core/rules.js", "core/client.js", "core/wire.js", "core/ws.js",
];
const settingsFiles = await Promise.all(settingsGraph.map(async (path) => ({
  path,
  bytes: await readFile(join(runtime, path)),
})));
const settingsHash = createHash("sha256");
for (const { path, bytes } of settingsFiles) {
  settingsHash.update(`${path}:${bytes.length}\0`).update(bytes);
}
const settingsRevision = `settings-${settingsHash.digest("hex").slice(0, 24)}`;
for (const { path, bytes } of settingsFiles) {
  const target = join(runtime, settingsRevision, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}
await writeFile(join(runtime, "server", "settings.js"),
  `export { getSettings, saveSettings } from "../${settingsRevision}/server/settings.js";\n`);

for (const docFile of ["README.md", "LICENSE"]) {
  const srcPath = join(root, docFile);
  if (existsSync(srcPath)) {
    await cp(srcPath, join(packageRoot, docFile));
  }
}

// Generate CLI command index from src/cli/index.js and assert Botmux host CLI contract.
const { default: handlers } = await import(
  pathToFileURL(join(runtime, "cli/index.js")).href + `?build=${Date.now()}`
);
const cliCommands = Object.entries(handlers).map(([name, spec]) => {
  const valid = typeof spec === "function" || (spec && typeof spec.run === "function");
  if (!valid) {
    throw new Error(`Invalid CLI command export "${name}": expected function or { run(ctx, api) }`);
  }
  return {
    name,
    description: typeof spec === "function" ? "" : spec.description,
  };
});
await mkdir(join(runtime, "cli"), { recursive: true });
await writeFile(
  join(runtime, "cli/commands.json"),
  JSON.stringify({ schemaVersion: 1, commands: cliCommands }, null, 2) + "\n"
);
console.log(`cli: ${cliCommands.map((c) => c.name).join(", ")}`);

const pkg = { ...metadata, files: ["dist/", "README.md", "LICENSE"] };
for (const dir of [packageRoot, runtime]) {
  await writeFile(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
}
console.log(`built dist/${id}/`);
