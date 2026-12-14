/**
 * Skills being promoted or deleted (app/api/skills/promote and delete). Both await Docker between
 * their check and their last write, so without a claim one could land in the middle of the other:
 * a shared copy made of two versions, or a promotion reported done for a folder that is gone.
 * Skill names can be nested (`team/tool`), and a delete is recursive, so a claim on `team` also
 * conflicts with `team/tool` and the other way round.
 * In memory, on globalThis so every route bundle sees the same claims; after a restart nothing is
 * being promoted or deleted any more.
 */
type SkillClaimKind = 'promote' | 'delete';

const g = globalThis as typeof globalThis & { __rev4aSkillClaims?: Set<{ name: string; kind: SkillClaimKind }> };
const claims: Set<{ name: string; kind: SkillClaimKind }> = (g.__rev4aSkillClaims ??= new Set());

/** Whether two skill names touch the same folder: equal, or one inside the other. */
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

/** The 409 message when `skillName` (or a skill inside or around it) is being promoted or deleted, else null. */
export function skillPromotionBusy(skillName: string): string | null {
  for (const claim of claims) {
    if (!overlaps(claim.name, skillName)) continue;
    return claim.kind === 'promote'
      ? `"${claim.name}" is being promoted; try again when it has finished`
      : `"${claim.name}" is being deleted; try again when it has finished`;
  }
  return null;
}

/**
 * Claims `skillName` for a promotion or a delete, in the same turn as the check. Returns the release
 * function, or null when an overlapping claim is held (read the reason with {@link skillPromotionBusy}).
 */
export function claimSkill(skillName: string, kind: SkillClaimKind): (() => void) | null {
  if (skillPromotionBusy(skillName)) return null;
  const claim = { name: skillName, kind };
  claims.add(claim);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    claims.delete(claim);
  };
}

/** {@link claimSkill} for a promotion. */
export function claimSkillPromotion(skillName: string): (() => void) | null {
  return claimSkill(skillName, 'promote');
}
