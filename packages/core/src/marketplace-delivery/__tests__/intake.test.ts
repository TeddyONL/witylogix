import { describe, expect, it, vi } from "vitest";
import {
  fingerprintMarketplaceDeliveryPayload,
  ingestMarketplaceDeliveryOrder,
  MarketplaceDeliveryConflictError,
  type MarketplaceDeliveryRepository,
} from "../index.js";

interface StoredOrder {
  externalOrderFingerprint: string | null;
  id: string;
}

interface StoredShipment {
  id: string;
}

const orderInput = { externalOrderId: "checkout-123", totalPrice: 1250, currency: "KES" };
const fingerprint = fingerprintMarketplaceDeliveryPayload(orderInput);

function repository(
  existing: { order: StoredOrder; shipment: StoredShipment | null } | null = null,
): MarketplaceDeliveryRepository<StoredOrder, StoredShipment, object, object> {
  return {
    findByExternalOrder: vi.fn().mockResolvedValue(existing),
    createOrderAndShipment: vi.fn().mockResolvedValue({
      order: { id: "order-1", externalOrderFingerprint: fingerprint },
      shipment: { id: "shipment-1" },
    }),
  };
}

describe("marketplace delivery intake", () => {
  it("fingerprints object payloads independent of key order", () => {
    expect(fingerprintMarketplaceDeliveryPayload({ amount: 1250, currency: "KES" }))
      .toBe(fingerprintMarketplaceDeliveryPayload({ currency: "KES", amount: 1250 }));
  });

  it("creates the order and shipment together for a new external order", async () => {
    const store = repository();

    const result = await ingestMarketplaceDeliveryOrder(store, {
      shopId: "shop-1",
      externalOrderId: "checkout-123",
      fingerprint,
      order: { id: "order-data" },
      shipment: { id: "shipment-data" },
    });

    expect(result).toEqual({
      order: { id: "order-1", externalOrderFingerprint: fingerprint },
      shipment: { id: "shipment-1" },
      created: true,
    });
    expect(store.createOrderAndShipment).toHaveBeenCalledOnce();
  });

  it("returns an identical replay without creating another shipment", async () => {
    const existing = {
      order: { id: "order-existing", externalOrderFingerprint: fingerprint },
      shipment: { id: "shipment-existing" },
    };
    const store = repository(existing);

    const result = await ingestMarketplaceDeliveryOrder(store, {
      shopId: "shop-1",
      externalOrderId: "checkout-123",
      fingerprint,
      order: {},
      shipment: {},
    });

    expect(result).toEqual({ ...existing, created: false });
    expect(store.createOrderAndShipment).not.toHaveBeenCalled();
  });

  it("rejects reuse of an external order ID with changed details", async () => {
    const store = repository({
      order: { id: "order-existing", externalOrderFingerprint: "different" },
      shipment: { id: "shipment-existing" },
    });

    await expect(ingestMarketplaceDeliveryOrder(store, {
      shopId: "shop-1",
      externalOrderId: "checkout-123",
      fingerprint,
      order: {},
      shipment: {},
    })).rejects.toBeInstanceOf(MarketplaceDeliveryConflictError);
  });

  it("rejects an existing order that has no shipment to replay", async () => {
    const store = repository({
      order: { id: "order-existing", externalOrderFingerprint: fingerprint },
      shipment: null,
    });

    await expect(ingestMarketplaceDeliveryOrder(store, {
      shopId: "shop-1",
      externalOrderId: "checkout-123",
      fingerprint,
      order: {},
      shipment: {},
    })).rejects.toBeInstanceOf(MarketplaceDeliveryConflictError);
  });

  it("recovers a concurrent insert only when its saved fingerprint matches", async () => {
    const store = repository();
    vi.mocked(store.createOrderAndShipment).mockRejectedValueOnce({ code: "P2002" });
    vi.mocked(store.findByExternalOrder)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        order: { id: "order-race", externalOrderFingerprint: fingerprint },
        shipment: { id: "shipment-race" },
      });

    const result = await ingestMarketplaceDeliveryOrder(store, {
      shopId: "shop-1",
      externalOrderId: "checkout-123",
      fingerprint,
      order: {},
      shipment: {},
    });

    expect(result.created).toBe(false);
    expect(result.order.id).toBe("order-race");
  });
});
