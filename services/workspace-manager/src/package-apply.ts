import type { PackageImages } from './packages.ts';

export type PackageContainerRole = 'shell' | 'agent';
export type PackageApplyOperations<Container = any> = {
  previousImages: PackageImages;
  inspect(role: PackageContainerRole): Promise<Container | null>;
  verify(role: PackageContainerRole, container: Container): void | Promise<void>;
  persistIntent(previousImages: PackageImages, nextImages: PackageImages): void | Promise<void>;
  create(role: PackageContainerRole, image: string): void | Promise<void>;
  remove(role: PackageContainerRole, container: Container): void | Promise<void>;
  probe(role: PackageContainerRole): void | Promise<void>;
  stop(role: PackageContainerRole, container: Container): void | Promise<void>;
  clearIntent(success: boolean): void | Promise<void>;
  closeAgent(): void | Promise<void>;
};

const roles: PackageContainerRole[] = ['shell', 'agent'];

async function inspectPair<C>(ops: PackageApplyOperations<C>): Promise<Record<PackageContainerRole, C | null>> {
  const [shell, agent] = await Promise.all([ops.inspect('shell'), ops.inspect('agent')]);
  return { shell, agent };
}

async function verifyPair<C>(ops: PackageApplyOperations<C>, pair: Record<PackageContainerRole, C | null>): Promise<void> {
  // Validate all present containers before any caller is allowed to remove one.
  for (const role of roles) if (pair[role]) await ops.verify(role, pair[role]!);
}

function isRunning(container: any): boolean {
  return container?.State?.Running === true;
}

/** Replace both package images as one journaled operation, restoring the prior pair on failure. */
export async function replacePackageContainers<C>(images: PackageImages, ops: PackageApplyOperations<C>): Promise<void> {
  const original = await inspectPair(ops);
  await verifyPair(ops, original);
  if (roles.some(role => isRunning(original[role]))) throw new Error('Workspace containers must be stopped before applying package images');

  await ops.persistIntent(ops.previousImages, images);
  try {
    await ops.closeAgent();
    for (const role of roles) if (original[role]) await ops.remove(role, original[role]!);
    for (const role of roles) await ops.create(role, images[role]);
    await verifyPair(ops, await inspectPair(ops));
    for (const role of roles) await ops.probe(role);
    await ops.clearIntent(true);
  } catch (failure) {
    try {
      await rollback(ops);
    } catch (rollbackFailure) {
      throw new AggregateError([failure, rollbackFailure], 'Package image replacement failed and rollback remains pending');
    }
    throw failure;
  }
}

async function rollback<C>(ops: PackageApplyOperations<C>): Promise<void> {
  await ops.closeAgent();
  let current = await inspectPair(ops);
  await verifyPair(ops, current);
  for (const role of roles) if (current[role] && isRunning(current[role])) await ops.stop(role, current[role]!);

  // Re-inspect after stops and verify the complete pair again immediately before removal.
  current = await inspectPair(ops);
  await verifyPair(ops, current);
  for (const role of roles) if (current[role] && isRunning(current[role])) throw new Error('Workspace container did not stop for package rollback');
  for (const role of roles) if (current[role]) await ops.remove(role, current[role]!);
  for (const role of roles) await ops.create(role, ops.previousImages[role]);
  for (const role of roles) await ops.probe(role);
  await ops.clearIntent(false);
}
