import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import picomatch from "picomatch";
import { afterEach, describe, expect, it } from "vitest";
import { buildDiffClusters, mergeWithNextInFile } from "../src/cluster";
import { normaliseDiffPath, parseDiff, readDiff } from "../src/diff";
import { failed, harnessError, loadConfig, runCommand } from "../src/probes";
import { applyReverse, buildClusterPatch, createWorktree, removeWorktree } from "../src/sandbox";
import { runCheck } from "../src/verdict";

const repos: string[] = [];
const FIXTURE = join(process.cwd(), "fixtures", "seed-agent-pr.sh");
const CLI = join(process.cwd(), "dist", "cli.js");

afterEach(() => {
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

describe("parseDiff", () => {
  it("splits hunks on their own headers and ignores section context after @@", () => {
    const diff = [
      "diff --git a/src/alpha.js b/src/alpha.js",
      "index 1111111..2222222 100644",
      "--- a/src/alpha.js",
      "+++ b/src/alpha.js",
      "@@ -3,2 +3,3 @@ export function add(a, b) {",
      " context",
      "-old",
      "+new",
      "+extra",
      "@@ -20 +21 @@",
      "-tail",
      "+TAIL",
      "",
    ].join("\n");

    const files = parseDiff(diff);

    expect(files).toHaveLength(1);
    expect(files[0]!.file).toBe("src/alpha.js");
    expect(files[0]!.rawHeaders).toEqual([
      "diff --git a/src/alpha.js b/src/alpha.js",
      "index 1111111..2222222 100644",
    ]);
    expect(files[0]!.oldHeader).toBe("a/src/alpha.js");
    expect(files[0]!.newHeader).toBe("b/src/alpha.js");
    expect(files[0]!.hunks.map((hunk) => hunk.id)).toEqual(["src/alpha.js#1", "src/alpha.js#2"]);

    const [first, second] = files[0]!.hunks;
    expect(first).toMatchObject({ oldStart: 3, oldLines: 2, newStart: 3, newLines: 3 });
    // A missing `,count` is one line for that side only.
    expect(second).toMatchObject({ oldStart: 20, oldLines: 1, newStart: 21, newLines: 1 });

    expect(first!.patch.startsWith("@@ -3,2 +3,3 @@ export function add(a, b) {\n")).toBe(true);
    expect(first!.patch).toContain("-old\n+new\n+extra\n");
    expect(first!.patch).not.toContain("TAIL");
    expect(second!.patch).toBe("@@ -20 +21 @@\n-tail\n+TAIL\n");
  });

  it("flags binary sections as unsupported and keeps parsing after them", () => {
    const diff = [
      "diff --git a/logo.png b/logo.png",
      "new file mode 100644",
      "index 0000000..1111111",
      "Binary files /dev/null and b/logo.png differ",
      "diff --git a/src/keep.js b/src/keep.js",
      "index 3333333..4444444 100644",
      "--- a/src/keep.js",
      "+++ b/src/keep.js",
      "@@ -1 +1 @@",
      "-keep",
      "+kept",
      "",
    ].join("\n");

    const files = parseDiff(diff);

    expect(files.map((file) => [file.file, file.unsupported])).toEqual([
      ["logo.png", "binary"],
      ["src/keep.js", undefined],
    ]);
    expect(files[1]!.hunks[0]).toMatchObject({ oldLines: 1, newLines: 1 });
  });

  it("flags pure rename sections as unsupported", () => {
    const diff = [
      "diff --git a/src/old.js b/src/new.js",
      "similarity index 100%",
      "rename from src/old.js",
      "rename to src/new.js",
      "",
    ].join("\n");

    const files = parseDiff(diff);

    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ file: "src/new.js", hunks: [], unsupported: "rename" });
  });

  it("takes the file from --- when +++ is /dev/null", () => {
    const diff = [
      "diff --git a/src/gone.js b/src/gone.js",
      "deleted file mode 100644",
      "index 5555555..0000000",
      "--- a/src/gone.js",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-gone one",
      "-gone two",
      "",
    ].join("\n");

    const files = parseDiff(diff);

    expect(files[0]!.file).toBe("src/gone.js");
    expect(files[0]!.rawHeaders).toContain("deleted file mode 100644");
    expect(files[0]!.hunks[0]!.id).toBe("src/gone.js#1");
    expect(files[0]!.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 });
  });

  it("marks submodule pointer changes as unsupported", () => {
    const diff = [
      "diff --git a/vendor/lib b/vendor/lib",
      "index eaf356b..9ec3faf 160000",
      "--- a/vendor/lib",
      "+++ b/vendor/lib",
      "@@ -1 +1 @@",
      "-Subproject commit eaf356bf93e89e6d999c1e95c5e2677a3abed284",
      "+Subproject commit 9ec3faf3fb7098e9f5f7527717c55c80dec96cae",
      "",
    ].join("\n");

    const [file] = parseDiff(diff);

    expect(file).toMatchObject({ file: "vendor/lib", unsupported: "submodule" });
    expect(file!.hunks).toEqual([]);
  });

  it("keeps raw section headers for deleted executables, symlinks and mode changes", () => {
    const diff = [
      "diff --git a/bin/tool.sh b/bin/tool.sh",
      "deleted file mode 100755",
      "index 4163036..0000000",
      "--- a/bin/tool.sh",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-#!/bin/sh",
      "-echo hi",
      "diff --git a/bin/alias.sh b/bin/alias.sh",
      "deleted file mode 120000",
      "index 24fd12a..0000000",
      "--- a/bin/alias.sh",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-tool.sh",
      "\\ No newline at end of file",
      "diff --git a/mode.sh b/mode.sh",
      "old mode 100644",
      "new mode 100755",
      "index 5626abf..814f4a4",
      "--- a/mode.sh",
      "+++ b/mode.sh",
      "@@ -1 +1,2 @@",
      " one",
      "+two",
      "",
    ].join("\n");

    const files = parseDiff(diff);

    expect(files.map((file) => [file.file, file.rawHeaders])).toEqual([
      [
        "bin/tool.sh",
        ["diff --git a/bin/tool.sh b/bin/tool.sh", "deleted file mode 100755", "index 4163036..0000000"],
      ],
      [
        "bin/alias.sh",
        ["diff --git a/bin/alias.sh b/bin/alias.sh", "deleted file mode 120000", "index 24fd12a..0000000"],
      ],
      [
        "mode.sh",
        [
          "diff --git a/mode.sh b/mode.sh",
          "old mode 100644",
          "new mode 100755",
          "index 5626abf..814f4a4",
        ],
      ],
    ]);
    expect(files[0]!.file).toBe("bin/tool.sh");
    expect(files[0]!.hunks[0]!.patch.startsWith("@@ -1,2 +0,0 @@\n")).toBe(true);
    expect(files[2]!.unsupported).toBeUndefined();
    expect(files[2]!.hunks[0]!.id).toBe("mode.sh#1");
  });
});

