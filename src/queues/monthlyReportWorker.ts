import { Worker } from "bullmq";
import { redisConnection } from "./redisConnection";
import { prisma } from "../config/prisma";
import { sendMonthlyReportToUser, sendMonthlyReportToWebChat } from "../services/monthlyReportSender";
import { previousMonthRange } from "../services/monthlyReportData";
import { getEffectivePlan } from "../services/plans";
import { PLAN_FEATURES } from "../config/plans";
import { claimOnce, releaseClaim } from "./dedupe";

const CLAIM_TTL = 40 * 86_400; // un reporte por usuario y mes

export const monthlyReportWorker = new Worker(
  "monthly-report",
  async (job) => {
    // Corre el día 1: reporta el mes COMPLETO que acaba de cerrar.
    const range = previousMonthRange(new Date());
    const monthKey = `${range.year}-${String(range.month + 1).padStart(2, "0")}`;
    const allUsers = await prisma.user.findMany();
    console.log(`📆 Reporte mensual ${monthKey} (trabajo ${job.id}): evaluando ${allUsers.length} usuario(s)...`);
    let web = 0;
    let wa = 0;

    for (const user of allUsers) {
      // Solo Pro y Ilimitado.
      let eligible = false;
      try {
        eligible = PLAN_FEATURES[(await getEffectivePlan(user)).plan].monthlyReport;
      } catch (err) {
        console.error(`❌ No se pudo leer el plan de ${user.name}:`, err);
      }
      if (!eligible) continue;

      const webClaim = `monthly-report:web:${monthKey}:${user.id}`;
      if (await claimOnce(webClaim, CLAIM_TTL)) {
        try {
          await sendMonthlyReportToWebChat(user, range);
          web++;
        } catch (err) {
          await releaseClaim(webClaim);
          console.error(`❌ Error dejando el reporte mensual en el chat web de ${user.name}:`, err);
        }
      }

      if (user.whatsappOptIn && user.phoneNumber) {
        const waClaim = `monthly-report:sent:${monthKey}:${user.id}`;
        if (await claimOnce(waClaim, CLAIM_TTL)) {
          try {
            await sendMonthlyReportToUser(user, range);
            wa++;
          } catch (err) {
            await releaseClaim(waClaim);
            console.error(`❌ Error mandando el reporte mensual a ${user.name}:`, err);
          }
        }
      }
    }
    console.log(`📆 Reporte mensual ${monthKey}: chat web ${web}, WhatsApp ${wa}.`);
  },
  { connection: redisConnection, lockDuration: 300_000 }
);

monthlyReportWorker.on("failed", (job, err) => {
  console.error("❌ Job de reporte mensual falló:", err.message);
});
