/**
 * A customer's own orders.
 *
 * Separate from `read/orders.ts`, which serves the admin, and the separation is
 * the security property: **every query here is filtered by the actor's own
 * customer id**, so there is no argument a caller can pass that reaches
 * somebody else's order. The admin's reads take an order id and check a
 * permission; these take an id *and* the owner, and a mismatch is a miss rather
 * than a refusal — the customer learns nothing about whether the order exists.
 *
 * The DTOs are narrower too. An admin order carries internal notes, the staff
 * member who touched it and the cost of goods; none of that is a customer's
 * business, and a separate projection is what makes leaking it impossible
 * rather than merely unlikely.
 */
import { prisma, type Prisma } from '@buildkart/database';
import {
  describePaidWith,
  fromPaise,
  lineProgress,
  toPaise,
  mySiteOrdersSchema,
  parseAddressSnapshot,
  parseTaxBreakdown,
  parseVariantSnapshot,
  purchaseMeasurement,
  type MyActiveDeliveryDto,
  type MyInvoiceDto,
  type MyOrderDetailDto,
  type MyOrderListItemDto,
  type OrderStatus,
  type AddressSnapshot,
} from '@buildkart/shared';
import { ForbiddenError, type Actor } from '../actor.ts';
import { orderDeliveryPromise } from './delivery-promise.ts';
import { signInvoiceToken, verifyInvoiceToken } from './invoice-token.ts';
import { dateToIso, decimalToString } from '../dto.ts';

/** Narrows the actor, and gives the query its one non-negotiable filter. */
function customerIdOf(actor: Actor): string {
  if (actor.kind !== 'customer') {
    throw new ForbiddenError('Sign in to see your orders.');
  }
  return actor.customerId;
}

const LIST_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  paymentMethod: true,
  paymentStatus: true,
  grandTotal: true,
  placedAt: true,
  items: {
    orderBy: { id: 'asc' },
    select: {
      // Name, SKU and unit label are frozen inside `variantSnapshot`, not
      // stored as columns — so a rename never rewrites a past order.
      variantSnapshot: true,
      quantity: true,
      variant: { select: { image: { select: { media: { select: { r2Key: true } } } } } },
      product: {
        select: {
          handle: true,
          images: { orderBy: { position: 'asc' }, take: 1, select: { media: { select: { r2Key: true } } } },
        },
      },
    },
  },
} satisfies Prisma.OrderSelect;

type ListRow = Prisma.OrderGetPayload<{ select: typeof LIST_SELECT }>;

export async function listMyOrders(actor: Actor): Promise<MyOrderListItemDto[]> {
  const customerId = customerIdOf(actor);

  const rows = await prisma.order.findMany({
    where: { customerId },
    orderBy: { placedAt: 'desc' },
    // A shop this size will not have a customer past this in years, and an
    // unbounded list is a query nobody notices until it is slow.
    take: 100,
    select: LIST_SELECT,
  });

  return rows.map(toListItem);
}

/**
 * Whether an order went to a saved address: the same pincode and the same pin.
 *
 * An order placed from the address book copies the address's coordinate into
 * its snapshot exactly, so equality to a millionth of a degree (about 10 cm)
 * is a match and anything else is a different spot. An order with no pin —
 * placed at the counter, or before pins existed — matches no site.
 */
export function sameSpot(
  snapshot: Pick<AddressSnapshot, 'pincode' | 'latitude' | 'longitude'>,
  address: { pincode: string; latitude: string | null; longitude: string | null },
): boolean {
  if (snapshot.pincode !== address.pincode) return false;
  if (snapshot.latitude == null || snapshot.longitude == null) return false;
  if (address.latitude === null || address.longitude === null) return false;
  return (
    Math.abs(snapshot.latitude - Number(address.latitude)) < 1e-6 &&
    Math.abs(snapshot.longitude - Number(address.longitude)) < 1e-6
  );
}

