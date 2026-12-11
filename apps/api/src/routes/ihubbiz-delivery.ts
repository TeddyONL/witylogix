import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  fingerprintMarketplaceDeliveryPayload,
  ingestMarketplaceDeliveryOrder,
  MarketplaceDeliveryConflictError,
} from "@witylogix/core/marketplace-delivery";
import { ihubbizDeliveryOrderSchema } from "@witylogix/validators";
import { ZodError } from "zod";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { tenantContext } from "../middleware/tenant.js";

async function ihubbizDeliveryRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook("preHandler", requireAuth);
  fastify.addHook("preHandler", tenantContext);

  fastify.post("/orders", async (request: FastifyRequest, reply: FastifyReply) => {
    await requireRole("SUPER_ADMIN", "ADMIN", "DISPATCHER")(request, reply);

    try {
      const payload = ihubbizDeliveryOrderSchema.parse(request.body);
      const shopId = request.shopId;
      const pickupLocation = payload.pickupLocationId
        ? await request.tenantDb.location.findFirst({
          where: { id: payload.pickupLocationId, shopId },
          select: { id: true },
        })
        : await request.tenantDb.location.findFirst({
          where: { shopId, isDefault: true },
          select: { id: true },
        });

      if (!pickupLocation) {
        return reply.status(409).send({
          success: false,
          error: {
            code: "PICKUP_LOCATION_REQUIRED",
            message: "Configure a default pickup location for this shop before accepting delivery orders",
          },
        });
      }

      const fingerprint = fingerprintMarketplaceDeliveryPayload(payload);
      const shipmentSuffix = createHash("sha256")
        .update(`${shopId}:${payload.externalOrderId}`)
        .digest("hex")
        .slice(0, 20)
        .toUpperCase();
      const lineItems = payload.items.map((item) => ({
        productId: item.productId ?? item.sku ?? null,
        variantId: item.variantId ?? null,
        sku: item.sku ?? null,
        title: item.name,
        quantity: item.quantity,
        price: item.unitPrice,
        weight: item.weight ?? null,
      }));
      const coordinates = payload.delivery.latitude !== undefined &&
        payload.delivery.longitude !== undefined
        ? { lat: payload.delivery.latitude, lng: payload.delivery.longitude }
        : undefined;

      const orderData = {
        shopId,
        externalOrderId: payload.externalOrderId,
        externalOrderNumber: payload.externalOrderNumber,
        source: "IHUBBIZ",
        currency: payload.currency,
        externalOrderFingerprint: fingerprint,
        customerName: payload.customer.name,
        customerEmail: payload.customer.email,
        customerPhone: payload.customer.phone,
        addressLine1: payload.delivery.addressLine1,
        addressLine2: payload.delivery.addressLine2,
        city: payload.delivery.city,
        province: payload.delivery.province,
        postalCode: payload.delivery.postalCode,
        country: payload.delivery.country,
        deliveryLocation: coordinates,
        deliveryDate: payload.delivery.deliveryDate ? new Date(payload.delivery.deliveryDate) : undefined,
        totalPrice: payload.totalPrice,
        itemCount: payload.items.reduce((count, item) => count + item.quantity, 0),
        lineItems,
        requireOTPConfirmation: true,
        trackingToken: randomUUID().replace(/-/g, "").slice(0, 16),
        tags: ["marketplace", "ihubbiz"],
        notes: payload.notes,
        metadata: {
          sourcePlatform: "IHUBBIZ",
          paymentMode: payload.paymentMode,
          paymentStatus: payload.paymentStatus,
          paymentReference: payload.paymentReference ?? null,
        },
      };

      const shipmentData = {
        shopId,
        locationId: pickupLocation.id,
        shipmentNumber: `IHB-${shipmentSuffix}`,
        trackingNumber: randomUUID().replace(/-/g, "").slice(0, 20).toUpperCase(),
        deliveryMethod: "LOCAL_DELIVERY" as const,
        recipientName: payload.customer.name,
        recipientPhone: payload.customer.phone,
        recipientEmail: payload.customer.email,
        addressLine1: payload.delivery.addressLine1,
        addressLine2: payload.delivery.addressLine2,
        city: payload.delivery.city,
        province: payload.delivery.province,
        postalCode: payload.delivery.postalCode,
        country: payload.delivery.country,
        deliveryLocation: coordinates,
        deliveryDate: payload.delivery.deliveryDate ? new Date(payload.delivery.deliveryDate) : undefined,
        currency: payload.currency,
        shippingCost: payload.deliveryFee,
        codAmount: payload.paymentMode === "COD" ? payload.codAmount : undefined,
        itemCount: payload.items.reduce((count, item) => count + item.quantity, 0),
        lineItems,
        notes: payload.notes,
        tags: ["marketplace", "ihubbiz"],
        metadata: {
          sourcePlatform: "IHUBBIZ",
          externalOrderId: payload.externalOrderId,
          paymentMode: payload.paymentMode,
        },
      };

      const result = await ingestMarketplaceDeliveryOrder({
        async findByExternalOrder(externalShopId, externalOrderId) {
          const order = await request.tenantDb.order.findUnique({
            where: {
              shopId_externalOrderId_source: {
                shopId: externalShopId,
                externalOrderId,
                source: "IHUBBIZ",
              },
            },
          });
          if (!order) return null;

          const shipment = await request.tenantDb.shipment.findUnique({
            where: {
              shopId_shipmentNumber: {
                shopId: externalShopId,
                shipmentNumber: `IHB-${shipmentSuffix}`,
              },
            },
          });
          return { order, shipment };
        },
        createOrderAndShipment(order, shipment) {
          return request.tenantDb.$transaction(async (tx) => {
            const createdOrder = await tx.order.create({ data: order });
            const createdShipment = await tx.shipment.create({
              data: { ...shipment, orderId: createdOrder.id },
            });
            return { order: createdOrder, shipment: createdShipment };
          });
        },
      }, {
        shopId,
        externalOrderId: payload.externalOrderId,
        fingerprint,
        order: orderData,
        shipment: shipmentData,
      });

      await Promise.all([
        request.tenantRedis.invalidateGroup("orders"),
        request.tenantRedis.invalidateGroup("shipments"),
      ]);

      reply.status(result.created ? 201 : 200);
      return {
        data: {
          order: result.order,
          shipment: result.shipment,
          idempotentReplay: !result.created,
        },
      };
    } catch (error) {
      if (error instanceof ZodError) {
        return reply.status(422).send({
          success: false,
          error: { code: "VALIDATION_ERROR", message: "Invalid ihubbiz delivery order", details: error.errors },
        });
      }
      if (error instanceof MarketplaceDeliveryConflictError) {
        return reply.status(409).send({
          success: false,
          error: { code: "ORDER_REPLAY_CONFLICT", message: error.message },
        });
      }
      throw error;
    }
  });
}

export default ihubbizDeliveryRoutes;
