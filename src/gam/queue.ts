import { GAM_FORECAST_RPS, GAM_RPS, GAM_TEST_NETWORK_RPS, REPORT_JOBS_PER_HOUR_BUDGET } from "../config.js";
import { log } from "../log.js";

/**
 * Serializing rate-limit queue.
 * One concurrent request per queue, minimum spacing derived from rps,
 * transparent retry on transient failures (429/5xx/timeouts).
 *
 * Three instances: production, forecast (separate GAM quota), test network
 * (own network code = own quota, not 360 → 2 rps).
 */

// Transient-failure classification. Status codes are only trusted when they
// appear as a status (start of a REST error detail, or "HTTP <code>") — a bare
// "429" inside an entity id must NOT trigger retries.
const RETRYABLE_KEYWORDS =
  /timed? ?out|ECONNRESET|ETIMEDOUT|fetch failed|RESOURCE_EXHAUSTED|EXCEEDED_QUOTA|UNAVAILABLE|DEADLINE_EXCEEDED/i;
const RETRYABLE_STATUS = /(^\s*|HTTP )(429|502|503|504)\b/;

function isRetryable(message: string): boolean {
  return RETRYABLE_KEYWORDS.test(message) || RETRYABLE_STATUS.test(message);
}

interface QueuedTask<T> {
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  attempts: number;
  label: string;
}

export class RequestQueue {
  private queue: QueuedTask<unknown>[] = [];
  private processing = false;
  private lastRequestAt = 0;

  constructor(
    private readonly name: string,
    private readonly minSpacingMs: number,
    private readonly maxRetries = 3,
  ) {}

  add<T>(run: () => Promise<T>, label = "request"): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        run: run as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        attempts: 0,
        label,
      });
      void this.process();
    });
  }

  get length(): number {
    return this.queue.length;
  }

  private async process(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift();
        if (!task) break;
        const wait = this.lastRequestAt + this.minSpacingMs - Date.now();
        if (wait > 0) await sleep(wait);
        this.lastRequestAt = Date.now();
        try {
          const result = await task.run();
          task.resolve(result);
        } catch (error) {
          task.attempts += 1;
          const message = error instanceof Error ? error.message : String(error);
          if (task.attempts <= this.maxRetries && isRetryable(message)) {
            const backoff = Math.min(1000 * 2 ** (task.attempts - 1), 30_000);
            log.warn(
              `queue:${this.name}`,
              `retry ${task.attempts}/${this.maxRetries} for ${task.label} in ${backoff}ms`,
              message.slice(0, 200),
            );
            await sleep(backoff);
            // retry at the FRONT so ordering guarantees hold
            this.queue.unshift(task);
          } else {
            task.reject(error);
          }
        }
      }
    } finally {
      this.processing = false;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const spacing = (rps: number) => Math.ceil(1000 / rps);

/** Production-network calls (REST + SOAP, everything except forecasts). */
export const gamQueue = new RequestQueue("gam", spacing(GAM_RPS));
/** ForecastService calls — separate GAM quota. */
export const forecastQueue = new RequestQueue("forecast", spacing(GAM_FORECAST_RPS));
/** Test-network calls — own network code, own quota, not 360. */
export const testNetworkQueue = new RequestQueue("test-network", spacing(GAM_TEST_NETWORK_RPS));

/** Report-job budget guard: ~250 new report jobs/hour/user shared UI+API. */
const reportJobTimestamps: number[] = [];

export function recordReportJob(): { jobsInLastHour: number; warn: boolean } {
  const now = Date.now();
  reportJobTimestamps.push(now);
  const cutoff = now - 60 * 60 * 1000;
  while (reportJobTimestamps.length > 0 && (reportJobTimestamps[0] ?? Infinity) < cutoff) {
    reportJobTimestamps.shift();
  }
  const jobsInLastHour = reportJobTimestamps.length;
  const warn = jobsInLastHour >= REPORT_JOBS_PER_HOUR_BUDGET;
  if (warn) {
    log.warn(
      "report-budget",
      `${jobsInLastHour} report jobs in the last hour (budget ${REPORT_JOBS_PER_HOUR_BUDGET}; GAM caps ~250/hr/user shared with the UI)`,
    );
  }
  return { jobsInLastHour, warn };
}