/** Where each of a customer's orders went, newest first — the raw material for sites. */
export async function myOrderSpots(actor: Actor) {
  const customerId = customerIdOf(actor);
  const rows = await prisma.order.findMany({
    where: { customerId },
    orderBy: { placedAt: 'desc' },
    take: 500,
    select: { id: true, status: true, grandTotal: true, placedAt: true, addressSnapshot: true },
  });
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    grandTotal: decimalToString(row.grandTotal),
    placedAt: row.placedAt,
    spot: parseAddressSnapshot(row.addressSnapshot),
  }));
}

/** The customer's orders that went to one of their own saved addresses. */
export async function listMySiteOrders(actor: Actor, input: unknown): Promise<MyOrderListItemDto[]> {
  const customerId = customerIdOf(actor);
  const { addressId } = mySiteOrdersSchema.parse(input ?? {});
  const address = await prisma.address.findFirst({
    where: { id: addressId, customerId },
    select: { pincode: true, latitude: true, longitude: true },
  });
  if (!address) return [];

  const pin = {
    pincode: address.pincode,
    latitude: address.latitude === null ? null : address.latitude.toString(),
    longitude: address.longitude === null ? null : address.longitude.toString(),
  };
  const ids = (await myOrderSpots(actor)).filter((order) => sameSpot(order.spot, pin)).map((order) => order.id);
  if (ids.length === 0) return [];

  const rows = await prisma.order.findMany({
    where: { customerId, id: { in: ids.slice(0, 100) } },
    orderBy: { placedAt: 'desc' },
    select: LIST_SELECT,
  });
  return rows.map(toListItem);
}

function toListItem(order: ListRow): MyOrderListItemDto {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    grandTotal: decimalToString(order.grandTotal),
    placedAt: dateToIso(order.placedAt),
    itemCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
    /** Enough to draw a row without opening the order. */
    preview: order.items.slice(0, 3).map((item) => {
      const snapshot = parseVariantSnapshot(item.variantSnapshot);
      return {
        nameEn: snapshot.nameEn,
        nameHi: snapshot.nameHi ?? null,
        quantity: item.quantity,
        imageKey: item.variant?.image?.media.r2Key ?? item.product?.images[0]?.media.r2Key ?? null,
      };
    }),
  };
}

/**
 * A customer with more open orders than this is a trade account; the capsule
 * is a reminder, not the order list.
 */
const ACTIVE_DELIVERIES_MAX = 5;

/**
 * Past its promised time by this much, an order is one the shop delivered and
 * forgot to mark — not one the customer is still waiting on. Without the cut a
 * single unmarked order would sit on the home screen saying "any moment now"
 * for good.
 */
const OVERDUE_DROP_MS = 24 * 3_600_000;

/**
 * The customer's orders still on their way, each with its countdown — for the
 * capsule on the home screen. Latest order first: the one just placed is the
 * one the customer is looking for.
 *
 * The same promise the order page shows, from the same function, so the
 * capsule and the page cannot disagree about when the lorry arrives.
 */
export async function listMyActiveDeliveries(actor: Actor): Promise<MyActiveDeliveryDto[]> {
  const customerId = customerIdOf(actor);

  const rows = await prisma.order.findMany({
    where: { customerId, status: { in: ['PLACED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY'] } },
    orderBy: { placedAt: 'desc' },
    take: ACTIVE_DELIVERIES_MAX,
    select: {
      id: true,
      orderNumber: true,
      status: true,
      expectedDeliveryAt: true,
      autoConfirmAt: true,
      addressSnapshot: true,
      statusEvents: {
        where: { toStatus: 'CONFIRMED' },
        orderBy: { createdAt: 'asc' },
        select: { toStatus: true, createdAt: true },
      },
    },
  });

  const now = Date.now();
  const active: MyActiveDeliveryDto[] = [];
  for (const order of rows) {
    const delivery = await orderDeliveryPromise({
      status: order.status,
      expectedDeliveryAt: order.expectedDeliveryAt,
      pincode: parseAddressSnapshot(order.addressSnapshot).pincode || null,
      events: order.statusEvents,
      autoConfirmAt: order.autoConfirmAt,
    });
    if (!delivery || Date.parse(delivery.by) < now - OVERDUE_DROP_MS) continue;
    active.push({ id: order.id, orderNumber: order.orderNumber, status: order.status, delivery });
  }

  // Already latest first, from the query.
  return active;
}

