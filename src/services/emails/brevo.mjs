import { env } from '../../env.mjs';

/**
 * The newsletter's sending service. ZeptoMail only takes transactional email
 * (orders, accounts, the team's alerts), so the welcome email and campaigns go
 * through Brevo's email API instead: HTTPS, so a DigitalOcean Droplet can use
 * it, one request per recipient. Without BREVO_API_KEY newsletter emails are
 * held in the Outbox, never sent through ZeptoMail.
 */

const TIMEOUT_MS = 30_000;

/** Whether newsletter emails can go out. */
export const isNewsletterMailConfigured = () => Boolean(env.BREVO_API_KEY);

/** "QVFITS <info@…>" or a bare address → { name, email }. */
const parse = (value) => {
    const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value ?? '');
    return m ? { email: m[2].trim(), ...(m[1].trim() ? { name: m[1].trim() } : {}) } : { email: String(value ?? '').trim() };
};

/** Brevo's reason for a refusal, without the request's content (it holds a subscriber's address). */
const brevoError = (status, body) => {
    const error = new Error(`Brevo refused the email (${status}): ${[body?.code, body?.message].filter(Boolean).join(' · ') || 'no reason given'}`);
    error.status = status;
    return error;
};

/**
 * Send one newsletter email. Throws on failure so the queue can retry it.
 * @param {{ to: string, bcc?: string, from: string, replyTo?: string, subject: string, text: string, html: string, headers?: Record<string, string> }} email
 * @returns {Promise<string>} Brevo's id for it
 */
export const sendNewsletterMail = async ({ to, bcc, from, replyTo, subject, text, html, headers }) => {
    const response = await fetch(env.BREVO_API_URL, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
        body: JSON.stringify({
            sender: parse(from),
            to: [{ email: to }],
            ...(bcc ? { bcc: [{ email: bcc }] } : {}),
            ...(replyTo ? { replyTo: parse(replyTo) } : {}),
            subject,
            htmlContent: html,
            textContent: text,
            ...(headers && Object.keys(headers).length ? { headers } : {}),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw brevoError(response.status, body);
    return body?.messageId ?? '';
};
