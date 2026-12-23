import crypto from 'crypto';

import prisma from '../../utils/db.mjs';
import { env } from '../../env.mjs';
import { AppError } from '../../utils/AppError.js';
import { newRowId, normalEmail } from '../../utils/ids.mjs';
import { hashToken } from '../../utils/tokens.mjs';
import { queueEmail } from '../notify/outbox.mjs';
import { readDocument } from '../shop/documents.mjs';
import { usesOf } from '../sales/discounts.mjs';
import { inboxOf } from './fakeCheck.mjs';

/**
 * The newsletter list, ported from the client's subscribersApi: signing up
 * puts the address on the list at once, with the words agreed to kept as the
 * record of consent; the welcome email (with its code) goes once per address,
 * ever. Unsubscribing keeps the record so the address
 * is never mailed again; erasing deletes it, for a privacy request.
 */

/** A subscriber as the admin sees them: never a token. */
export const toSubscriber = ({ confirmTokenHash: _t, ...s }) => s;

/**
 * Every newsletter email's unsubscribe link: the subscriber's id signed with
 * the server's secret, so it never needs storing and can't be made up for
 * someone else's address.
 */
const sign = (id) => crypto.createHmac('sha256', env.AUTH_SECRET).update(`unsubscribe:${id}`).digest('base64url').slice(0, 32);
export const unsubscribeLink = (id) => `/newsletter/unsubscribe?token=${id}.${sign(id)}`;

const fromUnsubscribeToken = (token) => {
    const [id, mac] = String(token).split('.');
    const expected = id ? sign(id) : '';
    const ok = mac && mac.length === expected.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected));
    return ok ? id : null;
};

/**
 * On the list from now: subscribed, and the welcome email (with its code) sent
 * if it is switched on and this address has never had it.
 */
const join = async (s, data = {}) => {
    const settings = await readDocument('newsletter');
    const now = new Date();
    let row = await prisma.subscriber.update({
        where: { id: s.id },
        data: { ...data, status: 'subscribed', confirmedAt: now, confirmTokenHash: null },
    });
    // The welcome is claimed before it is written: of two sign-ups at the same moment, only one
    // finds it unsent, so the address never gets it twice.
    const claimed = settings.welcome.enabled
        && (await prisma.subscriber.updateMany({ where: { id: s.id, OR: [{ welcomeSentAt: null }, { welcomeSentAt: { isSet: false } }] }, data: { welcomeSentAt: now } })).count === 1;
    if (claimed) {
        row = { ...row, welcomeSentAt: now };
        await queueEmail({
            to: s.email,
            kind: 'newsletter-welcome',
            subject: settings.welcome.subject,
            body: settings.welcome.body,
            link: '/shop',
            unsubscribe: unsubscribeLink(s.id),
            meta: { heading: settings.welcome.heading, code: await welcomeCode(settings.welcome.code) },
        });
    }
    return row;
};

/**
 * Sign up from the footer, the home page, checkout or the account. Entering an
 * address under the consent words is the consent, so they are on the list at
 * once, with no email to confirm. Already subscribed: nothing changes.
 * Unsubscribed before: they rejoin.
 * @returns {{ status: 'subscribed', email: string, already?: true }}
 */
// Brevo said these can't be delivered to, so signing up again doesn't bring them back.
const UNDELIVERABLE = new Set(['hard_bounce', 'invalid_email', 'blocked']);

/** The subscriber an address reaches: the same address, or for Gmail any dotted version of the same inbox. */
const findByInbox = async (clean) => {
    const same = await prisma.subscriber.findUnique({ where: { email: clean } });
    if (same || !/@(gmail|googlemail)\.com$/.test(clean)) return same;
    const inbox = inboxOf(clean);
    const gmail = await prisma.subscriber.findMany({ where: { OR: [{ email: { endsWith: '@gmail.com' } }, { email: { endsWith: '@googlemail.com' } }] } });
    return gmail.find((s) => inboxOf(s.email) === inbox) ?? null;
};

export const subscribe = async (email, { source = 'footer', name = null, customerId = null } = {}) => {
    const clean = normalEmail(email);
    // One Gmail inbox is one subscriber, however its address is dotted.
    const existing = await findByInbox(clean);
    if (existing && UNDELIVERABLE.has(existing.problem)) throw new AppError("We couldn't deliver to that address before. Check it, or use another one.", 422);
    if (existing?.status === 'subscribed') return { status: 'subscribed', email: clean, already: true };

    // The words they agreed to are kept with the address, as the record of their consent.
    const { consentText } = await readDocument('newsletter');
    const consent = { consentText, consentedAt: new Date(), unsubscribedAt: null };
    const row = existing ?? await prisma.subscriber.create({
        data: {
            id: newRowId('sub'), email: clean, name, customerId, status: 'pending', source, ...consent,
            confirmedAt: null, confirmTokenHash: null, welcomeSentAt: null,
        },
    });
    // Signing up again is a fresh yes, so an old spam complaint or unsubscribe no longer stands against them.
    await join(row, existing ? { ...consent, problem: null, source: existing.status === 'unsubscribed' ? 'resubscribe' : existing.source } : {});
    return { status: 'subscribed', email: clean };
};

