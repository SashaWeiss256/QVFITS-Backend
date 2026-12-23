import { DelayedError, Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';

import prisma from '../../utils/db.mjs';
import { env } from '../../env.mjs';
import { isMailConfigured, sendMail } from './zohoMail.js';
import { renderEmail } from './templates.mjs';
import { NEWSLETTER_KINDS, isNewsletter, routeEmail } from './routing.mjs';
import { isNewsletterMailConfigured, sendNewsletterMail } from './brevo.mjs';
import { readDocument } from '../shop/documents.mjs';

/**
 * The email queue: every Outbox row is handed to a BullMQ job on Redis and
 * sent by one worker: newsletter emails (welcome, campaigns) through Brevo,
 * everything else through ZeptoMail (or Zoho Mail's SMTP). A failed send is retried five times,
 * waiting longer each time (30s, 1m, 2m, 4m, 8m); the Outbox row shows what
 * happened. Zoho Mail limits how much a mailbox sends, so the worker sends at
 * most 20 a minute.
 */

const QUEUE = 'qvfits-emails';
const ATTEMPTS = 5;
// BullMQ runs on ioredis with its own connections (a worker blocks on one while it waits for jobs).
// The producer fails fast while Redis is down, so queueing an email never hangs a shopper's request.
const connection = ({ failFast = false } = {}) => new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null, enableOfflineQueue: !failFast });
const CATCH_UP_MS = 10 * 60 * 1000;

let queue = null;
let worker = null;

const looksLikeEmail = (to) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to);

/**
 * Put an Outbox row on the queue. With no email service set up the row is
 * held (kept in the Outbox, not sent); a row addressed to a phone number is
 * marked no_email for staff to send on WhatsApp.
 */
export const enqueueEmail = async (row) => {
    if (!looksLikeEmail(row.to)) {
        return prisma.outboxEmail.update({ where: { id: row.id }, data: { status: 'no_email', error: 'Only a phone number; send it on WhatsApp.' } });
    }
    // ZeptoMail refuses marketing email, so a newsletter email never falls back to it: it waits for Brevo.
    if (isNewsletter(row.kind) && !isNewsletterMailConfigured()) {
        return prisma.outboxEmail.update({ where: { id: row.id }, data: { status: 'held', error: 'Newsletter emails go through Brevo: set BREVO_API_KEY on the server, then send them again.' } });
    }
    if (!isNewsletter(row.kind) && !isMailConfigured()) return prisma.outboxEmail.update({ where: { id: row.id }, data: { status: 'held' } });
    queue ??= new Queue(QUEUE, { connection: connection({ failFast: true }) });
    await queue.add('send', { id: row.id }, {
        // The row id as the job id, so one email can never be queued twice.
        jobId: row.id,
        attempts: ATTEMPTS,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 1000,
        removeOnFail: 1000,
    });
    return row;
};

const DAY_MS = 24 * 60 * 60 * 1000;

// What one email uses of Brevo's daily allowance: the team's hidden copy counts as an email too.
const brevoCost = (row) => (routeEmail(row).bcc ? 2 : 1);

/**
 * Brevo's free plan sends a set number a day (BREVO_DAILY_LIMIT, 0 for none),
 * counted over the last 24 hours. When this email would go over, the time
 * enough earlier sends drop out of that window; null when there is room now.
 */
const newsletterWaitUntil = async (row) => {
    const limit = env.BREVO_DAILY_LIMIT;
    if (!limit) return null;
    const sent = await prisma.outboxEmail.findMany({
        where: { kind: { in: NEWSLETTER_KINDS }, status: 'sent', sentAt: { gte: new Date(Date.now() - DAY_MS) } },
        select: { kind: true, to: true, meta: true, sentAt: true },
        orderBy: { sentAt: 'asc' },
    });
    const need = brevoCost(row);
    let used = sent.reduce((n, s) => n + brevoCost(s), 0);
    if (used + need <= limit) return null;
    // Oldest first, until enough has left the window; a minute's margin.
    for (const s of sent) {
        used -= brevoCost(s);
        if (used + need <= limit) return s.sentAt.getTime() + DAY_MS + 60_000;
    }
    return Date.now() + DAY_MS;
};

