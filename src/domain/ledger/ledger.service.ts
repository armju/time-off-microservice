import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID as uuidv4 } from 'crypto';
import { BalanceLedgerEntry } from '../../database/entities/balance-ledger-entry.entity';
import { BalanceProjection } from '../../database/entities/balance-projection.entity';
import { HCM_ORIGIN_CAUSES, LedgerCause } from '../../common/enums';

export interface BalanceTuple {
  employeeId: string;
  locationId: string;
  leaveType: string;
}

export interface AppendLedgerParams extends BalanceTuple {
  deltaDays: number;
  cause: LedgerCause;
  causedById?: string;
  causedByType?: string;
  hcmClock?: number;
}

@Injectable()
export class LedgerService {
  constructor(
    @InjectRepository(BalanceLedgerEntry)
    private readonly ledgerRepo: Repository<BalanceLedgerEntry>,
    @InjectRepository(BalanceProjection)
    private readonly projectionRepo: Repository<BalanceProjection>,
  ) {}

  async appendEntry(params: AppendLedgerParams): Promise<BalanceLedgerEntry> {
    const entry = this.ledgerRepo.create({
      id: uuidv4(),
      employeeId: params.employeeId,
      locationId: params.locationId,
      leaveType: params.leaveType,
      deltaDays: params.deltaDays,
      cause: params.cause,
      causedById: params.causedById ?? null,
      causedByType: params.causedByType ?? null,
      hcmClock: params.hcmClock ?? null,
      createdAt: new Date().toISOString(),
    });
    await this.ledgerRepo.save(entry);
    await this.updateProjection(params, entry.id);
    return entry;
  }

  private async updateProjection(params: BalanceTuple & { deltaDays: number; cause: LedgerCause }, ledgerId: string): Promise<void> {
    let proj = await this.projectionRepo.findOne({
      where: {
        employeeId: params.employeeId,
        locationId: params.locationId,
        leaveType: params.leaveType,
      },
    });

    if (!proj) {
      proj = this.projectionRepo.create({
        employeeId: params.employeeId,
        locationId: params.locationId,
        leaveType: params.leaveType,
        hcmBaseDays: 0,
        reservedDays: 0,
        availableDays: 0,
        lastLedgerId: null,
        updatedAt: new Date().toISOString(),
      });
    }

    if (HCM_ORIGIN_CAUSES.includes(params.cause)) {
      proj.hcmBaseDays = round2(proj.hcmBaseDays + params.deltaDays);
    } else if (params.cause === LedgerCause.REQUEST_RESERVATION) {
      // negative delta — increase reserved
      proj.reservedDays = round2(proj.reservedDays + Math.abs(params.deltaDays));
    } else if (
      params.cause === LedgerCause.REQUEST_CONFIRMATION_RELEASE ||
      params.cause === LedgerCause.REQUEST_REJECTION_RELEASE
    ) {
      // release the reservation
      proj.reservedDays = round2(Math.max(0, proj.reservedDays - Math.abs(params.deltaDays)));
    } else if (params.cause === LedgerCause.REQUEST_CANCELLATION) {
      // positive delta credit — no reservation to release (already released on confirm)
      // hcm base stays; the credit goes back through HCM_REALTIME_SYNC on confirm
    }

    proj.availableDays = round2(proj.hcmBaseDays - proj.reservedDays);
    proj.lastLedgerId = ledgerId;
    proj.updatedAt = new Date().toISOString();
    await this.projectionRepo.save(proj);
  }

  async getProjection(tuple: BalanceTuple): Promise<BalanceProjection | null> {
    return this.projectionRepo.findOne({
      where: {
        employeeId: tuple.employeeId,
        locationId: tuple.locationId,
        leaveType: tuple.leaveType,
      },
    });
  }

  async getAllProjections(): Promise<BalanceProjection[]> {
    return this.projectionRepo.find();
  }

  /** Fold entire ledger for a tuple — used for verification and tests. */
  async foldLedger(tuple: BalanceTuple): Promise<{ hcmBase: number; reserved: number; available: number }> {
    const entries = await this.ledgerRepo.find({
      where: {
        employeeId: tuple.employeeId,
        locationId: tuple.locationId,
        leaveType: tuple.leaveType,
      },
      order: { createdAt: 'ASC' },
    });

    let hcmBase = 0;
    let reserved = 0;

    for (const e of entries) {
      if (HCM_ORIGIN_CAUSES.includes(e.cause)) {
        hcmBase = round2(hcmBase + e.deltaDays);
      } else if (e.cause === LedgerCause.REQUEST_RESERVATION) {
        reserved = round2(reserved + Math.abs(e.deltaDays));
      } else if (
        e.cause === LedgerCause.REQUEST_CONFIRMATION_RELEASE ||
        e.cause === LedgerCause.REQUEST_REJECTION_RELEASE
      ) {
        reserved = round2(Math.max(0, reserved - Math.abs(e.deltaDays)));
      }
    }

    return { hcmBase, reserved, available: round2(hcmBase - reserved) };
  }

  /** Last hcm_clock for a tuple among HCM-origin ledger entries. */
  async getLastHcmClock(tuple: BalanceTuple): Promise<number> {
    const entries = await this.ledgerRepo.find({
      where: {
        employeeId: tuple.employeeId,
        locationId: tuple.locationId,
        leaveType: tuple.leaveType,
      },
      order: { hcmClock: 'DESC' },
    });
    const hcmEntry = entries.find((e) => e.hcmClock !== null);
    return hcmEntry?.hcmClock ?? 0;
  }

  async getEntriesForTuple(tuple: BalanceTuple): Promise<BalanceLedgerEntry[]> {
    return this.ledgerRepo.find({
      where: {
        employeeId: tuple.employeeId,
        locationId: tuple.locationId,
        leaveType: tuple.leaveType,
      },
      order: { createdAt: 'ASC' },
    });
  }

  async getOpenReservationEntry(requestId: string): Promise<BalanceLedgerEntry | null> {
    return this.ledgerRepo.findOne({
      where: {
        causedById: requestId,
        cause: LedgerCause.REQUEST_RESERVATION,
      },
    });
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
