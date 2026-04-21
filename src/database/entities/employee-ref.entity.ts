import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('employee_ref')
export class EmployeeRef {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  locationId: string;

  @Column('text')
  displayName: string;

  @Column('text', { nullable: true })
  managerId: string | null;

  @Column('text')
  createdAt: string;

  @Column('text')
  updatedAt: string;
}
