import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DimensionProjection } from '../../database/entities/dimension-projection.entity';

export interface DimensionKey {
  employeeId: string;
  locationId: string;
  leaveType: string;
}

@Injectable()
export class DimensionValidatorService {
  constructor(
    @InjectRepository(DimensionProjection)
    private readonly dimensionRepo: Repository<DimensionProjection>,
  ) {}

  async isValid(key: DimensionKey): Promise<boolean> {
    const dim = await this.dimensionRepo.findOne({
      where: {
        employeeId: key.employeeId,
        locationId: key.locationId,
        leaveType: key.leaveType,
      },
    });
    return dim !== null;
  }

  async getTimezone(key: DimensionKey): Promise<string> {
    const dim = await this.dimensionRepo.findOne({
      where: {
        employeeId: key.employeeId,
        locationId: key.locationId,
        leaveType: key.leaveType,
      },
    });
    return dim?.timezone ?? 'UTC';
  }

  async upsert(key: DimensionKey, timezone: string): Promise<void> {
    await this.dimensionRepo.save({
      employeeId: key.employeeId,
      locationId: key.locationId,
      leaveType: key.leaveType,
      timezone,
      updatedAt: new Date().toISOString(),
    });
  }
}
