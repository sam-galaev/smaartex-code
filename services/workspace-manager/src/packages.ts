import { randomUUID } from 'node:crypto';

export type PackageJobStatus = 'queued' | 'building' | 'pending_restart' | 'applied' | 'failed';
export type PackageImages = { shell: string; agent: string };
export type PackageManifest = Partial<Record<'shell' | 'agent', Record<string, string>>>;
export type PackageJobState = {
  workspaceId: string;
  status: PackageJobStatus;
  requestedPackages: string[];
  packages: string[];
  installedVersions?: PackageManifest;
  images?: PackageImages;
  baseImages?: PackageImages;
  appliedBaseImages?: PackageImages;
  previousImages?: PackageImages;
  appliedPackages?: string[];
  appliedImages?: PackageImages;
  appliedInstalledVersions?: PackageManifest;
  jobId: string;
  updatedAt: string;
  error?: string;
};

export interface PackageJobStore {
  load(workspaceId: string): Promise<PackageJobState | null>;
  save(workspaceId: string, state: PackageJobState): Promise<void>;
}

export interface PackageJobAdapter {
  /** Build from the supplied role images, preserving all packages in `packages`. */
  build(input: { workspaceId: string; jobId: string; packages: string[]; baseImages: PackageImages }): Promise<{ images: PackageImages; installedVersions: PackageManifest }>;
  /** Must stop then start the existing workspace containers with these images. */
  apply(input: { workspaceId: string; images: PackageImages }): Promise<void>;
}

export function validatePackageNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) throw new Error('Provide between 1 and 50 Debian package names');
  const names: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.length > 50 || !/^[a-z0-9][a-z0-9+.-]{1,49}$/.test(raw)) throw new Error('Invalid Debian package name');
    if (!names.includes(raw)) names.push(raw);
  }
  return names;
}

const now = () => new Date().toISOString();
const active = (s: PackageJobState | null) => !!s && (s.status === 'queued' || s.status === 'building' || s.status === 'pending_restart');

/** Durable per-workspace package installation state machine. Store writes should be atomic. */
export class PackageJobManager {
  private readonly locks = new Map<string, Promise<unknown>>();
  private buildQueue: Promise<void> = Promise.resolve();
  constructor(private readonly store: PackageJobStore, private readonly adapter: PackageJobAdapter) {}

  private async serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.locks.set(id, tail);
    await previous;
    try { return await fn(); }
    finally { release(); if (this.locks.get(id) === tail) this.locks.delete(id); }
  }

  async getState(workspaceId: string): Promise<PackageJobState | null> { return this.store.load(workspaceId); }

  async request(workspaceId: string, packagesInput: unknown, baseImages: PackageImages): Promise<PackageJobState> {
    const requestedPackages = validatePackageNames(packagesInput);
    return this.serial(workspaceId, async () => {
      const old = await this.store.load(workspaceId);
      if (active(old)) {
        const sameBases = old!.baseImages?.shell === baseImages.shell && old!.baseImages?.agent === baseImages.agent;
        if (sameBases && requestedPackages.every(name => old!.packages.includes(name))) return old!;
        throw new Error('A package job is already active for this workspace');
      }
      const appliedPackages = old?.status === 'applied' ? old.packages : old?.appliedPackages ?? [];
      const appliedImages = old?.status === 'applied' ? old.images : old?.appliedImages;
      const appliedBaseImages = old?.status === 'applied' ? old.baseImages : old?.appliedBaseImages;
      const appliedInstalledVersions = old?.status === 'applied' ? old.installedVersions : old?.appliedInstalledVersions;
      const packages = [...new Set([...appliedPackages, ...requestedPackages])].sort();
      const sameBases = old?.baseImages?.shell === baseImages.shell && old?.baseImages?.agent === baseImages.agent;
      if (old?.status === 'applied' && packages.length === old.packages.length && sameBases) return old;
      const state: PackageJobState = { workspaceId, status: 'queued', requestedPackages, packages, appliedPackages, ...(appliedImages ? { appliedImages } : {}), ...(appliedBaseImages ? { appliedBaseImages } : {}), ...(appliedInstalledVersions ? { appliedInstalledVersions } : {}), baseImages, previousImages: appliedImages ?? baseImages, jobId: randomUUID(), updatedAt: now() };
      await this.store.save(workspaceId, state);
      this.scheduleBuild(state);
      return state;
    });
  }

  private async run(initial: PackageJobState): Promise<void> {
    const state = await this.serial(initial.workspaceId, async () => {
      const current = await this.store.load(initial.workspaceId);
      if (!current || current.jobId !== initial.jobId || current.status !== 'queued') return null;
      const building = { ...current, status: 'building' as const, updatedAt: now() };
      await this.store.save(building.workspaceId, building);
      return building;
    });
    if (!state) return;
    try {
      const built = await this.adapter.build({ workspaceId: state.workspaceId, jobId: state.jobId, packages: state.packages, baseImages: state.baseImages! });
      await this.serial(state.workspaceId, async () => {
        const current = await this.store.load(state.workspaceId);
        if (current?.jobId === state.jobId && current.status === 'building') await this.store.save(state.workspaceId, { ...current, status: 'pending_restart', images: built.images, installedVersions: built.installedVersions, updatedAt: now() });
      });
    } catch (error: any) {
      await this.serial(state.workspaceId, async () => {
        const current = await this.store.load(state.workspaceId);
        const safeMessages: Record<string, string> = { repository: 'Could not refresh the Debian package repository', install: 'Requested package or dependency could not be installed', audit: 'Package database audit failed', timeout: 'Package build timed out', manifest: 'Package manifest was unavailable' };
        const safeError = safeMessages[error?.code] ?? 'Package installation failed; the active workspace images were preserved';
        if (current?.jobId === state.jobId && current.status === 'building') await this.store.save(state.workspaceId, { ...current, status: 'failed', error: safeError, updatedAt: now() });
      });
    }
  }

  private scheduleBuild(state: PackageJobState): void {
    this.buildQueue = this.buildQueue.catch(() => {}).then(() => this.run(state)).catch(() => {});
  }

  /** Apply only from the workspace Start path after it has stopped both role containers. */
  async applyPending(workspaceId: string): Promise<PackageJobState | null> {
    return this.serial(workspaceId, async () => {
      const state = await this.store.load(workspaceId);
      if (!state || state.status !== 'pending_restart' || !state.images) return state;
      try {
        await this.adapter.apply({ workspaceId, images: state.images });
        const applied = { ...state, status: 'applied' as const, appliedPackages: state.packages, appliedImages: state.images, appliedBaseImages: state.baseImages, appliedInstalledVersions: state.installedVersions, updatedAt: now() };
        delete applied.error;
        await this.store.save(workspaceId, applied);
        return applied;
      } catch {
        const pending = { ...state, error: 'Built package images are ready; restart could not be completed', updatedAt: now() };
        await this.store.save(workspaceId, pending);
        return pending;
      }
    });
  }

  /** Reconcile after restart. Interrupted builds are queued again; pending images await workspace Start. */
  async recover(workspaceIds: string[]): Promise<void> {
    for (const workspaceId of workspaceIds) await this.serial(workspaceId, async () => {
      const state = await this.store.load(workspaceId);
      if (!state) return;
      if (state.status === 'queued' || state.status === 'building') {
        const queued = { ...state, status: 'queued' as const, updatedAt: now() };
        await this.store.save(workspaceId, queued);
        this.scheduleBuild(queued);
      }
    });
  }
}
