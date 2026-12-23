#!/usr/bin/env node
// Keeps the shared presentation artifacts in sync from their single sources.
//
//   node scripts/sync-presentation.mjs
//
// 1. web/assets/*.svg is the master copy of the figures. The README figures
//    under assets/ mirror the desktop files and add the narrow variants that
//    <picture> serves at phone width, so they are copied byte-for-byte.
// 2. The scope footer names the current release line (from package.json), so
//    it cannot drift back to an older version's wording.
// 3. web/site.json demo steps copy the recorded commands and outputs from
//    docs/demo-results.json verbatim, including trailing newlines.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const releaseLine = pkg.version.split(".").slice(0, 2).join(".");
const scopeFooter = `Cross-file consumers remain outside the claim in v${releaseLine}.`;

function syncScopeFooter() {
  for (const dir of ["assets", "web/assets"]) {
    const folder = path.join(root, dir);
    for (const name of fs.readdirSync(folder).filter((f) => /^scope-.*\.svg$/.test(f))) {
      const file = path.join(folder, name);
      const before = fs.readFileSync(file, "utf8");
      const after = before.replace(/Cross-file consumers[^<]*/g, scopeFooter);
      if (after !== before) fs.writeFileSync(file, after);
    }
  }
}

function syncMobileFigures() {
  for (const figure of ["architecture", "process", "scope"]) {
    for (const theme of ["light", "dark"]) {
      const name = `${figure}-mobile-${theme}.svg`;
      fs.copyFileSync(path.join(root, "web/assets", name), path.join(root, "assets", name));
    }
  }
}

function syncSiteDemo() {
  const sitePath = path.join(root, "web/site.json");
  const facts = JSON.parse(fs.readFileSync(path.join(root, "docs/demo-results.json"), "utf8"));
  const site = JSON.parse(fs.readFileSync(sitePath, "utf8"));
  const steps = site.demo?.steps || [];
  if (steps.length !== facts.steps.length) {
    throw new Error(`site has ${steps.length} demo steps, record has ${facts.steps.length}`);
  }
  let text = fs.readFileSync(sitePath, "utf8");
  const replaceLiterals = (oldValue, newValue) => {
    if (oldValue === newValue) return;
    const from = JSON.stringify(oldValue);
    const to = JSON.stringify(newValue);
    if (text.split(from).length !== 2) {
      throw new Error(`expected exactly one occurrence of ${from.slice(0, 80)}`);
    }
    text = text.replace(from, to);
  };
  for (const [step, fact] of steps.map((step, i) => [step, facts.steps[i]])) {
    replaceLiterals(step.command, fact.command);
    replaceLiterals(step.output, fact.output ?? fact.stdout);
  }
  fs.writeFileSync(sitePath, text);
}

syncScopeFooter();
syncMobileFigures();
syncSiteDemo();
console.log("presentation artifacts synced");
