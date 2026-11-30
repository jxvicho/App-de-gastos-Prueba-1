import { Queue } from "bullmq";
import { redisConnection } from "./redisConnection";

export const monthlyReportQueue = new Queue("monthly-report", { connection: redisConnection });

const JOB_NAME = "send-all-monthly-reports";
const JOB_ID = "monthly-report-repeatable";
const PATTERN = "0 8 1 * *"; // día 1 de cada mes, 8:00 a. m.
const TZ = "America/Lima";

async function removeStaleRepeatables(): Promise<void> {
  const mine = (await monthlyReportQueue.getRepeatableJobs()).filter((r) => r.name === JOB_NAME);
  const keep = mine.find((r) => r.pattern === PATTERN && r.tz === TZ && r.id === JOB_ID);
  for (const r of mine) {
    if (r === keep) continue;
    await monthlyReportQueue.removeRepeatableByKey(r.key);
    console.warn(`📆 Reporte mensual: se eliminó una programación repetida (${r.key}).`);
  }
}

export async function scheduleMonthlyReportRepeatable(): Promise<void> {
  await removeStaleRepeatables();
  await monthlyReportQueue.add(JOB_NAME, {}, { repeat: { pattern: PATTERN, tz: TZ }, jobId: JOB_ID, removeOnComplete: 12, removeOnFail: 24 });
}
