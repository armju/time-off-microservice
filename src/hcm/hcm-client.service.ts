import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface HcmBalanceRecord {
  employeeId: string;
  locationId: string;
  leaveType: string;
  balance: number;
  clock: number;
}

export interface HcmBatchResponse {
  snapshotClock: number;
  records: HcmBalanceRecord[];
}

export class HcmPermanentError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export class HcmRetryableError extends Error {
  constructor(message: string) {
    super(message);
  }
}

@Injectable()
export class HcmClientService {
  private readonly logger = new Logger(HcmClientService.name);
  private readonly baseUrl: string;
  private readonly authToken: string;

  constructor(private readonly config: ConfigService) {
    this.baseUrl = config.get<string>('HCM_BASE_URL', 'http://localhost:3001');
    this.authToken = config.get<string>('HCM_AUTH_TOKEN', 'dummy');
  }

  async getBalance(employeeId: string, locationId: string, leaveType: string): Promise<{ balance: number; clock: number }> {
    const res = await this.fetch(`/balance?employeeId=${employeeId}&locationId=${locationId}&leaveType=${leaveType}`);
    return res as { balance: number; clock: number };
  }

  async deduct(employeeId: string, locationId: string, leaveType: string, days: number, idempotencyKey: string): Promise<{ balance: number; clock: number }> {
    const res = await this.fetch('/balance/deduct', {
      method: 'POST',
      body: JSON.stringify({ employeeId, locationId, leaveType, days, idempotencyKey }),
    });
    return res as { balance: number; clock: number };
  }

  async credit(employeeId: string, locationId: string, leaveType: string, days: number, idempotencyKey: string): Promise<{ balance: number; clock: number }> {
    const res = await this.fetch('/balance/credit', {
      method: 'POST',
      body: JSON.stringify({ employeeId, locationId, leaveType, days, idempotencyKey }),
    });
    return res as { balance: number; clock: number };
  }

  async fetchBatch(): Promise<HcmBatchResponse> {
    const res = await this.fetch('/batch');
    return res as HcmBatchResponse;
  }

  private async fetch(path: string, options?: RequestInit): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const response = await globalThis.fetch(url, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.authToken}`,
          ...(options?.headers as Record<string, string> ?? {}),
        },
        signal: ctrl.signal,
      });

      if (response.status === 409) {
        // Idempotency duplicate — treat as the original response
        return response.json();
      }

      if (response.status >= 400 && response.status < 500) {
        const body = await response.text();
        throw new HcmPermanentError(response.status, `HCM permanent error ${response.status}: ${body}`);
      }

      if (!response.ok) {
        const body = await response.text();
        throw new HcmRetryableError(`HCM retryable error ${response.status}: ${body}`);
      }

      return response.json();
    } catch (err: unknown) {
      if (err instanceof HcmPermanentError || err instanceof HcmRetryableError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new HcmRetryableError('HCM request timed out');
      }
      throw new HcmRetryableError(`HCM network error: ${String(err)}`);
    } finally {
      clearTimeout(timeout);
    }
  }
}
