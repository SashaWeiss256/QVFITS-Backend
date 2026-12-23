/**
 * Sign-ups that look like bots. Gmail ignores dots (and anything after a +)
 * in an address, so bots fill forms with dotted versions of one real inbox:
 * m.i.c.h.a.e.l@gmail.com reaches michael@gmail.com, whose owner never signed
 * up and reports the email as spam. People rarely write their own address
 * with more than a couple of dots, or with single letters between them.
 */

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

const split = (email) => {
    const at = String(email).toLowerCase().lastIndexOf('@');
    return { local: String(email).toLowerCase().slice(0, at), domain: String(email).toLowerCase().slice(at + 1) };
};

/** The inbox an address really reaches: for Gmail, without dots or a +tag. Other addresses as they are. */
export const inboxOf = (email) => {
    const { local, domain } = split(email);
    if (!GMAIL.has(domain)) return `${local}@${domain}`;
    return `${local.split('+')[0].replaceAll('.', '')}@gmail.com`;
};

/**
 * Why an address looks made up, or null. Only Gmail's dot trick is judged:
 * three or more dots, or two or more single letters between dots
 * (m.i.c.hael), or digits strung out with dots (i0.60.3.0.8).
 */
export const looksFake = (email) => {
    const { local, domain } = split(email);
    if (!GMAIL.has(domain)) return null;
    const parts = local.split('+')[0].split('.');
    const dots = parts.length - 1;
    const singles = parts.filter((p) => p.length === 1).length;
    if (dots >= 3 || singles >= 2) return 'dotted';
    return null;
};

/** Words for the admin, for each reason a subscriber is flagged. */
export const FLAG_WORDS = {
    dotted: 'Gmail address full of dots, a common bot trick',
    'same-inbox': 'Another address on the list reaches the same Gmail inbox',
    hard_bounce: "The address doesn't exist (Brevo: hard bounce)",
    invalid_email: 'Not a valid address (Brevo)',
    blocked: 'Brevo blocked sending to it',
    spam: 'Marked the email as spam',
};
