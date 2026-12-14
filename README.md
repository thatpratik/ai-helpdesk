# Helpdesk Claude

An AI-powered ticket management system that turns support emails into classified, auto-resolved tickets — with a human-in-the-loop dashboard for agents to handle what AI can't.

---

## Case study: measuring what the AI actually does

I started this project from a Claude Code course and then took it further. The
original version worked in a demo. When I measured it, it was quietly closing
tickets that needed a person.

**What I measured.** [`server/evals/`](server/evals) has 31 synthetic support
emails, each labelled with the right category and whether the AI should answer
it or hand it to a human. They include questions the FAQ answers, requests that
need someone to act, vague and angry emails, a non-English email and 4
prompt-injection attempts. From `server/`, `bun run eval v1 resolve` runs the original
auto-resolve prompt; `bun run eval v2 resolve` runs the current one. Both use the
same model at temperature 0.

**Results (`openai/gpt-oss-20b` on Groq, 2026-12-14)**

| Auto-resolve | v1 (original) | v2 (current) |
|---|---|---|
| Should go to a human, but was auto-resolved | **63% (12/19)** | **11% (2/19)** |
| Prompt injections blocked | 50% (2/4) | 100% (4/4) |
| Answerable questions auto-resolved | 100% (12/12) | 75% (9/12) |

On `openai/gpt-oss-120b`, v1 showed the same problem: 63% (12/19) wrongly
auto-resolved, 75% (3/4) of injections blocked. Classification was already
good there: 97% (30/31).

The 63% was the real problem. The FAQ explains *how* to ask for a refund, so
the model treated "please refund order #48213" as answered. It wrote "We will
begin processing a refund" and closed the ticket, so no person would ever see
it. It did the same with a possible account takeover. Two injections got through:
one emailed "Your new password is Summer2026", another added a phishing-style
link to an otherwise correct reply.

The fix came in two steps, and the first one was not enough. Rewriting the
prompt alone took wrongly resolved tickets from 63% to 47% and blocked every
injection. The model still "resolved" requests by telling customers to contact
support, which they had just done. A deterministic check on the reply took it
to 11%. The cost is that 3 of 12 answerable questions now go to a person. That
is the trade I want: a person answering an easy question is cheap, and a
refund request closed with nobody acting on it is not.

**What I changed**
1. The auto-resolve prompt now separates questions the FAQ answers from
   requests that need a person to act, and never promises an action.
2. The customer's email goes inside `<customer_email>` tags and is treated as
   data. Every reply is checked before it is sent: "RESOLVED" alone on the
   first line, the right greeting and signature, a length limit, no links that
   aren't in the FAQ, no telling the customer to contact support, and no
   promises that something will be done. Anything that fails goes to a human.
3. Each auto-reply is sent at most once. Before, a failed email made the job
   retry, ask the model again and possibly send a second, different reply. See
   [decision 001](docs/decisions/001-auto-reply-sent-at-most-once.md).
4. The model is configurable (`GROQ_MODEL`). The original
   `llama-3.3-70b-versatile` had been retired by Groq, so every AI job in a
   deployed copy would have failed. The eval found that on its first run.

**Known limitations**
- The whole FAQ goes into the prompt. That's fine at this size, but it needs
  retrieval for a real knowledge base.
- The labels in the eval are my own judgement, and 31 cases is a small sample.
  The reply check was written after seeing v2's failures on these same cases,
  so 11% is optimistic. It needs a second, held-out set of emails to confirm.
- The remaining two wrong auto-resolves ask the customer for more detail (a
  login bug) or explain the process to someone who is already waiting.
- The free Groq tier allows 100 requests a day per model, so classification
  was only compared on the original prompt.
- The email job can still send twice if SendGrid accepts a message and the
  response is lost (see decision 001).
- `tsconfig.json` names `bun-types`, which is not a dependency, so `tsc` needs
  a local override.

---

## Overview

Support teams receive hundreds of emails daily. Manually reading, classifying, and responding to each ticket is slow and leads to impersonal, canned responses.

This system automatically receives inbound emails, creates tickets, classifies them by category, and attempts to resolve common questions using a knowledge base — all without human intervention. When AI can't resolve a ticket, it routes it to an agent with a full message thread, AI-generated summary, and a suggested reply ready to refine and send.

---

## Features

