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
  '/': flow,
  '/agents': legacy,
  '/agents/create': flow,
  '/config': flow,
  '/containers': flow,
  '/containers/terminal/[id]': legacy,
  '/costs': flow,
  '/credentials': flow,
  '/crons': legacy,
  '/gateway': flow,
  '/lineage': legacy,
  '/login': bare,
  '/memory': legacy,
  '/plugins': legacy,
  '/remote-access': flow,
  '/setup': bare,
  '/skills': legacy,
  '/subscriptions': flow,
  '/system': flow,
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
