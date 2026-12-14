import { generateText } from "ai";
import { model } from "./ai";
import { prisma } from "./prisma";
import { boss } from "./queue";
import { logger } from "./logger";
import { Ticket, TicketCategory } from "../generated/prisma";
import {
  CLASSIFY_SYSTEM_PROMPT,
  buildCustomerPrompt,
  parseCategory,
} from "./ai-prompts";

export const CLASSIFY_TICKET_JOB = "classify-ticket";

export interface ClassifyTicketPayload {
  id: number;
  subject: string;
  body: string;
}

export async function classifyTicket(
  ticket: Pick<Ticket, "id" | "subject"> & { body: string },
): Promise<void> {
  const { text } = await generateText({
    model,
    system: CLASSIFY_SYSTEM_PROMPT,
    prompt: buildCustomerPrompt({ subject: ticket.subject, body: ticket.body }),
    maxRetries: 0,
  });

  const category = parseCategory(text) as TicketCategory | null;
  if (!category) {
    throw new Error(
      `Unexpected category from LLM: ${text.trim()} for ticket ${ticket.id}`,
    );
  }

  await prisma.ticket.update({
    where: { id: ticket.id },
    data: { category },
  });
}

export async function registerClassifyTicketWorker(): Promise<void> {
  await boss.createQueue(CLASSIFY_TICKET_JOB, {
    retryLimit: 3,
    retryDelay: 30,
    retryBackoff: true,
  });
  await boss.work<ClassifyTicketPayload>(
    CLASSIFY_TICKET_JOB,
    async (jobs) => {
      for (const job of jobs) {
        try {
          await classifyTicket(job.data);
        } catch (err) {
          logger.error("[classify-ticket] job failed", err);
          throw err;
        }
      }
    },
  );
}