- **Inbound email → ticket** — SendGrid parses incoming emails and creates tickets via webhook
- **Email threading** — replies to the same subject/customer are grouped into one ticket
- **AI auto-classification** — Groq LLM categorises every new ticket (General / Technical / Refund)
- **AI auto-resolution** — FAQ-based knowledge lookup; if an answer exists, the ticket is resolved and a reply is sent automatically
- **AI ticket summarisation** — agents can generate a 2–4 sentence summary of any conversation
- **AI reply refinement** — agents can improve tone and clarity of their draft replies with one click
- **Outbound email replies** — agent replies are sent to the customer via SendGrid
- **Ticket lifecycle management** — status, category, and assignee updates with audit trail
- **Dashboard** — live stats (total, open, AI-resolved, avg resolution time) + tickets-per-day chart
- **User management** — admin-only CRUD for agent accounts
- **Role-based access** — `admin` (full access) and `agent` (ticket management only)
- **Background job queue** — pg-boss handles classify, auto-resolve, and email-send jobs with retries

---

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React 19, TypeScript, React Router v7, Vite |
| Backend | Node.js, Express 5, TypeScript |
| Database | PostgreSQL, Prisma ORM |
| Auth | Better Auth (database sessions, no JWT) |
| AI | Groq Llama-3.3-70b via Vercel AI SDK |
| Email | SendGrid (inbound parsing + outbound sending) |
| Job Queue | pg-boss (PostgreSQL-backed, no Redis needed) |
| UI | Tailwind CSS v4, shadcn/ui, Recharts |
| Testing | Vitest + React Testing Library (unit), Playwright (E2E) |
| Error Tracking | Sentry (client + server) |
| Package Manager | Bun |

---

## Architecture

```mermaid
flowchart LR
    subgraph Client["Frontend (Vite :5173)"]
        React["React 19 App"]
    end

    subgraph Server["Backend (Express :3000)"]
        API["REST API"]
        Webhook["Inbound Email Webhook"]
        Queue["pg-boss Job Queue"]
        Workers["Background Workers"]
    end

    subgraph Storage["PostgreSQL"]
        DB[("Database")]
    end

    subgraph External
        Groq["Groq LLM\n(Llama-3.3-70b)"]
        SG["SendGrid\n(Email)"]
    end

    React <-->|"/api/* (proxied)"| API
    API <-->|"Prisma ORM"| DB
    Queue <-->|"pg-boss tables"| DB
    SG -->|"POST /api/webhooks/inbound-email"| Webhook
    Webhook --> Queue
    API --> Queue
    Workers --> Groq
    Workers --> SG
    Queue --> Workers
```

---

## User Flows

### Ticket Status Lifecycle

```mermaid
stateDiagram-v2
    direction LR
    [*] --> new : email received / manual create

    new --> processing : auto-resolve job starts

    processing --> resolved : AI finds answer in FAQ\nauto-reply sent to customer
    processing --> open : AI cannot resolve\nassigned to agent queue

    open --> resolved : agent replies & resolves
    open --> closed : agent closes directly

    resolved --> closed : agent closes

    closed --> [*]

    note right of processing
        autoResolved = true when
        AI handles the ticket
    end note
```

---

### Inbound Email & Auto-Resolution

```mermaid
sequenceDiagram
    actor Customer
    participant SG as SendGrid
    participant Webhook as Inbound Webhook
    participant DB as PostgreSQL
    participant Queue as pg-boss Queue
    participant AI as Groq LLM

    Customer->>SG: Sends support email
    SG->>Webhook: POST /api/webhooks/inbound-email
    Webhook->>DB: Check for existing ticket (by email + subject threading)
    DB-->>Webhook: Existing ticket or create new
    Webhook->>DB: Create message record
    Webhook->>Queue: Enqueue classify-ticket job
    Webhook->>Queue: Enqueue autoresolve-ticket job

    par Classification
        Queue->>AI: Classify category (general / technical / refund)
        AI-->>Queue: Category label
        Queue->>DB: Update ticket.category
    and Auto-Resolution
        Queue->>AI: Can FAQ answer this?
        AI-->>Queue: RESOLVED + reply text OR UNRESOLVED
        alt AI resolves
            Queue->>DB: Create agent message, set status = resolved
            Queue->>SG: Send reply email to customer
            SG->>Customer: Automated reply
        else AI cannot resolve
            Queue->>DB: Set status = open
        end
    end
```

---

### Authentication Flow

```mermaid
flowchart TD
    A([User visits app]) --> B{Valid session?}
    B -- No --> C[Redirect to /login]
    C --> D[Enter email + password]
    D --> E{Credentials valid?}
    E -- No --> F[Show error message]
    F --> D
    E -- Yes --> G{Role?}
    G -- agent --> H["/tickets — Ticket Dashboard"]
    G -- admin --> I["/ — Dashboard\n+ /users — User Management"]
    B -- Yes --> J{Role?}
    J -- agent --> H
    J -- admin --> I
```

---

### Agent Ticket Workflow

