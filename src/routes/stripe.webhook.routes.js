import { Router } from 'express';

export function createStripeWebhookRouter({ repo, stripeService }) {
  const router = Router();

  router.post('/', async (req, res, next) => {
    let event;
    try {
      event = stripeService.verifyWebhook(req.body, req.get('stripe-signature'));
    } catch (err) {
      return res.status(err.status || 400).json({
        error: { code: err.code || 'INVALID_SIGNATURE', message: err.message },
      });
    }

    try {
      const obj = event?.data?.object || {};
      const userId = obj?.metadata?.userId || obj?.client_reference_id || null;
      const amount =
        typeof obj?.amount_total === 'number' ? (obj.amount_total / 100).toFixed(2) : null;
      const currency = typeof obj?.currency === 'string' ? obj.currency.toUpperCase() : null;

      const { isNew } = await repo.recordPaymentEventOnce({
        provider: 'stripe',
        externalEventId: event.id,
        eventType: event.type,
        userId,
        orderOrSessionId: obj?.id || null,
        amount,
        currency,
        status: 'RECEIVED',
        payload: obj,
      });

      // if (!isNew) {
      //   return res.json({ received: true, duplicate: true });
      // }

      if (
        event.type === 'checkout.session.completed' &&
        obj?.payment_status === 'paid' &&
        userId &&
        amount
      ) {
        const asset = (obj?.metadata?.asset || currency || 'USD').toUpperCase();
        await repo.creditWallet({
          userId,
          asset,
          amount,
          idempotencyKey: `stripe:${event.id}`,
          referenceType: 'STRIPE_PAYMENT',
          referenceId: obj.id || event.id,
          note: 'Stripe Checkout deposit',
        });
      }

      return res.json({ received: true, duplicate: false });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