describe("normaliseDiffPath", () => {
  it("strips the TAB, then un-quotes, then the a/ or b/ prefix", () => {
    expect(normaliseDiffPath('"b/src/back\\\\slash file.js"\t')).toBe("src/back\\slash file.js");
    expect(normaliseDiffPath('"b/src/qu\\"ote file.js"\t')).toBe('src/qu"ote file.js');
    expect(normaliseDiffPath("b/src/héllo wörld.js\t")).toBe("src/héllo wörld.js");
    expect(normaliseDiffPath("a/src/plain.js")).toBe("src/plain.js");
    expect(normaliseDiffPath("/dev/null")).toBe("/dev/null");
  });
});

describe("readDiff", () => {
  it("parses the three-file, six-hunk fixture deterministically", () => {
    const repo = makeRepo({
      "src/alpha.js": numbered("alpha"),
      "src/beta.js": numbered("beta"),
      "src/gamma.js": numbered("gamma"),
    });
    commit(repo, {
      "src/alpha.js": edited("alpha"),
      "src/beta.js": edited("beta"),
      "src/gamma.js": edited("gamma"),
    });

    const first = JSON.stringify(readDiff("HEAD~1", repo));
    const second = JSON.stringify(readDiff("HEAD~1", repo));
    expect(first).toBe(second);

    const files = readDiff("HEAD~1", repo);
    expect(files.map((file) => file.file)).toEqual(["src/alpha.js", "src/beta.js", "src/gamma.js"]);

    const hunks = files.flatMap((file) => file.hunks);
    expect(hunks).toHaveLength(6);
    expect(hunks.map((hunk) => hunk.id)).toEqual([
      "src/alpha.js#1",
      "src/alpha.js#2",
      "src/beta.js#1",
      "src/beta.js#2",
      "src/gamma.js#1",
      "src/gamma.js#2",
    ]);

    const clusters = buildDiffClusters(files);
    expect(clusters).toHaveLength(6);
    expect(clusters.every((cluster) => cluster.hunkIds.length === 1)).toBe(true);

    // Each one-hunk cluster reassembles into a patch block carrying just that hunk.
    for (const cluster of clusters) {
      const patch = buildClusterPatch(files, cluster.hunkIds);
      const hunk = hunks.find((candidate) => candidate.id === cluster.hunkIds[0])!;
      expect(patch).toContain(hunk.patch);
      expect(patch.match(/^@@ /gm)).toHaveLength(1);
    }
  });

  it("retains git's deleted-file mode and type headers in real diffs", () => {
    const repo = makeRepo({
      "bin/tool.sh": "#!/bin/sh\necho hi\n",
      "mode.sh": "one\n",
    });
    chmodSync(join(repo, "bin/tool.sh"), 0o755);
    symlinkSync("tool.sh", join(repo, "bin/alias.sh"));
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "modes"]);

    rmSync(join(repo, "bin/tool.sh"));
    rmSync(join(repo, "bin/alias.sh"));
    chmodSync(join(repo, "mode.sh"), 0o755);
    writeFileSync(join(repo, "mode.sh"), "one\ntwo\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "drop tools and change mode"]);

    const files = readDiff("HEAD~1", repo);
    const tool = files.find((file) => file.file === "bin/tool.sh")!;
    const alias = files.find((file) => file.file === "bin/alias.sh")!;
    const mode = files.find((file) => file.file === "mode.sh")!;

    expect(tool.rawHeaders[0]).toBe("diff --git a/bin/tool.sh b/bin/tool.sh");
    expect(tool.rawHeaders).toContain("deleted file mode 100755");
    expect(alias.rawHeaders).toContain("deleted file mode 120000");
    expect(mode.rawHeaders).toEqual(
      expect.arrayContaining(["diff --git a/mode.sh b/mode.sh", "old mode 100644", "new mode 100755"]),
    );
    expect(mode.unsupported).toBeUndefined();
    expect(mode.hunks[0]!.id).toBe("mode.sh#1");
  });

  it("handles new files, deletions and paths with spaces, quotes, backslashes or non-ASCII", () => {
    const repo = makeRepo({
      "src/back\\slash file.js": "one\ntwo\nthree\n",
      'src/qu"ote file.js': "one\ntwo\nthree\n",
      "src/héllo wörld.js": "one\ntwo\nthree\n",
      "src/gone.js": "gone one\ngone two\n",
    });
    commit(
      repo,
      {
        "src/back\\slash file.js": "one\ntwo\nTHREE\n",
        'src/qu"ote file.js': "one\ntwo\nTHREE\n",
        "src/héllo wörld.js": "one\ntwo\nTHREE\n",
        "src/new.js": "new single line\n",
      },
      ["src/gone.js"],
    );

    const files = readDiff("HEAD~1", repo);
    expect(files.map((file) => file.file).sort()).toEqual(
      ["src/back\\slash file.js", "src/gone.js", "src/héllo wörld.js", "src/new.js", 'src/qu"ote file.js'].sort(),
    );

    const awkward = files.find((file) => file.file === "src/back\\slash file.js")!;
    expect(awkward.hunks[0]!.id).toBe("src/back\\slash file.js#1");
    // Probe globs match the normalised path, and the raw header stays quoted so a
    // reassembled patch still applies.
    expect(picomatch("src/**")(awkward.file)).toBe(true);
    expect(awkward.newHeader.endsWith('"\t')).toBe(true);

    const nonAscii = files.find((file) => file.file === "src/héllo wörld.js")!;
    expect(picomatch("src/**")(nonAscii.file)).toBe(true);

    const added = files.find((file) => file.file === "src/new.js")!;
    expect(added.hunks).toHaveLength(1);
    expect(added.hunks[0]).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1 });
    expect(added.hunks[0]!.patch.startsWith("@@ -0,0 +1 @@\n")).toBe(true);

    const deleted = files.find((file) => file.file === "src/gone.js")!;
    expect(deleted.newHeader).toBe("/dev/null");
    expect(deleted.oldHeader).toBe("a/src/gone.js");
    expect(deleted.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 });
  });
});

