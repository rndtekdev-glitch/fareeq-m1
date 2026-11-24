// Job queue. PgBossQueue in real runs; InlineQueue in tests (runs the handler straight away).
import { PgBoss } from 'pg-boss';

export type JobName = 'salla.event' | 'meta.event';
export interface JobData { eventId: number }
export type JobHandler = (name: JobName, data: JobData) => Promise<void>;

export interface Queue {
  send(name: JobName, data: JobData): Promise<void>;
}

export class InlineQueue implements Queue {
  constructor(private handler?: JobHandler) {}
  setHandler(h: JobHandler) { this.handler = h; }
  async send(name: JobName, data: JobData) { if (this.handler) await this.handler(name, data); }
}

export const JOB_NAMES: JobName[] = ['salla.event', 'meta.event'];

export class PgBossQueue implements Queue {
  private constructor(private readonly boss: PgBoss) {}
  static async start(connectionString: string): Promise<PgBossQueue> {
    const boss = new PgBoss(connectionString);
    await boss.start();
    for (const n of JOB_NAMES) await boss.createQueue(n);
    return new PgBossQueue(boss);
  }
  async send(name: JobName, data: JobData) {
    // Only the internal event id goes into the queue; the payload stays encrypted in webhook_events.
    await this.boss.send(name, data, { retryLimit: 5, retryDelay: 10, retryBackoff: true });
  }
  async work(handler: JobHandler) {
    for (const n of JOB_NAMES) {
      await this.boss.work<JobData>(n, async (jobs) => { for (const j of jobs) await handler(n, j.data); });
    }
  }
  stop() { return this.boss.stop(); }
}
