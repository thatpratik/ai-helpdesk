import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { generateText } from "ai";
import { model } from "./ai";
import { prisma } from "./prisma";
import { boss } from "./queue";
import { logger } from "./logger";
import {
  SEND_REPLY_EMAIL_JOB,
  type SendReplyEmailPayload,
} from "./send-reply-email";
import { MessageSender, TicketStatus } from "../generated/prisma";
import {
  buildAutoResolveSystemPrompt,
  buildCustomerPrompt,
  parseAutoResolve,
} from "./ai-prompts";

export const AUTORESOLVE_TICKET_JOB = "autoresolve-ticket";

export interface AutoresolveTicketPayload {
  id: number;
  subject: string;
  body: string;
  fromName: string;
}

const faqContent = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../../FAQ.md"),
  "utf-8",
);

const SYSTEM_PROMPT = buildAutoResolveSystemPrompt(faqContent);

function toHtml(reply: string): string {
  return reply
    .split(/\n\n+/)
    .map((para) => `<p>${para.replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

export async function autoResolveTicket(
  payload: AutoresolveTicketPayload,
): Promise<void> {
  const existing = await prisma.ticket.findUniqueOrThrow({
    where: { id: payload.id },
  });
  if (existing.autoResolved) {
    logger.info("[autoresolve-ticket] already auto-resolved, skipping", {
      ticketId: payload.id,
    });
    return;
  }

  await prisma.ticket.update({
    where: { id: payload.id },
    data: { status: TicketStatus.processing },
  });

  let resolved = false;
  try {
    const firstName = payload.fromName.split(" ")[0];

    const { text } = await generateText({
      model,
      system: SYSTEM_PROMPT,
      prompt: buildCustomerPrompt({
        subject: payload.subject,
        body: payload.body,
        firstName,
      }),
      maxRetries: 0,
    });

    const decision = parseAutoResolve(text, firstName, faqContent);

    if (decision.kind === "unresolved") {
      logger.info("[autoresolve-ticket] handing to a human", {
        ticketId: payload.id,
        reason: decision.reason,
      });
      await prisma.ticket.update({
        where: { id: payload.id },
        data: { status: TicketStatus.open, assignedToId: null },
      });
      return;
    }

    const htmlBody = toHtml(decision.reply);

    const claimed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.ticket.updateMany({
        where: { id: payload.id, autoResolved: false },
        data: {
          status: TicketStatus.resolved,
          autoResolved: true,
          resolvedAt: new Date(),
        },
      });
      if (count === 0) return false;
      await tx.message.create({
        data: {
          ticketId: payload.id,
          body: decision.reply,
          htmlBody,
          sender: MessageSender.agent,
        },
      });
      return true;
    });

    if (!claimed) return;
    resolved = true;

    await boss.send(SEND_REPLY_EMAIL_JOB, {
      to: existing.fromEmail,
      toName: existing.fromName,
      subject: `Re: ${existing.subject}`,
      body: decision.reply,
      html: htmlBody,
    } satisfies SendReplyEmailPayload);
  } catch (err) {
    if (resolved) {
      logger.error(
        "[autoresolve-ticket] reply saved but email not queued; needs a manual resend",
        err,
      );
      return;
    }
    logger.error("[autoresolve-ticket] job failed", err);
    await prisma.ticket.update({
      where: { id: payload.id },
      data: { status: TicketStatus.open, assignedToId: null },
    });
    throw err;
  }
}

export async function registerAutoResolveTicketWorker(): Promise<void> {
  await boss.createQueue(AUTORESOLVE_TICKET_JOB, {
    retryLimit: 3,
    retryDelay: 30,
    retryBackoff: true,
  });
  await boss.work<AutoresolveTicketPayload>(
    AUTORESOLVE_TICKET_JOB,
    async (jobs) => {
      for (const job of jobs) {
        await autoResolveTicket(job.data);
      }
    },
  );
}