describe("check", () => {
  it(
    "reverts each cluster and reports 3 necessary / 2 droppable / 1 no-probe",
    async () => {
      const repo = seedFixture();
      const result = await runCheck({ cwd: repo, base: "HEAD~1" });

      expect(result.exitCode).toBe(0);
      const report = result.report!;
      expect(report.schema).toBe("loadbearing/report@1");
      expect(report.scope).toBe("mapped-probes-only");
      expect(report.baseline.ok).toBe(true);
      expect(report.summary).toEqual({ total: 6, necessary: 3, droppable: 2, unverifiable: 1 });

      expect(report.clusters.map((cluster) => [cluster.id, cluster.verdict, cluster.reason])).toEqual([
        ["cluster-1", "droppable", "probes-unaffected"],
        ["cluster-2", "necessary", "probe-failed"],
        ["cluster-3", "unverifiable", "no-probe"],
        ["cluster-4", "necessary", "probe-failed"],
        ["cluster-5", "necessary", "probe-failed"],
        ["cluster-6", "droppable", "probes-unaffected"],
      ]);

      const noProbe = report.clusters.find((cluster) => cluster.id === "cluster-3")!;
      expect(noProbe.files).toEqual(["src/extra.js"]);
      expect(noProbe.probes).toEqual([]);

      const necessary = report.clusters.find((cluster) => cluster.id === "cluster-2")!;
      expect(necessary.hunkIds).toEqual(["src/app.js#2"]);
      expect(necessary.probes).toHaveLength(1);
      expect(necessary.probes[0]).toMatchObject({ name: "app", baselineExitCode: 0, revertedExitCode: 1 });
      expect(necessary.probes[0]!.tail?.length).toBeGreaterThan(0);

      // No sandbox worktree survives the run.
      const worktrees = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" })
        .split("\n")
        .filter((line) => line.startsWith("worktree "));
      expect(worktrees).toHaveLength(1);
      expect(result.keptWorktrees).toEqual([]);
    },
    30_000,
  );

  it(
    "marks clusters beyond --max-clusters unverifiable instead of judging them",
    async () => {
      const repo = seedFixture();
      const result = await runCheck({ cwd: repo, base: "HEAD~1", maxClusters: 2 });

      expect(result.exitCode).toBe(0);
      expect(result.report!.summary).toEqual({ total: 6, necessary: 1, droppable: 1, unverifiable: 4 });
      expect(result.report!.clusters.filter((cluster) => cluster.reason === "skipped")).toHaveLength(3);
      expect(result.report!.clusters.find((cluster) => cluster.id === "cluster-3")).toMatchObject({
        reason: "no-probe",
      });
    },
    30_000,
  );

  it(
    "refuses a dirty tree with exit code 2",
    async () => {
      const repo = seedFixture();
      writeFileSync(join(repo, "src/app.js"), "// uncommitted\n", { flag: "a" });

      const result = await runCheck({ cwd: repo, base: "HEAD~1" });

      expect(result.exitCode).toBe(2);
      expect(result.report).toBeUndefined();
      expect(result.error).toMatch(/dirty/i);
    },
    30_000,
  );

  it(
    "exits 3 and marks mapped clusters baseline-failed when the baseline is red",
    async () => {
      const repo = seedFixture();
      writeFileSync(join(repo, "test/core.js"), "'use strict';\nconsole.error('red baseline');\nprocess.exit(1);\n");
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "--amend", "--no-edit"]);

      const result = await runCheck({ cwd: repo, base: "HEAD~1" });

      expect(result.exitCode).toBe(3);
      const report = result.report!;
      expect(report.baseline.ok).toBe(false);
      expect(report.baseline.probes.find((probe) => probe.name === "core")).toMatchObject({ exitCode: 1 });

      const mapped = report.clusters.filter((cluster) => cluster.files[0] !== "src/extra.js" && cluster.files[0] !== "test/core.js");
      expect(mapped).toHaveLength(5);
      for (const cluster of mapped) {
        expect(cluster).toMatchObject({ verdict: "unverifiable", reason: "baseline-failed" });
        expect(cluster.probes.length).toBeGreaterThan(0);
      }
      expect(report.clusters.find((cluster) => cluster.files[0] === "src/extra.js")).toMatchObject({
        verdict: "unverifiable",
        reason: "no-probe",
      });
    },
    30_000,
  );

  it(
    "reports a submodule pointer change as unsupported instead of badging it",
    async () => {
      const subrepo = makeRepo({ "f.txt": "one\n" });
      commit(subrepo, { "f.txt": "two\n" });

      const repo = makeRepo({
        "loadbearing.yml": [
          "schema: loadbearing/config@1",
          "probes:",
          "  - name: sub",
          '    run: node -e "process.exit(0)"',
          "    paths:",
          "      - vendor/lib",
          "",
        ].join("\n"),
      });

      git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subrepo, "vendor/lib"]);
      git(repo, ["commit", "-q", "-m", "add submodule"]);
      git(join(repo, "vendor/lib"), ["checkout", "-q", "HEAD~1"]);
      git(repo, ["add", "vendor/lib"]);
      git(repo, ["commit", "-q", "-m", "bump submodule"]);

      const result = await runCheck({ cwd: repo, base: "HEAD~1" });

      expect(result.exitCode).toBe(0);
      expect(result.report!.clusters).toHaveLength(1);
      expect(result.report!.clusters[0]).toMatchObject({
        id: "cluster-1",
        files: ["vendor/lib"],
        verdict: "unverifiable",
        reason: "unsupported-diff",
        probes: [],
      });
      expect(result.report!.clusters[0]!.detail).toMatch(/submodule/i);
    },
    30_000,
  );

  it(
    "reports a pure rename as unsupported instead of a clean diff",
    async () => {
      const repo = makeRepo({ "src/old.js": "one\n", "loadbearing.yml": configYaml(["src/**"]) });
      git(repo, ["mv", "src/old.js", "src/new.js"]);
      git(repo, ["commit", "-q", "-m", "rename"]);

      const result = await runCheck({ cwd: repo, base: "HEAD~1" });

      expect(result.exitCode).toBe(0);
      expect(result.report!.summary).toEqual({ total: 1, necessary: 0, droppable: 0, unverifiable: 1 });
      expect(result.report!.clusters).toHaveLength(1);
      expect(result.report!.clusters[0]).toMatchObject({
        files: ["src/new.js"],
        verdict: "unverifiable",
        reason: "unsupported-diff",
        probes: [],
      });
      expect(result.report!.clusters[0]!.detail).toMatch(/rename/i);
    },
    30_000,
  );

  it(
    "reports a binary-only change as unsupported instead of a clean diff",
    async () => {
      const repo = makeRepo({ "src/a.txt": "x\n", "loadbearing.yml": configYaml(["src/**"]) });
      writeFileSync(join(repo, "src/blob.bin"), Buffer.from([0, 1, 2, 3]));
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", "binary"]);

      const result = await runCheck({ cwd: repo, base: "HEAD~1" });

      expect(result.exitCode).toBe(0);
      expect(result.report!.summary).toEqual({ total: 1, necessary: 0, droppable: 0, unverifiable: 1 });
      expect(result.report!.clusters[0]).toMatchObject({
        files: ["src/blob.bin"],
        verdict: "unverifiable",
        reason: "unsupported-diff",
        probes: [],
      });
      expect(result.report!.clusters[0]!.detail).toMatch(/binary/i);
    },
    30_000,
  );

  it(
    "reports a merge commit as unsupported instead of judging its diff",
    async () => {
      const repo = makeRepo({ "src/app.js": "base\n", "loadbearing.yml": configYaml(["src/**"]) });
      git(repo, ["checkout", "-q", "-b", "feature"]);
      writeFiles(repo, { "src/feature.js": "feature\n" });
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", "feature"]);
      git(repo, ["checkout", "-q", "-"]);
      writeFiles(repo, { "src/main.js": "main\n" });
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", "main"]);
      git(repo, ["merge", "-q", "--no-ff", "-m", "merge feature", "feature"]);

      const result = await runCheck({ cwd: repo, base: "HEAD~1" });

      expect(result.exitCode).toBe(0);
      expect(result.report!.summary).toEqual({ total: 1, necessary: 0, droppable: 0, unverifiable: 1 });
      expect(result.report!.clusters).toHaveLength(1);
      expect(result.report!.clusters[0]).toMatchObject({
        verdict: "unverifiable",
        reason: "unsupported-diff",
      });
      expect(result.report!.clusters[0]!.detail).toMatch(/merge/i);
    },
    30_000,
  );
});

