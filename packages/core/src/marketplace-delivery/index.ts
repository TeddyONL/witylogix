import { createHash } from "node:crypto";

export class MarketplaceDeliveryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarketplaceDeliveryConflictError";
  }
}

export interface MarketplaceDeliveryRecord<TOrder, TShipment> {
  order: TOrder;
  shipment: TShipment | null;
}

export interface MarketplaceDeliveryRepository<
  TOrder extends { externalOrderFingerprint: string | null },
  TShipment,
  TOrderData,
  TShipmentData,
> {
  findByExternalOrder(
    shopId: string,
    externalOrderId: string,
  ): Promise<MarketplaceDeliveryRecord<TOrder, TShipment> | null>;
  createOrderAndShipment(
    order: TOrderData,
    shipment: TShipmentData,
  ): Promise<{ order: TOrder; shipment: TShipment }>;
}

export function fingerprintMarketplaceDeliveryPayload(payload: unknown): string {
  return createHash("sha256")
    .update(stableSerialize(payload))
    .digest("hex");
}

export async function ingestMarketplaceDeliveryOrder<
  TOrder extends { externalOrderFingerprint: string | null },
  TShipment,
  TOrderData,
  TShipmentData,
>(
  repository: MarketplaceDeliveryRepository<TOrder, TShipment, TOrderData, TShipmentData>,
  input: {
    shopId: string;
    externalOrderId: string;
    fingerprint: string;
    order: TOrderData;
    shipment: TShipmentData;
  },
): Promise<{ order: TOrder; shipment: TShipment; created: boolean }> {
  const existing = await repository.findByExternalOrder(input.shopId, input.externalOrderId);
  if (existing) return resolveReplay(existing, input.fingerprint);

  try {
    const created = await repository.createOrderAndShipment(input.order, input.shipment);
    return { ...created, created: true };
  } catch (error) {
    if (!isUniqueConstraintViolation(error)) throw error;

    const raced = await repository.findByExternalOrder(input.shopId, input.externalOrderId);
    if (!raced) throw error;
    return resolveReplay(raced, input.fingerprint);
  }
}

function resolveReplay<TOrder extends { externalOrderFingerprint: string | null }, TShipment>(
  existing: MarketplaceDeliveryRecord<TOrder, TShipment>,
  fingerprint: string,
): { order: TOrder; shipment: TShipment; created: false } {
  if (existing.order.externalOrderFingerprint !== fingerprint) {
    throw new MarketplaceDeliveryConflictError(
      "This external order ID was already used with different order details",
    );
  }
  if (!existing.shipment) {
    throw new MarketplaceDeliveryConflictError(
      "The marketplace order exists without its delivery shipment; reconcile it before retrying",
    );
  }

  return { order: existing.order, shipment: existing.shipment, created: false };
}

function isUniqueConstraintViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = error.code;
  return code === "P2002" || code === "23505";
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableSerialize(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
