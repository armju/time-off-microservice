import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('dimension_projection')
export class DimensionProjection {
  @PrimaryColumn('text')
  employeeId: string;

  @PrimaryColumn('text')
  locationId: string;

  @PrimaryColumn('text')
  leaveType: string;

  @Column('text')
  timezone: string;

  @Column('text')
  updatedAt: string;
}
