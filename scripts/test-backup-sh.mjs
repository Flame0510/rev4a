#!/usr/bin/env node
/**
 * scripts/backup.sh with the system tar (GNU or bsdtar): the top-level backups/ folder is left out of
 * the archive, nested folders named backups (data/backups, shared/<x>/backups) and names with spaces are
 * kept. Temp dirs only; REV4A_DATA_DIR points at one, never at the real data directory.
 *
 *   node scripts/test-backup-sh.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rev4a-backup-sh-'));
const data = path.join(tmp, 'data root');
const put = (rel, body = 'x') => {
  const p = path.join(data, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
};
put('.env', 'A=1\n');
put('data/events.db');
put('data/backups/y');
put('shared/sk/backups/f');
put('shared/with space/file one');
put('backups/agent-a-cold-2026-10-24_000000001.tar.gz');
put('.hidden-top/z');

const out = path.join(tmp, 'out');
const r = spawnSync('bash', [path.join(root, 'scripts', 'backup.sh'), out], {
  env: { ...process.env, REV4A_DATA_DIR: data, HOME: tmp }, encoding: 'utf8',
});
assert.equal(r.status, 0, r.stdout + r.stderr);
const archive = fs.readdirSync(out).find((n) => n.endsWith('.tar.gz'));
assert.ok(archive, 'an archive was written');
const list = spawnSync('tar', ['-tzf', path.join(out, archive)], { encoding: 'utf8' }).stdout
  .split('\n').map((l) => l.replace(/^\.\//, '')).filter(Boolean);
const has = (n) => list.includes(n);
assert.ok(has('.env'), 'top-level files are kept');
assert.ok(has('data/events.db'));
assert.ok(has('data/backups/y'), 'data/backups/ is kept');
assert.ok(has('shared/sk/backups/f'), 'a nested backups folder is kept');
assert.ok(has('shared/with space/file one'), 'names with spaces are kept');
assert.ok(has('.hidden-top/z'), 'hidden top-level folders are kept');
assert.ok(!list.some((n) => n === 'backups' || n === 'backups/' || n.startsWith('backups/')), 'the top-level backups/ is left out');
console.log('ok   backup.sh keeps nested backups/ folders and leaves out only the top-level one');

try {
  const helperSource = fs.readFileSync(path.join(root, 'lib/cold-backup.ts'), 'utf8');
  const code = ts.transpileModule(`${helperSource}\nexports.script = SCRIPT;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: (name) => name === 'util' ? { promisify() {} } : {} });

  const source = path.join(tmp, 'source');
  const backup = path.join(tmp, 'backup');
  const shim = path.join(tmp, 'bin');
  const listPath = path.join(tmp, 'rev4a-list');
  fs.mkdirSync(path.join(source, '.openclaw'), { recursive: true });
  fs.mkdirSync(backup);
  fs.mkdirSync(shim);
  fs.writeFileSync(path.join(source, 'large-file'), Buffer.alloc(21 * 1024 * 1024));
  const config = path.join(source, '.openclaw', 'openclaw.json');
  fs.writeFileSync(config, '{}');
  const script = exports.script.replaceAll('/backup', backup).replaceAll('/source', source).replaceAll('/tmp/rev4a-list', listPath);
  const writeShim = (name, body) => fs.writeFileSync(path.join(shim, name), body, { mode: 0o755 });
  writeShim('du', '#!/bin/sh\nprintf "22020096\\t%s\\n" "$3"\n');
  writeShim('stat', '#!/bin/sh\nwc -c < "$3" | awk \'{ print $1 }\'\n');
  const gnuTar = ['tar', 'gtar'].find((name) => /GNU tar/.test(spawnSync(name, ['--version'], { encoding: 'utf8' }).stdout ?? ''));
  if (!gnuTar) {
    // macOS ships bsdtar. Exercise the archive and read-back with it, emulating
    // only the checkpoints when the production script supplies their GNU flags.
    writeShim('tar', `#!/bin/bash
args=()
for arg in "$@"; do
  case "$arg" in
    --checkpoint=*) checkpoint="\${arg#*=}" ;;
    --checkpoint-action=echo=*) message="\${arg#--checkpoint-action=echo=}" ;;
    *) args+=("$arg") ;;
  esac
done
/usr/bin/tar "\${args[@]}" || exit $?
case "$1" in
  -czf|-tzf) [[ "$checkpoint" = 2000 && "$message" = *%u ]] || exit 1
    printf 'tar: %s%s\\n' "\${message%%%u}" "$checkpoint" >&2 ;;
esac
`);
  }
  const runHelper = (file) => spawnSync('sh', ['-c', script.replaceAll('tar -', `${gnuTar ?? 'tar'} -`)], {
    env: { ...process.env, PATH: `${shim}:${process.env.PATH}`, FILE: file, OWNER: '' }, encoding: 'utf8',
  });
  const file = 'agent-a-cold-2026-10-24_000000001.tar.gz';
  const good = runHelper(file);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /REV4A verifying\nREV4A done [1-9]/);
  assert.match(good.stderr, /REV4A progress 2000[\s\S]*REV4A verify 2000/);
  const verified = fs.readFileSync(listPath, 'utf8');
  assert.match(verified, /^\.\/\.openclaw\/openclaw\.json$/m);
  assert.doesNotMatch(verified, /REV4A verify/);
  assert.ok(fs.existsSync(path.join(backup, file)));
  assert.ok(!fs.existsSync(path.join(backup, `${file}.partial`)));

  fs.unlinkSync(config);
  const badFile = 'agent-a-cold-2026-10-24_000000002.tar.gz';
  const bad = runHelper(badFile);
  assert.equal(bad.status, 5, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /REV4A error verification failed/);
  assert.deepEqual(fs.readdirSync(backup), [file]);
  console.log(`ok   cold backup reports verification progress and still requires openclaw.json (${gnuTar ? 'GNU tar' : 'bsdtar with a checkpoint shim'})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('\n2 passed');
