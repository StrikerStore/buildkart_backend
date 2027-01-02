/**
 * The shop's read surface.
 *
 * Every procedure here is `publicProcedure`, and that word means what
 * `api/src/trpc.ts` says it means: no signed-in *human* is required, but a
 * valid service token still is. A shopper reading a category page has no
 * account; the storefront app calling on their behalf is still one of ours.
 *
 * Kept in its own router rather than added to `catalog` because the two answer
 * different questions. `catalog.productList` returns what exists, including
 * drafts, low-stock counts and internal tags, and is gated on `catalog:read`.
 * These return what is *published*, in a narrower shape. Mixing them in one
 * router would put an admin-gated procedure one typo away from a public one.
 *
 * Inputs are declared with zod here rather than passed through as `unknown`.
 * That is the opposite of the mutation convention next door, and deliberately:
 * these arrive from a **query string a stranger can edit**, so the boundary is
 * where a page number of `1e9` or a hundred option filters should be refused —
 * before it reaches a query planner.
 */
import { z } from 'zod';
import {
  cachedRead,
  confirmRazorpayPayment,
  handlePayuReturn,
  listSavedCards,
  removeSavedCard,
  reportPaymentFailed,
  startOnlinePayment,
  getCategoryPage,
  getCollectionPage,
  getHomeFeed,
  getProductPage,
  listCategoryNav,
  listCollections,
  deleteMyAddress,
  getInvoiceByToken,
  getMyInvoice,
  getMyOrder,
  getMyProfile,
  getMyWallet,
  getCatalogFeed,
  getSitemap,
  listCartCoupons,
  listMyActiveDeliveries,
  listMyAddresses,
  listMyOrders,
  listMySiteOrders,
  listMySites,
  listMySavedLists,
  getMySavedList,
  createMySavedList,
  renameMySavedList,
  deleteMySavedList,
  setMySavedListItem,
  registerMyDevice,
  unregisterMyDevice,
  listMyNotifications,
  markMyNotificationsRead,
  listMyAlerts,
  saveMyAlert,
  deleteMyAlert,
  listStorefrontRates,
  getStorefrontRateHistory,
  listMyWalletEntries,
  listServiceableAreas,
  placeCustomerOrder,
  requestCodOtp,
  placeLocation,
  priceCart,
  recordProductSignal,
  recordAnonymousVisit,
  recordStorefrontVisit,
  requestOtp,
  estimateQuote,
  requestPincode,
  submitEnquiry,
  reorderLines,
  resolveCustomerSession,
  resolveDeviceLocation,
  saveMyAddress,
  searchPlaces,
  cardsByHandles,
  searchProducts,
  suggestProducts,
  updateMyProfile,
  verifyOtp,
  getMyPrivacy,
  recordBannerConsent,
  saveMyPrivacy,
  saveMyEmail,
  saveMyNominee,
  getMyDataExport,
  listMyPrivacyRequests,
  createMyPrivacyRequest,
  cancelMyPrivacyRequest,
  getMyErasure,
  requestErasureCode,
  confirmMyErasure,
  cancelMyErasure,
} from '@buildkart/core';
// The query schemas come from `shared`, not `core`: they are part of this
// API's public input surface, and a client naming one must not have to depend
// on the package that reaches the database.
import {
  appNotificationsQuerySchema,
  cartCouponsSchema,
  deviceLocationSchema,
  mySiteOrdersSchema,
  placeLocationSchema,
  placeSearchSchema,
  priceCartSchema,
  quoteEstimateSchema,
  rateHistorySchema,
  storefrontCardsByHandlesSchema,
  storefrontListQuerySchema,
  storefrontPointSchema,
  storefrontProductQuerySchema,
  storefrontSuggestSchema,
  storefrontPageQuerySchema,
} from '@buildkart/shared';
import type { ActionResult, CustomerSessionDto } from '@buildkart/shared';
import { customerProcedure, publicProcedure, router } from '../trpc.ts';
import { createCustomerToken, CUSTOMER_SESSION_TTL_SECONDS } from '../auth/customer-session.ts';

