/**
 * The home feed's split between what is remembered and what is priced.
 *
 * The bands are shared by every visitor for a minute; a distance price is not.
 * The failure worth a database test is the two getting mixed up — one shopper's
 * delivered price served to the next.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadCore, loadPrisma, resetDatabase, seedProduct, seedSettings, seedWarehouse } from '../testing/harness.ts';

let core: Awaited<ReturnType<typeof loadCore>>;
let prisma: Awaited<ReturnType<typeof loadPrisma>>;

const NEAR = { latitude: 23.2599, longitude: 77.4126 };
/** About 29 km by road from `NEAR`, further from the warehouse. */
const FAR = { latitude: 23.0599, longitude: 77.4126 };
const CEMENT = { baseAddition: '20.00', blockKm: 5, perBlockAddition: '10.00' };

before(async () => {
  core = await loadCore();
  prisma = await loadPrisma();
});

beforeEach(async () => {
  await resetDatabase();
  await seedSettings();
  core.clearReadCache();
});

async function carousel(productIds: string[], position = 0) {
  await prisma.homepageSection.create({
    data: { type: 'PRODUCT_CAROUSEL', titleEn: `Band ${position}`, position, isActive: true, configJson: { productIds } },
  });
}

function cards(feed: Awaited<ReturnType<typeof core.getHomeFeed>>, index = 0) {
  const section = feed.sections[index];
  assert.ok(section && 'products' in section, 'expected a product band');
  return section.products;
}

test('two shoppers are priced for their own location from one remembered page', async () => {
  const { product, variant } = await seedProduct({ handle: 'cement', price: '400.00', distance: CEMENT });
  await seedWarehouse({ code: 'A', from: NEAR, roadKm: 3, variantIds: [variant.id] });
  await carousel([product.id]);

  const [near] = cards(await core.getHomeFeed(NEAR));
  const [far] = cards(await core.getHomeFeed(FAR));
  const [unplaced] = cards(await core.getHomeFeed());
  const [nearAgain] = cards(await core.getHomeFeed(NEAR));

  assert.equal(near?.price, '420.00');
  assert.ok(Number(far?.price) > 420, `expected a dearer price further away, got ${far?.price}`);
  assert.equal(unplaced?.priceIsFrom, true);
  assert.equal(near?.priceIsFrom, false);
  assert.deepEqual(nearAgain, near);
});

test('a band keeps the owner’s order, and carries no database rows out', async () => {
  const a = await seedProduct({ handle: 'a', price: '10.00' });
  const b = await seedProduct({ handle: 'b', price: '20.00' });
  const c = await seedProduct({ handle: 'c', price: '30.00' });
  await carousel([c.product.id, a.product.id, b.product.id]);
  await carousel([b.product.id], 1);

  const feed = await core.getHomeFeed();
  assert.deepEqual(cards(feed).map((card) => card.handle), ['c', 'a', 'b']);
  assert.deepEqual(cards(feed, 1).map((card) => card.handle), ['b']);
  assert.ok(feed.sections.every((section) => !('rows' in section)));
});

test('a rate band stops at its limit', async () => {
  for (const handle of ['a', 'b', 'c']) {
    const { product } = await seedProduct({ handle, price: '10.00' });
    await prisma.product.update({ where: { id: product.id }, data: { isRateVolatile: true } });
  }
  await prisma.homepageSection.create({
    data: { type: 'RATE_TICKER', position: 0, isActive: true, configJson: { limit: 2 } },
  });
  assert.equal(cards(await core.getHomeFeed()).length, 2);
});

test('a changed price waits for the cache to clear, then shows', async () => {
  const { product, variant } = await seedProduct({ handle: 'sariya', price: '60.00' });
  await carousel([product.id]);
  assert.equal(cards(await core.getHomeFeed())[0]?.price, '60.00');

  await prisma.productVariant.update({ where: { id: variant.id }, data: { price: '65.00' } });
  assert.equal(cards(await core.getHomeFeed())[0]?.price, '60.00');

  core.clearReadCache();
  assert.equal(cards(await core.getHomeFeed())[0]?.price, '65.00');
});
