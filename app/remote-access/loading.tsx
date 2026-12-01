import { CardRowSkeleton } from '../components/Skeleton';
import { Page, PageHeader } from '../components/ui';

export default function RemoteAccessLoading() {
  return (
    <Page maxWidth={900}>
      <PageHeader title="Remote access" description="Choose how you reach Rev4a and its agents." />
      <div aria-busy="true">
        <CardRowSkeleton count={3} />
      </div>
    </Page>
  );
}
