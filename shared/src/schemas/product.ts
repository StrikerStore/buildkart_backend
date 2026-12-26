import { z } from 'zod';
import { actionErrorFromZod, optionalText, type ActionResult } from './common.ts';
import { optionAxisSchema, variantRowSchema } from './variant.ts';
import { metafieldValuesSchema } from './metafield.ts';
import { productTaxFields } from './tax.ts';
import { PRICING_KINDS } from '../delivery-pricing.ts';
import { QUOTE_MATERIALS } from '../material-estimator.ts';
import {
  BULK_TIER_BASES,
  MATRIX_SEPARATOR,
  MAX_OPTION_AXES,
  MAX_VARIANTS,
  validateTierLadder,
} from '../variants.ts';

export const PRODUCT_STATUSES = ['DRAFT', 'ACTIVE', 'ARCHIVED'] as const;
export type ProductStatusValue = (typeof PRODUCT_STATUSES)[number];

export const INVENTORY_POLICIES = ['DENY', 'CONTINUE'] as const;

const handleField = z
  .string()
  .trim()
  .toLowerCase()
  .max(191)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and hyphens only')
  .optional()
  .or(z.literal('').transform(() => undefined));

const nullableId = z
  .string()
  .max(64)
  .nullish()
  .transform((v) => (v === '' || v === undefined ? null : v));

/**
 * How a product's price behaves with distance (see `delivery-pricing.ts`).
 *
 * FLAT, the default, is the same price everywhere with delivery charged on the
 * order. DISTANCE adds each variant's own figures (`variantDistanceFields`) to
 * every unit, and delivers free. One choice for the product; the figures are
 * per variant, because a 50 kg bag costs more to carry than a 25 kg one.
 */
export const productDeliveryPricingFields = {
  pricingKind: z.enum(PRICING_KINDS).default('FLAT'),
};

/**
 * One schema covers a product with or without options.
 *
 * A product with no axes still has exactly one variant row, keyed on the empty
 * string. Treating "no options" as a one-row matrix rather than a separate
 * shape means create and update take the same payload, and turning variants on
 * later is a data change rather than a different code path.
 */
export const productInputSchema = z
  .object({
    nameEn: z.string().trim().min(1, 'Enter a product name').max(255),
    nameHi: optionalText(255),
    handle: handleField,

    bodyHtmlEn: optionalText(50_000),
    bodyHtmlHi: optionalText(50_000),

    /**
     * Questions this product gets asked, and its return terms.
     *
     * Two blocks of rich text rather than structured rows: the owner writes
     * both in one go, and both are per product because they genuinely differ —
     * cement is not returnable once the bag is open, a sealed bathroom fitting
     * is. A shop-wide policy page cannot say both, and the customer is deciding
     * on this product's page.
     *
     * Sanitised in `write/products.ts` alongside the description, not here: the
     * schema says what may be *sent*, the writer decides what is stored.
     */
    faqsEn: optionalText(20_000),
    faqsHi: optionalText(20_000),
    returnPolicyEn: optionalText(5_000),
    returnPolicyHi: optionalText(5_000),

    status: z.enum(PRODUCT_STATUSES).default('DRAFT'),
    /** ISO string from a datetime-local input; null clears any schedule. */
    scheduledPublishAt: z
      .string()
      .trim()
      .nullish()
      .transform((v) => (v === '' || v === undefined ? null : v)),

    categoryId: nullableId,

    /**
     * Free text rather than an id: brands are created on demand, the same way
     * tags are, because a catalog's brand list is discovered while entering it.
     * Resolved to a Brand row by slug server-side.
     */
    brandName: optionalText(191),

    productType: optionalText(191),
    tagNames: z.array(z.string().trim().min(1).max(191)).max(50).default([]),

    /** Media ids in display order. Position is the array index. */
    imageMediaIds: z.array(z.string().max(64)).max(30).default([]),

    /*
     * Tax is per product, not per variant: the GST rate follows HSN
     * classification, which is a property of the goods rather than the pack
     * size. A 50 kg bag of cement and a 25 kg bag are the same rate, and putting
     * this on the variant would multiply the entry burden across a twelve-row
     * matrix for a value identical in every row.
     */
    ...productTaxFields,

    ...productDeliveryPricingFields,

    isRateVolatile: z.boolean().default(false),
    /**
     * Which Get a quote material this product is sold as, with each variant's
     * `quoteCoverage`. Null takes it out of quotes; absent (an import) leaves
     * the stored links alone.
     */
    quoteMaterial: z.enum(QUOTE_MATERIALS).nullish(),
    /** How this product's bulk ladders are read. One choice for the product. */
    bulkTierBasis: z.enum(BULK_TIER_BASES).default('QUANTITY'),
    searchKeywords: optionalText(1000),
    seoTitle: optionalText(255),
    seoDescriptionEn: optionalText(1000),

    /** Raw cell text per definition; parsed server-side by the field's type. */
    metafields: metafieldValuesSchema,

    axes: z.array(optionAxisSchema).max(MAX_OPTION_AXES).default([]),
    variants: z.array(variantRowSchema).min(1, 'A product needs at least one price').max(MAX_VARIANTS),
  })
  .refine((v) => new Set(v.variants.map((r) => r.matrixKey)).size === v.variants.length, {
    message: 'Two variants ended up with the same option combination.',
    path: ['variants'],
  })
  .superRefine((v, ctx) => {
    for (const [index, row] of v.variants.entries()) {
      if (row.compareAtPrice === undefined || Number(row.compareAtPrice) > Number(row.price)) continue;
      ctx.addIssue({
        code: 'custom',
        message: 'MRP must be higher than the selling price.',
        path: ['variants', index, 'compareAtPrice'],
      });
    }
  })
  /* The ladder rules, through the one shared validator. See `schemas/variant.ts`. */
  .superRefine((v, ctx) => {
    for (const [index, row] of v.variants.entries()) {
      for (const problem of validateTierLadder(v.bulkTierBasis, row.price, row.tiers)) {
        ctx.addIssue({ code: 'custom', message: problem, path: ['variants', index, 'tiers'] });
      }
    }
  })
  .refine(
    (v) =>
      v.variants.every(
        (r) =>
          (r.matrixKey === '' ? 0 : r.matrixKey.split(MATRIX_SEPARATOR).length) === v.axes.length,
      ),
    {
      message: 'The options and the variant rows do not match. Reload and try again.',
      path: ['variants'],
    },
  )
  .refine((v) => v.axes.length > 0 || v.variants.length === 1, {
    message: 'A product without options can only have one price.',
    path: ['variants'],
  })
  .refine((v) => v.status !== 'ACTIVE' || v.scheduledPublishAt === null, {
    message: 'A product that is already active cannot also be scheduled.',
    path: ['scheduledPublishAt'],
  });

