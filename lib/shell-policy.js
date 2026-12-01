'use strict';

const flow = {
  layout: 'flow',
  chrome: 'dashboard',
  guarded: true,
  wizard: true,
  pulse: true,
};

const legacy = { ...flow, layout: 'legacy' };
const bare = {
  layout: 'legacy',
  chrome: 'none',
  guarded: false,
  wizard: false,
  pulse: false,
};

// Keys mirror the App Router page paths. The policy test checks coverage.
const shellPolicies = {
  '/': legacy,
  '/agents': legacy,
  '/agents/create': legacy,
  '/config': legacy,
  '/containers': flow,
  '/containers/terminal/[id]': legacy,
  '/costs': legacy,
  '/credentials': legacy,
  '/crons': legacy,
  '/gateway': legacy,
  '/lineage': legacy,
  '/login': bare,
  '/memory': legacy,
  '/plugins': legacy,
  '/remote-access': legacy,
  '/setup': bare,
  '/skills': legacy,
  '/subscriptions': legacy,
  '/system': legacy,
  '/wizard': bare,
  '/workspace': legacy,
};

function getShellPolicy(pathname) {
  if (Object.hasOwn(shellPolicies, pathname)) return shellPolicies[pathname];
  if (/^\/containers\/terminal\/[^/]+$/.test(pathname)) return shellPolicies['/containers/terminal/[id]'];
  return flow;
}

exports.getShellPolicy = getShellPolicy;
exports.shellPolicies = shellPolicies;
