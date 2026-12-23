import { env } from '../env.mjs';

/**
 * Cloudflare Turnstile, the free bot check on the newsletter form. The widget
 * in the browser hands over a one-time token; Cloudflare says whether a
 * person earned it. Without TURNSTILE_SECRET nothing is checked.
 */
export const turnstileOn = () => Boolean(env.TURNSTILE_SECRET);

/** Whether the token is good. If Cloudflare can't be reached, the sign-up is let through rather than lost. */
export const passesTurnstile = async (token, ip) => {
    if (!turnstileOn()) return true;
    if (!token) return false;
    try {
        const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: String(token).slice(0, 2048), ...(ip ? { remoteip: ip } : {}) }),
            signal: AbortSignal.timeout(8_000),
        });
        const out = await response.json().catch(() => null);
        return out?.success === true;
    } catch (error) {
        console.error('Turnstile check unreachable, sign-up let through:', error.message);
        return true;
    }
};
