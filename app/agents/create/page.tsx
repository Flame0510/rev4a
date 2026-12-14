import * as fs from 'fs';
import * as path from 'path';
import { DB_FILE, AGENTS_TOKEN_FILE, templatesDir } from '@/lib/rev4a-paths';
import { getAgentDisplayNames } from '@/lib/agent-names';
import { dockerRead } from '@/lib/docker-cli';
import { REV4A_PORT } from '@/lib/agent-ports';
import { getUsedHostPorts, PortAllocationPausedError } from '@/lib/agent-ports-server';
import { loadOfferedModels } from '@/lib/model-catalogue';
import { readAgentDefaults } from '@/lib/agent-defaults';
import { listLocalAgentImages, newestLocalSupportedVersion } from '@/lib/agent-images';
import { Page, PageHeader } from '../../components/ui';
import CreatePageClient from './PageClient';
import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Create agent' };

export const dynamic = 'force-dynamic';

interface TemplateInfo {
  id: string;
  files: string[];
}

interface ModelInfo {
  id: string;
  name: string;
  provider: string;
}

async function getTemplates(): Promise<TemplateInfo[]> {
  const dir = templatesDir(process.cwd());
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && e.name !== 'base-image')
      .map((e) => ({
        id: e.name,
        files: fs.readdirSync(path.join(dir, e.name)),
      }));
  } catch {
    return [];
  }
}

async function getModels(): Promise<ModelInfo[]> {
  // Through the shared definition, not a raw file read. Reading the bundle
  // directly skipped model-overrides.json, so a model the operator had switched
  // off on the Gateway page was still offered here — and one they had switched
  // on was missing. On the production host that was 58 models listed against 62
  // correct: two offered that should not be, six absent that should be.
  return loadOfferedModels().map((m) => ({ id: m.id, name: m.name, provider: m.provider }));
}

/** Docker can be slow or down: after 5 s this read gives up with `fallback` (names and version advice; the port list has its own handling). */
async function within5s<T>(read: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), 5000); }),
    ]);
  } catch { return fallback; }
  finally { if (timer) clearTimeout(timer); }
}

/** Names already taken, so the form can refuse a duplicate. Two agents may share a name: their ids differ. */
async function getUsedNames(): Promise<string[]> {
  const raw = await dockerRead(['ps', '-a', '--filter', 'label=AGENT_ID', '--format', '{{.Names}}'], { timeoutMs: 5000 });
  // A stopped agent still owns its display name, and `docker inspect` reads it too.
  return [...(await getAgentDisplayNames(raw.split('\n'), { fresh: true })).values()];
}

async function getUsedPorts(): Promise<number[]> {
  // One source for port occupancy (lib/agent-ports-server.ts): it reads every
  // container's bindings, so the block of a stopped agent is offered to nobody.
  const ports = await getUsedHostPorts();
  ports.add(REV4A_PORT);
  return [...ports];
}

async function getCreateTargetVersion(): Promise<string | null> {
  return newestLocalSupportedVersion(await listLocalAgentImages());
}

export default async function CreateAgentPage() {

  const [templates, models, usedNames, usedPorts, openclawVersion] = await Promise.all([
    getTemplates(),
    getModels(),
    within5s(getUsedNames(), []),
    getUsedPorts().catch((error: unknown) => {
      if (!(error instanceof PortAllocationPausedError)) throw error;
      return error.message;
    }),
    within5s(getCreateTargetVersion(), null),
  ]);
  if (typeof usedPorts === 'string') {
    return <Page>
      <PageHeader title="Create agent" />
      <p role="alert">{usedPorts}</p>
    </Page>;
  }

  return (
    <CreatePageClient
      templates={templates}
      models={models}
      usedNames={usedNames}
      usedPorts={usedPorts}
      defaultMemoryLimitMb={readAgentDefaults().memoryLimitMb}
      openclawVersion={openclawVersion}
    />
  );
}
