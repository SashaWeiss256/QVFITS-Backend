import express from 'express';
import { z } from 'zod';

import validate from '../../../middleware/validate.mjs';
import { AppError } from '../../../utils/AppError.js';
import { optionalCustomer } from '../../../middleware/customerAuth.mjs';
import { readDocument } from '../../../services/shop/documents.mjs';
import { confirmSubscription, subscribe, toSubscriber, unsubscribeByToken } from '../../../services/newsletter/subscribers.mjs';

/**
 * The newsletter's public side: sign up (straight onto the list), confirm
 * links from before that, and every email's unsubscribe link. Signing up is rate limited per address.
 */
const router = express.Router();

/** The consent words shown under every signup form. */
router.get('/consent', async (req, res) => {
    res.json({ data: (await readDocument('newsletter')).consentText });
});

router.post('/subscribe', optionalCustomer, validate(z.object({
    email: z.string({ error: 'Enter a valid email address.' }).trim().toLowerCase().email('Enter a valid email address.'),
    source: z.enum(['footer', 'home', 'checkout', 'account']).default('footer'),
    name: z.string().trim().max(80).optional(),
    // The public forms' bot check: a hidden field people never fill in.
    guard: z.object({ hp: z.string().max(200).optional(), startedAt: z.number().optional() }).optional(),
})), async (req, res) => {
    // A filled honeypot gets the same answer as a real sign-up, and nothing is stored or sent.
    if (req.body.guard?.hp) return res.json({ data: { status: 'subscribed', email: req.body.email } });
    res.json({ data: await subscribe(req.body.email, { source: req.body.source, name: req.body.name ?? null, customerId: req.customer?.id ?? null }) });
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
