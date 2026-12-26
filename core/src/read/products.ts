/**
 * Product reads — the list, and everything the product form needs.
 *
 * The search here is the closest thing the admin has to the storefront's, so it
 * is written to be shared: name in both languages, handle, the `searchKeywords`
 * synonym column ("saria/sariya/rebar"), SKU, and any filterable custom field.
 * The pure pieces are exported separately so they can be tested without a
 * database, and reused by a storefront query that will differ only in its
 * visibility filters.
 */
import { prisma, type Prisma } from '@buildkart/database';
import {
  emptyVariantDraft,
  formatMetafieldCell,
  isRunnableRuleSet,
  matrixKeyToValues,
  normalizeMoney,
  PRODUCT_PAGE_SIZE,
  type ProductListQuery,
  toStoreInputValue,
} from '@buildkart/shared';
import type { ProductFormInitialDto, QuoteMaterial } from '@buildkart/shared';
import { actorCan, assertPermission, type Actor } from '../actor.ts';
import { tagRuleWhere, type CategoryRuleSet } from '../membership.ts';
import { loadRuleSets } from '../category-rule-sets.ts';
import { decimalToString, toProductListItemDto } from '../dto.ts';
import { mediaContext } from '../media.ts';
import {
  listProductMetafieldDefinitions,
} from './metafields.ts';
import type { ProductFilterOptionsDto, ProductFormOptionsDto, ProductListResultDto } from '@buildkart/shared';
export type { ProductFilterOptionsDto, ProductFormOptionsDto, ProductListResultDto };








/**
 * Price and stock live on the variant, so sorting by them means sorting the
 * relation. With one variant per product this is exact; a multi-variant catalog
 * will need a denormalised column on Product to stay exact.
 */
export function productOrderBy(sort: string): Prisma.ProductOrderByWithRelationInput[] {
  switch (sort) {
    case 'name':
      return [{ nameEn: 'asc' }];
    case 'priceLow':
      return [{ variants: { _count: 'desc' } }, { nameEn: 'asc' }];
    case 'priceHigh':
      return [{ variants: { _count: 'desc' } }, { nameEn: 'desc' }];
    case 'stockLow':
      return [{ updatedAt: 'desc' }];
    default:
      return [{ updatedAt: 'desc' }];
  }
}

/**
 * The filter, given a query and any product ids whose custom fields matched.
 *
 * Split out from the lookup that finds those ids so it can be tested without a
 * database — the OR branch is easy to get wrong in a way that silently widens
 * or narrows every search on the screen.
 */
export function buildProductWhere(
  query: ProductListQuery,
  metafieldOwnerIds: readonly string[] = [],
  /**
   * The filtered category's rule, already loaded. Passed in rather than fetched
   * so this stays testable without a database — the same reason
   * `metafieldOwnerIds` arrives this way.
   *
   * The category's own rule only. Filtering the list by a parent deliberately
   * does not roll up its children the way the storefront page does: here the
   * filter answers "what is filed under this category", and rolling children in
   * would make "I moved these products out — did it work?" unanswerable.
   */
  categoryRule: Pick<CategoryRuleSet, 'autoMatch' | 'autoRules'> | null = null,
): Prisma.ProductWhereInput {
  const ruleWhere =
    query.categoryId && categoryRule
      ? tagRuleWhere(categoryRule.autoRules, categoryRule.autoMatch)
      : null;

  return {
    ...(query.status !== 'ALL' ? { status: query.status } : {}),
    // No runnable rule: the plain scalar, exactly as before.
    ...(query.categoryId && !ruleWhere ? { categoryId: query.categoryId } : {}),
    /*
     * With a rule, membership is assigned-or-gathered — and it goes under AND,
     * because the search below owns the top-level OR. Two `OR` keys in one
     * object literal is not an error, it is the second silently replacing the
     * first, and every category-filtered search would return the wrong rows.
     */
    ...(ruleWhere
      ? { AND: [{ OR: [{ categoryId: query.categoryId }, ruleWhere] }] }
      : {}),
    ...(query.brandId ? { brandId: query.brandId } : {}),
    ...(query.tagId ? { tags: { some: { tagId: query.tagId } } } : {}),
    ...(query.q
      ? {
          OR: [
            { nameEn: { contains: query.q } },
            { nameHi: { contains: query.q } },
            { handle: { contains: query.q } },
            { searchKeywords: { contains: query.q } },
            { variants: { some: { sku: { contains: query.q } } } },
            // Matching on `valueText` rather than inside the JSON value is the
            // reason that denormalised column exists — MySQL cannot index
            // inside JSON.
            ...(metafieldOwnerIds.length > 0 ? [{ id: { in: [...metafieldOwnerIds] } }] : []),
          ],
        }
      : {}),
  };
}

