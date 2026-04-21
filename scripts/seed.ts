import Database from 'better-sqlite3';
import * as path from 'path';

const DB_PATH = process.env.DATABASE_URL || path.join('data', 'timeoff.db');

const EMPLOYEE_ID = process.argv[2] || 'emp-1';
const LOCATION_ID = process.argv[3] || 'loc-ES';
const LEAVE_TYPE = process.argv[4] || 'PTO';
const TIMEZONE = process.argv[5] || 'Europe/Madrid';

const db = new Database(DB_PATH);
const now = new Date().toISOString();

db.prepare(
  `INSERT OR REPLACE INTO dimension_projection
     (employeeId, locationId, leaveType, timezone, updatedAt)
   VALUES (?, ?, ?, ?, ?)`
).run(EMPLOYEE_ID, LOCATION_ID, LEAVE_TYPE, TIMEZONE, now);

db.prepare(
  `INSERT OR REPLACE INTO employee_ref
     (id, locationId, displayName, managerId, createdAt, updatedAt)
   VALUES (?, ?, ?, ?, ?, ?)`
).run(EMPLOYEE_ID, LOCATION_ID, EMPLOYEE_ID, 'manager-1', now, now);

console.log(`Seeded dimension: ${EMPLOYEE_ID} / ${LOCATION_ID} / ${LEAVE_TYPE} (${TIMEZONE})`);
db.close();
