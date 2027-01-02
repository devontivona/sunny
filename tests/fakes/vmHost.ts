import type { RunOptions, RunResult, Vm, VmHost, VmSpec } from '../../src/boxes/vm.js';

/** Sandboxes without virtual machines: a disk is a map of files, and a test says what commands do. */
export class FakeVmHost implements VmHost {
  readonly disks = new Map<string, Map<string, Buffer>>();
  readonly awake = new Set<string>();
  readonly log: string[] = [];
  broken: string | null = null;
  /** Answers a command; by default it succeeds and prints nothing. */
  onRun: (
    box: string,
    argv: readonly string[],
    opts: RunOptions,
  ) => Promise<RunResult> | RunResult = () => ({ code: 0, timedOut: false });
  /** Runs before a sandbox starts; for slow or failing starts. */
  onBoot: (spec: VmSpec) => Promise<void> | void = () => {};

  problem(): string | null {
    return this.broken;
  }

  running(): Promise<string[]> {
    return Promise.resolve([...this.awake]);
  }

  async boot(spec: VmSpec): Promise<Vm> {
    await this.onBoot(spec);
    if (!this.awake.has(spec.name)) this.log.push(`boot ${spec.name}`);
    if (!this.disks.has(spec.name)) this.disks.set(spec.name, new Map());
    this.awake.add(spec.name);
    return new FakeVm(this, spec.name);
  }

  stop(name: string): Promise<void> {
    if (this.awake.delete(name)) this.log.push(`stop ${name}`);
    return Promise.resolve();
  }

  destroy(name: string): Promise<void> {
    this.awake.delete(name);
    if (this.disks.delete(name)) this.log.push(`destroy ${name}`);
    return Promise.resolve();
  }
}

class FakeVm implements Vm {
  constructor(
    private readonly host: FakeVmHost,
    private readonly name: string,
  ) {}

  alive(): Promise<boolean> {
    return Promise.resolve(this.host.awake.has(this.name));
  }

  async run(argv: readonly string[], opts: RunOptions): Promise<RunResult> {
    return this.host.onRun(this.name, argv, opts);
  }

  stat(path: string): ReturnType<Vm['stat']> {
    const disk = this.host.disks.get(this.name)!;
    const file = disk.get(path);
    if (file) return Promise.resolve({ kind: 'file', size: file.length });
    const isFolder = [...disk.keys()].some((p) => p.startsWith(`${path}/`));
    return Promise.resolve(isFolder ? { kind: 'directory', size: 0 } : null);
  }

  readFile(path: string, maxBytes: number): Promise<Buffer> {
    const file = this.host.disks.get(this.name)?.get(path);
    if (!file || file.length > maxBytes) return Promise.reject(new Error('cannot read'));
    return Promise.resolve(file);
  }

  writeFile(path: string, data: string | Buffer): Promise<void> {
    this.host.disks.get(this.name)!.set(path, Buffer.from(data));
    return Promise.resolve();
  }
}