/**
 * Product ids whose *filterable* custom fields match the search term.
 *
 * A separate lookup rather than a relation filter because `Metafield.ownerId`
 * is polymorphic and carries no foreign key, so Prisma has no relation to
 * traverse. Restricted to filterable definitions so the search stays
 * predictable — an internal note should not surface a product the owner was
 * searching a brand for.
 */
async function matchingMetafieldOwnerIds(term: string | undefined): Promise<string[]> {
  if (!term) return [];
  const rows = await prisma.metafield.findMany({
    where: {
      ownerType: 'PRODUCT',
      valueText: { contains: term },
      definition: { is: { isFilterable: true } },
    },
    select: { ownerId: true },
    take: 500,
  });
  return rows.map((row) => row.ownerId);
}

const LIST_SELECT = {
  id: true,
  handle: true,
  nameEn: true,
  nameHi: true,
  status: true,
  scheduledPublishAt: true,
  hasVariants: true,
  updatedAt: true,
  category: { select: { id: true, nameEn: true } },
  brand: { select: { nameEn: true } },
  images: {
    orderBy: { position: 'asc' },
    take: 1,
    select: { media: { select: { r2Key: true } } },
  },
  tags: {
    select: { tag: { select: { id: true, nameEn: true, scope: true, badgeTone: true } } },
  },
  variants: {
    select: {
      price: true,
      compareAtPrice: true,
      stockQty: true,
      lowStockThreshold: true,
      isActive: true,
    },
  },
} satisfies Prisma.ProductSelect;

export async function listProducts(
  actor: Actor,
  query: ProductListQuery,
): Promise<ProductListResultDto> {
  assertPermission(actor, 'catalog:read');

  // One extra query, only when a category filter is active, and in parallel.
  const [ownerIds, ruleSets] = await Promise.all([
    matchingMetafieldOwnerIds(query.q),
    query.categoryId ? loadRuleSets([query.categoryId]) : Promise.resolve(null),
  ]);
  const where = buildProductWhere(
    query,
    ownerIds,
    (query.categoryId ? ruleSets?.get(query.categoryId) : null) ?? null,
  );

  const [rows, total, categories, brands, tags] = await Promise.all([
    prisma.product.findMany({
      where,
      orderBy: productOrderBy(query.sort),
      skip: (query.page - 1) * PRODUCT_PAGE_SIZE,
      take: PRODUCT_PAGE_SIZE,
      select: LIST_SELECT,
    }),
    prisma.product.count({ where }),
    /*
     * This list feeds the filter dropdown, and its rules double as the source
     * for working out which categories each row's tags land it in. One query
     * either way — the rules ride along on the query the filter needs anyway.
     */
    prisma.category.findMany({
      orderBy: [{ position: 'asc' }, { nameEn: 'asc' }],
      select: {
        id: true,
        nameEn: true,
        autoMatch: true,
        autoRules: { select: { tagId: true, operator: true } },
      },
    }),
    prisma.brand.findMany({ orderBy: { nameEn: 'asc' }, select: { id: true, nameEn: true } }),
    prisma.tag.findMany({
      orderBy: [{ scope: 'desc' }, { nameEn: 'asc' }],
      select: { id: true, nameEn: true, scope: true },
    }),
  ]);

  /*
   * Which categories each product lands in — the same rule the category page
   * runs as SQL, read from the other end. `LIST_SELECT` already loaded every
   * row's tag ids, so this is an in-memory pass over 25 rows, not a query.
   */
  const ruleCategories = categories.filter((category) => isRunnableRuleSet(category.autoRules));

  return {
    products: rows.map((row) => toProductListItemDto(row, ruleCategories)),
    total,
    totalPages: Math.max(1, Math.ceil(total / PRODUCT_PAGE_SIZE)),
    filters: {
      categories: categories.map((c) => ({ id: c.id, nameEn: c.nameEn })),
      brands,
      tags,
    },
  };
}

/** Just the name, for a page title. See the note in `read/categories.ts`. */
export async function getProductName(id: string): Promise<string | null> {
  const row = await prisma.product.findUnique({ where: { id }, select: { nameEn: true } });
  return row?.nameEn ?? null;
}

/**
 * Everything the product form needs besides the product itself.
 *
 * Shared by create and edit so the two cannot drift — a select that offers
 * different categories depending on how you got there is the kind of
 * inconsistency nobody reports but everybody notices.
 */
