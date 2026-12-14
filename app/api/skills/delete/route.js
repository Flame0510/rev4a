import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { dockerRead } from '@/lib/docker-cli';
import { dockerExec } from '@/lib/docker-exec';
import { describeAgent } from '@/lib/agent-names';
import { SHARED_SKILLS_DIR } from '@/lib/rev4a-paths';
import { isRev4aOwnedSkill } from '@/lib/rev4a-skills';
import { claimSkill, skillPromotionBusy } from '@/lib/skill-promote-claims';
import { CONTAINER_NAME_RE } from '@/lib/skill-files';


/**
 * DELETE /api/skills/delete
 *
 * Deletes a skill. Supports two modes:
 * - shared: removes from /docker/shared-skills/
 * - workspace/container: removes from container via docker exec rm -rf
 *
 * Body: { skillName, containerName? }
 */
export async function DELETE(request) {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;

  let release = null;
  try {
    const { skillName, containerName } = await request.json();

    // A string only: the regex below would accept an array, and the claims compare strings.
    if (!skillName || typeof skillName !== 'string') {
      return NextResponse.json(
        { error: 'skillName is required' },
        { status: 400 }
      );
    }

    // Sanitize: prevent path traversal
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\/[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(skillName)) {
      return NextResponse.json(
        { error: 'Invalid skill name format' },
        { status: 400 }
      );
    }

    if (containerName && (typeof containerName !== 'string' || !CONTAINER_NAME_RE.test(containerName))) {
      return NextResponse.json({ error: 'Invalid containerName' }, { status: 400 });
    }
    // A promotion of this skill reads the agent's copy and writes the shared one between awaits:
    // deleting either meanwhile would leave a half copy reported as promoted. The delete holds the
    // same claim until it ends, so a promotion cannot start between its checks and its `rm`.
    release = claimSkill(skillName, 'delete');
    if (!release) return NextResponse.json({ error: skillPromotionBusy(skillName) }, { status: 409 });
    if (containerName) {
      // Delete from agent container workspace
      const skillDir = `/root/.openclaw/workspace/skills/${skillName}`;

      // Verify container exists
      try {
        await dockerRead(['inspect', '--format', '{{.Id}}', containerName], { timeoutMs: 5000 });
      } catch {
        return NextResponse.json(
          { error: `Container ${containerName} not found` },
          { status: 404 }
        );
      }

      // Check if skill exists in container
      try {
        await dockerExec(containerName, ['test', '-d', skillDir], { timeoutMs: 5000, rejectOnHostTimeout: true });
      } catch {
        return NextResponse.json(
          { error: `Skill "${skillName}" not found in ${describeAgent(containerName)}` },
          { status: 404 }
        );
      }

      await dockerExec(containerName, ['rm', '-rf', skillDir], { timeoutMs: 10000, rejectOnHostTimeout: true });

      return NextResponse.json({
        ok: true,
        skillName,
        containerName,
        deleted: true,
        from: 'workspace',
      });
    }

    // Delete from shared skills directory
    if (isRev4aOwnedSkill(skillName)) {
      return NextResponse.json(
        { error: "Rev4a's own skills are managed by Rev4a and cannot be deleted" },
        { status: 403 }
      );
    }
    const skillDir = path.join(SHARED_SKILLS_DIR, skillName);

    if (!fs.existsSync(skillDir)) {
      return NextResponse.json(
        { error: `Skill "${skillName}" not found in shared skills` },
        { status: 404 }
      );
    }

    // Prevent deletion of non-shared paths (safety check)
    if (!skillDir.startsWith(SHARED_SKILLS_DIR)) {
      return NextResponse.json(
        { error: 'Invalid path' },
        { status: 400 }
      );
    }

    fs.rmSync(skillDir, { recursive: true, force: true });

    return NextResponse.json({
      ok: true,
      skillName,
      deleted: true,
      from: 'shared',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Internal error';
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    release?.();
  }
}
