import express from 'express';

import prisma from '../../../../utils/db.mjs';
import { AppError } from '../../../../utils/AppError.js';
import { requireAdmin, requirePermission } from '../../../../middleware/adminAuth.mjs';
import validate from '../../../../middleware/validate.mjs';
import { announcesShopChange } from '../../../../utils/sockets.js';
import { productSlugify, firstFree } from '../../../../services/catalog/slugs.mjs';
import { toView, viewContext, loadCatalog, views } from '../../../../services/catalog/views.mjs';
import { recordMovement, setVariantStock } from '../../../../services/catalog/stock.mjs';
import { assertPublishable, assertReferences, assertSetUp, kitHolding } from '../../../../services/catalog/rules.mjs';
import { categoriesOf, categoryFields } from '../../../../services/catalog/categories.mjs';
import { bulkPatchSchema, idsSchema, productCreateSchema, productPatchSchema, reassignSchema, stockSchema } from './productSchemas.mjs';

/**
 * Products for the admin: drafts included, every write checked against the
 * signed-in person's permissions. Ported from the client's productsApi.
 */
const router = express.Router();
router.use(requireAdmin);
// Every saved change to a product reaches open storefronts.
router.use(announcesShopChange('catalog'));

const ATTEMPTS = 3;
const view = requirePermission('products', 'view');
const edit = requirePermission('products', 'edit');
const remove = requirePermission('products', 'delete');

/** One product as screens read it (names for ids, stock per size). */
const viewOf = async (product) => {
    const [categories, colors, sizes] = await Promise.all([prisma.category.findMany(), prisma.color.findMany(), prisma.size.findMany({ orderBy: { position: 'asc' } })]);
    return toView(product, viewContext({ categories, colors, sizes }));
};

const find = async (id) => {
    const product = await prisma.product.findUnique({ where: { id } });
    if (!product) throw new AppError('That product no longer exists.', 404);
    return product;
};

const uniqueSlug = async (base, selfId) => {
    const taken = new Set((await prisma.product.findMany({ where: { id: { not: selfId ?? '' } }, select: { slug: true } })).map((p) => p.slug));
    return firstFree(base || 'piece', (s) => taken.has(s));
};

// Stored shapes: optional photo and text fields become explicit values.
const cleanPhotos = (photos) => photos?.map(({ id, url, width, height, widths, colorId }) => ({ id, url: url ?? null, width, height, widths: widths ?? [], colorId: colorId ?? null }));
const cleanPosts = (posts) => posts?.map(({ id, photo, postUrl, handle }) => ({ id, photo: photo ? cleanPhotos([photo])[0] : null, postUrl, handle: handle || null }));

const byName = (req) => req.admin.name;

/* Reads */

router.get('/', view, async (req, res) => {
    res.json({ data: views(await loadCatalog()) });
});

router.get('/stock-movements', view, async (req, res) => {
    res.json({ data: await prisma.stockMovement.findMany({ orderBy: { at: 'desc' }, take: 1000 }) });
});

// A piece by its address whatever its status, so a draft can be looked at on the real product page.
router.get('/preview/:slug', view, async (req, res) => {
    const product = await prisma.product.findUnique({ where: { slug: req.params.slug } });
    if (!product) throw new AppError('We could not find that piece.', 404);
    res.json({ data: await viewOf(product) });
});

router.get('/:id', view, async (req, res) => {
    res.json({ data: await viewOf(await find(req.params.id)) });
});

/* Writes */

router.post('/', edit, validate(productCreateSchema), async (req, res) => {
    const type = req.body.type ?? 'piece';
    // A kit sits in no category of its own; a piece's main category leads its list.
    const data = { ...req.body, ...(type === 'kit' ? { categoryId: '', categoryIds: [] } : categoryFields(req.body)) };
    await assertSetUp();
    await assertReferences(data);
    await assertPublishable({ ...data, type });

    // The address always comes from the name; nobody types one. It is the product's id too.
    const slug = await uniqueSlug(productSlugify(data.name));
    const status = data.status ?? 'draft';
    const product = await prisma.product.create({
        data: {
            ...data,
            id: slug,
            slug,
            slugLocked: status === 'active',
            status,
            type,
            categoryId: data.categoryId ?? '',
            categoryIds: data.categoryIds ?? [],
            // A draft can be saved before it has a price; publishing still needs one.
            price: data.price ?? 0,
            kitItems: type === 'kit' ? data.kitItems ?? [] : [],
            // A new piece is new unless the admin says otherwise.
            isNew: data.isNew ?? type !== 'kit',
            pinnedBestseller: data.pinnedBestseller ?? false,
            colorIds: data.colorIds ?? [],
            termIds: data.termIds ?? [],
            details: data.details ?? [],
            variants: type === 'kit' ? [] : data.variants ?? [],
            photos: cleanPhotos(data.photos) ?? [],
            instagram: cleanPosts(data.instagram) ?? [],
            seo: data.seo ?? { title: '', description: '' },
        },
    });
    // The opening stock of a new piece goes in the stock log as a restock.
    for (const v of product.variants) {
        await recordMovement({ product, colorId: v.colorId, size: v.size, from: 0, to: v.stock, reason: 'restock', by: byName(req) });
    }
    res.status(201).json({ data: await viewOf(product) });
});