export async function getMyOrder(actor: Actor, orderId: string): Promise<MyOrderDetailDto | null> {
  const customerId = customerIdOf(actor);

  const order = await prisma.order.findFirst({
    // Both, always. `findFirst` with the owner in the filter is what makes
    // another customer's id return null rather than their order.
    where: { id: orderId, customerId },
    select: {
      id: true,
      orderNumber: true,
      status: true,
      paymentMethod: true,
      paymentStatus: true,
      subtotal: true,
      discountTotal: true,
      discountCode: true,
      deliveryCharge: true,
      taxTotal: true,
      grandTotal: true,
      amountPaid: true,
      amountRefunded: true,
      walletApplied: true,
      unloadingCharge: true,
      cashbackAmount: true,
      cashbackStatus: true,
      cashbackReleaseAt: true,
      bulkPricingApplied: true,
      addressSnapshot: true,
      customerNote: true,
      placedAt: true,
      deliveredAt: true,
      expectedDeliveryAt: true,
      autoConfirmAt: true,
      buyerGstin: true,
      closedShortAt: true,
      closedShortReason: true,
      shipments: {
        orderBy: { number: 'asc' },
        select: {
          number: true,
          status: true,
          expectedDeliveryAt: true,
          deliveredAt: true,
          items: { select: { orderItemId: true, quantity: true, receivedQuantity: true } },
        },
      },
      items: {
        orderBy: { id: 'asc' },
        select: {
          id: true,
          variantSnapshot: true,
          quantity: true,
          orderedQuantity: true,
          unitPrice: true,
          lineTotal: true,
          taxableAmount: true,
          variant: { select: { image: { select: { media: { select: { r2Key: true } } } } } },
          product: {
            select: {
              handle: true,
              images: {
                orderBy: { position: 'asc' },
                take: 1,
                select: { media: { select: { r2Key: true } } },
              },
              // For the purchase report's items, in English like every
              // other id Google receives.
              category: { select: { nameEn: true } },
              brand: { select: { nameEn: true } },
            },
          },
        },
      },
      statusEvents: {
        orderBy: { createdAt: 'asc' },
        select: { toStatus: true, createdAt: true },
      },
      // The latest online payment, for "Paid with Visa •••• 4242".
      transactions: {
        where: {
          type: 'PAYMENT',
          status: 'SUCCESS',
          gateway: { in: ['RAZORPAY', 'PAYU'] },
        },
        orderBy: { occurredAt: 'desc' },
        take: 1,
        select: { instrument: true, instrumentDetail: true },
      },
    },
  });

  if (!order) return null;
  const online = order.transactions[0] ?? null;
  const address = parseAddressSnapshot(order.addressSnapshot);
  const delivery = await orderDeliveryPromise({
    status: order.status,
    expectedDeliveryAt: order.expectedDeliveryAt,
    pincode: address.pincode || null,
    events: order.statusEvents,
    autoConfirmAt: order.autoConfirmAt,
  });

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    paidWith: online
      ? describePaidWith(online.instrument, online.instrumentDetail as Record<string, unknown> | null)
      : null,
    // The same arithmetic as the ledger: total, less what was paid, plus
    // anything given back.
    amountDue: fromPaise(
      Math.max(
        0,
        toPaise(decimalToString(order.grandTotal)) -
          toPaise(decimalToString(order.amountPaid)) +
          toPaise(decimalToString(order.amountRefunded)),
      ),
    ),
    subtotal: decimalToString(order.subtotal),
    discountTotal: decimalToString(order.discountTotal),
    discountCode: order.discountCode,
    deliveryCharge: decimalToString(order.deliveryCharge),
    taxTotal: decimalToString(order.taxTotal),
    grandTotal: decimalToString(order.grandTotal),
    amountPaid: decimalToString(order.amountPaid),
    walletApplied: decimalToString(order.walletApplied),
    unloadingCharge: decimalToString(order.unloadingCharge),
    cashbackAmount: decimalToString(order.cashbackAmount),
    cashbackStatus: order.cashbackStatus,
    cashbackReleaseAt: dateToIso(order.cashbackReleaseAt),
    bulkPricingApplied: order.bulkPricingApplied,
    /*
     * The snapshot, not the live address row. The order shipped to what was
     * typed that day; a customer who has since edited their address book must
     * still see where this one actually went.
     */
    address,
    customerNote: order.customerNote,
    placedAt: dateToIso(order.placedAt),
    deliveredAt: order.deliveredAt ? dateToIso(order.deliveredAt) : null,
    buyerGstin: order.buyerGstin,
    items: order.items.map((item) => {
      const snapshot = parseVariantSnapshot(item.variantSnapshot);
      return {
        id: item.id,
        // The live handle, so "buy it again" links somewhere; null once the
        // product is deleted, while the frozen name still renders.
        handle: item.product?.handle ?? null,
        nameEn: snapshot.nameEn,
        nameHi: snapshot.nameHi ?? null,
        variantLabel: snapshot.optionValues.length > 0 ? snapshot.optionValues.join(' / ') : null,
        unitLabelEn: snapshot.unitLabelEn ?? null,
        unitLabelHi: snapshot.unitLabelHi ?? null,
        quantity: item.quantity,
        unitPrice: decimalToString(item.unitPrice),
        lineTotal: decimalToString(item.lineTotal),
        imageKey: item.variant?.image?.media.r2Key ?? item.product?.images[0]?.media.r2Key ?? null,
        orderedQuantity: item.orderedQuantity,
      };
    }),
    /** The visual timeline PLAN.md §6.8 asks for. */
    timeline: order.statusEvents.map((event) => ({
      status: event.toStatus,
      at: dateToIso(event.createdAt),
    })),
    delivery,
    ...myShipments(order),
    measurement: purchaseMeasurement(
      {
        orderNumber: order.orderNumber,
        status: order.status,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        amountPaid: decimalToString(order.amountPaid),
        placedAt: order.placedAt,
        taxTotal: decimalToString(order.taxTotal),
        deliveryCharge: decimalToString(order.deliveryCharge),
        unloadingCharge: decimalToString(order.unloadingCharge),
        walletApplied: decimalToString(order.walletApplied),
        discountCode: order.discountCode,
        lines: order.items.map((item) => {
          const snapshot = parseVariantSnapshot(item.variantSnapshot);
          return {
            handle: item.product?.handle ?? null,
            name: snapshot.nameEn,
            variant: snapshot.optionValues.length > 0 ? snapshot.optionValues.join(' / ') : null,
            category: item.product?.category?.nameEn ?? null,
            brand: item.product?.brand?.nameEn ?? null,
            quantity: item.quantity,
            taxableAmount: decimalToString(item.taxableAmount),
          };
        }),
      },
      new Date(),
    ),
    closedShort: order.closedShortAt
      ? { at: dateToIso(order.closedShortAt), reason: order.closedShortReason }
      : null,
  };
}

