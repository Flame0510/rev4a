#!/usr/bin/env node
/**
 * BUG-107 follow-up (found 2026-12-28): a profile OpenClaw would refuse must never be skipped.
 *
 * OpenClaw's exec launcher (dist/agents/github-exec-launcher.js, 2026.12.3) refuses a managed
 * GitHub profile whose directory or hosts.yml is not private (mode & 0o077), is a symlink,
 * is hard-linked, belongs to another uid, or whose hosts.yml is not valid YAML. Rev4a's
 * digest script only parses hosts.yml line by line, so for such a profile it still reports
 * "same token" and automatic deliveries (re-apply, retry, startup repair) skip it. Before
 * BUG-107 every automatic delivery wrote a fresh private profile, which repaired it.
 * The digest script now applies the launcher's checks; these cases must stay green.
 * When OpenClaw is installed locally, a parity pass runs its real launcher on the same files.
 *
 * Offline: fake token, temporary fixture directories, fake exec. No Docker, Gateway or network.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

register('data:text/javascript,' + encodeURIComponent(`
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !/\\.\\w+$/.test(specifier)) {
    const p = new URL(specifier, context.parentURL).pathname + '.ts';
    if (existsSync(p)) return next(pathToFileURL(p).href, context);
  }
  return next(specifier, context);
}`), pathToFileURL(import.meta.dirname + '/'));
const m = await import('../lib/credentials/managed.ts');

const TOKEN = 'ghp_FAKEFIXTURE_unusable_profile'; // secret-ok: fixture
const PROFILE = 'ghp_0123456789abcdef0123456789abcdef';
const source = readFileSync(new URL('../lib/credentials/managed.ts', import.meta.url), 'utf8');
const script = /GITHUB_PROFILE_HASH_SCRIPT = String\.raw`([\s\S]*?)`;/.exec(source)?.[1];
assert.ok(script, 'digest script found');
const hosts = (indent = '    ') => `github.com:\n${indent}oauth_token: ${TOKEN}\n${indent}user: bot\n`;

// Fixtures never live under the real HOME: the parity sandbox hides HOME, and so a fixture there
// would vanish inside it. With TMPDIR under HOME (as in an OpenClaw agent) fall back to /tmp.
// Paths are compared after resolving symlinks, so an alias of HOME counts as HOME. A HOME of "/"
// (or one that cannot be resolved) puts everything under it: the parity gate then refuses.
const canonical = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
const realHome = canonical(homedir());
const underHome = (p) => {
  const c = canonical(p);
  return realHome === sep || c === realHome || c.startsWith(realHome + sep);
};
const root = mkdtempSync(join(underHome(tmpdir()) ? '/tmp' : tmpdir(), 'rev4a-gh-unusable-'));
let n = 0;
/** One agents/ tree per case; `damage(profileDir, caseRoot)` breaks it the way the case says. */
function fixture(damage) {
  const caseRoot = join(root, String(n++));
  const base = join(caseRoot, 'agents');
  const dir = join(base, 'agenthash', PROFILE);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, 'hosts.yml'), hosts(), { mode: 0o600 });
  writeFileSync(join(dir, 'config.yml'), 'version: "1"\n', { mode: 0o600 });
  damage?.(dir, caseRoot);
  return base;
}
const execFor = (base) => {
  const calls = [];
  const code = script.replace("'/root/.openclaw/credentials/github/agents'", JSON.stringify(base));
  return {
    calls,
    run: async (argv) => {
      calls.push(argv);
      if (argv[0] === 'cat') return JSON.stringify({ agents: { entries: { main: { tools: { github: { profileId: PROFILE } } } } } });
      if (argv[0] === 'node' && argv[3] === '--') {
        try { return execFileSync(process.execPath, ['-e', code, '--', argv[4]], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
        catch { throw new Error('digest read failed'); }
      }
      return '';
    },
    runWithInput: async (argv, input) => { calls.push([...argv, input.includes('tools.github.configure') ? 'CONFIGURE' : 'RPC']); return ''; },
  };
};
const configured = (exec) => exec.calls.some((c) => c.includes('CONFIGURE'));

const cases = [
  ['profile directory mode 0755', (d) => chmodSync(d, 0o755)],
  ['hosts.yml mode 0644', (d) => chmodSync(join(d, 'hosts.yml'), 0o644)],
  ['hosts.yml is a symlink', (d, r) => { renameSync(join(d, 'hosts.yml'), join(r, 'elsewhere.yml')); symlinkSync(join(r, 'elsewhere.yml'), join(d, 'hosts.yml')); }],
  ['hosts.yml is hard-linked (nlink 2)', (d, r) => linkSync(join(d, 'hosts.yml'), join(r, 'second-link.yml'))],
  ['profile directory is a symlink', (d, r) => { renameSync(d, join(r, 'real-profile')); symlinkSync(join(r, 'real-profile'), d); }],
  ['hosts.yml with a duplicate github.com key (invalid YAML)', (d) => writeFileSync(join(d, 'hosts.yml'), hosts() + hosts(), { mode: 0o600 })],
  ['hosts.yml indented with a tab (invalid YAML)', (d) => writeFileSync(join(d, 'hosts.yml'), hosts('\t'), { mode: 0o600 })],
  // A plain object would take this mapping as its prototype and "inherit" the token; YAML keeps it
  // an own key, so github.com has no oauth_token and OpenClaw refuses.
  ['token only under a quoted __proto__ key', (d) => writeFileSync(join(d, 'hosts.yml'), `github.com:\n    user: bot\n    "__proto__":\n        oauth_token: ${TOKEN}\n`, { mode: 0o600 })],
];
// Owner rows, one predicate each: only root can give a file away, and the foreign uid must differ
// from the caller's. Elsewhere they are reported as skipped, never as passed.
const uid = process.getuid?.() ?? -1;
const foreign = uid === 1000 ? 1001 : 1000;
const ownerCases = [
  ['profile directory owned by another uid (hosts.yml still ours)', (d) => chownSync(d, foreign, foreign)],
  ['hosts.yml owned by another uid (directory still ours)', (d) => chownSync(join(d, 'hosts.yml'), foreign, foreign)],
];
if (uid === 0) cases.push(...ownerCases);
else console.log(`skip ${ownerCases.length} owner rows: chown needs root (uid ${uid})`);

let passed = 0;
const failures = [];
try {
  // Controls: these must pass today.
  {
    const exec = execFor(fixture());
    assert.equal((await m.githubEnable(exec, TOKEN, 'agent-test')).result, 'unchanged');
    assert.equal(configured(exec), false);
    console.log('ok   control: a healthy private profile with the same token is skipped'); passed++;
  }
  {
    const exec = execFor(fixture((d) => chmodSync(d, 0o755)));
    assert.equal((await m.githubEnable(exec, TOKEN, 'agent-test', { force: true })).result, 'applied');
    assert.equal(configured(exec), true);
    console.log('ok   control: Switch/Redeliver (force) sends configure over an unusable profile (the fake RPC writes no profile; repair itself is not exercised)'); passed++;
  }
  {
    const exec = execFor(fixture((d) => rmSync(join(d, 'config.yml'))));
    assert.equal((await m.githubEnable(exec, TOKEN, 'agent-test')).result, 'unchanged');
    console.log('ok   control: no config.yml is fine (the OpenClaw launcher does not read it), skip is correct'); passed++;
  }
  // The regression: an automatic delivery must not skip a profile OpenClaw will refuse.
  for (const [name, damage] of cases) {
    const exec = execFor(fixture(damage));
    const result = (await m.githubEnable(exec, TOKEN, 'agent-test')).result;
    if (result === 'applied' && configured(exec)) { console.log(`ok   unusable profile is re-delivered: ${name}`); passed++; }
    else { console.log(`FAIL automatic delivery skips a profile OpenClaw refuses: ${name} (result=${result})`); failures.push(name); }
  }

  // Lost configure answer: success is confirmed only when the NEW profile is also usable.
  for (const [name, damage, expectApplied] of [
    ['a usable new profile', null, true],
    ['a new profile with an open hosts.yml', (d) => chmodSync(join(d, 'hosts.yml'), 0o644), false],
  ]) {
    const OLD = 'ghp_' + 'a'.repeat(32);
    const caseRoot = join(root, 'confirm-' + n++);
    const base = join(caseRoot, 'agents');
    for (const [id, tok] of [[OLD, 'ghp_FAKE_previous_token'], [PROFILE, TOKEN]]) { // secret-ok: fixtures
      const d = join(base, 'agenthash', id);
      mkdirSync(d, { recursive: true }); chmodSync(d, 0o700);
      writeFileSync(join(d, 'hosts.yml'), hosts().replace(TOKEN, tok), { mode: 0o600 });
    }
    if (damage) damage(join(base, 'agenthash', PROFILE));
    const exec = execFor(base);
    let reads = 0;
    const realRun = exec.run;
    exec.run = async (argv, ...rest) => {
      if (argv[0] === 'cat') {
        exec.calls.push(argv);
        const id = reads++ === 0 ? OLD : PROFILE; // before configure: OLD; afterwards OpenClaw switched
        return JSON.stringify({ agents: { entries: { main: { tools: { github: { profileId: id } } } } } });
      }
      return realRun(argv, ...rest);
    };
    exec.runWithInput = async (argv, input) => {
      exec.calls.push([...argv, input.includes('tools.github.configure') ? 'CONFIGURE' : 'RPC']);
      if (input.includes('tools.github.configure')) throw new Error('fixture: configure answer lost');
      return '';
    };
    let outcome;
    try { outcome = (await m.githubEnable(exec, TOKEN, 'agent-test')).result; } catch { outcome = 'error'; }
    const ok = expectApplied ? outcome === 'applied' : outcome === 'error';
    if (ok) { console.log(`ok   lost configure answer: ${name} -> ${outcome}`); passed++; }
    else { console.log(`FAIL lost configure answer: ${name} -> ${outcome}`); failures.push('confirm: ' + name); }
  }

  // Parity with OpenClaw's real launcher, when it is installed here (skipped otherwise, e.g. CI).
  const launcher = process.env.REV4A_OPENCLAW_LAUNCHER ?? '/usr/local/lib/node_modules/openclaw/dist/agents/github-exec-launcher.js';
  // The launcher runs only inside an OS-level sandbox, for it and every child: new user, network
  // and mount namespaces (no network device but loopback, an empty tmpfs over the real /root), an
  // empty environment with HOME in the fixture root, and Node's permission model allowing reads of
  // the fixture root and the OpenClaw package only, no writes, no child processes, no workers.
  // A probe proves all of it first; when the namespaces are not available, or any check fails, the
  // parity pass is skipped (the default inside a container without CAP_SYS_ADMIN).
  const ocRoot = join(launcher, '..', '..', '..');
  // The shell runs inside the new namespaces before Node starts: it hides the real HOME under an
  // empty read-only tmpfs and checks, at OS level, that HOME is empty and that the only network
  // interface of this network namespace (/proc/net/dev) is loopback. Any failure stops the exec.
  const osGate = 'h=$1; shift; mount -t tmpfs -o ro tmpfs "$h" && [ -z "$(ls -A "$h")" ]'
    + ' && [ "$(tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d " ")" = lo ]'
    // The shell adds PWD and the like: start Node with exactly HOME and PATH.
    + ' && exec /usr/bin/env -i HOME="$HOME" PATH="$PATH" "$@"';
  const sandbox = (args) => spawnSync('/usr/bin/unshare',
    ['--user', '--map-root-user', '--net', '--mount', '--fork', '/bin/sh', '-c', osGate, 'sh', realHome,
      process.execPath, '--permission', `--allow-fs-read=${root}`, `--allow-fs-read=${ocRoot}`, ...args],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root }, cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
  // A launcher outcome is read strictly: 'accepted' (exit 0, stdout exactly the token), 'refused'
  // (exit 1, no stdout, the launcher's own credential message on stderr) or 'error' (anything else:
  // a sandbox, loader or runtime failure, never taken as a refusal).
  const REFUSAL = 'GitHub Identity credential is unavailable or insecure';
  const launch = (dir, expected) => {
    const r = sandbox([launcher, dir, 'github.com']);
    if (r.status === 0 && r.stdout === expected) return 'accepted';
    if (r.status === 1 && r.stdout === '' && String(r.stderr).includes(REFUSAL)
      && String(r.stderr).includes('GitHub Identity stage: credential-read')) return 'refused';
    return 'error';
  };
  // Inside: a fixture is readable (the sandbox does not hide what it must check), everything else is
  // denied (outside reads, writes, child processes), the environment is HOME and PATH only.
  const marker = join(root, 'probe-marker');
  writeFileSync(marker, 'visible', { mode: 0o600 });
  const probe = `const fs=require('node:fs');const d=(f)=>{try{f();return false}catch(e){return e.code==='ERR_ACCESS_DENIED'}};
    const r=[fs.readFileSync(${JSON.stringify(marker)},'utf8')==='visible',d(()=>fs.readFileSync('/etc/hostname')),d(()=>fs.writeFileSync(${JSON.stringify(join(root, 'probe-write'))},'x')),
      d(()=>require('node:child_process').execFileSync('/bin/true')),process.env.HOME===${JSON.stringify(root)},Object.keys(process.env).sort().join(',')==='HOME,PATH',
      Object.keys(require('node:os').networkInterfaces()).every((n)=>n==='lo')];
    process.stdout.write(r.every(Boolean)?'isolated':'NOT '+JSON.stringify(r));`;
  let isolation = 'launcher not installed on this machine';
  if (!existsSync(launcher)) isolation = 'launcher not installed on this machine';
  else if (realHome === sep) isolation = 'HOME is / and cannot be hidden';
  else if (underHome(root) || underHome(ocRoot) || underHome(launcher)) isolation = 'fixture root or OpenClaw package under the real HOME';
  else {
    const r = sandbox(['-e', probe]);
    isolation = r.status === 0 ? r.stdout : `probe failed (status ${r.status ?? r.signal ?? r.error?.code})`;
  }
  // Positive control before any negative is read: the launcher must accept a healthy profile.
  let control = 'not run';
  if (isolation === 'isolated') {
    control = launch(join(fixture(), 'agenthash', PROFILE), TOKEN);
    if (control !== 'accepted') { console.log(`FAIL parity positive control: the launcher did not accept a healthy profile (${control})`); failures.push('parity: positive control'); }
  }
  if (isolation !== 'isolated') {
    console.log(`skip parity with the OpenClaw launcher: ${isolation}`);
  } else if (control !== 'accepted') {
    console.log('skip parity comparisons: without the positive control a refusal cannot be told from a broken sandbox');
  } else {
    console.log('ok   sandbox probe: OS gate passed (real HOME hidden, loopback only), fixture readable, outside reads, writes and child processes denied, env is HOME and PATH only'); passed++;
    console.log('ok   parity positive control: the launcher accepts a healthy profile in the sandbox'); passed++;
    const T = TOKEN;
    const corpus = [
      ['OpenClaw 2-space shape', `github.com:\n  user: bot\n  oauth_token: ${T}\n  users:\n    bot:\n      oauth_token: ${T}\n`],
      ['quoted numeric login', `github.com:\n  user: "123"\n  oauth_token: ${T}\n  users:\n    "123":\n      oauth_token: ${T}\n`],
      ['4-space with empty map', `github.com:\n    users:\n        bot: {}\n    oauth_token: ${T}\n    user: bot\n`],
      ['CRLF', `github.com:\r\n  oauth_token: ${T}\r\n`],
      ['double-quoted token', `github.com:\n  oauth_token: "${T}"\n`],
      ['single-quoted padded token', `github.com:\n  oauth_token: ' ${T} '\n`],
      ['comment line', `# note\ngithub.com:\n  oauth_token: ${T}\n`],
      ['trailing comment', `github.com:\n  oauth_token: ${T} # x\n`],
      ['document marker', `---\ngithub.com:\n  oauth_token: ${T}\n`],
      ['anchor and alias', `github.com: &a\n  oauth_token: ${T}\nother: *a\n`],
      ['flow mapping', `github.com: { oauth_token: ${T} }\n`],
      ['block scalar token', `github.com:\n  oauth_token: |\n    ${T}\n`],
      ['duplicate nested key', `github.com:\n  oauth_token: ${T}\n  oauth_token: ${T}\n`],
      ['quoted duplicate host', `github.com:\n  oauth_token: ${T}\n"github.com":\n  user: x\n`],
      ['boolean keys True/true', `true: a\nTrue: b\ngithub.com:\n  oauth_token: ${T}\n`],
      ['null token', `github.com:\n  oauth_token: null\n`],
      ['numeric token', `github.com:\n  oauth_token: 12345\n`],
      ['blank line inside', `github.com:\n\n  oauth_token: ${T}\n`],
      ['inconsistent indent', `github.com:\n  user: bot\n   oauth_token: ${T}\n`],
      ['key without space after colon', `github.com:\n  oauth_token:${T}\n`],
      ['empty host mapping', `github.com:\n`],
      ['other host only', `ghe.example.com:\n  oauth_token: ${T}\n`],
      ['trailing spaces', `github.com:\n  oauth_token: ${T}   \n`],
      ['token with escape', `github.com:\n  oauth_token: "${T}\\n"\n`],
      ['quoted __proto__ host', `"__proto__":\n  oauth_token: ${T}\n`],
      ['quoted constructor key', `github.com:\n  "constructor": x\n  oauth_token: ${T}\n`],
    ];
    let falseSkips = 0; let stricter = 0;
    for (const [name, text] of corpus) {
      const base = fixture((d) => writeFileSync(join(d, 'hosts.yml'), text, { mode: 0o600 }));
      const dir = join(base, 'agenthash', PROFILE);
      const outcome = launch(dir, T);
      if (outcome === 'error') { console.log(`FAIL parity infrastructure: ${name}`); failures.push('parity error: ' + name); continue; }
      const launcherOk = outcome === 'accepted';
      const rev4aSkips = (await m.githubEnable(execFor(base), TOKEN, 'agent-test')).result === 'unchanged';
      if (rev4aSkips && !launcherOk) { falseSkips++; console.log(`FAIL parity: Rev4a skips but OpenClaw refuses: ${name}`); failures.push('parity: ' + name); }
      else { if (!rev4aSkips && launcherOk) stricter++; passed++; console.log(`ok   parity: ${name} (OpenClaw ${launcherOk ? 'accepts' : 'refuses'}, Rev4a ${rev4aSkips ? 'skips' : 'delivers'})`); }
    }
    // The damage cases above, through the real launcher too.
    for (const [name, damage] of cases) {
      const base = fixture(damage);
      const outcome = launch(join(base, 'agenthash', PROFILE), TOKEN);
      if (outcome === 'refused') { console.log(`ok   parity: the OpenClaw launcher refuses ${name}`); passed++; }
      else { console.log(`FAIL parity: the OpenClaw launcher ${outcome === 'accepted' ? 'accepts' : 'errors on'} ${name}`); failures.push('parity damage: ' + name); }
    }
    console.log(`   parity: ${corpus.length} files, ${falseSkips} false skips, ${stricter} where Rev4a delivers although OpenClaw would accept (safe)`);
  }
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
