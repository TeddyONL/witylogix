# ihubbiz delivery intake

WityLogix accepts paid ihubbiz marketplace orders at
`POST /api/v4/integrations/ihubbiz/orders`. This server-to-server endpoint
creates the WityLogix order and its first local-delivery shipment in one
database transaction. The caller must authenticate as a shop user with an
`ADMIN`, `SUPER_ADMIN`, or `DISPATCHER` role.

ihubbiz remains authoritative for product prices, stock, checkout, payment
settlement, refunds, and merchant balances. WityLogix stores the order snapshot
and owns delivery dispatch, tracking, driver operations, and proof of delivery.
The endpoint does not initiate or settle payments.

Prepaid requests must report `paymentMode: "PREPAID"` and
`paymentStatus: "PAID"`. Cash-on-delivery requests must report `COD` for both
fields and set `codAmount` to `totalPrice + deliveryFee`. Values are whole KES.
The selected shop must have a default pickup location, or the request must
provide a shop-owned `pickupLocationId`.

The source order ID is unique per shop. Exact retries return the existing order
and shipment; reusing the same source ID with a changed payload returns
`409 ORDER_REPLAY_CONFLICT`. Order and shipment creation is atomic so a retry
cannot leave a delivery without its order, or vice versa.

The caller should submit only confirmed prepaid orders or confirmed COD orders
from its durable order-event worker. Keep WityLogix service credentials in
server-side secret storage; never expose them through browser build variables.