export const storefrontRouter = router({
  /*
   * Banners and every homepage section, resolved. One call, one page. The
   * point is optional: an older client that sends none sees distance-priced
   * products at their "from" price.
   */
  home: publicProcedure
    .input(storefrontPointSchema.optional())
    .query(({ input }) => getHomeFeed(input ?? {})),

  /** The category tree behind the header strip and the nav sheet. */
  categoryNav: publicProcedure.query(() => cachedRead('categoryNav', listCategoryNav)),

  /*
   * `null` for a missing category rather than a thrown NOT_FOUND.
   *
   * The caller is a Next route that has to render `notFound()` itself, and a
   * tRPC error would arrive there as an exception it must catch and translate
   * back into the same thing. Returning the absence as a value keeps that
   * translation out of every page.
   */
  category: publicProcedure.input(storefrontPageQuerySchema).query(({ input }) => {
    const { slug, ...query } = input;
    return getCategoryPage(slug, query);
  }),

  collections: publicProcedure.query(() => listCollections()),

  collection: publicProcedure.input(storefrontPageQuerySchema).query(({ input }) => {
    const { slug, ...query } = input;
    return getCollectionPage(slug, query);
  }),

  product: publicProcedure
    .input(storefrontProductQuerySchema)
    .query(({ input }) => {
      const { handle, ...point } = input;
      return getProductPage(handle, point);
    }),

  search: publicProcedure
    .input(storefrontListQuerySchema)
    .query(({ input }) => searchProducts(input)),

  /*
   * The search box's dropdown, as the shopper types.
   *
   * Its own procedure rather than `search` with a smaller page, because `search`
   * has no smaller page: it always pays for a count and for the facets, and the
   * facets alone are four queries including a 2,000-row option scan. That is the
   * right price for a results page and the wrong one for a keystroke.
   */
  suggest: publicProcedure
    .input(storefrontSuggestSchema)
    .query(({ input }) => suggestProducts(input)),

  /** Recently-viewed: the browser holds handles, the shop holds the prices. */
  cardsByHandles: publicProcedure
    .input(storefrontCardsByHandlesSchema)
    .query(({ input }) => {
      const { handles, ...point } = input;
      return cardsByHandles(handles, point);
    }),

  /*
   * The cart's totals.
   *
   * A query, not a mutation: it changes nothing, and a shopper reloading the
   * cart page should not be warned about resubmitting. The input carries ids
   * and quantities only — `priceCartSchema` has no field for a price, which is
   * what makes a browser-held cart safe to hold.
   */
  priceCart: publicProcedure.input(priceCartSchema).query(({ input }) => priceCart(input)),

  /*
   * Every running code, judged against this cart.
   *
   * Separate from `priceCart` rather than a field on it: the cart page needs
   * totals on every render and the coupon list only when the sheet is opened,
   * and folding them together would make every cart render evaluate every
   * discount in the shop.
   */
  coupons: publicProcedure.input(cartCouponsSchema).query(({ input }) => listCartCoupons(input)),

  /*
   * "Where am I, and do you deliver here?"
   *
   * The storefront's front door. A phone can give a coordinate in one tap but
   * cannot give a pincode, and a pincode is what every delivery charge hangs
   * off — so the coordinate is resolved here, where the geocoding key lives and
   * where a client cannot simply claim a serviced area.
   *
   * Public: nobody is signed in when they first land.
   */
  resolveLocation: publicProcedure
    .input(deviceLocationSchema)
    .query(({ input }) => resolveDeviceLocation(input)),

  /*
   * Localities matching a typed query, for the customer who will not share
   * their location.
   *
   * Returns coordinates and no pincode, deliberately: a hit only centres the
   * map, and the pin the customer then drags is what decides serviceability.
   * That is what stops this becoming a pincode picker by another name.
   */
  searchPlaces: publicProcedure
    .input(placeSearchSchema)
    .query(({ input }) => searchPlaces(input.q, input.sessionToken)),

  /*
   * The coordinate of a picked Google autocomplete suggestion, which arrives
   * as a place ID only. Null when the shop is not on Google or the lookup
   * failed; like `searchPlaces`, it only moves the map.
   */
  placeLocation: publicProcedure
    .input(placeLocationSchema)
    .query(({ input }) => placeLocation(input.placeId, input.sessionToken)),

  /**
   * Every area the shop delivers to.
   *
   * No longer used by the location picker, which now takes a coordinate or a
   * saved address and nothing else. Kept because it is still the honest answer
   * to "where do you deliver" on an informational page.
   */
  areas: publicProcedure.query(() => listServiceableAreas()),

  /*
   * Every public URL, for `sitemap.xml`. Paths only: this service does not know
   * the storefront's domain, and guessing one would put a wrong origin in the
   * sitemap the first time a staging deploy generated it.
   */
  sitemap: publicProcedure.query(() => getSitemap()),

  /*
   * Every active product as Meta's catalog takes it, for the storefront's
   * `/feeds/meta.csv`. Image keys, not URLs — the storefront owns the CDN
   * address, as it does for every other image.
   */
  catalogFeed: publicProcedure.query(() => getCatalogFeed()),

  /*
   * "Tell me when you deliver here." The one unauthenticated *write* on this
   * router, and the input is `unknown` because core owns the schema — the same
   * convention every mutation next door follows, and the opposite of the reads
   * above, whose inputs come from a query string a stranger can edit.
   */
  requestArea: publicProcedure.input(z.unknown()).mutation(({ input }) => requestPincode(input)),

  /*
   * Get a quote: a list of jobs, priced. A read like `priceCart`, and bounded
   * the same way: the schema caps the jobs and every size in them.
   */
  quoteEstimate: publicProcedure
    .input(quoteEstimateSchema)
    .query(({ input }) => estimateQuote(input)),

  /*
   * The Contact us form and rate requests. Public, so a guest can send one. The
   * address and the signed-in customer come off the context: a caller must not
   * be able to name its own, or attach a message to someone else's account.
   */
  submitEnquiry: publicProcedure.input(z.unknown()).mutation(({ ctx, input }) =>
    submitEnquiry(input, {
      clientIp: ctx.clientIp,
      customerId: ctx.actor.kind === 'customer' ? ctx.actor.customerId : null,
    }),
  ),

  /*
   * A shopper viewed a product, opened it from search, or added it to the
   * cart — the signals the TRENDING band ranks. The client IP comes off the
   * context, as for `requestOtp`: it is what makes a repeat from the same
   * shopper one vote, so a caller must not be able to name its own.
   */
  recordProductSignal: publicProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => recordProductSignal(input, ctx.clientIp)),

  /*
   * One storefront session event, forwarded by the website's `/api/t` route
   * with the session and visitor cookies it minted. Public: most visitors are
   * not signed in, and the actor is used only to note who the session was
   * when one is.
   */
  recordVisit: publicProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => recordStorefrontVisit(ctx.actor, input)),

  /*
   * A visit from a browser that has not said yes to analytics, forwarded by
   * the website's `/api/v` route: one more (or, on `retract`, one fewer) on a
   * daily tally. Public, and deliberately blind to the actor — the website
   * sends it without the customer's session, and nothing here would use it.
   */
  recordAnonymousVisit: publicProcedure
    .input(z.unknown())
    .mutation(({ input }) => recordAnonymousVisit(input)),

  /*
   * The cookie banner's answer, for the record. Public: the answer has to be
   * provable whether or not anyone is signed in. Filed under the banner's own
   * random id, and on the account too when the actor is a customer.
   */
  recordConsent: publicProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => recordBannerConsent(ctx.actor, input)),

  // --- sign-in ------------------------------------------------------------

  /*
   * Ask for a code.
   *
   * Public: the whole point is that the caller has no account yet. The client
   * IP comes off the context rather than the payload — a caller that could
   * name its own address could sidestep the rate limit by inventing one.
   */
  requestOtp: publicProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => requestOtp(input, ctx.clientIp)),

  /*
   * Spend a code, and mint the session.
   *
   * The token is minted **here**, not in core: this service is the only holder
   * of the signing key, which is the whole reason that key moved (see
   * `auth/session.ts`). Core checks the code and names the customer; turning
   * that into a credential is this layer's job.
   *
   * The token is returned in the body rather than as a Set-Cookie, because the
   * storefront — not this API — owns the cookie the browser sees. It stores it
   * httpOnly and sends it back as `x-customer-token`.
   */
  verifyOtp: publicProcedure
    .input(z.unknown())
    .mutation(async ({ input }): Promise<ActionResult<CustomerSessionDto>> => {
      const result = await verifyOtp(input);
      if (!result.ok) return result;

      const token = await createCustomerToken({
        sub: result.data.id,
        phone: result.data.phone,
      });

      return {
        ok: true,
        data: {
          ...result.data,
          token,
          expiresInSeconds: CUSTOMER_SESSION_TTL_SECONDS,
        },
      };
    }),

  /**
   * Who is signed in, or null.
   *
   * `publicProcedure`, not `customerProcedure`, and deliberately: the header
   * asks this on every render, including for the vast majority of visitors who
   * are not signed in. A 401 is the wrong answer to "is anyone signed in?" —
   * null is.
   */
  me: publicProcedure.query(({ ctx }) =>
    ctx.actor.kind === 'customer'
      ? resolveCustomerSession({ customerId: ctx.actor.customerId })
      : null,
  ),

  /**
   * A round trip that proves the session is real.
   *
   * Unlike `me`, this refuses an anonymous caller — it is what a protected page
   * calls to decide whether to redirect to sign-in.
   */
  requireMe: customerProcedure.query(({ ctx }) =>
    resolveCustomerSession({ customerId: ctx.actor.customerId }),
  ),

  // --- orders -------------------------------------------------------------

  /*
   * Placing the order.
   *
   * `customerProcedure`, so an anonymous caller gets a clean 401 the storefront
   * can redirect on. The input is `unknown` because core owns `placeOrderSchema`
   * — and that schema is the security boundary here: it has no field for a
   * price, a discount amount, a delivery charge or a payment, so a crafted
   * request has nothing to say about any of them.
   */
  placeOrder: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => placeCustomerOrder(ctx.actor, input)),

  /*
   * Cash on delivery is confirmed with a WhatsApp code before it is placed.
   * Same payload as `placeOrder`; the code goes to the account's own phone.
   */
  requestCodOtp: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => requestCodOtp(ctx.actor, input, ctx.clientIp)),

  // --- paying online ------------------------------------------------------

  /*
   * Online orders are written only after the gateway confirms the money, so
   * "Pay" opens a payment session instead of placing anything. Core decides
   * which gateway takes the chosen option; the browser is only told where to go.
   */
  startPayment: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => startOnlinePayment(ctx.actor, input)),

  /** Razorpay's modal succeeded. Core checks the signature and reads the payment back. */
  confirmRazorpay: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => confirmRazorpayPayment(ctx.actor, input)),

  /** The customer closed the gateway, or it declined. */
  paymentFailed: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => reportPaymentFailed(ctx.actor, input)),

  /*
   * PayU's return POST, relayed by the storefront's route handler.
   *
   * `publicProcedure` because the POST arrives cross-site from PayU and carries
   * no customer session. That is safe: the hash proves PayU sent it, and the
   * order is written only on PayU's own server-to-server `verify_payment`.
   */
  payuReturn: publicProcedure
    .input(z.unknown())
    .mutation(({ input }) => handlePayuReturn(input)),

  savedCards: customerProcedure.query(({ ctx }) => listSavedCards(ctx.actor)),

  removeSavedCard: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => removeSavedCard(ctx.actor, input)),

  myOrders: customerProcedure.query(({ ctx }) => listMyOrders(ctx.actor)),

  // --- the mobile app's extras --------------------------------------------

  /*
   * Today's rates: every rate-volatile variant with today's list price, the
   * previous store day's and a 30-day series — read from the price ledger.
   * Public, like the catalogue it summarises.
   */
  rates: publicProcedure.query(() => listStorefrontRates()),

  /** One rate's daily closes over 7, 30 or 90 store days; null off sale. */
  rateHistory: publicProcedure.input(rateHistorySchema).query(({ input }) => getStorefrontRateHistory(input)),

  /*
   * The address book as sites: each address with what has been ordered to it,
   * matched by pincode and pin. Read-only — no order row points at an address.
   */
  mySites: customerProcedure.query(({ ctx }) => listMySites(ctx.actor)),

  mySiteOrders: customerProcedure
    .input(mySiteOrdersSchema)
    .query(({ ctx, input }) => listMySiteOrders(ctx.actor, input)),

  /*
   * Saved lists. Ids and quantities only — the app prices a list with
   * `priceCart` when it shows it, so a list is always at today's rates.
   */
  myLists: customerProcedure.query(({ ctx }) => listMySavedLists(ctx.actor)),

  myList: customerProcedure.input(z.unknown()).query(({ ctx, input }) => getMySavedList(ctx.actor, input)),

  createList: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => createMySavedList(ctx.actor, input)),

  renameList: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => renameMySavedList(ctx.actor, input)),

  deleteList: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => deleteMySavedList(ctx.actor, input)),

  setListItem: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => setMySavedListItem(ctx.actor, input)),

  /*
   * App notifications. A phone registers its Expo push token after sign-in and
   * drops it on sign-out; the inbox holds what was sent, read or not.
   */
  registerDevice: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => registerMyDevice(ctx.actor, input)),

  unregisterDevice: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => unregisterMyDevice(ctx.actor, input)),

  myNotifications: customerProcedure
    .input(appNotificationsQuerySchema.optional())
    .query(({ ctx, input }) => listMyNotifications(ctx.actor, input)),

  markNotificationsRead: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => markMyNotificationsRead(ctx.actor, input)),

  /*
   * Price and stock alerts. Checked every ten minutes by the app-alerts job
   * against the price and stock the shop already keeps.
   */
  myAlerts: customerProcedure.query(({ ctx }) => listMyAlerts(ctx.actor)),

  saveAlert: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => saveMyAlert(ctx.actor, input)),

  deleteAlert: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => deleteMyAlert(ctx.actor, input)),

  /*
   * The orders still on their way, with their countdowns — polled by the home
   * screen's capsule while it is open, so kept to what that one bar draws.
   */
  myActiveDeliveries: customerProcedure.query(({ ctx }) => listMyActiveDeliveries(ctx.actor)),

  /*
   * Null for an order that is not this customer's, rather than FORBIDDEN. The
   * customer learns nothing about whether it exists, and the route renders its
   * own 404 without translating an exception.
   */
  myOrder: customerProcedure
    .input(z.object({ id: z.string().trim().min(1).max(64) }))
    .query(({ ctx, input }) => getMyOrder(ctx.actor, input.id)),

  /*
   * The tax invoice, once the order has actually been delivered.
   *
   * Null for an order that is not this customer's **or has not been delivered
   * yet** — `getMyInvoice` folds both into the same answer. The delivery gate
   * lives there rather than only on the button, because an invoice is a
   * document asserting goods were supplied, and guessing this URL for an order
   * still on the van should produce nothing.
   */
  myInvoice: customerProcedure
    .input(z.object({ id: z.string().trim().min(1).max(64) }))
    .query(({ ctx, input }) => getMyInvoice(ctx.actor, input.id)),

  /*
   * The same invoice, opened from the QR printed on it.
   *
   * **Public**, and that is the point: the accountant checking a supplier's
   * paperwork is not signed in as the customer. The signed token stands in for
   * the session and authorises exactly one delivered invoice — see
   * `invoice-token.ts`. A forged token returns null, the same as a missing one.
   */
  invoiceByToken: publicProcedure
    .input(z.object({ token: z.string().trim().min(1).max(160) }))
    .query(({ input }) => getInvoiceByToken(input.token)),

  /** The lines of a past order, to be repriced by today's catalogue. */
  reorder: customerProcedure
    .input(z.object({ id: z.string().trim().min(1).max(64) }))
    .query(({ ctx, input }) => reorderLines(ctx.actor, input.id)),

  // --- account ------------------------------------------------------------

  /*
   * Every one of these reads the customer id off the actor, never off the
   * input — so none of them takes an argument naming whose account to touch,
   * and there is nothing to tamper with.
   */
  myProfile: customerProcedure.query(({ ctx }) => getMyProfile(ctx.actor)),

  updateProfile: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => updateMyProfile(ctx.actor, input)),

  /** WhatsApp updates, WhatsApp offers and the synced cookie answers. */
  myPrivacy: customerProcedure.query(({ ctx }) => getMyPrivacy(ctx.actor)),

  savePrivacy: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => saveMyPrivacy(ctx.actor, input)),

  // --- the customer's rights (DPDP Act §§11-14) ---------------------------

  saveEmail: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => saveMyEmail(ctx.actor, input)),

  saveNominee: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => saveMyNominee(ctx.actor, input)),

  /** Everything held about them, as JSON. Recorded as an answered access request. */
  myDataExport: customerProcedure.query(({ ctx }) => getMyDataExport(ctx.actor)),

  myPrivacyRequests: customerProcedure.query(({ ctx }) => listMyPrivacyRequests(ctx.actor)),

  createPrivacyRequest: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => createMyPrivacyRequest(ctx.actor, input)),

  cancelPrivacyRequest: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => cancelMyPrivacyRequest(ctx.actor, input)),

  /*
   * "Delete my account": a code on WhatsApp, then a week to change their mind.
   * The client IP comes off the context, as for `requestOtp`, so the code's
   * rate limit cannot be dodged by naming a different one.
   */
  myErasure: customerProcedure.query(({ ctx }) => getMyErasure(ctx.actor)),

  requestErasureCode: customerProcedure.mutation(({ ctx }) => requestErasureCode(ctx.actor, ctx.clientIp)),

  confirmErasure: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => confirmMyErasure(ctx.actor, input)),

  cancelErasure: customerProcedure.mutation(({ ctx }) => cancelMyErasure(ctx.actor)),

  myAddresses: customerProcedure.query(({ ctx }) => listMyAddresses(ctx.actor)),

  saveAddress: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => saveMyAddress(ctx.actor, input)),

  deleteAddress: customerProcedure
    .input(z.unknown())
    .mutation(({ ctx, input }) => deleteMyAddress(ctx.actor, input)),

  /** Balance, what expires soon, cashback still on its way, and the rules. */
  wallet: customerProcedure.query(({ ctx }) => getMyWallet(ctx.actor)),

  walletEntries: customerProcedure
    .input(z.unknown())
    .query(({ ctx, input }) => listMyWalletEntries(ctx.actor, input)),
});