describe("cluster patches", () => {
  it("restores deleted executables, symlinks, regular files and mode changes on reverse apply", () => {
    const repo = makeRepo({
      "bin/tool.sh": "#!/bin/sh\necho hi\n",
      "src/gone.txt": "gone\n",
      "src/mode.sh": "one\n",
    });
    chmodSync(join(repo, "bin/tool.sh"), 0o755);
    symlinkSync("tool.sh", join(repo, "bin/alias.sh"));
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "--amend", "--no-edit"]);

    rmSync(join(repo, "bin/tool.sh"));
    rmSync(join(repo, "bin/alias.sh"));
    rmSync(join(repo, "src/gone.txt"));
    chmodSync(join(repo, "src/mode.sh"), 0o755);
    writeFileSync(join(repo, "src/mode.sh"), "one\ntwo\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "pr"]);

    const files = readDiff("HEAD~1", repo);
    const clusters = buildDiffClusters(files);
    const patchFor = (file: string): string =>
      buildClusterPatch(files, clusters.find((cluster) => cluster.files[0] === file)!.hunkIds);

    const toolPatch = patchFor("bin/tool.sh");
    expect(toolPatch).toContain("diff --git a/bin/tool.sh b/bin/tool.sh\n");
    expect(toolPatch).toContain("deleted file mode 100755\n");
    expect(toolPatch).toContain("--- a/bin/tool.sh\n+++ /dev/null\n");
    expect(patchFor("bin/alias.sh")).toContain("deleted file mode 120000\n");
    expect(patchFor("src/gone.txt")).toContain("deleted file mode 100644\n");
    expect(patchFor("src/mode.sh")).toContain("old mode 100644\n");
    expect(patchFor("src/mode.sh")).toContain("new mode 100755\n");

    const worktree = createWorktree(repo);
    try {
      for (const cluster of clusters) {
        const applied = applyReverse(worktree.path, buildClusterPatch(files, cluster.hunkIds));
        expect(applied.ok).toBe(true);
      }
      expect(statSync(join(worktree.path, "bin/tool.sh")).mode & 0o777).toBe(0o755);
      expect(lstatSync(join(worktree.path, "bin/alias.sh")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(worktree.path, "bin/alias.sh"))).toBe("tool.sh");
      expect(statSync(join(worktree.path, "src/gone.txt")).mode & 0o777).toBe(0o644);
      expect(statSync(join(worktree.path, "src/mode.sh")).mode & 0o777).toBe(0o644);
      expect(readFileSync(join(worktree.path, "src/mode.sh"), "utf8")).toBe("one\n");
    } finally {
      removeWorktree(repo, worktree, false);
    }
  });
});