export type ProductInput = z.infer<typeof productInputSchema>;

/** What the form calls each variant field, for the error that names it. */
const VARIANT_FIELD_LABELS: Record<string, string> = {
  sku: 'SKU',
  price: 'Price',
  compareAtPrice: 'MRP',
  tiers: 'Bulk price',
  costPerItem: 'Cost per item',
  unitLabelEn: 'Unit',
  unitLabelHi: 'Unit (Hindi)',
  stockQty: 'Stock',
  stockQtyLoaded: 'Stock',
  lowStockThreshold: 'Low stock alert',
  barcode: 'Barcode',
  distanceBaseAddition: 'Distance base',
  distanceBlockKm: 'Distance block',
  distancePerBlockAddition: 'Distance addition',
  quoteCoverage: 'Quote coverage',
  warehouseStock: 'Warehouse stock',
};

/**
 * `actionErrorFromZod`, naming the variant and field behind a `variants` error.
 *
 * Flattened, "Enter an amount like 410" is no help on a twelve-row matrix. A
 * product without options has one row and needs no naming, so it is left alone.
 */
export function productInputError(error: z.ZodError, input: unknown): ActionResult<never> {
  const result = actionErrorFromZod(error);
  if (result.ok) return result;

  const rows = (input as { variants?: Array<{ matrixKey?: unknown }> } | null)?.variants;
  const messages = new Set<string>();
  for (const issue of error.issues) {
    const [root, index, field] = issue.path;
    if (root !== 'variants' || typeof index !== 'number') continue;
    const key = Array.isArray(rows) ? rows[index]?.matrixKey : undefined;
    if (typeof key !== 'string' || key === '') continue;
    const label = VARIANT_FIELD_LABELS[String(field)] ?? String(field ?? 'variant');
    messages.add(`${key.split(MATRIX_SEPARATOR).join(' / ')} (${label}): ${issue.message}`);
  }

  const [first] = messages;
  if (!first) return result;
  const more = messages.size - 1;
  return {
    ...result,
    fieldErrors: {
      ...result.fieldErrors,
      variants: more > 0 ? `${first} ${more} more to fix in the variants.` : first,
    },
  };
}

/** Query state for the product index, mirrored into the URL. */
export const productListQuerySchema = z.object({
  q: z.string().trim().max(191).optional(),
  status: z.enum(['ALL', ...PRODUCT_STATUSES]).default('ALL'),
  categoryId: z.string().max(64).optional(),
  brandId: z.string().max(64).optional(),
  tagId: z.string().max(64).optional(),
  sort: z.enum(['updated', 'name', 'priceLow', 'priceHigh', 'stockLow']).default('updated'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
export type ProductListQuery = z.infer<typeof productListQuerySchema>;

export const PRODUCT_PAGE_SIZE = 25;
