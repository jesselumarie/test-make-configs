#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const casesDir = path.join(root, "cases");

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function getCases() {
  const entries = await readdir(casesDir, { withFileTypes: true });
  const cases = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const dir = entry.name;
    const caseRoot = path.join(casesDir, dir);
    const metadata = await readJson(path.join(caseRoot, "case.json"));
    cases.push({ dir, caseRoot, repoRoot: path.join(caseRoot, "repo"), metadata });
  }

  return cases.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
}

function assert(condition, message, failures) {
  if (!condition) {
    failures.push(message);
  }
}

async function assertFigmaConfig(testCase, failures) {
  const mode = testCase.metadata.assertions?.figmaConfig;
  const configPath = path.join(testCase.repoRoot, "figma.config.json");

  if (!mode) {
    return;
  }

  if (mode === "missing") {
    assert(!existsSync(configPath), `${testCase.dir}: figma.config.json should be missing`, failures);
    return;
  }

  assert(existsSync(configPath), `${testCase.dir}: figma.config.json should exist`, failures);

  if (!existsSync(configPath)) {
    return;
  }

  const raw = await readFile(configPath, "utf8");

  if (mode === "malformed") {
    try {
      JSON.parse(raw);
      failures.push(`${testCase.dir}: figma.config.json should be malformed`);
    } catch {
      // Expected for this fixture.
    }
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    failures.push(`${testCase.dir}: figma.config.json should parse (${error.message})`);
    return;
  }

  if (mode === "valid") {
    assert(typeof parsed.codeConnect === "object" && parsed.codeConnect !== null, `${testCase.dir}: codeConnect should be an object`, failures);
    assert(Array.isArray(parsed.codeConnect?.include), `${testCase.dir}: codeConnect.include should be an array`, failures);
    assert(typeof parsed.codeConnect?.parser === "string", `${testCase.dir}: codeConnect.parser should be a string`, failures);
    return;
  }

  if (mode === "invalid-shape") {
    assert(typeof parsed.codeConnect === "object" && parsed.codeConnect !== null, `${testCase.dir}: invalid-shape config should still contain codeConnect`, failures);
  }
}

async function validateCase(testCase) {
  const failures = [];
  const { metadata } = testCase;

  assert(metadata.name === testCase.dir, `${testCase.dir}: case name must match directory`, failures);
  assert(typeof metadata.description === "string" && metadata.description.length > 0, `${testCase.dir}: description is required`, failures);
  assert(["success", "error"].includes(metadata.expected?.status), `${testCase.dir}: expected.status must be success or error`, failures);

  if (metadata.expected?.status === "error") {
    assert(typeof metadata.expected.code === "string" && metadata.expected.code.length > 0, `${testCase.dir}: expected.code is required for error cases`, failures);
  }

  const repoStat = existsSync(testCase.repoRoot) ? await stat(testCase.repoRoot) : null;
  assert(repoStat?.isDirectory(), `${testCase.dir}: repo directory is required`, failures);

  for (const relativePath of metadata.assertions?.pathsExist ?? []) {
    assert(existsSync(path.join(testCase.repoRoot, relativePath)), `${testCase.dir}: expected ${relativePath} to exist`, failures);
  }

  for (const relativePath of metadata.assertions?.pathsMissing ?? []) {
    assert(!existsSync(path.join(testCase.repoRoot, relativePath)), `${testCase.dir}: expected ${relativePath} to be missing`, failures);
  }

  await assertFigmaConfig(testCase, failures);

  return failures;
}

async function validate() {
  const cases = await getCases();
  const allFailures = [];
  const names = new Set();

  for (const testCase of cases) {
    if (names.has(testCase.metadata.name)) {
      allFailures.push(`${testCase.metadata.name}: duplicate case name`);
    }
    names.add(testCase.metadata.name);
    allFailures.push(...(await validateCase(testCase)));
  }

  if (allFailures.length > 0) {
    for (const failure of allFailures) {
      console.error(`- ${failure}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`Validated ${cases.length} cases.`);
}

async function list() {
  const cases = await getCases();

  for (const testCase of cases) {
    const { name, description, expected } = testCase.metadata;
    const expectedLabel = expected.status === "success" ? "success" : `error:${expected.code}`;
    console.log(`${name.padEnd(32)} ${expectedLabel.padEnd(38)} ${description}`);
  }
}

function parseOptions(args) {
  const options = { force: false, noGit: false };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--force") {
      options.force = true;
      continue;
    }

    if (arg === "--no-git") {
      options.noGit = true;
      continue;
    }

    if (arg === "--out") {
      options.out = args[index + 1];
      index += 1;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  return options;
}

function git(args, cwd) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

async function materialize(caseName, args) {
  if (!caseName) {
    throw new Error("Usage: node scripts/cases.mjs materialize <case-name> [--out <path>] [--force] [--no-git]");
  }

  const options = parseOptions(args);
  const cases = await getCases();
  const testCase = cases.find((candidate) => candidate.metadata.name === caseName);

  if (!testCase) {
    throw new Error(`Unknown case: ${caseName}`);
  }

  const failures = await validateCase(testCase);
  if (failures.length > 0) {
    throw new Error(`Cannot materialize invalid case ${caseName}:\n${failures.join("\n")}`);
  }

  const out = path.resolve(options.out ?? path.join(os.tmpdir(), "test-make-configs", caseName));

  if (existsSync(out)) {
    if (!options.force) {
      throw new Error(`${out} already exists. Pass --force to replace it.`);
    }
    await rm(out, { recursive: true, force: true });
  }

  await cp(testCase.repoRoot, out, { recursive: true });

  const gitConfig = testCase.metadata.materialize?.git;
  if (gitConfig?.init && !options.noGit) {
    git(["init", "-q"], out);
    git(["config", "user.email", "fixtures@example.com"], out);
    git(["config", "user.name", "Fixture Bot"], out);
    git(["add", "."], out);
    git(["commit", "-qm", "Initial fixture"], out);

    if (gitConfig.remote) {
      git(["remote", "add", "origin", gitConfig.remote], out);
    }
  }

  console.log(JSON.stringify({ case: caseName, path: out, expected: testCase.metadata.expected }, null, 2));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  if (command === "list") {
    await list();
    return;
  }

  if (command === "validate") {
    await validate();
    return;
  }

  if (command === "materialize") {
    const [caseName, ...rest] = args;
    await materialize(caseName, rest);
    return;
  }

  throw new Error("Usage: node scripts/cases.mjs <list|validate|materialize>");
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

