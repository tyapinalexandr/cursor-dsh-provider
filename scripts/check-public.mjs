#!/usr/bin/env node
// Release guard: nothing private may reach the public repository.
//
// Scans every tracked file for internal hostnames, developer home directories, cloud-storage
// paths and non-npm registries in the lockfile, then validates the publishable package
// metadata. Additional patterns are read one regex per line from
// ~/.config/check-public/deny.txt when that file exists; they stay on the machine and are
// never committed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

/** This script is the one file allowed to spell the patterns out. */
const SELF = 'scripts/check-public.mjs';

const homeDir = os.userInfo().username;
const builtInRules = [
  ['internal domain', /[\w.-]+\.woa\.com|\btencent\.com\b/i],
  ['local home path', new RegExp(`/(Users|home)/${homeDir}\\b`)],
  ['iCloud path', /Mobile Documents|CloudDocs/],
  ['non-npmjs registry in lockfile', /"resolved": "https?:\/\/(?!registry\.npmjs\.org\/)/],
];

const customRulesFile = path.join(os.homedir(), '.config/check-public/deny.txt');
const customRules = fs.existsSync(customRulesFile)
  ? fs
      .readFileSync(customRulesFile, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((pattern) => ['private pattern from deny.txt', new RegExp(pattern, 'i')])
  : [];

const rules = [...builtInRules, ...customRules];

const tracked = execFileSync('git', ['ls-files', '-z'], {encoding: 'utf8'}).split('\0');
const files = tracked.filter((file) => file !== '' && file !== SELF);

const problems = [];
for (const file of files) {
  if (!fs.statSync(file).isFile()) continue;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    for (const [why, pattern] of rules) {
      if (pattern.test(lines[i])) problems.push(`${file}:${i + 1}: ${why}`);
    }
  }
}

const published = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (published.private) problems.push('package.json: "private" must be removed before publishing');
const publicRepo = /^git\+https:\/\/github\.com\/[\w-]+\/[\w.-]+\.git$/;
if (!publicRepo.test(published.repository?.url || '')) {
  problems.push('package.json: repository.url must be the public GitHub repository');
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}

console.log(`check:public ok (${files.length} files, ${rules.length} rules)`);