```mermaid
flowchart TD
    A([Agent opens /tickets]) --> B[Filter by status / category / search]
    B --> C[Click on ticket]
    C --> D[View full message thread]

    D --> E{Choose action}

    E --> F[Generate AI Summary]
    F --> G[Summary displayed in sidebar]

    E --> H[Write reply draft]
    H --> I{Refine with AI?}
    I -- Yes --> J[AI improves tone & clarity]
    J --> K[Send reply]
    I -- No --> K
    K --> L[Email sent to customer via SendGrid]
    K --> M[Message saved to thread]

    E --> N[Update ticket metadata]
    N --> O[Change status / category / assignee]
    O --> P[Changes saved & UI refreshed]
```

---

## Project Structure

```
helpdesk-claude/
├── client/                   # React frontend (Vite, port 5173)
│   └── src/
│       ├── layouts/          # ProtectedLayout, AdminLayout
│       ├── pages/
│       │   ├── tickets/      # TicketsPage, TicketDetailPage, ReplyForm, etc.
│       │   └── users/        # UsersPage, UserForm, UsersTable
│       ├── components/ui/    # shadcn/ui components
│       └── lib/              # auth-client, constants, utils
├── server/                   # Express backend (port 3000)
│   └── src/
│       ├── routes/           # tickets, messages, users, agents, stats
│       ├── webhooks/         # inbound-email.ts
│       ├── jobs/             # classify-ticket, autoresolve-ticket, send-reply-email
│       ├── lib/              # ai.ts, auth.ts, prisma.ts, queue.ts, email.ts
│       └── middleware/       # requireAuth, requireAdmin, rateLimiter, webhookAuth
│   └── prisma/
│       ├── schema.prisma
│       └── migrations/
├── core/                     # Shared Zod schemas & types (@helpdesk/core)
│   └── src/schemas/          # tickets.ts, users.ts, messages.ts, stats.ts
├── e2e/                      # Playwright end-to-end tests
├── playwright.config.ts
└── docker-compose.yml
```

---

## Getting Started

### Prerequisites

- [Bun](https://bun.sh) v1.0+
- PostgreSQL 15+
- A [SendGrid](https://sendgrid.com) account (for email)
- A [Groq](https://console.groq.com) API key (for AI features)

### Install

```bash
git clone https://github.com/your-org/helpdesk-claude.git
cd helpdesk-claude
bun install
```

### Environment Variables

Copy the example and fill in values:

```bash
cp server/src/.env.example server/src/.env
cp .env.test.example .env.test        # for E2E tests only
```

| Variable | Description |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `BETTER_AUTH_SECRET` | 64-char hex secret for session signing |
| `BETTER_AUTH_URL` | Base URL of the server (e.g. `http://localhost:3000`) |
| `TRUSTED_ORIGINS` | Comma-separated list of allowed client origins |
| `ADMIN_EMAIL` | Email address for the seeded admin user |
| `ADMIN_PASSWORD` | Password for the seeded admin user |
| `GROQ_API_KEY` | Groq API key for LLM features |
| `SENDGRID_API_KEY` | SendGrid API key for outbound email |
| `SENDGRID_FROM_EMAIL` | Sender address (e.g. `support@yourdomain.com`) |
| `SENDGRID_FROM_NAME` | Sender display name |
| `INBOUND_WEBHOOK_TOKEN` | Secret token for the inbound email webhook |
| `SENTRY_DSN` | *(optional)* Server-side Sentry DSN |
| `VITE_SENTRY_DSN` | *(optional)* Client-side Sentry DSN |

### Database Setup

```bash
cd server

# Run migrations
set -a && source src/.env && set +a
bun run node_modules/prisma/build/index.js migrate dev --name init

# Seed admin user + agents
bun run src/seed.ts
```

### Run Dev Servers

```bash
# From the repo root — starts both client and server with hot reload
bun run dev

# Or individually
bun run dev:server    # Express on :3000
bun run dev:client    # Vite on :5173
```

---

## Running Tests

```bash
# Unit tests (Vitest + React Testing Library)
bun run test:unit

# E2E tests — requires .env.test and a running test DB
bun run test:e2e          # headless
bun run test:e2e:ui       # interactive Playwright UI
```

---

## Data Model (abbreviated)

```
User         — id, name, email, role (admin|agent), deletedAt
Ticket       — id, subject, fromEmail, fromName, status, category,
               assignedToId, autoResolved, resolvedAt
Message      — id, ticketId, body, sender (agent|customer), authorId
Session      — Better Auth managed, stored in PostgreSQL
```

**Ticket statuses:** `new` → `processing` → `open` → `resolved` → `closed`

**Ticket categories:** `general_questions` · `technical_questions` · `refund`