describe("baseline worktree", () => {
  it("reports baseline-failed instead of necessary when the worktree lacks gitignored dependencies", async () => {
    const config = makeConfig([{ name: "test", run: "npm test", paths: ["src/**"] }]);
    const repo = makeRepo({
      ".gitignore": "node_modules/\n",
      "loadbearing.yml": config,
      "package.json": JSON.stringify({ name: "fixture", version: "0.0.0", scripts: { test: "checktest" } }),
      "src/app.js": "one\n",
    });
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules", ".bin", "checktest"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(repo, "node_modules", ".bin", "checktest"), 0o755);
    commit(repo, { "src/app.js": "one\n// comment only\n" });

    const isolated = mkdtempSync(join(tmpdir(), "loadbearing-tmp-"));
    repos.push(isolated);
    const result = await withTmpdir(isolated, () => runCheck({ cwd: repo, base: "HEAD~1" }));

    expect(result.exitCode).toBe(3);
    expect(result.report!.baseline.ok).toBe(false);
    expect(result.report!.baseline.probes[0]).toMatchObject({ name: "test", exitCode: 127 });
    expect(result.report!.summary).toMatchObject({ necessary: 0, droppable: 0, unverifiable: 1 });
    expect(result.report!.clusters[0]).toMatchObject({
      files: ["src/app.js"],
      verdict: "unverifiable",
      reason: "baseline-failed",
    });
    // The checkout's gitignored dependency and working tree are untouched.
    expect(existsSync(join(repo, "node_modules", ".bin", "checktest"))).toBe(true);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe("");
    expect(sandboxDirs(isolated)).toEqual([]);
    expect(registeredWorktrees(repo)).toHaveLength(1);
  }, 30_000);

  it("shares sandbox.setup between baseline and reverted worktrees", async () => {
    const setup = 'cp -R "$(git rev-parse --git-common-dir)/../node_modules" node_modules';
    const config = makeConfig(
      [{ name: "test", run: "npm test", paths: ["src/**"] }],
      setup,
    );
    const repo = makeRepo({
      ".gitignore": "node_modules/\n",
      "loadbearing.yml": config,
      "package.json": JSON.stringify({ name: "fixture", version: "0.0.0", scripts: { test: "checktest" } }),
      "src/app.js": "one\n",
    });
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules", ".bin", "checktest"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(repo, "node_modules", ".bin", "checktest"), 0o755);
    commit(repo, { "src/app.js": "one\n// comment only\n" });

    const result = await runCheck({ cwd: repo, base: "HEAD~1" });

    expect(result.exitCode).toBe(0);
    expect(result.report!.baseline.ok).toBe(true);
    expect(result.report!.baseline.probes[0]).toMatchObject({ name: "test", exitCode: 0 });
    expect(result.report!.clusters[0]).toMatchObject({
      files: ["src/app.js"],
      verdict: "droppable",
      reason: "probes-unaffected",
      probes: [{ name: "test", baselineExitCode: 0, revertedExitCode: 0 }],
    });
  }, 30_000);

  it("keeps a fresh clone's baseline green when sandbox.setup provisions dependencies", async () => {
    const config = makeConfig(
      [{ name: "test", run: "npm test", paths: ["src/**"] }],
      "mkdir -p node_modules && echo ok > node_modules/dep.txt",
    );
    const repo = makeRepo({
      "loadbearing.yml": config,
      "package.json": JSON.stringify({ name: "fresh", version: "0.0.0", scripts: { test: "node test.js" } }),
      "test.js": "process.exit(require('node:fs').existsSync('node_modules/dep.txt') ? 0 : 1);\n",
      "src/app.js": "one\n",
    });
    commit(repo, { "src/app.js": "one\n// comment only\n" });

    const result = await runCheck({ cwd: repo, base: "HEAD~1" });

    expect(result.exitCode).toBe(0);
    expect(result.report!.baseline.ok).toBe(true);
    expect(result.report!.clusters[0]).toMatchObject({ verdict: "droppable", reason: "probes-unaffected" });
  }, 30_000);

  it("never runs probes in the user's checkout and leaves it clean", async () => {
    const config = makeConfig([{ name: "write", run: "echo x >> src/app.js", paths: ["src/**"] }]);
    const repo = makeRepo({ "loadbearing.yml": config, "src/app.js": "one\n" });
    commit(repo, { "src/app.js": "one\n// pr\n" });
    const original = readFileSync(join(repo, "src/app.js"), "utf8");

    const first = await runCheck({ cwd: repo, base: "HEAD~1" });
    expect(first.exitCode).toBe(0);
    expect(readFileSync(join(repo, "src/app.js"), "utf8")).toBe(original);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe("");

    const second = await runCheck({ cwd: repo, base: "HEAD~1" });
    expect(second.exitCode).toBe(0);
    expect(second.report!.summary).toEqual({ total: 1, necessary: 0, droppable: 1, unverifiable: 0 });
  }, 30_000);

  it("retains baseline and cluster worktrees only with --keep-worktrees", async () => {
    const config = makeConfig([{ name: "noop", run: 'node -e "process.exit(0)"', paths: ["src/**"] }]);
    const repo = makeRepo({ "loadbearing.yml": config, "src/app.js": "one\n" });
    commit(repo, { "src/app.js": "one\n// pr\n" });
    const isolated = mkdtempSync(join(tmpdir(), "loadbearing-tmp-"));
    repos.push(isolated);

    const result = await withTmpdir(isolated, () =>
      runCheck({ cwd: repo, base: "HEAD~1", keepWorktrees: true }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.keptWorktrees).toHaveLength(2);
    for (const path of result.keptWorktrees!) expect(existsSync(path)).toBe(true);
    expect(sandboxDirs(isolated)).toHaveLength(2);
    expect(registeredWorktrees(repo)).toHaveLength(3);

    for (const path of result.keptWorktrees!) {
      removeWorktree(repo, { path, parent: dirname(path) }, false);
    }
    expect(sandboxDirs(isolated)).toEqual([]);
    expect(registeredWorktrees(repo)).toHaveLength(1);
  }, 30_000);
});

describe("check amendments", () => {
  it("badges deleted executables and symlinks droppable and a mode change necessary", async () => {
    const config = makeConfig([
      {
        name: "tool",
        run: 'if [ -e bin/tool.sh ]; then [ -x bin/tool.sh ] && [ "$(bin/tool.sh)" = hi ]; fi',
        paths: ["bin/tool.sh"],
      },
      {
        name: "alias",
        run: 'if [ -e bin/alias.sh ]; then [ -L bin/alias.sh ] && [ "$(readlink bin/alias.sh)" = tool.sh ]; fi',
        paths: ["bin/alias.sh"],
      },
      {
        name: "plain",
        run: "if [ -e src/gone.txt ]; then [ -f src/gone.txt ] && [ ! -L src/gone.txt ]; fi",
        paths: ["src/gone.txt"],
      },
      { name: "mode", run: "test -x src/mode.sh", paths: ["src/mode.sh"] },
    ]);
    const repo = makeRepo({
      "loadbearing.yml": config,
      "bin/tool.sh": "#!/bin/sh\necho hi\n",
      "src/gone.txt": "gone\n",
      "src/mode.sh": "one\n",
    });
    chmodSync(join(repo, "bin/tool.sh"), 0o755);
    symlinkSync("tool.sh", join(repo, "bin/alias.sh"));
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "--amend", "--no-edit"]);

    rmSync(join(repo, "bin/tool.sh"));
    rmSync(join(repo, "bin/alias.sh"));
    rmSync(join(repo, "src/gone.txt"));
    chmodSync(join(repo, "src/mode.sh"), 0o755);
    writeFileSync(join(repo, "src/mode.sh"), "one\ntwo\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "pr"]);

    const result = await runCheck({ cwd: repo, base: "HEAD~1" });

    expect(result.exitCode).toBe(0);
    const byFile = new Map(result.report!.clusters.map((cluster) => [cluster.files[0], cluster]));
    expect(byFile.get("bin/tool.sh")).toMatchObject({ verdict: "droppable", reason: "probes-unaffected" });
    expect(byFile.get("bin/alias.sh")).toMatchObject({ verdict: "droppable", reason: "probes-unaffected" });
    expect(byFile.get("src/gone.txt")).toMatchObject({ verdict: "droppable", reason: "probes-unaffected" });
    expect(byFile.get("src/mode.sh")).toMatchObject({ verdict: "necessary", reason: "probe-failed" });
    for (const cluster of result.report!.clusters) {
      expect(cluster.probes.every((probe) => probe.baselineExitCode === 0)).toBe(true);
    }
  }, 30_000);

  it("reports a reverted probe that exits 127 as unverifiable:probe-error", async () => {
    const config = makeConfig([{ name: "gate", run: "./src/gate.sh", paths: ["src/**"] }]);
    const repo = makeRepo({ "loadbearing.yml": config, "src/app.js": "one\n" });
    writeFiles(repo, { "src/gate.sh": "#!/bin/sh\nexit 0\n" });
    chmodSync(join(repo, "src/gate.sh"), 0o755);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "add gate"]);

    const result = await runCheck({ cwd: repo, base: "HEAD~1" });

    expect(result.exitCode).toBe(0);
    expect(result.report!.baseline.ok).toBe(true);
    expect(result.report!.clusters).toHaveLength(1);
    expect(result.report!.clusters[0]).toMatchObject({
      files: ["src/gate.sh"],
      verdict: "unverifiable",
      reason: "probe-error",
    });
    expect(result.report!.clusters[0]!.detail).toMatch(/127/);
  }, 30_000);

  it("reports a reverted probe that exits 126 as unverifiable:probe-error", async () => {
    const config = makeConfig([{ name: "noexec", run: "node probe.js", paths: ["src/**"] }]);
    const repo = makeRepo({
      "loadbearing.yml": config,
      "probe.js": [
        "const fs = require('node:fs');",
        "const text = fs.readFileSync('src/app.js', 'utf8');",
        "process.exit(text.includes('new') ? 0 : 126);",
        "",
      ].join("\n"),
      "src/app.js": "old\n",
    });
    commit(repo, { "src/app.js": "new\n" });

    const result = await runCheck({ cwd: repo, base: "HEAD~1" });

    expect(result.exitCode).toBe(0);
    expect(result.report!.baseline.ok).toBe(true);
    expect(result.report!.clusters[0]).toMatchObject({ verdict: "unverifiable", reason: "probe-error" });
  }, 30_000);

  it("rejects unknown top-level config keys and keeps accepted keys loading", async () => {
    const typo = [
      "schema: loadbearing/config@1",
      'setup: node -e "process.exit(0)"',
      "probes:",
      "  - name: noop",
      '    run: node -e "process.exit(0)"',
      "    paths:",
      "      - src/**",
      "",
    ].join("\n");
    const repo = makeRepo({ "loadbearing.yml": typo, "src/app.js": "one\n" });
    commit(repo, { "src/app.js": "one\n// pr\n" });

    const rejected = await runCheck({ cwd: repo, base: "HEAD~1" });
    expect(rejected.exitCode).toBe(1);
    expect(rejected.report).toBeUndefined();
    expect(rejected.error).toMatch(/unknown top-level key "setup"/);

    const accepted = makeConfig(
      [{ name: "noop", run: 'node -e "process.exit(0)"', paths: ["src/**"] }],
      'node -e "process.exit(0)"',
    );
    const goodRepo = makeRepo({ "loadbearing.yml": accepted, "src/app.js": "one\n" });
    commit(goodRepo, { "src/app.js": "one\n// pr\n" });
    const loaded = await runCheck({ cwd: goodRepo, base: "HEAD~1" });
    expect(loaded.exitCode).toBe(0);
    expect(loaded.report!.clusters[0]).toMatchObject({ verdict: "droppable", reason: "probes-unaffected" });

    const example = loadConfig(process.cwd(), "loadbearing.example.yml");
    expect(example.probes.map((probe) => probe.name)).toEqual(["test", "typecheck", "lint"]);
  });

  it("classifies harness exits and spawn failures separately from a genuine failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loadbearing-cmd-"));
    repos.push(dir);

    const notFound = await runCommand("missing", "definitely-not-a-loadbearing-command", dir, 5000);
    expect(notFound.exitCode).toBe(127);
    expect(notFound.error).toBe("command not found (exit 127)");
    expect(harnessError(notFound)).toBe(true);
    expect(failed(notFound)).toBe(false);

    const notExecutable = await runCommand("noexec", 'node -e "process.exit(126)"', dir, 5000);
    expect(notExecutable.exitCode).toBe(126);
    expect(harnessError(notExecutable)).toBe(true);
    expect(failed(notExecutable)).toBe(false);

    const spawnFailure = await runCommand("spawn", "echo hi", join(dir, "missing-dir"), 5000);
    expect(spawnFailure.exitCode).toBeNull();
    expect(spawnFailure.error).toBeDefined();
    expect(harnessError(spawnFailure)).toBe(true);

    const genuine = await runCommand("fail", 'node -e "process.exit(1)"', dir, 5000);
    expect(genuine.exitCode).toBe(1);
    expect(genuine.error).toBeUndefined();
    expect(failed(genuine)).toBe(true);
    expect(harnessError(genuine)).toBe(false);
  });

  it("settles a timed-out probe without waiting for inherited stdio and kills its tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loadbearing-hang-"));
    repos.push(dir);
    writeFileSync(
      join(dir, "survivor.js"),
      'require("node:fs").writeFileSync(process.argv[2], String(process.pid));\nsetInterval(() => {}, 1000);\n',
    );
    writeFileSync(
      join(dir, "spawner.js"),
      [
        'const { spawn } = require("node:child_process");',
        'spawn(process.execPath, [require("node:path").join(__dirname, "survivor.js"), process.argv[2]], { detached: true, stdio: "inherit" });',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const pidFile = join(dir, "survivor.pid");
    const started = Date.now();
    const run = await runCommand("hang", `node spawner.js ${JSON.stringify(pidFile)}`, dir, 1000);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2000);
    expect(run).toMatchObject({ timedOut: true, exitCode: null, error: "timed out after 1000 ms" });
    expect(harnessError(run)).toBe(true);
    expect(failed(run)).toBe(false);

    const pid = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !processAlive(pid), 1500);
    const alive = processAlive(pid);
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);
  }, 10_000);

  it("times out an ordinary sleeper at about the configured duration", async () => {
    const started = Date.now();
    const run = await runCommand("sleep", "sleep 5", process.cwd(), 1000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(run).toMatchObject({ timedOut: true, exitCode: null, error: "timed out after 1000 ms" });
  });

  it("classifies a reverted probe whose detached descendant hangs as probe-error within --timeout", async () => {
    const config = makeConfig([{ name: "hang", run: "node probe.js", paths: ["src/**"] }]);
    const repo = makeRepo({
      "loadbearing.yml": config,
      "probe.js": [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const text = fs.readFileSync('src/app.js', 'utf8');",
        "if (text.includes('new')) process.exit(0);",
        'const code = "require(\'node:fs\').writeFileSync(process.env.LB_PID_FILE, String(process.pid));setInterval(() => {}, 1000);";',
        "spawn(process.execPath, ['-e', code], { detached: true, stdio: 'inherit' });",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
      "src/app.js": "old\n",
    });
    commit(repo, { "src/app.js": "new\n" });
    const pidFile = join(repo, "survivor.pid");
    const started = Date.now();
    const result = spawnSync(
      process.execPath,
      [CLI, "check", "--base", "HEAD~1", "--json", "--timeout", "1"],
      { cwd: repo, encoding: "utf8", timeout: 5000, env: { ...process.env, LB_PID_FILE: pidFile } },
    );
    const elapsed = Date.now() - started;

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(elapsed).toBeLessThan(5000);
    const report = JSON.parse(result.stdout) as {
      summary: Record<string, number>;
      clusters: Array<{ verdict: string; reason: string }>;
    };
    expect(report.summary).toEqual({ total: 1, necessary: 0, droppable: 0, unverifiable: 1 });
    expect(report.clusters[0]).toMatchObject({ verdict: "unverifiable", reason: "probe-error" });

    const pid = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !processAlive(pid), 1500);
    const alive = processAlive(pid);
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);
  }, 15_000);

  it("removes the worktree and stops the probe on SIGINT and SIGTERM", async () => {
    for (const [signal, expectedCode] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      const repo = makeInterruptRepo();
      const isolated = mkdtempSync(join(tmpdir(), "loadbearing-tmp-"));
      repos.push(isolated);
      const pidFile = join(isolated, "probe.pid");
      const child = spawn(process.execPath, [CLI, "check", "--base", "HEAD~1"], {
        cwd: repo,
        env: { ...process.env, TMPDIR: isolated, LB_PID_FILE: pidFile },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.resume();
      child.stderr?.resume();
      try {
        expect(await waitFor(() => existsSync(pidFile), 4000)).toBe(true);
        const probePid = Number(readFileSync(pidFile, "utf8"));
        const started = Date.now();
        process.kill(-child.pid!, signal);
        const exit = await waitForExit(child, 5000);

        expect(Date.now() - started).toBeLessThan(3000);
        expect(exit).toMatchObject({ code: expectedCode, signal: null });
        await waitFor(() => !processAlive(probePid), 1500);
        const alive = processAlive(probePid);
        if (alive) process.kill(probePid, "SIGKILL");
        expect(alive).toBe(false);
        expect(registeredWorktrees(repo)).toHaveLength(1);
        expect(sandboxDirs(isolated)).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    }
  }, 30_000);

  it("retains the worktree on an interrupted run only with --keep-worktrees", async () => {
    const repo = makeInterruptRepo();
    const isolated = mkdtempSync(join(tmpdir(), "loadbearing-tmp-"));
    repos.push(isolated);
    const pidFile = join(isolated, "probe.pid");
    const child = spawn(process.execPath, [CLI, "check", "--base", "HEAD~1", "--keep-worktrees"], {
      cwd: repo,
      env: { ...process.env, TMPDIR: isolated, LB_PID_FILE: pidFile },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.resume();
    child.stderr?.resume();
    try {
      expect(await waitFor(() => existsSync(pidFile), 4000)).toBe(true);
      const probePid = Number(readFileSync(pidFile, "utf8"));
      process.kill(-child.pid!, "SIGINT");
      const exit = await waitForExit(child, 5000);

      expect(exit).toMatchObject({ code: 130, signal: null });
      await waitFor(() => !processAlive(probePid), 1500);
      const alive = processAlive(probePid);
      if (alive) process.kill(probePid, "SIGKILL");
      expect(alive).toBe(false);
      expect(sandboxDirs(isolated)).toHaveLength(2);
      expect(registeredWorktrees(repo)).toHaveLength(3);
    } finally {
      for (const path of registeredWorktrees(repo).slice(1)) {
        removeWorktree(repo, { path, parent: dirname(path) }, false);
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    expect(sandboxDirs(isolated)).toEqual([]);
    expect(registeredWorktrees(repo)).toHaveLength(1);
  }, 20_000);
});

function seedFixture(): string {
  const repo = mkdtempSync(join(tmpdir(), "loadbearing-fixture-"));
  repos.push(repo);
  execFileSync("bash", [FIXTURE, repo], { stdio: "pipe" });
  return repo;
}

describe("init", () => {
  it("refuses when loadbearing.yaml already exists and names that file", () => {
    const existing = configYaml(["src/**"]);
    const repo = makeRepo({
      "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }),
      "loadbearing.yaml": existing,
    });

    const result = spawnSync(process.execPath, [CLI, "init"], { cwd: repo, encoding: "utf8" });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/loadbearing\.yaml already exists/);
    expect(existsSync(join(repo, "loadbearing.yml"))).toBe(false);
    expect(readFileSync(join(repo, "loadbearing.yaml"), "utf8")).toBe(existing);
  });

  it("refuses an existing loadbearing.yml and writes nothing", () => {
    const existing = configYaml(["src/**"]);
    const repo = makeRepo({
      "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }),
      "loadbearing.yml": existing,
    });

    const result = spawnSync(process.execPath, [CLI, "init"], { cwd: repo, encoding: "utf8" });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/loadbearing\.yml already exists/);
    expect(readFileSync(join(repo, "loadbearing.yml"), "utf8")).toBe(existing);
  });

  it("writes loadbearing.yml at a clean repository and check discovers it from a subdirectory", async () => {
    const packageJson = JSON.stringify({ scripts: { test: "node test/noop.js" } });
    const repo = makeRepo({
      "package.json": packageJson,
      "src/app.js": "one\n",
      "test/noop.js": "process.exit(0);\n",
      "packages/app/README.md": "subdir\n",
    });

    const init = spawnSync(process.execPath, [CLI, "init"], { cwd: repo, encoding: "utf8" });

    expect(init.status).toBe(0);
    expect(existsSync(join(repo, "loadbearing.yml"))).toBe(true);
    expect(readFileSync(join(repo, "loadbearing.yml"), "utf8")).toContain("run: npm test");

    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "add loadbearing config"]);
    commit(repo, { "src/app.js": "two\n" });

    const fromRoot = await runCheck({ cwd: repo, base: "HEAD~1" });
    expect(fromRoot.exitCode).toBe(0);
    expect(fromRoot.report!.probes.map((probe) => probe.name)).toEqual(["test"]);

    const fromSubdir = await runCheck({ cwd: join(repo, "packages/app"), base: "HEAD~1" });
    expect(fromSubdir.exitCode).toBe(0);
    expect(fromSubdir.report!.probes.map((probe) => probe.name)).toEqual(["test"]);
    expect(fromSubdir.report!.clusters).toHaveLength(1);
  });

  it("refuses a subdirectory cwd, names the repository root and writes nothing", () => {
    const packageJson = JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } });
    const repo = makeRepo({
      "package.json": packageJson,
      "packages/app/package.json": packageJson,
      "src/app.js": "one\n",
    });

    const refused = spawnSync(process.execPath, [CLI, "init"], {
      cwd: join(repo, "packages/app"),
      encoding: "utf8",
    });

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(repo);
    expect(existsSync(join(repo, "loadbearing.yml"))).toBe(false);
    expect(existsSync(join(repo, "packages/app/loadbearing.yml"))).toBe(false);

    const accepted = spawnSync(process.execPath, [CLI, "init"], { cwd: repo, encoding: "utf8" });
    expect(accepted.status).toBe(0);
    expect(existsSync(join(repo, "loadbearing.yml"))).toBe(true);

    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "add loadbearing config"]);
    commit(repo, { "src/app.js": "two\n" });

    const viaConfig = spawnSync(
      process.execPath,
      [CLI, "check", "--base", "HEAD~1", "--config", "loadbearing.yml"],
      { cwd: join(repo, "packages/app"), encoding: "utf8" },
    );
    expect(viaConfig.status).toBe(0);
    expect(viaConfig.stdout).toContain("test");
  });
});

