import { PgBoss } from 'pg-boss';
import { createLogger, type Logger } from '../logger.js';

/** Supported background job queue names. */
export type JobName = 'salla.event' | 'meta.event' | 'handoff.notify' | 'action.run' | 'cod.sweep';

/** Minimal job payloads. Encrypted event payloads remain in Postgres. */
export type JobData =
  | { eventId: number }
  | { handoffId: number; storeId: number }
  | { actionRequestId: string; storeId: number }
  | Record<string, never>;

/** Async worker callback invoked when a queued job is dequeued. */
export type JobHandler = (name: JobName, data: JobData) => Promise<void>;

/** Queue abstraction implemented by {@link PgBossQueue} and {@link InlineQueue}. */
export interface Queue {
  /** Enqueues a job referencing a persisted webhook event ID. */
  send(name: JobName, data: JobData): Promise<void>;
}

/**
 * Synchronous in-process queue used by unit and E2E tests to run job handlers immediately.
 */
export class InlineQueue implements Queue {
  constructor(private handler?: JobHandler) {}

  /** Registers or replaces the inline job handler. */
  setHandler(handler: JobHandler): void {
    this.handler = handler;
  }

  /** @inheritdoc */
  async send(name: JobName, data: JobData): Promise<void> {
    if (this.handler) {
      await this.handler(name, data);
    }
  }
}

/** Canonical list of queues provisioned on worker/API startup. */
export const JOB_NAMES: readonly JobName[] = [
  'salla.event',
  'meta.event',
  'handoff.notify',
  'action.run',
  'cod.sweep',
];

/**
 * PostgreSQL-backed durable job queue powered by `pg-boss` with exponential backoff retries.
 */
export class PgBossQueue implements Queue {
  private constructor(
    private readonly boss: PgBoss,
    private readonly log: Logger,
  ) {}

  /**
   * Starts `pg-boss` and ensures all required queues exist.
   *
   * @param connectionString - PostgreSQL connection URI.
   * @param log - Optional Pino logger instance.
   * @returns Started {@link PgBossQueue} instance.
   */
  static async start(
    connectionString: string,
    log: Logger = createLogger(),
  ): Promise<PgBossQueue> {
    try {
      const boss = new PgBoss(connectionString);
      await boss.start();
      for (const name of JOB_NAMES) {
        await boss.createQueue(name);
      }
      return new PgBossQueue(boss, log);
    } catch (err: unknown) {
      log.error(
        { errorName: err instanceof Error ? err.name : 'UnknownError' },
        'failed to start pg-boss queue',
      );
      throw err;
    }
  }

  /** @inheritdoc */
  async send(name: JobName, data: JobData): Promise<void> {
    try {
      // Security: only the internal event ID enters the queue; payloads stay encrypted in Postgres.
      await this.boss.send(name, data, {
        retryLimit: 5,
        retryDelay: 10,
        retryBackoff: true,
      });
    } catch (err: unknown) {
      this.log.error(
        {
          queue: name,
          ...data, // IDs only: see JobData.
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'failed to enqueue job',
      );
      throw err;
    }
  }

  /**
   * Subscribes `handler` to all registered job queues.
   *
   * @param handler - Worker function processing each dequeued job.
   */
  async work(handler: JobHandler): Promise<void> {
    try {
      for (const name of JOB_NAMES) {
        await this.boss.work<JobData>(name, async (jobs): Promise<void> => {
          for (const job of jobs) {
            await handler(name, job.data);
          }
        });
      }
    } catch (err: unknown) {
      this.log.error(
        { errorName: err instanceof Error ? err.name : 'UnknownError' },
        'failed to register queue workers',
      );
      throw err;
    }
  }

  /** Starts the every-minute COD reminder/timeout job. Safe to call from several workers. */
  async scheduleCodSweep(): Promise<void> {
    // No retries: the next minute runs it again.
    await this.boss.schedule('cod.sweep', '* * * * *', {}, { retryLimit: 0 });
  }

  /** Gracefully stops the underlying `pg-boss` instance. */
  async stop(): Promise<void> {
    try {
      await this.boss.stop();
    } catch (err: unknown) {
      this.log.error(
        { errorName: err instanceof Error ? err.name : 'UnknownError' },
        'failed to stop pg-boss queue cleanly',
      );
      throw err;
    }
  }
}
