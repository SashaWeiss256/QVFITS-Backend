import prisma from '../../utils/db.mjs';

/**
 * A piece can sit in several categories (a set in both Sets and Gym).
 * `categoryIds` lists them all, the main one first; `categoryId` is the main
 * one, which names the piece on its card and in its breadcrumb. A kit has none.
 */

/** Every category a product sits in, main first. Products saved before the list existed have only `categoryId`. */
export const categoriesOf = (p) => [...new Set([p.categoryId, ...(p.categoryIds ?? [])])].filter(Boolean);

/** Whether a product sits in a category. */
export const inCategory = (p, id) => categoriesOf(p).includes(id);

/**
 * The two category fields to store for a write, or {} when the write sends neither.
 * A form that knows about several sends `categoryIds` (and the main one as `categoryId`).
 * An older form sends only `categoryId`: it replaces the main one and the rest are kept.
 * @param {{ categoryId?: string, categoryIds?: string[] }} sent
 * @param {{ categoryId?: string, categoryIds?: string[] }} [before] - the stored product, when editing
 */
export const categoryFields = (sent, before = {}) => {
    const hasList = sent.categoryIds !== undefined;
    const hasMain = sent.categoryId !== undefined;
    if (!hasList && !hasMain) return {};
    const oldMain = before.categoryId ?? '';
    const list = hasList ? sent.categoryIds : categoriesOf(before).filter((id) => id !== oldMain);
    const main = hasMain ? sent.categoryId : list.includes(oldMain) ? oldMain : list[0];
    const ids = [...new Set([main, ...list])].filter(Boolean);
    return { categoryId: ids[0] ?? '', categoryIds: ids };
};

/**
 * Products saved before a piece could sit in several categories get the list,
 * holding their one category, so filters that read the list find them. Runs on
 * start-up; does nothing once every product has it.
 */
export const ensureCategoryLists = async () => {
    const rows = await prisma.product.findMany({ select: { id: true, categoryId: true, categoryIds: true } });
    const missing = rows.filter((r) => r.categoryId && !r.categoryIds.includes(r.categoryId));
    for (const r of missing) {
        await prisma.product.update({ where: { id: r.id }, data: categoryFields({ categoryId: r.categoryId, categoryIds: r.categoryIds }) });
    }
    if (missing.length) console.info(`Products: category lists filled in for ${missing.length}`);
    return missing.length;
};
