'use strict';

/**
 * The warning `rev4a serve` prints when it runs as root on macOS.
 *
 * The VPS guide starts Rev4a with sudo, and people (and agents) copy it on a Mac. There it
 * goes wrong in two quiet ways: the data lands in root's home (`/var/root/.config/rev4a`),
 * not the user's, and Docker Desktop's socket lives in the user's home
 * (`~/.docker/run/docker.sock`), which root's Docker context does not point to — so
 * Docker is usually unreachable, unless the optional `/var/run/docker.sock` symlink was
 * enabled or root has its own DOCKER_HOST or context.
 *
 * A warning, not a refusal: an install that already runs as root on a Mac keeps starting.
 *
 * @param {{ platform: string, isRoot: boolean, sudoUser?: string | undefined, dataDir: string }} facts
 * @returns {string[]} the lines to log; empty when there is nothing to warn about
 */
function macosRootWarning({ platform, isRoot, sudoUser, dataDir }) {
  if (platform !== 'darwin' || !isRoot) return [];
  const who = sudoUser && sudoUser !== 'root' ? ` (started with sudo by ${sudoUser})` : '';
  return [
    `⚠ Running as root on macOS${who}. On a Mac, start Rev4a as your own user, without sudo.`,
    `  As root, the data goes to ${dataDir}, not your home folder, and Docker Desktop's socket`,
    '  (~/.docker/run/docker.sock in your home) is usually unreachable.',
    '  Stop this process (Ctrl+C) and run: rev4a serve',
  ];
}

module.exports = { macosRootWarning };
