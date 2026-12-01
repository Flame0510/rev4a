import { CardRowSkeleton, Skeleton } from '../components/Skeleton';

export default function ContainersLoading() {
  return (
    <div className="containers-page" aria-busy="true">
      <Skeleton width={140} height={20} accent style={{ marginBottom: 20 }} />
      <CardRowSkeleton count={4} height={56} />
    </div>
  );
}
