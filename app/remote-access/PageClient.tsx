'use client';

import { Button, Page, PageHeader, Pill, Surface } from '../components/ui';
import { CurrentSetup } from './CurrentSetup';
import { DomainSection, useDomainAccess } from './DomainSection';
import { PresetPicker } from './PresetPicker';
import { ConfirmPresetModal } from './ConfirmPresetModal';
import { AgentsToRecreate } from './AgentsToRecreate';
import { useRemoteAccess } from './useRemoteAccess';

export default function RemoteAccessPageClient() {
  const data = useRemoteAccess();
  const domain = useDomainAccess();
  const managedDomain = domain.status?.enabled === true && domain.status.caddy.managedFile === 'ok';
  const busy = !(data.state || data.readError) || !(domain.status || domain.error) || domain.busy === 'check';
  return <Page maxWidth={900} busy={busy}>
    <PageHeader title="Remote access" description="Choose how you reach Rev4a and its agents." />
    {data.error && <Surface tone="danger" compact><p role="alert" className="ui-text-small">{data.error}</p></Surface>}
    {data.message && <Surface compact><p role="status" className="ui-text-small">{data.message}</p></Surface>}
    <CurrentSetup data={data} managedDomain={managedDomain} />
    {(data.restartNeeded || data.pending || data.restartFrom !== null) && <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <Pill tone="warning">Restart pending</Pill>
      <Button type="button" disabled={!!data.busy} loading={data.busy === 'restart'} onClick={data.restart}>{data.busy === 'restart' ? 'Restarting…' : 'Restart now'}</Button>
    </div>}
    <PresetPicker data={data} managedDomain={managedDomain} />
    <DomainSection data={domain} />
    <AgentsToRecreate data={data} />
    <ConfirmPresetModal data={data} managedDomain={domain.status?.enabled === true} />
  </Page>;
}