// One-click unsubscribe (RFC 8058), which Gmail and Yahoo expect on newsletters: a POST to the API
// unsubscribes at once. Without API_URL, the unsubscribe page's address alone.
const unsubscribeHeaders = (row) => {
    if (!row.unsubscribe) return undefined;
    const token = new URL(row.unsubscribe, 'http://x').searchParams.get('token');
    if (env.API_URL && token) {
        return {
            'List-Unsubscribe': `<${env.API_URL.replace(/\/+$/, '')}/api/v1/newsletter/unsubscribe/one-click?token=${encodeURIComponent(token)}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        };
    }
    return { 'List-Unsubscribe': `<${env.APP_URL}${row.unsubscribe}>` };
};

/** Send one Outbox row; a throw tells BullMQ to retry it. */
const deliver = async (job, token) => {
    const row = await prisma.outboxEmail.findUnique({ where: { id: job.data.id } });
    if (!row || row.status === 'sent') return;
    const newsletter = isNewsletter(row.kind);
    if (newsletter) {
        // Over the day's limit: the email waits, still queued, and goes when there is room.
        const until = await newsletterWaitUntil(row);
        if (until) {
            await prisma.outboxEmail.update({ where: { id: row.id }, data: { error: `Waiting for Brevo's daily limit; goes after ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC.` } });
            await job.moveToDelayed(until, token);
            throw new DelayedError();
        }
    }
    try {
        // The footer carries the shop's address, as set in Settings.
        const { address } = await readDocument('settings');
        const { html, text } = renderEmail(row, { address });
        const email = { to: row.to, subject: row.subject, text, html, ...routeEmail(row) };
        const providerId = newsletter
            ? await sendNewsletterMail({ ...email, from: email.from || env.MAIL_INFO_FROM, headers: unsubscribeHeaders(row) })
            : await sendMail(email);
        await prisma.outboxEmail.update({ where: { id: row.id }, data: { status: 'sent', sentAt: new Date(), attempts: job.attemptsMade + 1, error: null, providerId: providerId || null } });
    } catch (error) {
        const last = job.attemptsMade + 1 >= ATTEMPTS;
        await prisma.outboxEmail.update({
            where: { id: row.id },
            data: { status: last ? 'failed' : 'queued', attempts: job.attemptsMade + 1, error: String(error.message).slice(0, 300) },
        });
        throw error;
    }
};

/** Start the one worker. Every PM2 process may run one; BullMQ hands each job to only one of them. */
export const startEmailWorker = () => {
    if (worker || !(isMailConfigured() || isNewsletterMailConfigured())) return;
    worker = new Worker(QUEUE, deliver, { connection: connection(), concurrency: 1, limiter: { max: 20, duration: 60_000 } });
    worker.on('failed', (job, error) => console.error(`Email ${job?.data?.id} failed (attempt ${job?.attemptsMade}):`, error.message));
    catchUp();
    setInterval(catchUp, CATCH_UP_MS).unref?.();
};

/**
 * Anything still waiting to send (queued while Redis was down, or before a
 * restart) goes on the queue again. The job id is the row id, so an email
 * already on the queue isn't added twice.
 */
const catchUp = async () => {
    try {
        const waiting = await prisma.outboxEmail.findMany({ where: { status: 'queued' }, take: 500 });
        for (const row of waiting) await enqueueEmail(row);
    } catch (error) {
        console.error('Email catch-up skipped:', error.message);
    }
};

/** Send again an email that gave up or was held, for the Outbox's "Try again". */
export const retryEmail = async (id) => {
    const row = await prisma.outboxEmail.update({ where: { id }, data: { status: 'queued', error: null, attempts: 0 } });
    if (queue) await queue.remove(id).catch(() => {});
    return enqueueEmail(row);
};