describe("clusters", () => {
  it("merges a cluster with the next hunk in the same file", () => {
    const diff = [
      "diff --git a/src/alpha.js b/src/alpha.js",
      "--- a/src/alpha.js",
      "+++ b/src/alpha.js",
      "@@ -1 +1 @@",
      "-one",
      "+ONE",
      "@@ -9 +9 @@",
      "-nine",
      "+NINE",
      "",
    ].join("\n");

    const clusters = buildDiffClusters(parseDiff(diff));
    expect(clusters).toEqual([
      { id: "cluster-1", hunkIds: ["src/alpha.js#1"], files: ["src/alpha.js"] },
      { id: "cluster-2", hunkIds: ["src/alpha.js#2"], files: ["src/alpha.js"] },
    ]);

    const merged = mergeWithNextInFile(clusters, 0);
    expect(merged).toEqual([{ id: "cluster-1", hunkIds: ["src/alpha.js#1", "src/alpha.js#2"], files: ["src/alpha.js"] }]);
    expect(mergeWithNextInFile(merged!, 0)).toBeNull();
  });
});

function makeConfig(
  probes: Array<{ name: string; run: string; paths: string[] }>,
  setup?: string,
): string {
  const lines = ["schema: loadbearing/config@1", "probes:"];
  for (const probe of probes) {
    lines.push(`  - name: ${probe.name}`);
    lines.push(`    run: ${JSON.stringify(probe.run)}`);
    lines.push("    paths:");
    for (const path of probe.paths) lines.push(`      - ${JSON.stringify(path)}`);
  }
  if (setup !== undefined) {
    lines.push("sandbox:");
    lines.push(`  setup: ${JSON.stringify(setup)}`);
  }
  return `${lines.join("\n")}\n`;
}