/**
 * The loads of the customer's order, and what is still to come.
 *
 * Called-back loads are left out — the customer never saw them leave. "Still
 * to come" is only for an order already sent in loads and not yet finished;
 * before the first load goes, the whole order is still to come and says so
 * without a list.
 */
function myShipments(order: {
  status: OrderStatus;
  items: Array<{ id: string; quantity: number; variantSnapshot: unknown }>;
  shipments: Array<{
    number: number;
    status: 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
    expectedDeliveryAt: Date | null;
    deliveredAt: Date | null;
    items: Array<{ orderItemId: string; quantity: number; receivedQuantity: number | null }>;
  }>;
}): Pick<MyOrderDetailDto, 'shipments' | 'stillToCome'> {
  const names = new Map(
    order.items.map((item) => {
      const snapshot = parseVariantSnapshot(item.variantSnapshot);
      return [
        item.id,
        {
          nameEn: snapshot.nameEn,
          nameHi: snapshot.nameHi ?? null,
          unitLabelEn: snapshot.unitLabelEn ?? null,
          unitLabelHi: snapshot.unitLabelHi ?? null,
        },
      ];
    }),
  );
  const loads = order.shipments.filter((shipment) => shipment.status !== 'CANCELLED');

  const shipments = loads.map((shipment) => ({
    number: shipment.number,
    status: shipment.status,
    expectedDeliveryAt: dateToIso(shipment.expectedDeliveryAt),
    deliveredAt: dateToIso(shipment.deliveredAt),
    items: shipment.items.flatMap((item) => {
      const name = names.get(item.orderItemId);
      return name
        ? [{ ...name, quantity: item.quantity, receivedQuantity: item.receivedQuantity }]
        : [];
    }),
  }));

  const inPlay = loads.length > 0 && order.status !== 'DELIVERED' && order.status !== 'CANCELLED';
  const progress = lineProgress(order.items, order.shipments);
  const stillToCome = inPlay
    ? order.items.flatMap((item) => {
        const left = progress.get(item.id)?.remaining ?? 0;
        const name = names.get(item.id);
        return left > 0 && name ? [{ ...name, quantity: left }] : [];
      })
    : [];

  return { shipments, stillToCome };
}

