import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const modulePath = require.resolve('../lib/domain-startup-check.js');
const domainEnv = { REV4A_DOMAIN: 'rev4a.example.com', REV4A_LISTEN: 'local' };

function fixture({ listen, body, missing } = {}) {
  delete require.cache[modulePath];
  const { checkDomainAtStartup } = require(modulePath);
  const requests = [];
  const warnings = [];
  const main = '/etc/caddy/Caddyfile';
  const options = {
    dataDir: '/var/lib/rev4a',
    env: domainEnv,
    log: { warn: message => warnings.push(message) },
    io: {
      async lstat(file) {
        assert.equal(file, main);
        if (missing) throw Object.assign(new Error('File missing'), { code: 'ENOENT' });
        return { isFile: () => true, mode: 0o644 };
      },
      async readFile(file) {
        assert.equal(file, main);
        return 'Fixture Caddyfile';
      },
    },
    async run(program, args, { timeout }) {
      assert.equal(program, 'caddy');
      assert.deepEqual(args, ['adapt', '--config', main, '--adapter', 'caddyfile']);
      assert.equal(timeout, 2000);
      return JSON.stringify({ admin: { listen } });
    },
    httpGet(requestOptions, onResponse) {
      requests.push(requestOptions);
      const request = new EventEmitter();
      queueMicrotask(() => {
        if (body === undefined) request.emit('error', new Error('connection refused'));
        else onResponse(Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 200 }));
      });
      return request;
    },
  };
  return { checkDomainAtStartup, options, requests, warnings };
}

test('startup checks the adapted address and warns once per process when Caddy is unavailable', async () => {
  const { checkDomainAtStartup, options, requests, warnings } = fixture({ listen: '127.0.0.1:2020' });
  await Promise.all([checkDomainAtStartup(options), checkDomainAtStartup(options)]);
  await checkDomainAtStartup(options);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/config/admin');
  assert.equal(requests[0].port, 2020);
  assert.ok(requests[0].signal instanceof AbortSignal);
  assert.deepEqual(warnings, [
    '[domain] Domain mode is set but no Caddy answers on 127.0.0.1:2020; the dashboard listens only on this host. '
      + 'Start Caddy (sudo systemctl enable --now caddy), or remove REV4A_DOMAIN, REV4A_LISTEN and REV4A_AGENT_PORTS_LISTEN from /var/lib/rev4a/.env and restart Rev4a to go back to Direct access.',
  ]);
});

test('startup skips the check unless Domain mode is set and the dashboard listens locally', async () => {
  const { checkDomainAtStartup, options, requests, warnings } = fixture();
  for (const env of [{}, { ...domainEnv, REV4A_DOMAIN: ' ' }, { ...domainEnv, REV4A_LISTEN: 'all' },
    { ...domainEnv, REV4A_LISTEN: '127.0.0.1' }]) {
    await checkDomainAtStartup({ ...options, env });
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(warnings, []);
});

test('startup uses CADDY_ADMIN without a main file and only accepts a Caddy JSON response', async () => {
  for (const body of ['null', 'service is up']) {
    const { checkDomainAtStartup, options, requests, warnings } = fixture({ missing: true, body });
    await checkDomainAtStartup({ ...options, env: { ...domainEnv, CADDY_ADMIN: 'localhost:2022' },
      run: () => assert.fail('There is no Caddyfile to adapt'),
    });
    assert.equal(requests[0].port, 2022);
    assert.equal(warnings.length, body === 'null' ? 0 : 1);
  }
});

test('startup falls back to the default address if the Caddyfile cannot be adapted and never throws', async () => {
  const { checkDomainAtStartup, options, requests, warnings } = fixture();
  await checkDomainAtStartup({
    ...options,
    run: async () => { throw new Error('Caddyfile could not be adapted'); },
    log: { warn(message) {
      warnings.push(message);
      throw new Error('Logger unavailable');
    } },
  });
  assert.equal(requests[0].port, 2019);
  assert.equal(warnings.length, 1);
});

test('startup checks the fallback address without creating a temporary file for older Caddy', async () => {
  const { checkDomainAtStartup, options, requests, warnings } = fixture({ body: 'null' });
  const fallback = 'localhost:2022';
  const adaptations = [];
  let temporaryWrites = 0;
  await checkDomainAtStartup({
    ...options,
    env: { ...domainEnv, CADDY_ADMIN: fallback },
    io: {
      ...options.io,
      async lstat(file) {
        if (file === '/etc/caddy/rev4a.caddy') throw Object.assign(new Error('File missing'), { code: 'ENOENT' });
        return options.io.lstat(file);
      },
      async readFile() { return '{\n\tadmin 127.0.0.1:2020\n}\nimport rev4a.caddy\n'; },
      async open() { temporaryWrites++; },
    },
    async run(_program, args) {
      adaptations.push(args[2]);
      if (args[2] === '-') throw new Error('reading input file: open -: no such file or directory');
      throw new Error('File to import not found');
    },
  });
  assert.deepEqual(adaptations, ['/etc/caddy/Caddyfile', '-']);
  assert.equal(temporaryWrites, 0);
  assert.deepEqual(requests.map(request => request.port), [2022]);
  assert.deepEqual(warnings, []);
});
