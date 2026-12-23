import prisma from '../../utils/db.mjs';
import { env } from '../../env.mjs';
import { AppError } from '../../utils/AppError.js';
import { loadCatalog, shopViews } from '../catalog/views.mjs';
import { queueEmail } from '../notify/outbox.mjs';
import { unsubscribeLink } from './subscribers.mjs';
import { newsletterCopy } from '../emails/routing.mjs';

/**
 * Newsletter emails, ported from the client's campaignsApi: a draft is
 * written in the admin, then sent now or scheduled. Every subscriber gets
 * it, each with their own unsubscribe link, through the
 * email queue. A sent campaign is locked.
 */

/** A campaign can only be scheduled or sent once it has a subject, a heading and a message. */
export const assertReady = (c) => {
    if (!c.subject.trim()) throw new AppError('Give it a subject line.', 422);
    if (!c.heading.trim() || !c.body.trim()) throw new AppError('Write the heading and the message first.', 422);
};

const salePrice = (p) => (p.salePercent ? Math.round(p.price * (1 - p.salePercent / 100)) : p.price);

// A photo at card width, from wherever it lives: ImageKit, Unsplash, or the shop's own /photos.
const cardImage = (photo) => {
    if (!photo) return null;
    if (photo.url?.startsWith('https://ik.imagekit.io/')) return `${photo.url}?tr=w-400,f-auto,q-70`;
    if (photo.url) return `${photo.url}?w=400&auto=format&q=70`;
    return `${env.APP_URL}/photos/${photo.id}-400.webp`;
};

/** The campaign's pieces as email cards: live ones only, in the order picked. */
const productCards = async (ids) => {
    if (!ids.length) return [];
    const live = shopViews(await loadCatalog()).filter((p) => p.status === 'active');
    return ids.map((id) => live.find((p) => p.id === id)).filter(Boolean)
        .map((p) => ({ name: p.name, price: salePrice(p), url: `/product/${p.slug}`, image: cardImage(p.photos[0]) }));
};

/** The addresses a campaign has already been written to (any status), so nobody is sent it twice. */
const alreadyHave = async (campaignId) =>
    new Set((await prisma.outboxEmail.findMany({ where: { kind: 'campaign', ref: campaignId }, select: { to: true } })).map((r) => r.to.toLowerCase()));

/** Subscribers who haven't had this campaign: everyone on a first send, those who joined since after it. */
const notYetSent = async (campaign, where = {}) => {
    const have = await alreadyHave(campaign.id);
    const list = await prisma.subscriber.findMany({ where: { status: 'subscribed', ...where }, select: { id: true, email: true, name: true, consentedAt: true, source: true }, orderBy: { consentedAt: 'desc' } });
    return { list: list.filter((s) => !have.has(s.email.toLowerCase())), have };
};

const campaignMeta = async (campaign) => ({
    heading: campaign.heading,
    previewText: campaign.previewText || '',
    cards: await productCards(campaign.productIds),
    cta: campaign.cta?.href ? { label: campaign.cta.label, href: campaign.cta.href } : null,
});

/** One email per subscriber through the queue; `teamCopy` puts the team's one copy on the first. */
const queueTo = async (campaign, list, { teamCopy = false } = {}) => {
    const meta = await campaignMeta(campaign);
    for (const [i, s] of list.entries()) {
        await queueEmail({
            to: s.email,
            kind: 'campaign',
            subject: campaign.subject,
            body: campaign.body,
            ref: campaign.id,
            unsubscribe: unsubscribeLink(s.id),
            meta: teamCopy && i === 0 ? { ...meta, teamCopy: true } : meta,
        });
    }
};

/**
 * Send a campaign to every subscriber. It is claimed first (draft or
 * scheduled to sending), so a scheduled send and a "Send now" at the same
 * moment can't both go out. Anyone it was already written to (a send that
 * stopped partway and was sent again) is skipped, so nobody gets it twice.
 */
export const deliverCampaign = async (campaign) => {
    assertReady(campaign);
    const { list, have } = await notYetSent(campaign);
    if (!list.length && !have.size) throw new AppError('Nobody is on the list yet, so there is no one to send to.', 422);

    const claimed = await prisma.campaign.updateMany({ where: { id: campaign.id, status: { in: ['draft', 'scheduled'] } }, data: { status: 'sending' } });
    if (!claimed.count) throw new AppError('This campaign is already being sent.', 409);

    try {
        // The team's one copy: not when info@ is on the list itself, nor again on a send that resumes.
        const copy = newsletterCopy()?.toLowerCase();
        const teamCopy = Boolean(copy) && !have.size && !list.some((s) => s.email.toLowerCase() === copy);
        await queueTo(campaign, list, { teamCopy });
    } catch (error) {
        // Nothing half sent is left looking unsent: it goes back to a draft to look at. Sending it again skips whoever already has it.
        await prisma.campaign.update({ where: { id: campaign.id }, data: { status: 'draft', sendAt: null } });
        throw error;
    }
    return prisma.campaign.update({ where: { id: campaign.id }, data: { status: 'sent', sentAt: new Date(), recipients: have.size + list.length } });
};

/** For a sent campaign: who is on the list now but hasn't had it (they joined after it went). */
export const campaignWaiting = async (campaign) => (await notYetSent(campaign)).list;

/**
 * Send a sent campaign to some of those who haven't had it yet, picked by
 * subscriber id. Anyone who already has it, or isn't subscribed, is skipped.
 * @returns {Promise<number>} how many it went to
 */
export const sendToMore = async (campaign, ids) => {
    if (campaign.status !== 'sent') throw new AppError('Send the campaign first; this is for people who joined after it went.', 409);
    const { list } = await notYetSent(campaign, { id: { in: ids } });
    if (list.length) {
        await queueTo(campaign, list);
        await prisma.campaign.update({ where: { id: campaign.id }, data: { recipients: { increment: list.length } } });
    }
    return list.length;
};

/** Scheduled campaigns whose time has come. One that can't go (nobody subscribed) goes back to a draft. */
export const sendDueCampaigns = async () => {
    const due = await prisma.campaign.findMany({ where: { status: 'scheduled', sendAt: { lte: new Date() } } });
    for (const c of due) {
        await deliverCampaign(c).catch(async (error) => {
            console.error(`Scheduled campaign "${c.subject}" not sent:`, error.message);
            await prisma.campaign.updateMany({ where: { id: c.id, status: 'scheduled' }, data: { status: 'draft', sendAt: null } });
        });
    }
    return due.length;
};