/**
 * The lines of a past order, as a cart would hold them.
 *
 * "Same order again" is a large contractor use case (PLAN.md §6.8), and this is
 * the whole of it: the storefront drops these into the cart cookie and sends
 * the shopper to the cart, where everything is repriced from today's catalogue.
 *
 * Deliberately returns *lines*, not an order. Reordering must not resurrect
 * last month's prices, and a function that placed the order directly would be
 * one refactor away from doing exactly that.
 */
export async function reorderLines(
  actor: Actor,
  orderId: string,
): Promise<Array<{ variantId: string; quantity: number }>> {
  const customerId = customerIdOf(actor);

  const order = await prisma.order.findFirst({
    where: { id: orderId, customerId },
    select: {
      items: {
        select: {
          quantity: true,
          orderedQuantity: true,
          variantId: true,
          variant: {
            select: {
              id: true,
              isActive: true,
              product: { select: { status: true } },
            },
          },
        },
      },
    },
  });

  if (!order) return [];

  /*
   * Only what can still be bought. A reorder that silently includes a
   * discontinued line would drop it at the cart with no explanation; leaving it
   * out here means the cart the customer lands on is one they can actually
   * check out.
   */
  return order.items.flatMap((item) =>
    item.variantId && item.variant?.isActive && item.variant.product.status === 'ACTIVE'
      ? // What the customer asked for, even if the order was closed short.
        [{ variantId: item.variantId, quantity: item.orderedQuantity ?? item.quantity }]
      : [],
  );
}

/**
 * The tax invoice for one delivered order.
 *
 * Null when the order is not the caller's, does not exist, **or has not been
 * delivered**. All three collapse to the same answer on purpose: an invoice is
 * a document asserting that goods were supplied, and it should not exist while
 * they are still on the van. Enforcing that here rather than by hiding a button
 * means guessing the URL gets a 404 rather than a document the shop later has
 * to explain.
 *
 * `deliveredAt` is the gate rather than `status === 'DELIVERED'`, because it is
 * the column that carries the date the invoice has to print. An order marked
 * delivered without one would produce an invoice with no date of supply.
 */
export async function getMyInvoice(
  actor: Actor,
  orderId: string,
): Promise<MyInvoiceDto | null> {
  return loadInvoice({ id: orderId, customerId: customerIdOf(actor) });
}

/**
 * The same invoice, reached by the signed token on its QR code.
 *
 * **No actor, deliberately.** Whoever is holding the printed sheet — an
 * accountant, a site supervisor, the shop checking its own paperwork — is not
 * signed in as the customer, and an invoice nobody but the buyer can verify
 * verifies nothing. The HMAC in the token is what stands in for the session,
 * and it authorises reading exactly this one delivered invoice.
 *
 * A bad or forged token is `null`, indistinguishable from an order that does
 * not exist.
 */