router.patch('/:id', edit, validate(productPatchSchema), async (req, res) => {
    const { updatedAt: openedAt, ...patch } = req.body;
    if (patch.photos) patch.photos = cleanPhotos(patch.photos);
    if (patch.instagram) patch.instagram = cleanPosts(patch.instagram);
    await assertReferences(patch);

    // Written only if nobody saved in between (orders move stock too); otherwise read again and retry.
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const before = await find(req.params.id);
        const clean = { ...patch };
        if ((clean.type ?? before.type) === 'kit') {
            if (clean.type === 'kit' || clean.categoryId !== undefined || clean.categoryIds !== undefined) Object.assign(clean, { categoryId: '', categoryIds: [] });
        } else Object.assign(clean, categoryFields(clean, before));

        // The address follows the name while the piece is a draft that was never live; after that it is frozen, so a shared link never breaks.
        const everLive = before.status === 'active' || before.slugLocked || clean.status === 'active';
        if (clean.name && clean.name !== before.name && !everLive) clean.slug = await uniqueSlug(productSlugify(clean.name), before.id);
        if (everLive) clean.slugLocked = true;

        // Stock moved since the form was opened: keep today's counts for sizes the form already had, so a sale isn't undone.
        if (clean.variants && openedAt && openedAt.getTime() !== before.updatedAt.getTime()) {
            const current = new Map(before.variants.map((v) => [v.id, v.stock]));
            clean.variants = clean.variants.map((v) => (current.has(v.id) ? { ...v, stock: current.get(v.id) } : v));
        }

        await assertPublishable({ ...before, ...clean });
        // A piece still in a live kit can't leave the shop, or the kit couldn't be sent.
        if (clean.status && clean.status !== 'active' && before.type !== 'kit') {
            const kit = await kitHolding(before.id, { liveOnly: true });
            if (kit) throw new AppError(`${before.name} is in the kit ${kit.name}. Take it out of the kit, or unpublish the kit first.`, 409);
        }

        const written = await prisma.product.updateMany({ where: { id: before.id, updatedAt: before.updatedAt }, data: clean });
        if (!written.count) continue;

        const product = await find(before.id);
        // Stock typed into the product form is logged as a count correction.
        if (clean.variants) {
            for (const v of product.variants) {
                const was = before.variants.find((x) => x.id === v.id)?.stock ?? 0;
                await recordMovement({ product, colorId: v.colorId, size: v.size, from: was, to: v.stock, reason: 'correction', by: byName(req) });
            }
        }
        return res.json({ data: await viewOf(product) });
    }
    throw new AppError('This product was changed while saving. Please try again.', 409);
});

// A piece that sits in any kit can't be deleted, or the kit couldn't be sent.
router.delete('/:id', remove, async (req, res) => {
    const product = await find(req.params.id);
    const kit = await kitHolding(product.id);
    if (kit) throw new AppError(`${product.name} is in the kit ${kit.name}. Take it out of the kit first.`, 409);
    await prisma.product.delete({ where: { id: product.id } });
    res.status(204).end();
});

