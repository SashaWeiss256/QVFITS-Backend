import { z } from 'zod';

const int = (min = 0) => z.number({ error: 'Enter a whole number' }).int('Enter a whole number').min(min);

/**
 * A photo as stored. Uploads go through ImageKit first, so a photo is an https
 * address, or (older photos) an id in the client's /photos folder with no url.
 */
const photo = z.object({
    id: z.string().min(1).max(200),
    url: z.string()
        .refine((u) => u.startsWith('https://'), 'A photo did not finish uploading. Remove it and add it again.')
        .nullish(),
    width: int(1),
    height: int(1),
    widths: z.array(int(1)).max(10).optional(),
    colorId: z.string().nullish(),
});

const variant = z.object({
    id: z.string().min(1).max(200),
    sku: z.string().max(80),
    colorId: z.string().min(1),
    size: z.string().min(1).max(20),
    stock: int(),
});

// A post or reel on Instagram; anything else would put a stranger's link on the product page.
const INSTAGRAM_POST = /^https?:\/\/(www\.)?instagram\.com\/(p|reel|tv)\/[\w-]+/i;
const instagramPost = z.object({
    id: z.string().min(1).max(60),
    photo: photo.nullable(),
    // Empty while the admin is still filling it in; the shop only shows posts with a photo and a real link.
    postUrl: z.string().trim().max(300).refine((u) => u === '' || INSTAGRAM_POST.test(u), 'Paste the link to an Instagram post or reel.'),
    handle: z.string().trim().max(40).nullish(),
});

/**
 * Per colour id: its own card in the shop, or hidden from it while the rest of the piece stays live.
 * A product saved before colour settings existed reads back `null`, and the form sends that back
 * whole; `null` means "none", so it is dropped (left as stored) rather than refused. Prisma can't
 * write a plain null to a Json field anyway.
 */
const colorSettings = z.record(z.string().max(80), z.object({ ownCard: z.boolean().optional(), hidden: z.boolean().optional() }))
    .refine((s) => Object.keys(s).length <= 40, 'Too many colours.')
    .nullable()
    .transform((s) => s ?? undefined);

/**
 * The fields a product form may send. View fields (category, stock, badge…)
 * are dropped by zod; the id, address and dates belong to the server.
 * No defaults: zod 4 applies defaults inside partial(), which would wipe unsent fields.
 */
export const productFields = z.object({
    name: z.string().trim().min(1, 'Enter a name').max(120),
    status: z.enum(['draft', 'active', 'archived']),
    categoryId: z.string().max(80),
    // Every category the piece sits in, main first; an older form sends only categoryId.
    categoryIds: z.array(z.string().max(80)).max(20, 'Up to 20 categories'),
    price: int(),
    compareAtPrice: int().nullish(),
    salePercent: int(1).max(90, 'A sale is at most 90% off').nullish(),
    type: z.enum(['piece', 'kit']),
    kitItems: z.array(z.string()).max(10),
    isNew: z.boolean(),
    pinnedBestseller: z.boolean(),
    colorIds: z.array(z.string()).max(40),
    termIds: z.array(z.string()).max(40),
    blurb: z.string().max(2000),
    details: z.array(z.string().max(300)).max(20),
    fit: z.enum(['small', 'true', 'large', 'relaxed']).nullish(),
    fitNote: z.string().max(300).nullish(),
    fabric: z.string().max(300).nullish(),
    care: z.string().max(500).nullish(),
    variants: z.array(variant).max(400).refine((vs) => new Set(vs.map((v) => v.id)).size === vs.length, 'Two variants share an id.'),
    photos: z.array(photo).max(12, 'Up to 12 photos'),
    colorSettings,
    instagram: z.array(instagramPost).max(6, 'Up to 6 Instagram posts'),
    seo: z.object({ title: z.string().max(120), description: z.string().max(300) }),
});

export const productCreateSchema = productFields.partial().required({ name: true });

// `updatedAt` is what the form was opened with, so a save can tell whether stock moved since.
export const productPatchSchema = productFields.partial().extend({ updatedAt: z.coerce.date().optional() });

/**
 * What a bulk action may change: publish, archive, labels, sale, main category,
 * or adding pieces to (or taking them out of) one more category.
 */
export const bulkPatchSchema = z.object({
    ids: z.array(z.string()).min(1).max(500),
    patch: productFields.pick({ status: true, isNew: true, pinnedBestseller: true, salePercent: true, categoryId: true }).partial()
        .extend({ addCategoryId: z.string().min(1).max(80).optional(), removeCategoryId: z.string().min(1).max(80).optional() })
        .refine((p) => Object.keys(p).length > 0, 'Nothing to change.'),
});

export const idsSchema = z.object({ ids: z.array(z.string()).min(1).max(500) });

export const reassignSchema = z.object({ from: z.string().min(1), to: z.string().min(1, 'Pick the category to move them to.') });

export const stockSchema = z.object({
    stock: int(),
    reason: z.enum(['restock', 'sale', 'damaged', 'correction']),
});