/**
 * A confirm link from before sign-ups stopped needing one, still in someone's
 * inbox: it puts them on the list like signing up does.
 */
export const confirmSubscription = async (token) => {
    const s = await prisma.subscriber.findFirst({ where: { confirmTokenHash: hashToken(token) } });
    if (!s) throw new AppError("That link isn't valid any more. Sign up again and you'll be on the list straight away.", 404);
    if (s.status === 'unsubscribed') throw new AppError('This address unsubscribed. Sign up again to rejoin.', 410);
    if (s.status === 'subscribed') return s;
    return join(s);
};

/**
 * Sign-ups from before they stopped needing a confirm link are still waiting.
 * They gave their consent when they signed up, so staff can put them on the
 * list; each gets the welcome email, once, like a new sign-up.
 * @param {string[]} ids
 * @returns {Promise<number>} how many joined
 */
export const joinWaiting = async (ids) => {
    const waiting = await prisma.subscriber.findMany({ where: { id: { in: ids }, status: 'pending' } });
    for (const s of waiting) await join(s);
    return waiting.length;
};

/**
 * What Brevo reports back about a newsletter email: an address that bounced
 * hard, isn't valid, was blocked, marked the email as spam, or unsubscribed
 * from Brevo's own link. Each takes the address off the list, with the reason
 * kept for the admin. A spam report may come as "spam" or "complaint" and is
 * kept as "spam". A soft bounce (a full inbox) changes nothing.
 * @returns {Promise<number>} how many subscribers it changed
 */
export const BREVO_STOPS = ['hard_bounce', 'invalid_email', 'blocked', 'spam', 'complaint', 'unsubscribed'];
export const applyBrevoEvent = async ({ event, email }) => {
    if (!BREVO_STOPS.includes(event) || !email) return 0;
    if (event === 'complaint') event = 'spam';
    const { count } = await prisma.subscriber.updateMany({
        where: { email: { equals: normalEmail(email), mode: 'insensitive' } },
        data: { status: 'unsubscribed', unsubscribedAt: new Date(), problem: event },
    });
    return count;
};

// What the welcome code is worth, as the admin's preview words it: "10% off your order".
// Left out when checkout would refuse it: deleted, switched off under Discount codes,
// not started, expired or used up. The email still goes, without the code box.
const welcomeCode = async (code) => {
    if (!code) return null;
    const d = await prisma.discount.findUnique({ where: { code: code.toUpperCase() } });
    const now = new Date();
    if (!d || !d.active || (d.startsAt && d.startsAt > now) || (d.endsAt && d.endsAt < now)) return null;
    if (d.usageLimit !== null && (await usesOf(d.code)) >= d.usageLimit) return null;
    const ugx = (n) => `UGX ${Number(n).toLocaleString('en-UG')}`;
    const off = d.type === 'percent' ? `${d.value}% off` : `${ugx(d.value)} off`;
    return { code: d.code, offer: d.minSpend ? `${off} orders over ${ugx(d.minSpend)}` : `${off} your order` };
};

/** Every email's unsubscribe link. The record stays, so the address isn't mailed again. */
export const unsubscribeByToken = async (token) => {
    const id = fromUnsubscribeToken(token);
    const s = id ? await prisma.subscriber.findUnique({ where: { id } }) : null;
    if (!s) throw new AppError("That link isn't valid any more.", 404);
    if (s.status !== 'unsubscribed') await prisma.subscriber.update({ where: { id }, data: { status: 'unsubscribed', unsubscribedAt: new Date() } });
    return { email: s.email };
};

/** Unsubscribe by address (the shopper's own, from their account). Never fails, even if it was never on the list. */
export const unsubscribeEmail = async (email) => {
    await prisma.subscriber.updateMany({ where: { email: normalEmail(email), status: { not: 'unsubscribed' } }, data: { status: 'unsubscribed', unsubscribedAt: new Date() } });
};

/** A privacy request: the address and its consent record are deleted. */
export const eraseSubscriberByEmail = (email) => prisma.subscriber.deleteMany({ where: { email: normalEmail(email) } });