export async function getProductFormOptions(actor: Actor): Promise<ProductFormOptionsDto> {
  assertPermission(actor, 'catalog:write');

  const [categoryRows, brands, tags, metafieldDefinitions, warehouses] = await Promise.all([
    prisma.category.findMany({
      orderBy: [{ position: 'asc' }, { nameEn: 'asc' }],
      select: {
        id: true,
        nameEn: true,
        // So the form can say a category already puts the product on Today's Rates.
        isRateVolatile: true,
        parent: { select: { nameEn: true } },
        autoMatch: true,
        // Slug-keyed: the form holds tag *names*, slugifies them, and evaluates
        // these rules in the browser as the tags are edited.
        autoRules: { select: { operator: true, tag: { select: { slug: true } } } },
      },
    }),
    prisma.brand.findMany({ orderBy: { nameEn: 'asc' }, take: 200, select: { nameEn: true } }),
    prisma.tag.findMany({ orderBy: { nameEn: 'asc' }, take: 200, select: { nameEn: true } }),
    listProductMetafieldDefinitions(),
    prisma.warehouse.findMany({
      where: { isActive: true },
      orderBy: [{ name: 'asc' }],
      select: { id: true, name: true, code: true },
    }),
  ]);

  // Only the rates still on offer, plus which one a new product starts on.
  // A product already sitting on a retired rate keeps it — the form merges its
  // own current rate back into this list.
  const taxRates = await prisma.taxRate.findMany({
    where: { isActive: true },
    orderBy: [{ position: 'asc' }, { percent: 'asc' }],
    select: { id: true, name: true, percent: true, isDefault: true, isActive: true, position: true },
  });

  /*
   * Only the categories that actually gather by rule. The form shows which of
   * them a product falls into as its tags change, so shipping the rules lets it
   * answer that in the browser rather than asking the server per keystroke.
   */
  const ruleCategories = categoryRows
    .filter((category) => isRunnableRuleSet(category.autoRules))
    .map((category) => ({
      id: category.id,
      nameEn: category.nameEn,
      autoMatch: category.autoMatch,
      autoRules: category.autoRules.map((rule) => ({
        tagSlug: rule.tag.slug,
        operator: rule.operator,
      })),
    }));

  return {
    ruleCategories,
    categories: categoryRows.map((category) => ({
      id: category.id,
      nameEn: category.nameEn,
      parentName: category.parent?.nameEn ?? null,
      isRateVolatile: category.isRateVolatile,
    })),
    warehouses,
    canEditWarehouseStock: actorCan(actor, 'delivery:write'),
    brandSuggestions: brands.map((brand) => brand.nameEn),
    metafieldDefinitions,
    tagSuggestions: tags.map((tag) => tag.nameEn),
    mediaCtx: mediaContext(),
    taxRates: taxRates.map((rate) => ({
      id: rate.id,
      name: rate.name,
      percent: decimalToString(rate.percent),
      isDefault: rate.isDefault,
      isActive: rate.isActive,
      position: rate.position,
      // Not counted here: the product form has no use for it and the count
      // would cost a join on a screen that opens constantly.
      productCount: 0,
    })),
    defaultTaxRateId: taxRates.find((rate) => rate.isDefault)?.id ?? null,
  };
}

/**
 * Renders a Date as the `YYYY-MM-DDTHH:mm` a datetime-local input expects, in
 * **store time**. It used to use the process's own zone, which on the API's
 * UTC server showed (and saved) a 10am schedule as 10am UTC — 3:30pm in India.
 */
export function toLocalInputValue(date: Date | null): string {
  return toStoreInputValue(date);
}