export async function getInvoiceByToken(token: string): Promise<MyInvoiceDto | null> {
  const orderId = verifyInvoiceToken(token);
  if (!orderId) return null;
  return loadInvoice({ id: orderId });
}

/**
 * The one query behind both entry points.
 *
 * The caller supplies the `where` that proves it may read this order — the
 * owner's customer id, or nothing at all when a verified token has already
 * done that job. Everything after it is identical, and two copies of an
 * invoice projection would be two chances for the signed-in view and the
 * scanned view to disagree about what was charged.
 */
async function loadInvoice(
  scope: { id: string; customerId?: string },
): Promise<MyInvoiceDto | null> {
  const order = await prisma.order.findFirst({
    where: { ...scope, status: 'DELIVERED', deliveredAt: { not: null } },
    select: {
      id: true,
      orderNumber: true,
      placedAt: true,
      deliveredAt: true,
      buyerGstin: true,
      addressSnapshot: true,
      paymentMethod: true,
      paymentStatus: true,
      amountPaid: true,
      subtotal: true,
      discountTotal: true,
      discountCode: true,
      deliveryCharge: true,
      taxTotal: true,
      grandTotal: true,
      taxInclusive: true,
      taxIntraState: true,
      taxBreakdown: true,
      items: {
        // A line closed short to nothing was never supplied, so it is not invoiced.
        where: { quantity: { gt: 0 } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          variantSnapshot: true,
          quantity: true,
          unitPrice: true,
          lineTotal: true,
          taxPercent: true,
          taxableAmount: true,
          taxAmount: true,
        },
      },
    },
  });

  // The `deliveredAt: { not: null }` filter above already guarantees this; the
  // check is here so the non-null assertion below is one TypeScript can see.
  if (!order || !order.deliveredAt) return null;

  const address = parseAddressSnapshot(order.addressSnapshot);

  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    verifyToken: signInvoiceToken(order.id),
    placedAt: dateToIso(order.placedAt),
    deliveredAt: dateToIso(order.deliveredAt),

    buyerName: address.name,
    buyerPhone: address.phone,
    buyerGstin: order.buyerGstin,
    address: {
      line1: address.line1,
      line2: address.line2 ?? null,
      landmark: address.landmark ?? null,
      city: address.city,
      state: address.state,
      pincode: address.pincode,
    },

    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    amountPaid: decimalToString(order.amountPaid),

    items: order.items.map((item) => {
      const snapshot = parseVariantSnapshot(item.variantSnapshot);
      return {
        id: item.id,
        nameEn: snapshot.nameEn,
        nameHi: snapshot.nameHi ?? null,
        variantLabel:
          snapshot.optionValues.length > 0 ? snapshot.optionValues.join(' · ') : null,
        hsnCode: snapshot.hsnCode ?? null,
        quantity: item.quantity,
        unitLabelEn: snapshot.unitLabelEn ?? null,
        unitPrice: decimalToString(item.unitPrice),
        lineTotal: decimalToString(item.lineTotal),
        // A percent, not money: `decimalToString` normalises to two places and
        // would render 18 as "18.00" for a column that reads "18%".
        taxPercent: Number(item.taxPercent),
        taxableAmount: decimalToString(item.taxableAmount),
        taxAmount: decimalToString(item.taxAmount),
      };
    }),

    subtotal: decimalToString(order.subtotal),
    discountTotal: decimalToString(order.discountTotal),
    discountCode: order.discountCode,
    deliveryCharge: decimalToString(order.deliveryCharge),
    taxTotal: decimalToString(order.taxTotal),
    grandTotal: decimalToString(order.grandTotal),

    taxInclusive: order.taxInclusive,
    taxIntraState: order.taxIntraState,
    taxBreakdown: parseTaxBreakdown(order.taxBreakdown),
  };
}
