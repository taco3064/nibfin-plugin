/*
 * Storage and namespace fakes the job tests share: a storage that pages its listings and keeps an
 * alarm, a job storage that takes one key, and a Durable Object namespace in memory.
 */
import { MemoryStorage } from './settings/fake.ts';

export class PagedStorage extends MemoryStorage {
  alarm: number | null = null;

  override async list<T>({ prefix, startAfter, limit }: { prefix: string; startAfter?: string; limit?: number }) {
    const found = [...(await super.list<T>({ prefix }))]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .filter(([key]) => startAfter === undefined || key > startAfter);
    return new Map(found.slice(0, limit));
  }

  async getAlarm() {
    return this.alarm;
  }

  async setAlarm(time: number) {
    this.alarm = time;
  }
}

/** The job storage takes one key where the others take a list. */
export class JobMemory extends PagedStorage {
  override async get<T>(key: unknown): Promise<T & Map<string, T>> {
    const value = this.data.get(key as string);
    return (value === undefined ? undefined : structuredClone(value)) as T & Map<string, T>;
  }

  override async deleteAll() {
    this.data.clear();
    this.alarm = null;
  }
}

export class Namespace<S extends PagedStorage> {
  storages = new Map<string, S>();
  commands: string[] = [];
  failing = new Set<string>();
  before: (name: string, command: string) => Promise<void> = async () => {};

  private readonly create: () => S;
  private readonly serve: (storage: S, request: Request) => Promise<Response>;

  constructor(create: () => S, serve: (storage: S, request: Request) => Promise<Response>) {
    this.create = create;
    this.serve = serve;
  }

  storage(name: string): S {
    let storage = this.storages.get(name);
    if (!storage) this.storages.set(name, storage = this.create());
    return storage;
  }

  idFromName(name: string) {
    return { name };
  }

  get(id: object) {
    const { name } = id as { name: string };
    return {
      fetch: async (request: Request) => {
        const { command = 'start' } = await request.clone().json() as { command?: string };
        await this.before(name, command);
        this.commands.push(command);
        if (this.failing.has(command)) return new Response('failed', { status: 500 });
        return this.serve(this.storage(name), request);
      },
    };
  }
}