function makeInterruptRepo(): string {
  const config = makeConfig([{ name: "hang", run: "node probe.js", paths: ["src/**"] }]);
  const repo = makeRepo({
    "loadbearing.yml": config,
    "probe.js": [
      "const fs = require('node:fs');",
      "const text = fs.readFileSync('src/app.js', 'utf8');",
      "if (text.includes('new')) process.exit(0);",
      "fs.writeFileSync(process.env.LB_PID_FILE, String(process.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "src/app.js": "old\n",
  });
  commit(repo, { "src/app.js": "new\n" });
  return repo;
}

function sandboxDirs(root: string): string[] {
  return readdirSync(root).filter((name) => name.startsWith("loadbearing-wt-"));
}

function registeredWorktrees(repo: string): string[] {
  return execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" })
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

async function withTmpdir<T>(dir: string, action: () => Promise<T>): Promise<T> {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    return await action();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(50);
  }
  return predicate();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => reject(new Error("timed out waiting for CLI exit")), timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function configYaml(paths: string[]): string {
  return [
    "schema: loadbearing/config@1",
    "probes:",
    "  - name: noop",
    '    run: node -e "process.exit(0)"',
    "    paths:",
    ...paths.map((path) => `      - ${path}`),
    "",
  ].join("\n");
}

function makeRepo(files: Record<string, string>): string {
  const repo = mkdtempSync(join(tmpdir(), "loadbearing-test-"));
  repos.push(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@loadbearing.local"]);
  git(repo, ["config", "user.name", "Loadbearing Test"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  writeFiles(repo, files);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  return repo;
}

function commit(repo: string, files: Record<string, string>, removed: string[] = []): void {
  writeFiles(repo, files);
  for (const path of removed) rmSync(join(repo, path));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "change"]);
}

function writeFiles(repo: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const target = join(repo, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function git(repo: string, args: string[]): void {
  execFileSync("git", args, { cwd: repo, stdio: "pipe" });
}

function numbered(prefix: string): string {
  return Array.from({ length: 24 }, (_, index) => `${prefix} line ${index + 1}`).join("\n") + "\n";
}

function edited(prefix: string): string {
  const lines = Array.from({ length: 24 }, (_, index) => `${prefix} line ${index + 1}`);
  lines[1] = `${prefix} line 2 changed`;
  lines[21] = `${prefix} line 22 changed`;
  return lines.join("\n") + "\n";
}