/** Null when there is no such product, so the caller can 404. */
export async function getProductForForm(
  actor: Actor,
  id: string,
): Promise<ProductFormInitialDto | null> {
  assertPermission(actor, 'catalog:write');

  const product = await prisma.product.findUnique({
    where: { id },
    include: {
      brand: { select: { nameEn: true } },
      tags: { include: { tag: { select: { nameEn: true } } } },
      images: {
        orderBy: { position: 'asc' },
        include: {
          media: { select: { id: true, r2Key: true, filename: true, altTextEn: true } },
        },
      },
      options: { orderBy: { position: 'asc' }, include: { values: true } },
      variants: {
        orderBy: { position: 'asc' },
        include: {
          tiers: { orderBy: { position: 'asc' } },
          quoteOption: { select: { material: true, baseUnitsPerSaleUnit: true } },
          warehouseStock: { select: { warehouseId: true, quantity: true } },
        },
      },
      _count: { select: { orderItems: true } },
    },
  });

  if (!product) return null;

  const storedMetafields = await prisma.metafield.findMany({
    where: { ownerType: 'PRODUCT', ownerId: product.id },
  });

  const axes = product.options.map((option) => ({
    id: option.id,
    name: option.name,
    values: option.values
      .slice()
      .sort((a, b) => a.position - b.position)
      .map((value) => value.value),
  }));

  // A variant points at the product's image row; the form speaks media ids.
  const mediaIdByImage = new Map(product.images.map((image) => [image.id, image.mediaId]));

  // Decimal is a class instance and cannot cross the Server Component boundary,
  // so every money value becomes a normalised two-place string here.
  const variants = product.variants.map((variant) =>
    emptyVariantDraft({
      id: variant.id,
      matrixKey: variant.matrixKey,
      optionValues: matrixKeyToValues(variant.matrixKey),
      sku: variant.sku ?? '',
      price: normalizeMoney(variant.price.toString()),
      compareAtPrice: variant.compareAtPrice ? normalizeMoney(variant.compareAtPrice.toString()) : '',
      tiers: variant.tiers.map((tier) => ({
        id: tier.id,
        threshold:
          tier.minQuantity !== null
            ? String(tier.minQuantity)
            : normalizeMoney(tier.minAmount!.toString()),
        unitPrice: normalizeMoney(tier.unitPrice.toString()),
      })),
      costPerItem: variant.costPerItem ? normalizeMoney(variant.costPerItem.toString()) : '',
      unitLabelEn: variant.unitLabelEn ?? '',
      unitLabelHi: variant.unitLabelHi ?? '',
      stockQty: String(variant.stockQty),
      // What the form started from, so saving applies only the change.
      stockQtyLoaded: String(variant.stockQty),
      lowStockThreshold: String(variant.lowStockThreshold),
      inventoryPolicy: variant.inventoryPolicy,
      inventoryTracked: variant.inventoryTracked,
      barcode: variant.barcode ?? '',
      imageMediaId: variant.imageId ? (mediaIdByImage.get(variant.imageId) ?? null) : null,
      isActive: variant.isActive,
      distanceBaseAddition: normalizeMoney(variant.distanceBaseAddition.toString()),
      // Trailing zeros trimmed, like the tax rate: "5", not "5.00".
      distanceBlockKm: String(Number(variant.distanceBlockKm)),
      distancePerBlockAddition: normalizeMoney(variant.distancePerBlockAddition.toString()),
      quoteCoverage: variant.quoteOption
        ? String(Number(variant.quoteOption.baseUnitsPerSaleUnit))
        : '',
      warehouseStock: Object.fromEntries(
        variant.warehouseStock.map((row) => [row.warehouseId, String(row.quantity)]),
      ),
    }),
  );

  // One material for the product: the one its live variants are linked as.
  const quoteMaterial =
    (product.variants.find((variant) => variant.isActive && variant.quoteOption)?.quoteOption
      ?.material as QuoteMaterial | undefined) ?? null;

  // Values return to the form as the same raw cell text the form submits, so
  // the round trip goes through one formatter and one parser.
  const metafieldValues: Record<string, string> = {};
  for (const stored of storedMetafields) {
    if (stored.definitionId) {
      metafieldValues[stored.definitionId] = formatMetafieldCell(stored.value, stored.type);
    }
  }

  return {
    id: product.id,
    nameEn: product.nameEn,
    nameHi: product.nameHi ?? '',
    handle: product.handle,
    bodyHtmlEn: product.bodyHtmlEn ?? '',
    bodyHtmlHi: product.bodyHtmlHi ?? '',
    faqsEn: product.faqsEn ?? '',
    faqsHi: product.faqsHi ?? '',
    returnPolicyEn: product.returnPolicyEn ?? '',
    returnPolicyHi: product.returnPolicyHi ?? '',
    status: product.status,
    scheduledPublishAt: toLocalInputValue(product.scheduledPublishAt),
    categoryId: product.categoryId,
    brandName: product.brand?.nameEn ?? '',
    productType: product.productType ?? '',
    tagNames: product.tags.map((link) => link.tag.nameEn),
    images: product.images.map((image) => ({
      id: image.media.id,
      r2Key: image.media.r2Key,
      filename: image.media.filename,
      altTextEn: image.altTextEn ?? image.media.altTextEn,
    })),
    taxRateId: product.taxRateId,
    // Trailing zeros trimmed: the form shows "18", not "18.00".
    taxPercent: String(Number(product.taxPercent)),
    taxInclusive: product.taxInclusive,
    hsnCode: product.hsnCode ?? '',
    isRateVolatile: product.isRateVolatile,
    quoteMaterial,
    bulkTierBasis: product.bulkTierBasis,
    pricingKind: product.pricingKind,
    searchKeywords: product.searchKeywords ?? '',
    seoTitle: product.seoTitle ?? '',
    seoDescriptionEn: product.seoDescriptionEn ?? '',
    orderItemCount: product._count.orderItems,
    updatedAt: product.updatedAt.toISOString(),
    metafieldValues,
    axes,
    variants: variants.length > 0 ? variants : [emptyVariantDraft()],
  };
}