/** One change applied to many products: publish, archive, labels, sale, category. */
router.post('/bulk-update', edit, validate(bulkPatchSchema), async (req, res) => {
    const { ids, patch: { addCategoryId, removeCategoryId, ...patch } } = req.body;
    const rows = await prisma.product.findMany({ where: { id: { in: ids } } });
    const categoryIds = [patch.categoryId, addCategoryId].filter(Boolean);
    if (categoryIds.length) await assertReferences({ categoryIds });
    // Each piece's own list changes, so category changes are written one product at a time. Kits have no category.
    const touchesCategories = patch.categoryId !== undefined || addCategoryId || removeCategoryId;
    const categoriesFor = (row) => {
        let ids = categoriesOf(row);
        if (addCategoryId && !ids.includes(addCategoryId)) ids = [...ids, addCategoryId];
        if (removeCategoryId) ids = ids.filter((id) => id !== removeCategoryId);
        return categoryFields({ categoryIds: ids, ...(patch.categoryId !== undefined ? { categoryId: patch.categoryId } : {}) }, row);
    };

    // Publishing several at once runs the same checks as one at a time, and names the first that fails.
    for (const row of rows) {
        try {
            await assertPublishable({ ...row, ...patch, ...(touchesCategories && row.type !== 'kit' ? categoriesFor(row) : {}) });
        } catch (e) {
            throw new AppError(`${row.name}: ${e.message}`, 422);
        }
        if (patch.status && patch.status !== 'active' && row.type !== 'kit') {
            const kit = await kitHolding(row.id, { liveOnly: true });
            if (kit) throw new AppError(`${row.name} is in the kit ${kit.name}. Take it out of the kit, or unpublish the kit first.`, 409);
        }
    }
    const data = { ...patch, ...(patch.status === 'active' ? { slugLocked: true } : {}) };
    delete data.categoryId;
    if (Object.keys(data).length) await prisma.product.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data });
    if (touchesCategories) {
        for (const row of rows.filter((r) => r.type !== 'kit')) {
            await prisma.product.update({ where: { id: row.id }, data: categoriesFor(row) });
        }
    }
    res.json({ data: rows.length });
});

router.post('/bulk-delete', remove, validate(idsSchema), async (req, res) => {
    const rows = await prisma.product.findMany({ where: { id: { in: req.body.ids } }, select: { id: true, name: true } });
    const leaving = new Set(rows.map((r) => r.id));
    // A piece is only safe to delete if every kit holding it is going too.
    for (const row of rows) {
        const kits = await prisma.product.findMany({ where: { type: 'kit', kitItems: { has: row.id } }, select: { id: true, name: true } });
        const kept = kits.find((k) => !leaving.has(k.id));
        if (kept) throw new AppError(`${row.name} is in the kit ${kept.name}. Take it out of the kit first.`, 409);
    }
    const { count } = await prisma.product.deleteMany({ where: { id: { in: [...leaving] } } });
    res.json({ data: count });
});

/** A copy as a draft with stock at zero, for a new colourway or a similar piece. */
router.post('/:id/duplicate', edit, async (req, res) => {
    const { id, slug: srcSlug, createdAt, updatedAt, ...src } = await find(req.params.id);
    const slug = await uniqueSlug(`${srcSlug}-copy`);
    const copy = await prisma.product.create({
        data: {
            ...src,
            id: slug,
            slug,
            slugLocked: false,
            name: `${src.name} (copy)`,
            status: 'draft',
            pinnedBestseller: false,
            // An unset Json field reads as null, which Prisma won't write back.
            colorSettings: src.colorSettings ?? undefined,
            variants: src.variants.map((v) => ({ ...v, id: v.id.replace(id, slug), stock: 0 })),
        },
    });
    res.status(201).json({ data: await viewOf(copy) });
});

/** Moves every product in one category to another, so the first can be deleted. */
router.post('/reassign-category', edit, validate(reassignSchema), async (req, res) => {
    const { from, to } = req.body;
    if (from === to) throw new AppError('Pick a different category to move them to.', 422);
    await assertReferences({ categoryId: to });
    // Each piece in it swaps that category for the new one, keeping its others; the main one stays main.
    const rows = await prisma.product.findMany({ where: { OR: [{ categoryId: from }, { categoryIds: { has: from } }] } });
    for (const row of rows) {
        const ids = categoriesOf(row).map((id) => (id === from ? to : id));
        await prisma.product.update({ where: { id: row.id }, data: categoryFields({ categoryId: ids[0], categoryIds: ids }) });
    }
    res.json({ data: rows.length });
});

/** One size's stock, with the reason in the stock log. */
router.put('/:id/variants/:variantId/stock', edit, validate(stockSchema), async (req, res) => {
    const { product } = await setVariantStock({
        productId: req.params.id,
        variantId: req.params.variantId,
        stock: req.body.stock,
        reason: req.body.reason,
        by: byName(req),
    });
    res.json({ data: await viewOf(product) });
});

export default router;
