// Read the values saved in openclaw.json without starting the OpenClaw CLI.
// Both image callers accept REV4A_OPENCLAW_CONFIG_READER as a module path for tests.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

function openClawJson5() {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.resolve(dir, 'openclaw');
    let executable;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      executable = fs.realpathSync(candidate);
      if (!fs.statSync(executable).isFile()) continue;
    } catch {
      continue;
    }
    return createRequire(path.join(path.dirname(executable), 'package.json'))('json5');
  }
  throw new Error('OpenClaw executable unavailable');
}

function readOpenClawConfig(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Could not open OpenClaw config');
  }

  let text;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('OpenClaw config is not a regular file');
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }

  let config;
  try {
    config = JSON.parse(text);
  } catch {
    try {
      config = openClawJson5().parse(text);
    } catch {
      // Parser errors can include the config text.
      throw new Error('Could not parse OpenClaw config as JSON or JSON5');
    }
  }
  if (config === null || typeof config !== 'object' || Object.getPrototypeOf(config) !== Object.prototype) {
    throw new Error('OpenClaw config must be a plain object');
  }
  return config;
}

module.exports = { readOpenClawConfig };
