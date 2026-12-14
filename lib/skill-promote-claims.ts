/**
 * Skills being promoted (app/api/skills/promote). A promotion awaits Docker between the files it
 * copies, so without a claim a delete or a save of the same skill could land in the middle and leave
 * a shared copy made of two versions, or a promotion reported done for a folder that is gone.
 * In memory, on globalThis so every route bundle sees the same set; after a restart nothing is
 * being promoted any more.
 */
const g = globalThis as typeof globalThis & { __rev4aPromotingSkills?: Set<string> };
const promoting: Set<string> = (g.__rev4aPromotingSkills ??= new Set<string>());

/** Claims `skillName` for a promotion. Returns the release function, or null when it is already claimed. */
export function claimSkillPromotion(skillName: string): (() => void) | null {
  if (promoting.has(skillName)) return null;
  promoting.add(skillName);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    promoting.delete(skillName);
  };
}

/** The 409 message when `skillName` is being promoted, else null. */
export function skillPromotionBusy(skillName: string): string | null {
  return promoting.has(skillName) ? `"${skillName}" is being promoted; try again when it has finished` : null;
}
