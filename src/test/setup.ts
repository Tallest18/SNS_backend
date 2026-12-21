import { afterAll, beforeEach } from 'vitest';
import { clearRecordedJobs } from '../jobs/queue.js';
import { prisma } from '../lib/prisma.js';
import { resetDatabase } from './db.js';

beforeEach(async () => {
  await resetDatabase();
  clearRecordedJobs();
});

afterAll(async () => {
  await prisma.$disconnect();
});
