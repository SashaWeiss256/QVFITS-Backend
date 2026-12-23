import express from 'express';
import { z } from 'zod';

import validate from '../../../middleware/validate.mjs';
import { AppError } from '../../../utils/AppError.js';
import { optionalCustomer } from '../../../middleware/customerAuth.mjs';
import { readDocument } from '../../../services/shop/documents.mjs';
import crypto from 'crypto';

import prisma from '../../../utils/db.mjs';
import { env } from '../../../env.mjs';
import { passesTurnstile } from '../../../utils/turnstile.mjs';
import { looksFake } from '../../../services/newsletter/fakeCheck.mjs';
import { applyBrevoEvent, confirmSubscription, subscribe, toSubscriber, unsubscribeByToken } from '../../../services/newsletter/subscribers.mjs';

/**
 * The newsletter's public side: sign up (straight onto the list), confirm
 * links from before that, and every email's unsubscribe link. Signing up is rate limited per address.
 */
const router = express.Router();

// Faster than a person could type an address and press the button.
const MIN_FILL_MS = 2000;
// A checkout's newsletter tick is sent straight after the order is placed.
const CHECKOUT_WINDOW_MS = 60 * 60 * 1000;

/** The consent words shown under every signup form. */
router.get('/consent', async (req, res) => {
    res.json({ data: (await readDocument('newsletter')).consentText });
});

router.post('/subscribe', optionalCustomer, validate(z.object({
    email: z.string({ error: 'Enter a valid email address.' }).trim().toLowerCase().email('Enter a valid email address.'),
    source: z.enum(['footer', 'home', 'checkout', 'account']).default('footer'),
    name: z.string().trim().max(80).optional(),
    // The public forms' bot checks: a hidden field people never fill in, when the form appeared,
    // and the Cloudflare Turnstile token from the newsletter form.
    guard: z.object({ hp: z.string().max(200).optional(), startedAt: z.number().optional(), turnstile: z.string().max(2048).optional() }).optional(),
})), async (req, res) => {
    const { email, source, guard } = req.body;
    // A bot gets the same answer as a real sign-up, and nothing is stored or sent, so it learns nothing.
    const asIfDone = () => res.json({ data: { status: 'subscribed', email } });
    if (guard?.hp) return asIfDone();
    if (guard?.startedAt && Date.now() - guard.startedAt < MIN_FILL_MS) return asIfDone();

    if (source === 'checkout') {
        // Ticked at checkout: only with an order just placed under that address.
        const order = await prisma.order.findFirst({ where: { email: { equals: email, mode: 'insensitive' }, createdAt: { gte: new Date(Date.now() - CHECKOUT_WINDOW_MS) } }, select: { id: true } });
        if (!order) return asIfDone();
    } else if (source !== 'account' && !(await passesTurnstile(guard?.turnstile, req.ip))) {
        throw new AppError("We couldn't check you're a person. Please try signing up again.", 422);
    }

    // Gmail's dot trick: a real person is told, so they can fix it; a bot learns no more than that.
    if (looksFake(email)) throw new AppError('Please use your usual email address, without the extra dots.', 422, { details: { fieldErrors: { email: ['Please use your usual email address, without the extra dots.'] } } });
    res.json({ data: await subscribe(email, { source, name: req.body.name ?? null, customerId: req.customer?.id ?? null }) });
});

/**
 * Brevo's webhook: bounces, spam complaints and unsubscribes take the address
 * off the list. Brevo is set up to call this with BREVO_WEBHOOK_KEY in the
 * address; anything else is turned away. One event or a batch.
 */
router.post('/brevo-events', async (req, res) => {
    const key = String(req.query.key ?? '');
    const expected = env.BREVO_WEBHOOK_KEY ?? '';
    const ok = expected && key.length === expected.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(expected));
    if (!ok) throw new AppError('Not found.', 404);
    const events = Array.isArray(req.body) ? req.body : [req.body];
    let changed = 0;
    for (const e of events.slice(0, 500)) changed += await applyBrevoEvent({ event: String(e?.event ?? ''), email: typeof e?.email === 'string' ? e.email : '' });
    if (changed) console.info(`Newsletter: Brevo took ${changed} address${changed === 1 ? '' : 'es'} off the list`);
    res.json({ data: { received: events.length } });
});

router.post('/confirm', validate(z.object({ token: z.string().min(1).max(200) })), async (req, res) => {
    res.json({ data: toSubscriber(await confirmSubscription(req.body.token)) });
});

// One-click unsubscribe from the mail app (RFC 8058): Gmail and Yahoo POST here from the
// List-Unsubscribe header, with the token in the address and nothing to read in the body.
router.post('/unsubscribe/one-click', async (req, res) => {
    const token = String(req.query.token ?? '').slice(0, 200);
    if (!token) throw new AppError('That link is not complete.', 400);
    await unsubscribeByToken(token);
    res.status(200).json({ data: { status: 'unsubscribed' } });
});

router.post('/unsubscribe', validate(z.object({ token: z.string().min(1).max(200) })), async (req, res) => {
    res.json({ data: await unsubscribeByToken(req.body.token) });
});

export default router;
