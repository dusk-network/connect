// Run after building. Verify packed files, public declarations, zero runtime deps, and side-effect-free UI import.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
assert.equal(manifest.dependencies, undefined, "@dusk/connect must have zero runtime dependencies");

const [pack] = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json", "--allow-directory=all"], {
    cwd: root,
    encoding: "utf8",
  })
);
const files = new Set(pack.files.map(({ path }) => path));
for (const file of readdirSync(new URL("dist/", root), { recursive: true })) {
  if (file.endsWith(".js") || file.endsWith(".d.ts")) {
    assert.ok(files.has(`dist/${file.replaceAll("\\", "/")}`), `Missing packed build file: ${file}`);
  }
}
for (const entry of Object.values(manifest.exports)) {
  for (const target of Object.values(entry)) {
    assert.ok(files.has(target.slice(2)), `Missing packed entrypoint: ${target}`);
  }
}

execFileSync(
  "npm",
  [
    "exec",
    "--offline",
    "--",
    "tsc",
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "--target",
    "ES2022",
    "--module",
    "NodeNext",
    "scripts/check-types.ts",
  ],
  { cwd: root, stdio: "inherit" }
);

const rootMod = await import("@dusk/connect");
assert.equal(typeof rootMod.createDuskWallet, "function");
assert.equal(typeof rootMod.isDuskError, "function");
const popupMod = await import("@dusk/connect/popup");
assert.equal(typeof popupMod.parsePopupEnvelope, "function");
const uiMod = await import("@dusk/connect/ui");
assert.equal(typeof uiMod.defineDuskConnectButton, "function");

console.log("PASS: packed entrypoints, strict public declarations, zero runtime dependencies, and side-effect-free UI");
